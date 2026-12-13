'use strict';

const crypto = require('node:crypto');
const { LIMITS } = require('../../config/defaults');
const { buildRaffleEmbed, buildRaffleComponents } = require('./ui');
const { formatPln, safeAllowedMentions } = require('../security/sanitize');
const { resolveSellerLimitGrosze, isAdmin, isSeller } = require('../security/permissions');

/**
 * Zarządza losowaniem przejęcia ticketa (Zrzut ekranu #8).
 * - Wykorzystuje kryptograficznie bezpieczne crypto.randomInt()
 * - Zapobiega wielokrotnym losowaniom dla jednego ticketa
 * - Egzekwuje rolę sprzedawcy i limit PLN sprzedawcy
 * - Czyści wszystkie timery przy zamknięciu bota lub usunięciu kanału
 */
class RaffleManager {
  constructor({ db, logger, onWinnerSelected }) {
    this.db = db;
    this.logger = logger;
    this.onWinnerSelected = onWinnerSelected;
    // Map<ticketId, RaffleSession>
    this.activeRaffles = new Map();
  }

  hasActiveRaffle(ticketId) {
    return this.activeRaffles.has(ticketId);
  }

  validateSellerEligibility(member, ticket, guildConfig) {
    if (!isSeller(member, guildConfig)) {
      return { ok: false, error: 'Tylko osoby z rolą **Realizator** mogą przejmować tickety.' };
    }

    // Ścisła blokada: nikt (ani Realizator, ani Admin) nie może przejąć własnego ticketa
    if (ticket.creatorId === member.id) {
      return { ok: false, error: 'Nie możesz przejąć własnego ticketa.' };
    }

    const limitGrosze = resolveSellerLimitGrosze(member, guildConfig, this.db);
    if (
      typeof limitGrosze === 'number' &&
      typeof ticket.amountGrosze === 'number' &&
      ticket.amountGrosze > limitGrosze
    ) {
      return {
        ok: false,
        error: `Twój limit sprzedawcy (**${formatPln(limitGrosze)} PLN**) jest zbyt niski dla tej transakcji (**${formatPln(ticket.amountGrosze)} PLN**).`,
      };
    }

    return { ok: true, limitGrosze };
  }

  async startRaffle({ channel, ticket, initiatorMember, guildConfig }) {
    if (ticket.categoryType === 'support') {
      return { ok: false, error: 'Tickety pomocy nie używają losowania — przejmij ticket bezpośrednio.' };
    }

    if (this.activeRaffles.has(ticket.id)) {
      return { ok: false, error: 'Losowanie przejęcia tego ticketa już trwa!' };
    }

    if (ticket.status !== 'OPEN' || ticket.claimedBy) {
      return { ok: false, error: 'Ten ticket jest już przejęty lub zamknięty.' };
    }

    const eligibility = this.validateSellerEligibility(initiatorMember, ticket, guildConfig);
    if (!eligibility.ok) {
      return eligibility;
    }

    const durationSec = Math.min(
      LIMITS.MAX_RAFFLE_SECONDS,
      Math.max(LIMITS.MIN_RAFFLE_SECONDS, Number(guildConfig?.raffleSeconds) || LIMITS.DEFAULT_RAFFLE_SECONDS)
    );

    const participants = new Map();
    participants.set(initiatorMember.id, {
      userId: initiatorMember.id,
      limitGrosze: eligibility.limitGrosze,
    });

    this.db.setTicketStatus(ticket.guildId, ticket.id, 'RAFFLING');
    this.db.logAudit(ticket.guildId, ticket.id, initiatorMember.id, 'RAFFLE_START', {
      durationSec,
    });

    const initialList = Array.from(participants.values());
    let message;
    try {
      message = await channel.send({
        embeds: [buildRaffleEmbed({ secondsLeft: durationSec, participants: initialList, guild: channel.guild })],
        components: buildRaffleComponents(ticket.id, false, channel.guild),
        allowedMentions: safeAllowedMentions(),
      });
    } catch (err) {
      this.db.setTicketStatus(ticket.guildId, ticket.id, 'OPEN');
      throw err;
    }

    const endsAt = Date.now() + durationSec * 1000;
    const session = {
      ticketId: ticket.id,
      guildId: ticket.guildId,
      channel,
      message,
      participants,
      endsAt,
      interval: null,
      timeout: null,
      finalizing: false,
    };

    this.activeRaffles.set(ticket.id, session);

    // Aktualizujemy licznik co 2 sekundy (bezpieczne dla Discord rate limitów)
    session.interval = setInterval(() => {
      this.refreshMessage(session).catch(() => {});
    }, 2000);
    if (typeof session.interval.unref === 'function') session.interval.unref();

    session.timeout = setTimeout(() => {
      this.finalizeRaffle(ticket.id).catch((err) => {
        this.logger.error('Błąd finalizacji losowania:', err);
      });
    }, durationSec * 1000);
    if (typeof session.timeout.unref === 'function') session.timeout.unref();

    return { ok: true };
  }

  async joinRaffle({ ticket, member, guildConfig }) {
    const session = this.activeRaffles.get(ticket.id);
    if (!session || session.finalizing) {
      return { ok: false, error: 'To losowanie już się zakończyło.' };
    }

    if (session.participants.has(member.id)) {
      return { ok: false, error: 'Już bierzesz udział w tym losowaniu!' };
    }

    const eligibility = this.validateSellerEligibility(member, ticket, guildConfig);
    if (!eligibility.ok) {
      return eligibility;
    }

    session.participants.set(member.id, {
      userId: member.id,
      limitGrosze: eligibility.limitGrosze,
    });

    await this.refreshMessage(session).catch(() => {});
    return { ok: true };
  }

  async refreshMessage(session) {
    if (session.finalizing) return;
    const secondsLeft = Math.max(1, Math.ceil((session.endsAt - Date.now()) / 1000));
    const list = Array.from(session.participants.values());
    await session.message.edit({
      embeds: [buildRaffleEmbed({ secondsLeft, participants: list, guild: session.channel.guild })],
      components: buildRaffleComponents(session.ticketId, false, session.channel.guild),
      allowedMentions: safeAllowedMentions(),
    });
  }

  async finalizeRaffle(ticketId) {
    const session = this.activeRaffles.get(ticketId);
    if (!session || session.finalizing) return;

    session.finalizing = true;
    clearInterval(session.interval);
    clearTimeout(session.timeout);
    this.activeRaffles.delete(ticketId);

    const ticket = this.db.getTicketById(session.guildId, ticketId);
    if (!ticket || ticket.status === 'CLOSED' || ticket.claimedBy) {
      await session.message
        .edit({ components: buildRaffleComponents(ticketId, true) })
        .catch(() => {});
      return;
    }

    const list = Array.from(session.participants.values());
    if (list.length === 0) {
      this.db.setTicketStatus(session.guildId, ticketId, 'OPEN');
      await session.message
        .edit({ components: buildRaffleComponents(ticketId, true) })
        .catch(() => {});
      return;
    }

    // Kryptograficznie bezpieczny wybór zwycięzcy (brak przewidywalności PRNG)
    const winnerIndex = crypto.randomInt(0, list.length);
    const winner = list[winnerIndex];

    const claimed = this.db.claimTicket(session.guildId, ticketId, winner.userId);
    if (!claimed) {
      await session.message
        .edit({ components: buildRaffleComponents(ticketId, true) })
        .catch(() => {});
      return;
    }

    this.db.logAudit(session.guildId, ticketId, winner.userId, 'TICKET_CLAIMED', {
      participants: list.map((p) => p.userId),
    });

    await session.message
      .edit({
        embeds: [
          buildRaffleEmbed({
            secondsLeft: 0,
            participants: list,
            finished: true,
            winnerId: winner.userId,
            guild: session.channel.guild,
          }),
        ],
        components: buildRaffleComponents(ticketId, true, session.channel.guild),
        allowedMentions: safeAllowedMentions({ users: [winner.userId] }),
      })
      .catch(() => {});

    if (typeof this.onWinnerSelected === 'function') {
      await this.onWinnerSelected({
        channel: session.channel,
        guildId: session.guildId,
        ticketId,
        winnerId: winner.userId,
      });
    }
  }

  cancelRaffle(ticketId) {
    const session = this.activeRaffles.get(ticketId);
    if (!session) return;
    session.finalizing = true;
    clearInterval(session.interval);
    clearTimeout(session.timeout);
    this.activeRaffles.delete(ticketId);
    session.message
      .edit({ components: buildRaffleComponents(ticketId, true) })
      .catch(() => {});
  }

  shutdown() {
    for (const session of this.activeRaffles.values()) {
      clearInterval(session.interval);
      clearTimeout(session.timeout);
    }
    this.activeRaffles.clear();
  }
}

module.exports = { RaffleManager };
