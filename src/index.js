'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
} = require('discord.js');
const { BRAND } = require('../config/defaults');
const { loadEnv } = require('./config/env');
const { Logger } = require('./security/logger');
const { acquireSingleInstanceLock } = require('./security/singleInstance');
const { TicketDatabase } = require('./db/database');
const { RateLimiter, KeyedLock } = require('./security/rateLimit');
const { RaffleManager } = require('./services/raffle');
const { LegitCheckCounter } = require('./services/legitCounter');
const { ReviewsCounter } = require('./services/reviewsCounter');
const { TicketService } = require('./services/ticketService');
const { SupportTicketService } = require('./services/supportTicketService');
const { EphemeralReplyTracker } = require('./services/ephemeralTracker');
const { WorkerPool } = require('./services/workerPool');
const { DEFAULT_AVATAR_PATH, DEFAULT_BANNER_PATH } = require('./services/ui');
const { createInteractionHandler } = require('./handlers/interactionHandler');
const { deployCommands } = require('./deploy-commands');

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return { buf, hash: crypto.createHash('sha256').update(buf).digest('hex') };
}

/**
 * Jednorazowa synchronizacja avatara i banera profilu bota na podstawie SHA-256,
 * aby uniknąć rate-limitów Discord API przy ponownych restartach.
 */
async function syncBotProfileBranding(readyClient, db, logger) {
  if (fs.existsSync(DEFAULT_AVATAR_PATH)) {
    try {
      const { buf, hash } = sha256File(DEFAULT_AVATAR_PATH);
      if (db.getMeta('avatar_sha256') !== hash) {
        await readyClient.user.setAvatar(buf);
        db.setMeta('avatar_sha256', hash);
        logger.info('Zaktualizowano avatar bota (src/branding/bot-avatar.jpg).');
      }
    } catch (err) {
      logger.warn('Nie udało się zaktualizować avatara bota (prawdopodobnie rate-limit Discorda):', err.message);
    }
  }

  if (fs.existsSync(DEFAULT_BANNER_PATH) && typeof readyClient.user.setBanner === 'function') {
    try {
      const { buf, hash } = sha256File(DEFAULT_BANNER_PATH);
      if (db.getMeta('banner_sha256') !== hash) {
        await readyClient.user.setBanner(buf);
        db.setMeta('banner_sha256', hash);
        logger.info('Zaktualizowano baner profilu bota (src/branding/ticket-banner.jpg).');
      }
    } catch (err) {
      logger.warn('Nie udało się zaktualizować banera profilu bota:', err.message);
    }
  }
}

async function main() {
  const env = loadEnv();
  const logger = new Logger(env.logLevel, [env.token]);

  const lockPath = path.join(path.dirname(env.dbPath), 'bot.lock');
  const instanceLock = acquireSingleInstanceLock(lockPath);
  if (!instanceLock.ok) {
    logger.error(
      `Bot jest już uruchomiony w innym procesie (PID: ${instanceLock.existingPid || 'nieznany'}). Zatrzymaj poprzednią instancję, aby uniknąć podwójnych wiadomości.`
    );
    process.exit(1);
  }
  process.on('exit', () => instanceLock.release());

  const db = new TicketDatabase(env.dbPath);
  const integrity = db.checkIntegrity();
  if (!integrity.ok) {
    logger.error(`Safety Check SQLite NIEUDANY: ${integrity.result}`);
  } else {
    logger.info('Safety Check SQLite: PRAGMA integrity_check = OK');
  }
  const recovered = db.recoverStaleRaffles();
  if (recovered > 0) {
    logger.warn(`Przywrócono ${recovered} zawieszonych losowań po restarcie do stanu OPEN.`);
  }

  const workerPool = new WorkerPool({ logger });
  logger.info(`Uruchomiono wielowątkową pulę Worker Threads (${workerPool.size} wątków roboczych).`);
  workerPool
    .ping()
    .then((p) => {
      logger.info(`Safety Check Worker Pool: OK (ping ${p.latencyMs}ms)`);
    })
    .catch((err) => {
      logger.warn('Safety Check Worker Pool nie powiódł się:', err?.message || err);
    });

  const baseIntents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildExpressions,
  ];
  // MessageContent Intent jest wymagany do weryfikacji ręcznych wpisów na #legit-check oraz pełnych transkryptów HTML.
  // Domyślnie włączony (można wyłączyć przez ENABLE_MESSAGE_CONTENT_INTENT=false).
  const wantMessageContent =
    String(process.env.ENABLE_MESSAGE_CONTENT_INTENT || 'true').toLowerCase() !== 'false';
  if (wantMessageContent) {
    baseIntents.push(GatewayIntentBits.MessageContent);
  }
  const wantGuildMembers =
    String(process.env.ENABLE_GUILD_MEMBERS_INTENT || 'true').toLowerCase() !== 'false';

  const rateLimiter = new RateLimiter({ maxBuckets: 10_000 });
  const locks = new KeyedLock();
  const ephemeralTracker = new EphemeralReplyTracker({ logger });
  const legitCounter = new LegitCheckCounter({ db, logger });
  const reviewsCounter = new ReviewsCounter({ db, logger });

  // Okresowe czyszczenie pamięci rate limitera
  const pruneInterval = setInterval(() => {
    rateLimiter.prune();
  }, 5 * 60 * 1000);
  if (typeof pruneInterval.unref === 'function') pruneInterval.unref();

  let activeClient = null;
  let activeRaffleManager = null;

  function createConfiguredClient(intents) {
    const client = new Client({
      intents,
      partials: [Partials.Message, Partials.Channel],
      allowedMentions: { parse: [], repliedUser: false },
    });

    reviewsCounter.client = client;

    let ticketService;
    const raffleManager = new RaffleManager({
      db,
      logger,
      onWinnerSelected: async (payload) => {
        await ticketService.handleClaimWinner(payload);
      },
    });

    ticketService = new TicketService({
      client,
      db,
      logger,
      locks,
      raffleManager,
      legitCounter,
      reviewsCounter,
      ephemeralTracker,
      workerPool,
    });

    const supportTicketService = new SupportTicketService({
      client,
      db,
      logger,
      locks,
      ephemeralTracker,
      workerPool,
    });

    legitCounter.onCountSynced = (channel, count) =>
      ticketService.updateLegitCheckStickyCount(channel, count);

    const handleInteraction = createInteractionHandler({
      client,
      db,
      logger,
      rateLimiter,
      locks,
      raffleManager,
      ticketService,
      supportTicketService,
      legitCounter,
      reviewsCounter,
      ephemeralTracker,
      workerPool,
    });

    client.once(Events.ClientReady, async (readyClient) => {
      logger.info(`Zalogowano jako ${readyClient.user.tag} (ID: ${readyClient.user.id}) | Serwery: ${readyClient.guilds.cache.size}`);

      readyClient.user.setPresence({
        status: 'online',
        activities: [{ name: BRAND.PRESENCE_TEXT, type: ActivityType.Watching }],
      });

      await syncBotProfileBranding(readyClient, db, logger);

      try {
        await deployCommands(env, logger);
      } catch (err) {
        logger.error('Nie udało się automatycznie zsynchronizować komend slash:', err);
      }

      // Zsynchronizuj automatyczne liczniki w nazwach kanałów #legit-check oraz #opinie i podepnij #powitalnia
      for (const guild of readyClient.guilds.cache.values()) {
        legitCounter.syncGuild(guild).catch((err) => {
          logger.warn(`Błąd początkowej synchronizacji licznika Legit Check dla ${guild.id}:`, err.message);
        });
        reviewsCounter.syncGuild(guild).catch((err) => {
          logger.warn(`Błąd początkowej synchronizacji licznika opinii dla ${guild.id}:`, err.message);
        });
        ticketService.resolveWelcomeChannel(guild).catch(() => {});
      }
    });

    client.on(Events.GuildMemberAdd, (member) => {
      ticketService.handleGuildMemberAdd(member).catch((err) => {
        logger.error('Błąd obsługi powitania nowego członka (GuildMemberAdd):', err);
      });
    });

    client.on(Events.InteractionCreate, (interaction) => {
      handleInteraction(interaction).catch((err) => {
        logger.error('Krytyczny błąd routera interakcji:', err);
      });
    });

    // Nasłuch na kanale #legit-check: weryfikuje dokładny wzór +rep i automatycznie zamyka ticket
    client.on(Events.MessageCreate, (message) => {
      ticketService.handleLegitCheckMessage(message).catch((err) => {
        logger.error('Błąd obsługi wiadomości na #legit-check:', err);
      });
    });

    // Nasłuch na edycję wiadomości na #legit-check (usuwa zedytowane na niepoprawny wzór i przelicza licznik)
    client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
      ticketService.handleLegitCheckMessageUpdate(oldMessage, newMessage).catch((err) => {
        logger.warn('Błąd obsługi edycji wiadomości na #legit-check:', err?.message || err);
      });
    });

    // Aktualizuj liczniki #legit-check oraz #opinie po usunięciu wiadomości (także starych/niezcache'owanych)
    client.on(Events.MessageDelete, (message) => {
      if (!message?.guildId) return;
      const guild = message.guild || client.guilds.cache.get(message.guildId);
      const channel = message.channel || guild?.channels.cache.get(message.channelId);
      if (!channel) return;
      legitCounter.handleDeletedMessages(channel, [message]).catch((err) => {
        logger.warn('Błąd aktualizacji licznika po usunięciu wiadomości na #legit-check:', err.message);
      });
      reviewsCounter.handleDeletedMessages(channel, [message]).catch((err) => {
        logger.warn('Błąd aktualizacji licznika po usunięciu wiadomości na #opinie:', err.message);
      });
    });

    client.on(Events.MessageBulkDelete, (messages, channel) => {
      if (!channel?.guild) return;
      const list = Array.from(messages.values());
      legitCounter.handleDeletedMessages(channel, list).catch((err) => {
        logger.warn('Błąd aktualizacji licznika po masowym usunięciu wiadomości na #legit-check:', err.message);
      });
      reviewsCounter.handleDeletedMessages(channel, list).catch((err) => {
        logger.warn('Błąd aktualizacji licznika po masowym usunięciu wiadomości na #opinie:', err.message);
      });
    });

    // Jeśli kanał ticketa (wymiany lub pomocy) zostanie usunięty ręcznie przez moderatora, oznacz go jako CLOSED
    client.on(Events.ChannelDelete, (channel) => {
      if (!channel.guildId) return;
      try {
        const ticket = db.getTicketByChannel(channel.guildId, channel.id);
        if (ticket && ticket.status !== 'CLOSED') {
          raffleManager.cancelRaffle(ticket.id);
          db.closeTicket(channel.guildId, ticket.id, 'manual-delete', 'Kanał został usunięty ręcznie');
          ephemeralTracker.dismiss(`exchange:${ticket.id}`).catch(() => {});
          logger.info(`Ticket #${ticket.ticketNumber} oznaczony jako CLOSED (kanał usunięty ręcznie).`);
        }
        const supportTicket = db.getSupportTicketByChannel(channel.guildId, channel.id);
        if (supportTicket && supportTicket.status !== 'CLOSED') {
          db.closeSupportTicket(channel.guildId, supportTicket.id, 'manual-delete', 'Kanał został usunięty ręcznie');
          ephemeralTracker.dismiss(`support:${supportTicket.id}`).catch(() => {});
          logger.info(`Ticket pomocy #${supportTicket.ticketNumber} oznaczony jako CLOSED (kanał usunięty ręcznie).`);
        }
      } catch (err) {
        logger.error('Błąd obsługi zdarzenia ChannelDelete:', err);
      }
    });

    client.on(Events.Error, (err) => {
      logger.error('Błąd klienta Discord:', err);
    });

    client.on(Events.ShardError, (err) => {
      logger.error('Błąd shardu Discord:', err);
    });

    return { client, raffleManager };
  }

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Otrzymano sygnał ${signal} — bezpieczne zamykanie bota...`);
    clearInterval(pruneInterval);
    activeRaffleManager?.shutdown();
    legitCounter.shutdown();
    reviewsCounter.shutdown();
    try {
      await workerPool.shutdown();
    } catch {
      // ignore
    }
    try {
      await activeClient?.destroy();
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
    instanceLock.release();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled Promise Rejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught Exception:', err);
  });

  const initialIntents = wantGuildMembers
    ? [...baseIntents, GatewayIntentBits.GuildMembers]
    : baseIntents;

  let bundle = createConfiguredClient(initialIntents);
  activeClient = bundle.client;
  activeRaffleManager = bundle.raffleManager;

  try {
    await activeClient.login(env.token);
  } catch (err) {
    if (wantGuildMembers && /disallowed intents/i.test(String(err?.message || ''))) {
      logger.warn(
        'Server Members Intent (GuildMembers) jest wyłączony w Discord Developer Portal — uruchamiam bota w trybie bez automatycznego powitania. Włącz "Server Members Intent" w zakładce Bot, aby aktywować automatyczny welcomer na #powitalnia!'
      );
      await activeClient.destroy().catch(() => {});
      bundle = createConfiguredClient(baseIntents);
      activeClient = bundle.client;
      activeRaffleManager = bundle.raffleManager;
      await activeClient.login(env.token);
    } else {
      throw err;
    }
  }
}

main().catch((err) => {
  console.error('Krytyczny błąd uruchamiania bota:', err?.message || err);
  process.exit(1);
});
