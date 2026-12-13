'use strict';

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { findExistingChannelBySlug } = require('./serverSetup');
const { stripCounterSuffix } = require('./legitCounter');

// Limit Discord API: maks. 2 zmiany nazwy kanału na 10 minut (+5s buforu)
const RENAME_WINDOW_MS = 10 * 60 * 1000 + 5_000;
const MAX_RENAMES_PER_WINDOW = 2;
const DEBOUNCE_MS = 1_500;
const MAX_SCAN_PAGES = 50;

/**
 * Buduje nazwę kanału opinii z licznikiem "<nazwa>→<liczba>" (limit 100 znaków Discorda).
 */
function formatReviewsCounterChannelName(currentChannelName, count) {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  const base = stripCounterSuffix(currentChannelName) || 'opinie';
  const suffix = `→${safeCount}`;
  const maxBaseLen = Math.max(1, 100 - suffix.length);
  return `${base.slice(0, maxBaseLen)}${suffix}`;
}

/**
 * Sprawdza, czy wiadomość na kanale #opinie jest opublikowaną opinią (kartą bota z ocenami).
 */
function isCountableReviewMessage(message, botUserId = null) {
  if (!message) return false;
  if (botUserId && message.author?.id !== botUserId) {
    return false;
  }
  if (!botUserId && !message.author?.bot) {
    return false;
  }

  // Karty opinii używają Components V2 (lub embedów) — sprawdź obecność struktury opinii
  if (Array.isArray(message.components) && message.components.length > 0) {
    try {
      const serialized = JSON.stringify(
        message.components.map((c) => (typeof c?.toJSON === 'function' ? c.toJSON() : c))
      );
      if (serialized.includes('Nowa opinia') || serialized.includes('Twórca opinii')) {
        return true;
      }
    } catch {
      return true;
    }
  }

  if (Array.isArray(message.embeds) && message.embeds.length > 0) {
    const hasReviewTitle = message.embeds.some((e) => /opinia/i.test(String(e?.title || '')));
    if (hasReviewTitle) return true;
  }

  return false;
}

/**
 * Automatyczny licznik opinii w nazwie kanału #opinie (np. "｜⭐・opinie→12").
 * Przestrzega limitu Discord API (2 zmiany nazwy na 10 min) i aktualizuje się po dodaniu lub usunięciu opinii.
 */
class ReviewsCounter {
  constructor({ db, logger, client = null }) {
    this.db = db;
    this.logger = logger;
    this.client = client;
    this.state = new Map();
  }

  getGuildState(guildId) {
    let st = this.state.get(guildId);
    if (!st) {
      st = {
        count: null,
        renameTimestamps: [],
        timer: null,
        channelId: null,
        syncing: false,
        resyncPending: false,
      };
      this.state.set(guildId, st);
    }
    return st;
  }

  async resolveReviewsChannel(guild) {
    if (!guild) return null;
    const cfg = this.db.getOrCreateGuildConfig(guild.id);
    let channel = null;

    if (cfg.reviewsChannelId) {
      channel =
        guild.channels.cache.get(cfg.reviewsChannelId) ||
        (await guild.channels.fetch(cfg.reviewsChannelId).catch(() => null));
    }

    if (!channel) {
      await guild.channels.fetch().catch(() => {});
      channel =
        findExistingChannelBySlug(guild, ChannelType.GuildText, 'opinie') ||
        findExistingChannelBySlug(guild, ChannelType.GuildText, 'recenzje');
      if (channel && channel.id !== cfg.reviewsChannelId) {
        this.db.updateGuildConfig(guild.id, { reviewsChannelId: channel.id });
      }
    }

    return channel && channel.isTextBased() ? channel : null;
  }

  async syncGuild(guild, explicitChannel = null) {
    if (!guild) return null;
    const channel = explicitChannel || (await this.resolveReviewsChannel(guild));
    if (!channel) return null;

    const st = this.getGuildState(guild.id);
    if (st.syncing) {
      st.resyncPending = true;
      return st.count;
    }
    st.syncing = true;
    st.resyncPending = false;
    st.channelId = channel.id;

    try {
      const count = await this.countReviewsInChannel(channel);
      st.count = count;
      this.scheduleRename(channel, count);
      return count;
    } catch (err) {
      this.logger?.warn(`Nie udało się zsynchronizować licznika opinii na serwerze ${guild.id}:`, err?.message || err);
      return null;
    } finally {
      st.syncing = false;
      if (st.resyncPending) {
        st.resyncPending = false;
        this.syncGuild(guild, channel).catch(() => {});
      }
    }
  }

  async countReviewsInChannel(channel) {
    const botUserId = this.client?.user?.id || null;
    let total = 0;
    let lastId;

    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      const batch = await channel.messages.fetch({
        limit: 100,
        ...(lastId ? { before: lastId } : {}),
      });
      if (!batch || batch.size === 0) break;

      for (const msg of batch.values()) {
        if (isCountableReviewMessage(msg, botUserId)) {
          total += 1;
        }
      }

      lastId = batch.last().id;
      if (batch.size < 100) break;
    }

    return total;
  }

  async recordReview(channel) {
    if (!channel || !channel.guild) return;
    const st = this.getGuildState(channel.guild.id);
    st.channelId = channel.id;

    if (typeof st.count === 'number') {
      st.count += 1;
      this.scheduleRename(channel, st.count);
    } else {
      await this.syncGuild(channel.guild, channel);
    }
  }

  async handleDeletedMessages(channel, deletedMessages = []) {
    if (!channel || !channel.guild) return;
    const cfg = this.db.getOrCreateGuildConfig(channel.guild.id);
    if (!cfg.reviewsChannelId || cfg.reviewsChannelId !== channel.id) return;

    const botUserId = this.client?.user?.id || null;
    const st = this.getGuildState(channel.guild.id);
    const hasPotentialReview = deletedMessages.some(
      (m) => !m || m.partial || isCountableReviewMessage(m, botUserId)
    );
    if (!hasPotentialReview && typeof st.count === 'number') {
      return;
    }

    await this.syncGuild(channel.guild, channel);
  }

  scheduleRename(channel, targetCount) {
    if (!channel || !channel.guild) return;
    const st = this.getGuildState(channel.guild.id);
    st.channelId = channel.id;

    const desiredName = formatReviewsCounterChannelName(channel.name, targetCount);
    if (channel.name === desiredName) {
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      return;
    }

    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }

    const now = Date.now();
    st.renameTimestamps = st.renameTimestamps.filter((ts) => now - ts < RENAME_WINDOW_MS);

    let delayMs = DEBOUNCE_MS;
    if (st.renameTimestamps.length >= MAX_RENAMES_PER_WINDOW) {
      const oldest = st.renameTimestamps[0];
      delayMs = Math.max(DEBOUNCE_MS, oldest + RENAME_WINDOW_MS - now);
      this.logger?.info(
        `Licznik opinii = ${targetCount} — zmiana nazwy #${desiredName} zakolejkowana za ${Math.ceil(delayMs / 1000)}s (limit Discorda: 2 zmiany / 10 min).`
      );
    }

    st.timer = setTimeout(() => {
      st.timer = null;
      this.applyRename(channel.guild, channel.id).catch((err) => {
        this.logger?.warn('Błąd aktualizacji nazwy kanału #opinie:', err?.message || err);
      });
    }, delayMs);

    if (typeof st.timer.unref === 'function') st.timer.unref();
  }

  async applyRename(guild, channelId) {
    const st = this.getGuildState(guild.id);
    if (typeof st.count !== 'number') return;

    const channel =
      guild.channels.cache.get(channelId) ||
      (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || typeof channel.setName !== 'function') return;

    const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
    if (!botMember?.permissionsIn(channel).has(PermissionFlagsBits.ManageChannels)) {
      this.logger?.warn(
        `Brak uprawnienia ManageChannels do aktualizacji licznika na kanale #${channel.name}.`
      );
      return;
    }

    const desiredName = formatReviewsCounterChannelName(channel.name, st.count);
    if (channel.name === desiredName) return;

    const now = Date.now();
    st.renameTimestamps = st.renameTimestamps.filter((ts) => now - ts < RENAME_WINDOW_MS);
    if (st.renameTimestamps.length >= MAX_RENAMES_PER_WINDOW) {
      this.scheduleRename(channel, st.count);
      return;
    }

    await channel.setName(desiredName, `Automatyczny licznik opinii: ${st.count}`);
    st.renameTimestamps.push(Date.now());
    this.logger?.info(`Zaktualizowano licznik opinii: #${desiredName}`);
  }

  shutdown() {
    for (const st of this.state.values()) {
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
    }
    this.state.clear();
  }
}

module.exports = {
  formatReviewsCounterChannelName,
  isCountableReviewMessage,
  ReviewsCounter,
};
