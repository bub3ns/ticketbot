'use strict';

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { EXCHANGE_METHODS } = require('../../config/defaults');
const { findExistingChannelBySlug } = require('./serverSetup');

// Wszystkie 14 obsługiwanych metod płatności/kryptowalut (dozwolone zarówno jako Z CZEGO, jak i NA CO)
const VALID_METHOD_LABELS = new Set(EXCHANGE_METHODS.map((m) => m.label.toUpperCase()));

// Ścisły wzór Legit Checka:
// "+rep @nick wymiana [KWOTA] [opcjonalnie WALUTA] [Z CZEGO] na [NA CO]"
// Np.: "+rep @nick wymiana 67.00 PLN BLIK na LTC"
// Dopasowuje wyłącznie rzeczywiste 14 metod z config/defaults.js:
// BLIK, KOD BLIK, PSC, PSC BEZ PARAGONU, MYPSC, PAYPAL, SKRILL, REVOLUT, ZEN, CRYPTO, LTC, BTC, SOL, ETH
const STRICT_LEGIT_CHECK_FORMAT_RE =
  /^\+rep\s+(<@!?\d{17,20}>|@[^\s`].{0,48}?)\s+wymiana\s+(?:(\$|€)\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)(?:\s*(PLN|USD|EUR|ZL|ZŁ|\$|€))?)\s+([^\s].{0,40}?)\s+(?:na|->|→)\s+([^\s].{0,40})$/i;

function normalizeCurrencyCode(rawCurrency) {
  const c = String(rawCurrency || '').trim().toUpperCase();
  if (!c || c === 'PLN' || c === 'ZL' || c === 'ZŁ') return 'PLN';
  if (c === 'USD' || c === '$') return 'USD';
  if (c === 'EUR' || c === '€') return 'EUR';
  return c;
}

/**
 * Parsuje i weryfikuje wiadomość Legit Check wg ścisłego wzoru:
 * `+rep @nick wymiana 67.00 PLN BLIK na LTC`
 * Zwraca sparsowane dane albo null, jeśli wiadomość nie pasuje do wzoru lub używa nieznanej metody.
 */
function parseLegitCheckMessage(content) {
  const raw = String(content || '').trim();
  if (raw.length === 0 || raw.length > 220 || raw.includes('`')) return null;

  const normalized = raw.replace(/\s+/g, ' ');
  const match = STRICT_LEGIT_CHECK_FORMAT_RE.exec(normalized);
  if (!match) return null;

  const target = match[1].trim();
  const rawAmount = match[3] || match[4];
  const rawCurrency = match[2] || match[5] || 'PLN';

  const amount = Number.parseFloat(String(rawAmount).replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const fromMethod = match[6].trim().toUpperCase();
  const toMethod = match[7].trim().toUpperCase();
  if (fromMethod === toMethod) return null;

  if (!VALID_METHOD_LABELS.has(fromMethod) || !VALID_METHOD_LABELS.has(toMethod)) {
    return null;
  }

  return {
    target,
    amount,
    currency: normalizeCurrencyCode(rawCurrency),
    fromMethod,
    toMethod,
  };
}

function matchesGeneralLegitCheckFormat(content) {
  return parseLegitCheckMessage(content) !== null;
}

// Limit Discord API: maks. 2 zmiany nazwy kanału na 10 minut (dodajemy 5s buforu bezpieczeństwa)
const RENAME_WINDOW_MS = 10 * 60 * 1000 + 5_000;
const MAX_RENAMES_PER_WINDOW = 2;
const DEBOUNCE_MS = 1_500;
const MAX_SCAN_PAGES = 50; // do 5 000 wiadomości w historii kanału

/**
 * Usuwa końcowy licznik w formacie "→1234" lub "->1234" z nazwy kanału.
 */
function stripCounterSuffix(channelName) {
  return String(channelName || '').replace(/\s*(?:→|->)\s*\d+$/u, '').trim();
}

/**
 * Buduje nazwę kanału z licznikiem Legit Checków w formacie "<nazwa>→<liczba>" (limit 100 znaków Discorda).
 */
function formatLegitCounterChannelName(currentChannelName, count) {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  const base = stripCounterSuffix(currentChannelName) || 'legit-check';
  const suffix = `→${safeCount}`;
  const maxBaseLen = Math.max(1, 100 - suffix.length);
  return `${base.slice(0, maxBaseLen)}${suffix}`;
}

/**
 * Sprawdza, czy dana wiadomość na kanale #legit-check powinna zostać zliczona jako Legit Check.
 * - Zlicza wyłącznie wiadomości użytkowników oraz webhooków pasujące do ścisłego wzoru:
 *   `+rep @nick wymiana [KWOTA] [WALUTA] [Z CZEGO] na [NA CO]` (z jedną z 14 obsługiwanych metod).
 * - Ignoruje zwykłe wiadomości bota (np. przypięty panel ze wzorem).
 */
function isCountableLegitCheckMessage(message) {
  if (!message) return false;
  if (message.author?.bot && !message.webhookId) return false;
  const content = String(message.content || '').trim();
  return matchesGeneralLegitCheckFormat(content);
}

/**
 * Automatyczny licznik Legit Checków w nazwie kanału #legit-check (np. "｜✅・legit・check→15")
 * oraz w przypiętym panelu na dole kanału.
 * Bezpiecznie przestrzega limitu Discord API (2 zmiany nazwy kanału na 10 minut) i kolejkuje zaległe aktualizacje.
 */
class LegitCheckCounter {
  constructor({ db, logger, onCountSynced = null }) {
    this.db = db;
    this.logger = logger;
    this.onCountSynced = onCountSynced;
    // Map<guildId, { count: number|null, renameTimestamps: number[], timer: Timeout|null, channelId: string|null, syncing: boolean }>
    this.state = new Map();
  }

  getCount(guildId) {
    const st = this.state.get(guildId);
    return typeof st?.count === 'number' ? st.count : null;
  }

  loadPersistedRenameTimestamps(guildId) {
    if (typeof this.db?.getMeta !== 'function') return [];
    try {
      const raw = this.db.getMeta(`legit_rename_ts:${guildId}`);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const now = Date.now();
      return parsed
        .map((n) => Number(n))
        .filter((ts) => Number.isFinite(ts) && now - ts < RENAME_WINDOW_MS);
    } catch {
      return [];
    }
  }

  savePersistedRenameTimestamps(guildId, timestamps) {
    if (typeof this.db?.setMeta !== 'function') return;
    try {
      this.db.setMeta(`legit_rename_ts:${guildId}`, JSON.stringify(timestamps));
    } catch {
      // Ignoruj błąd zapisu metadanych (nie blokuj działania bota)
    }
  }

  getGuildState(guildId) {
    let st = this.state.get(guildId);
    if (!st) {
      st = {
        count: null,
        renameTimestamps: this.loadPersistedRenameTimestamps(guildId),
        timer: null,
        channelId: null,
        syncing: false,
        resyncPending: false,
      };
      this.state.set(guildId, st);
    }
    return st;
  }

  /**
   * Rozwiązuje kanał #legit-check dla serwera (z zapisanego ID lub auto-wykrywania po nazwie)
   * i w razie potrzeby naprawia zapisane ID w bazie SQLite.
   */
  async resolveLegitChannel(guild) {
    if (!guild) return null;
    const cfg = this.db.getOrCreateGuildConfig(guild.id);
    let channel = null;

    if (cfg.legitCheckChannelId) {
      channel =
        guild.channels.cache.get(cfg.legitCheckChannelId) ||
        (await guild.channels.fetch(cfg.legitCheckChannelId).catch(() => null));
    }

    if (!channel) {
      await guild.channels.fetch().catch(() => {});
      channel = findExistingChannelBySlug(guild, ChannelType.GuildText, 'legit-check');
      if (channel && channel.id !== cfg.legitCheckChannelId) {
        this.db.updateGuildConfig(guild.id, { legitCheckChannelId: channel.id });
      }
    }

    return channel && channel.isTextBased() ? channel : null;
  }

  /**
   * Skanuje historię kanału #legit-check, zlicza wszystkie poprawne wiadomości wg wzoru "+rep ..."
   * i aktualizuje nazwę kanału oraz przypięty panel.
   */
  async syncGuild(guild, explicitChannel = null, { updateSticky = true } = {}) {
    if (!guild) return null;
    const channel = explicitChannel || (await this.resolveLegitChannel(guild));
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
      const count = await this.countMessagesInChannel(channel);
      st.count = count;
      this.scheduleRename(channel, count);
      if (updateSticky && typeof this.onCountSynced === 'function') {
        await this.onCountSynced(channel, count).catch((err) => {
          this.logger?.warn('Błąd aktualizacji licznika w panelu #legit-check:', err?.message || err);
        });
      }
      return count;
    } catch (err) {
      this.logger?.warn(`Nie udało się zsynchronizować licznika Legit Check na serwerze ${guild.id}:`, err?.message || err);
      return null;
    } finally {
      st.syncing = false;
      if (st.resyncPending) {
        st.resyncPending = false;
        this.syncGuild(guild, channel, { updateSticky: true }).catch(() => {});
      }
    }
  }

  async countMessagesInChannel(channel) {
    let total = 0;
    let lastId;

    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      const batch = await channel.messages.fetch({
        limit: 100,
        ...(lastId ? { before: lastId } : {}),
      });
      if (!batch || batch.size === 0) break;

      for (const msg of batch.values()) {
        if (isCountableLegitCheckMessage(msg)) {
          total += 1;
        }
      }

      lastId = batch.last().id;
      if (batch.size < 100) break;
    }

    return total;
  }

  /**
   * Wywoływane po dodaniu nowego zweryfikowanego Legit Checka.
   * Zwraca zaktualizowaną liczbę Legit Checków.
   */
  async recordVouch(channel, { updateSticky = false } = {}) {
    if (!channel || !channel.guild) return null;
    const st = this.getGuildState(channel.guild.id);
    st.channelId = channel.id;

    if (typeof st.count === 'number') {
      st.count += 1;
      this.scheduleRename(channel, st.count);
      if (updateSticky && typeof this.onCountSynced === 'function') {
        await this.onCountSynced(channel, st.count).catch(() => {});
      }
      return st.count;
    }

    return this.syncGuild(channel.guild, channel, { updateSticky });
  }

  /**
   * Wywoływane przy usunięciu wiadomości na #legit-check (przelicza licznik i aktualizuje panel).
   */
  async handleDeletedMessages(channel, deletedMessages = []) {
    if (!channel || !channel.guild) return;
    const cfg = this.db.getOrCreateGuildConfig(channel.guild.id);
    if (!cfg.legitCheckChannelId || cfg.legitCheckChannelId !== channel.id) return;

    const relevant = deletedMessages.filter((m) => !m || m.id !== cfg.legitCheckStickyMessageId);
    if (relevant.length === 0) return;

    const st = this.getGuildState(channel.guild.id);
    const hasPotentialVouch = relevant.some(
      (m) => !m || m.partial || isCountableLegitCheckMessage(m)
    );
    if (!hasPotentialVouch && typeof st.count === 'number') {
      return;
    }

    await this.syncGuild(channel.guild, channel, { updateSticky: true });
  }

  /**
   * Planuje bezpieczną zmianę nazwy kanału z poszanowaniem limitu 2 zmian / 10 min na Discordzie.
   */
  scheduleRename(channel, targetCount) {
    if (!channel || !channel.guild) return;
    const st = this.getGuildState(channel.guild.id);
    st.channelId = channel.id;

    const desiredName = formatLegitCounterChannelName(channel.name, targetCount);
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
        `Licznik Legit Checków = ${targetCount} — zmiana nazwy #${desiredName} zakolejkowana za ${Math.ceil(delayMs / 1000)}s (limit Discorda: 2 zmiany / 10 min).`
      );
    }

    st.timer = setTimeout(() => {
      st.timer = null;
      this.applyRename(channel.guild, channel.id).catch((err) => {
        this.logger?.warn('Błąd aktualizacji nazwy kanału #legit-check:', err?.message || err);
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

    const desiredName = formatLegitCounterChannelName(channel.name, st.count);
    if (channel.name === desiredName) return;

    const now = Date.now();
    st.renameTimestamps = st.renameTimestamps.filter((ts) => now - ts < RENAME_WINDOW_MS);
    if (st.renameTimestamps.length >= MAX_RENAMES_PER_WINDOW) {
      this.scheduleRename(channel, st.count);
      return;
    }

    try {
      await channel.setName(desiredName, `Automatyczny licznik Legit Checków: ${st.count}`);
      st.renameTimestamps.push(Date.now());
      this.savePersistedRenameTimestamps(guild.id, st.renameTimestamps);
      this.logger?.info(`Zaktualizowano licznik Legit Checków: #${desiredName}`);
    } catch (err) {
      const retryAfterMs =
        typeof err?.retryAfter === 'number'
          ? Math.ceil(err.retryAfter * 1000) + 2_000
          : typeof err?.data?.retry_after === 'number'
            ? Math.ceil(err.data.retry_after * 1000) + 2_000
            : 60_000;
      this.logger?.warn(
        `Nie udało się od razu zmienić nazwy kanału #${channel.name} na #${desiredName} (${err?.message || err}) — ponawiam za ${Math.ceil(retryAfterMs / 1000)}s.`
      );
      if (st.timer) {
        clearTimeout(st.timer);
      }
      st.timer = setTimeout(() => {
        st.timer = null;
        this.applyRename(guild, channelId).catch(() => {});
      }, Math.max(5_000, Math.min(retryAfterMs, RENAME_WINDOW_MS)));
      if (typeof st.timer.unref === 'function') st.timer.unref();
    }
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
  VALID_METHOD_LABELS,
  STRICT_LEGIT_CHECK_FORMAT_RE,
  parseLegitCheckMessage,
  matchesGeneralLegitCheckFormat,
  stripCounterSuffix,
  formatLegitCounterChannelName,
  isCountableLegitCheckMessage,
  LegitCheckCounter,
};
