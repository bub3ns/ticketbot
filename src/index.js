'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
} = require('discord.js');
const { BRAND } = require('../config/defaults');
const { loadEnv } = require('./config/env');
const { Logger } = require('./security/logger');
const { acquireSingleInstanceLock } = require('./security/singleInstance');
const { TicketDatabase } = require('./db/database');
const { RateLimiter, KeyedLock } = require('./security/rateLimit');
const { RaffleManager } = require('./services/raffle');
const { TicketService } = require('./services/ticketService');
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
async function syncBotProfileAssets(readyClient, db, logger) {
  if (fs.existsSync(DEFAULT_AVATAR_PATH)) {
    try {
      const { buf, hash } = sha256File(DEFAULT_AVATAR_PATH);
      if (db.getMeta('avatar_sha256') !== hash) {
        await readyClient.user.setAvatar(buf);
        db.setMeta('avatar_sha256', hash);
        logger.info('Zaktualizowano avatar bota (assets/bot-avatar.jpg).');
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
        logger.info('Zaktualizowano baner profilu bota (assets/ticket-banner.jpg).');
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
  const recovered = db.recoverStaleRaffles();
  if (recovered > 0) {
    logger.warn(`Przywrócono ${recovered} zawieszonych losowań po restarcie do stanu OPEN.`);
  }

  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildExpressions,
  ];
  // MessageContent Intent jest wymagany do weryfikacji ręcznych wpisów na #legit-check oraz pełnych transkryptów HTML.
  // Domyślnie włączony (można wyłączyć przez ENABLE_MESSAGE_CONTENT_INTENT=false).
  const wantMessageContent =
    String(process.env.ENABLE_MESSAGE_CONTENT_INTENT || 'true').toLowerCase() !== 'false';
  if (wantMessageContent) {
    intents.push(GatewayIntentBits.MessageContent);
  }

  const client = new Client({
    intents,
    allowedMentions: { parse: [], repliedUser: false },
  });

  const rateLimiter = new RateLimiter({ maxBuckets: 10_000 });
  const locks = new KeyedLock();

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
  });

  const handleInteraction = createInteractionHandler({
    client,
    db,
    logger,
    rateLimiter,
    locks,
    raffleManager,
    ticketService,
  });

  // Okresowe czyszczenie pamięci rate limitera
  const pruneInterval = setInterval(() => {
    rateLimiter.prune();
  }, 5 * 60 * 1000);
  if (typeof pruneInterval.unref === 'function') pruneInterval.unref();

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info(`Zalogowano jako ${readyClient.user.tag} (ID: ${readyClient.user.id}) | Serwery: ${readyClient.guilds.cache.size}`);

    readyClient.user.setPresence({
      status: 'online',
      activities: [{ name: BRAND.PRESENCE_TEXT, type: ActivityType.Watching }],
    });

    await syncBotProfileAssets(readyClient, db, logger);

    try {
      await deployCommands(env, logger);
    } catch (err) {
      logger.error('Nie udało się automatycznie zsynchronizować komend slash:', err);
    }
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

  // Jeśli kanał ticketa zostanie usunięty ręcznie przez moderatora, oznacz ticket jako CLOSED i zatrzymaj losowanie
  client.on(Events.ChannelDelete, (channel) => {
    if (!channel.guildId) return;
    try {
      const ticket = db.getTicketByChannel(channel.guildId, channel.id);
      if (ticket && ticket.status !== 'CLOSED') {
        raffleManager.cancelRaffle(ticket.id);
        db.closeTicket(channel.guildId, ticket.id, 'manual-delete', 'Kanał został usunięty ręcznie');
        logger.info(`Ticket #${ticket.ticketNumber} oznaczony jako CLOSED (kanał usunięty ręcznie).`);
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

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Otrzymano sygnał ${signal} — bezpieczne zamykanie bota...`);
    clearInterval(pruneInterval);
    raffleManager.shutdown();
    try {
      await client.destroy();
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

  await client.login(env.token);
}

main().catch((err) => {
  console.error('Krytyczny błąd uruchamiania bota:', err?.message || err);
  process.exit(1);
});
