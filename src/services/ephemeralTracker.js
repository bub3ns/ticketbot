'use strict';

/**
 * Śledzi efemeryczne odpowiedzi ("✅ Twój ticket został utworzony: <#...>") na kanale panelu (#stwórz-ticket)
 * i usuwa je natychmiast po zamknięciu ticketa (oraz profilaktycznie tuż przed wygaśnięciem 15-minutowego
 * tokena interakcji Discorda, aby na kanale panelu nigdy nie zostawały wiszące linki "#nieznane").
 */

const DEFAULT_AUTO_CLEANUP_MS = 14 * 60 * 1000; // 14 min (limit tokena Discorda = 15 min)

class EphemeralReplyTracker {
  constructor({ logger = null, autoCleanupMs = DEFAULT_AUTO_CLEANUP_MS } = {}) {
    this.logger = logger;
    this.autoCleanupMs = autoCleanupMs;
    this.entries = new Map();
  }

  track(key, interaction) {
    if (!key || !interaction || typeof interaction.deleteReply !== 'function') return;

    // Zastąp ewentualny poprzedni wpis dla tego samego klucza
    this.clearTimerOnly(key);

    const timer = setTimeout(() => {
      this.dismiss(key).catch(() => {});
    }, this.autoCleanupMs);
    if (typeof timer.unref === 'function') timer.unref();

    this.entries.set(key, {
      interaction,
      timer,
      createdAt: Date.now(),
    });
  }

  clearTimerOnly(key) {
    const existing = this.entries.get(key);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    this.entries.delete(key);
  }

  async dismiss(key) {
    const entry = this.entries.get(key);
    if (!entry) return false;

    if (entry.timer) clearTimeout(entry.timer);
    this.entries.delete(key);

    try {
      await entry.interaction.deleteReply();
      return true;
    } catch (err) {
      // 10008 = Unknown Message (użytkownik sam odrzucił), 10015 / 50027 = wygasły token webhooka
      const code = err?.code;
      if (code === 10008 || code === 10015 || code === 50027) {
        return false;
      }
      // Fallback: jeśli klient/API odrzuciło usunięcie, nadpisz treść, żeby nie wisiało "#nieznane"
      try {
        if (typeof entry.interaction.editReply === 'function') {
          await entry.interaction.editReply({
            content: '🔒 Ticket został zamknięty.',
            components: [],
          });
          return true;
        }
      } catch {
        // Ignoruj — token wygasł lub wiadomość została już odrzucona
      }
      this.logger?.warn?.(`Nie udało się usunąć efemerycznej wiadomości panelu (${key}):`, err?.message || err);
      return false;
    }
  }

  clearAll() {
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.entries.clear();
  }
}

module.exports = {
  EphemeralReplyTracker,
  DEFAULT_AUTO_CLEANUP_MS,
};
