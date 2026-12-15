'use strict';

const { MessageFlags } = require('discord.js');
const { CATEGORY_MAP } = require('../../config/defaults');
const { commandsMap } = require('../commands');
const { calculateExchange, calculateReverseExchange } = require('../services/calculator');
const { SNOWFLAKE_RE } = require('../config/env');
const {
  buildAddUserModal,
  buildCalculatorModal,
  buildCalculatorResultPayload,
  buildCategoryModal,
  buildCloseReasonModal,
  buildFeesDetailPayload,
  buildLegitCheckModal,
  buildReviewModal,
  buildSupportAddUserModal,
  buildSupportCloseBlacklistModal,
  buildSupportCloseReasonModal,
  buildSupportRemoveUserModal,
  buildTicketPanelPayload,
  formatLegitCheckText,
  isExchangeCompletedReason,
} = require('../services/ui');
const {
  canCloseSupportTicket,
  canCloseTicket,
  isAdmin,
  isModerator,
  isSeller,
  isSupportStaff,
} = require('../security/permissions');
const { parseCurrencyAmount, safeAllowedMentions } = require('../security/sanitize');

function parsePositiveInt(raw) {
  if (!/^\d{1,12}$/.test(String(raw ?? ''))) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function safeEphemeralError(interaction, content) {
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  } catch {
    // Interakcja mogła wygasnąć
  }
}

/**
 * Zwraca zweryfikowany rekord ticketa dla bieżącego kanału i serwera (ochrona przed IDOR).
 */
function resolveVerifiedTicket(interaction, rawTicketId, db) {
  const ticketId = parsePositiveInt(rawTicketId);
  if (!ticketId) return null;

  const ticket = db.getTicketById(interaction.guildId, ticketId);
  if (!ticket) return null;

  if (ticket.guildId !== interaction.guildId || ticket.channelId !== interaction.channelId) {
    return null;
  }

  return ticket;
}

/**
 * Zwraca zweryfikowany rekord ticketa pomocy dla bieżącego kanału i serwera (ochrona przed IDOR).
 */
function resolveVerifiedSupportTicket(interaction, rawTicketId, db) {
  const ticketId = parsePositiveInt(rawTicketId);
  if (!ticketId) return null;

  const ticket = db.getSupportTicketById(interaction.guildId, ticketId);
  if (!ticket) return null;

  if (ticket.guildId !== interaction.guildId || ticket.channelId !== interaction.channelId) {
    return null;
  }

  return ticket;
}

function createInteractionHandler(ctx) {
  const { db, logger, rateLimiter, raffleManager, ticketService, supportTicketService, ephemeralTracker } = ctx;

  async function resetTicketPanelSelect(message, guildId, guild) {
    if (!message || typeof message.edit !== 'function' || !guildId) return;
    try {
      const guildConfig = db.getOrCreateGuildConfig(guildId);
      const payload = buildTicketPanelPayload(guildConfig, guild);
      await message.edit({
        ...payload,
        attachments: [],
        allowedMentions: safeAllowedMentions(),
      });
    } catch {
      // Ignoruj ewentualny brak uprawnień lub usuniętą wiadomość panelu
    }
  }

  return async function handleInteraction(interaction) {
    const globalLimit = rateLimiter.consume(`global:${interaction.user.id}`, 12, 10_000);
    if (!globalLimit.allowed) {
      if (interaction.isRepliable()) {
        await safeEphemeralError(
          interaction,
          `⏳ Zbyt wiele akcji naraz. Spróbuj ponownie za **${Math.ceil(globalLimit.retryAfterMs / 1000)}s**.`
        );
      }
      return;
    }

    // Interakcje wystawiania opinii (przycisk + okienko) działają również w prywatnych wiadomościach (DM)
    if (interaction.isButton() && interaction.customId.startsWith('review:open:')) {
      try {
        await handleReviewOpenButton(interaction);
      } catch (err) {
        logger.error('Błąd otwierania okienka opinii:', err);
        await safeEphemeralError(interaction, '❌ Nie udało się otworzyć okienka opinii. Spróbuj ponownie.');
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('review:submit:')) {
      try {
        await handleReviewModalSubmit(interaction);
      } catch (err) {
        logger.error('Błąd zapisywania opinii z okienka:', err);
        await safeEphemeralError(interaction, '❌ Wystąpił błąd podczas zapisywania opinii. Spróbuj ponownie.');
      }
      return;
    }

    if (!interaction.inGuild() || !interaction.guild) {
      if (interaction.isRepliable()) {
        const msg = interaction.guildId
          ? '❌ Bot nie znajduje się na liście członków tego serwera (został dodany tylko jako aplikacja użytkownika). Zaproś go na serwer jako **bota serwerowego** ze scope `bot applications.commands`, aby mógł tworzyć kanały ticketów.'
          : '❌ Ten bot działa wyłącznie na serwerach Discord.';
        await safeEphemeralError(interaction, msg);
      }
      return;
    }

    try {
      if (interaction.isChatInputCommand()) {
        const command = commandsMap.get(interaction.commandName);
        if (!command) return;
        await command.execute(interaction, ctx);
        return;
      }

      if (interaction.isStringSelectMenu()) {
        await handleSelectMenu(interaction);
        return;
      }

      if (interaction.isButton()) {
        await handleButton(interaction);
        return;
      }

      if (interaction.isModalSubmit()) {
        await handleModalSubmit(interaction);
        return;
      }
    } catch (err) {
      logger.error(`Nieobsłużony błąd w interakcji (${interaction.type} / ${interaction.customId || interaction.commandName}):`, err);
      if (interaction.isRepliable()) {
        await safeEphemeralError(
          interaction,
          '❌ Wystąpił nieoczekiwany błąd podczas przetwarzania żądania. Spróbuj ponownie później.'
        );
      }
    }
  };

  async function handleSelectMenu(interaction) {
    const customId = interaction.customId;

    // A) Lista Prowizji — podgląd prowizji dla wybranej metody
    if (customId === 'exchange:fees_select') {
      const fromId = interaction.values?.[0];
      const payload = buildFeesDetailPayload(fromId, interaction.guild);
      if (!payload) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono prowizji dla tej metody.');
      }
      await interaction.reply({
        ...payload,
        allowedMentions: safeAllowedMentions(),
      });
      return undefined;
    }

    // B) Wybór kategorii na panelu "Stwórz Ticket"
    if (customId === 'ticket:panel_select') {
      const categoryId = interaction.values?.[0];
      if (!CATEGORY_MAP.has(categoryId)) {
        return safeEphemeralError(interaction, '❌ Nieprawidłowa kategoria ticketa.');
      }

      const bl = db.getBlacklistEntry(interaction.guildId, interaction.user.id);
      if (bl) {
        const expiresLine = bl.expiresAt ? `\n**Wygasa:** <t:${Math.floor(bl.expiresAt / 1000)}:R>` : '';
        await safeEphemeralError(
          interaction,
          `🚫 Nie możesz otwierać ticketów (jesteś na czarnej liście).\n**Powód:** ${bl.reason || 'Brak podanego powodu'}${expiresLine}`
        );
        resetTicketPanelSelect(interaction.message, interaction.guildId, interaction.guild).catch(() => {});
        return undefined;
      }

      const createRate = rateLimiter.consume(`open_modal:${interaction.guildId}:${interaction.user.id}`, 5, 60_000);
      if (!createRate.allowed) {
        await safeEphemeralError(
          interaction,
          `⏳ Poczekaj **${Math.ceil(createRate.retryAfterMs / 1000)}s** przed otwarciem kolejnego formularza.`
        );
        resetTicketPanelSelect(interaction.message, interaction.guildId, interaction.guild).catch(() => {});
        return undefined;
      }

      const modal = buildCategoryModal(categoryId, interaction.guild);
      if (!modal) {
        return safeEphemeralError(interaction, '❌ Nie udało się zbudować formularza.');
      }

      await interaction.showModal(modal);
      // Zresetuj pasek wyboru na panelu #stwórz-ticket z powrotem na "Nie wybrano żadnej opcji."
      resetTicketPanelSelect(interaction.message, interaction.guildId, interaction.guild).catch(() => {});
      return undefined;
    }

    // C0) Dedykowane menu "Zarządzaj ticketem..." wewnątrz ticketa pomocy (oddzielny system od wymian)
    if (customId.startsWith('support:manage:')) {
      const rawTicketId = customId.slice('support:manage:'.length);
      const supportTicket = resolveVerifiedSupportTicket(interaction, rawTicketId, db);
      if (!supportTicket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono aktywnego ticketa pomocy dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      const action = interaction.values?.[0];

      if (action === 'notify') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await supportTicketService.handleSupportNotify(interaction, supportTicket, guildConfig);
        await supportTicketService.refreshSupportMainMessage(
          interaction.channel,
          db.getSupportTicketById(supportTicket.guildId, supportTicket.id)
        );
        return interaction.editReply({
          content: result.ok ? '✅ Powiadomiono moderatora!' : `❌ ${result.error}`,
        });
      }

      if (!isSupportStaff(interaction.member, guildConfig)) {
        return safeEphemeralError(
          interaction,
          '❌ Tylko **Moderator**, **Realizator** lub **Administracja** mogą zarządzać ticketem pomocy.'
        );
      }

      if (action === 'claim') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await supportTicketService.handleSupportClaim(interaction, supportTicket, guildConfig);
        return interaction.editReply({
          content: result.ok ? '✅ Przejąłeś ticket pomocy!' : `❌ ${result.error}`,
        });
      }

      if (action === 'unclaim') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await supportTicketService.handleSupportUnclaim(interaction, supportTicket, guildConfig);
        return interaction.editReply({
          content: result.ok ? '✅ Odprzejęto ticket pomocy.' : `❌ ${result.error}`,
        });
      }

      if (action === 'add_user') {
        if (supportTicket.status === 'CLOSED') {
          return safeEphemeralError(interaction, '❌ Ten ticket pomocy jest już zamknięty.');
        }
        await interaction.showModal(buildSupportAddUserModal(supportTicket.id));
        return undefined;
      }

      if (action === 'remove_user') {
        if (supportTicket.status === 'CLOSED') {
          return safeEphemeralError(interaction, '❌ Ten ticket pomocy jest już zamknięty.');
        }
        await interaction.showModal(buildSupportRemoveUserModal(supportTicket.id));
        return undefined;
      }

      if (action === 'escalate') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await supportTicketService.handleSupportEscalate(interaction, supportTicket, guildConfig);
        return interaction.editReply({
          content: result.ok
            ? '✅ Ticket pomocy został przekazany do Administracji.'
            : `❌ ${result.error}`,
        });
      }

      if (action === 'close') {
        if (supportTicket.status === 'CLOSED') {
          return safeEphemeralError(interaction, '❌ Ten ticket pomocy jest już zamknięty.');
        }
        if (!canCloseSupportTicket(interaction.member, supportTicket, guildConfig)) {
          return safeEphemeralError(
            interaction,
            '❌ Tylko przejmujący **Moderator / Obsługa** lub **Administracja** może zamknąć ten ticket pomocy.'
          );
        }
        await interaction.showModal(buildSupportCloseReasonModal(supportTicket.id));
        return undefined;
      }

      if (action === 'close_blacklist') {
        if (supportTicket.status === 'CLOSED') {
          return safeEphemeralError(interaction, '❌ Ten ticket pomocy jest już zamknięty.');
        }
        if (!isAdmin(interaction.member, guildConfig) && !isModerator(interaction.member, guildConfig)) {
          return safeEphemeralError(
            interaction,
            '❌ Tylko **Moderator** lub **Administrator** może zamknąć ticket z dodaniem na czarną listę.'
          );
        }
        if (!canCloseSupportTicket(interaction.member, supportTicket, guildConfig)) {
          return safeEphemeralError(
            interaction,
            '❌ Tylko przejmujący **Moderator** lub **Administrator** może zamknąć ten ticket pomocy.'
          );
        }
        await interaction.showModal(buildSupportCloseBlacklistModal(supportTicket.id));
        return undefined;
      }

      return safeEphemeralError(interaction, '❌ Nieznana akcja.');
    }

    // C) Menu "Zarządzaj wymianą" wewnątrz ticketa
    if (customId.startsWith('ticket:manage:')) {
      const rawTicketId = customId.slice('ticket:manage:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono aktywnego ticketa dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      const action = interaction.values?.[0];

      // Opcja "Powiadom Wymieniającego" jest dostępna dla autora ticketa (lub Admina)
      if (action === 'notify') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await ticketService.handleNotifySeller(interaction, ticket, guildConfig);
        await ticketService.refreshTicketMainMessage(interaction.channel, db.getTicketById(ticket.guildId, ticket.id));
        return interaction.editReply({
          content: result.ok ? '✅ Powiadomiono wymieniającego!' : `❌ ${result.error}`,
        });
      }

      // Ścisła blokada: wszystkie pozostałe akcje zarządzania wyłącznie dla roli Realizator (lub Admina)
      if (!isSeller(interaction.member, guildConfig)) {
        return safeEphemeralError(
          interaction,
          '❌ Tylko osoby z rolą **Realizator** (lub Administracja) mogą zarządzać ticketem.'
        );
      }

      if (action === 'claim') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (ticket.categoryType === 'support') {
          const result = await ticketService.handleDirectClaim(interaction, ticket, guildConfig);
          return interaction.editReply({
            content: result.ok ? '✅ Przejąłeś ticket pomocy!' : `❌ ${result.error}`,
          });
        }
        const result = await raffleManager.startRaffle({
          channel: interaction.channel,
          ticket,
          initiatorMember: interaction.member,
          guildConfig,
        });
        await ticketService.refreshTicketMainMessage(interaction.channel, db.getTicketById(ticket.guildId, ticket.id));
        return interaction.editReply({
          content: result.ok
            ? '🎲 Rozpoczęto losowanie przejęcia ticketa! Jesteś zapisany na liście.'
            : `❌ ${result.error}`,
        });
      }

      if (action === 'unclaim') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await ticketService.handleUnclaim(interaction, ticket, guildConfig);
        return interaction.editReply({
          content: result.ok ? '✅ Odprzejęto ticketa.' : `❌ ${result.error}`,
        });
      }

      if (action === 'complete') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await ticketService.handleCompleteTransaction(interaction, ticket, guildConfig);
        return interaction.editReply({
          content: result.ok ? '✅ Transakcja została oznaczona jako zakończona.' : `❌ ${result.error}`,
        });
      }

      if (action === 'add_user') {
        if (ticket.status === 'CLOSED') {
          return safeEphemeralError(interaction, '❌ Ten ticket jest już zamknięty.');
        }
        await interaction.showModal(buildAddUserModal(ticket.id));
        return undefined;
      }

      if (action === 'edit') {
        return safeEphemeralError(
          interaction,
          '❌ Zmiana ustawień ticketa po jego utworzeniu jest wyłączona.'
        );
      }

      if (action === 'close') {
        if (ticket.status === 'CLOSED') {
          return safeEphemeralError(interaction, '❌ Ten ticket jest już zamknięty.');
        }
        if (!canCloseTicket(interaction.member, ticket, guildConfig)) {
          return safeEphemeralError(
            interaction,
            '❌ Tylko przejmujący **Realizator** (lub Administracja) może zamknąć ten ticket.'
          );
        }
        await interaction.showModal(buildCloseReasonModal(ticket.id));
        return undefined;
      }

      return safeEphemeralError(interaction, '❌ Nieznana akcja.');
    }

    // D) Menu "Wybierz opcję..." na karcie Legit Check (po oznaczeniu wymiany jako zrealizowanej)
    if (customId.startsWith('ticket:vouch_menu:')) {
      const rawTicketId = customId.slice('ticket:vouch_menu:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      const action = interaction.values?.[0];

      if (action === 'auto_vouch') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await ticketService.handleAutoVouch(interaction, ticket, guildConfig);
        return interaction.editReply({
          content: result.ok
            ? `✅ Twój Legit Check został automatycznie wystawiony na <#${result.channelId}>, a ticket zamyka się automatycznie!\n🔗 [Zobacz swoją opinię](${result.jumpUrl})`
            : `❌ ${result.error}`,
        });
      }

      if (action === 'copy_vouch') {
        const realizatorId = ticket.claimedBy || ticket.completedBy;
        const text = formatLegitCheckText(ticket, realizatorId);
        return interaction.reply({
          content: `\`\`\`\n${text}\n\`\`\``,
          flags: MessageFlags.Ephemeral,
          allowedMentions: safeAllowedMentions(),
        });
      }

      if (action === 'close') {
        if (ticket.status === 'CLOSED') {
          return safeEphemeralError(interaction, '❌ Ten ticket jest już zamknięty.');
        }
        if (!canCloseTicket(interaction.member, ticket, guildConfig)) {
          return safeEphemeralError(
            interaction,
            '❌ Tylko przejmujący **Realizator** (lub Administracja) może ręcznie zamknąć ten ticket. Klient zamyka ticket automatycznie po wystawieniu Legit Checka.'
          );
        }
        await interaction.showModal(buildCloseReasonModal(ticket.id));
        return undefined;
      }

      return safeEphemeralError(interaction, '❌ Nieznana opcja.');
    }

    return undefined;
  }

  async function handleButton(interaction) {
    const customId = interaction.customId;

    // A) Przyciski kalkulatora na panelu #oblicz-prowizje
    if (customId === 'exchange:calc_forward') {
      await interaction.showModal(buildCalculatorModal('forward', interaction.guild));
      return undefined;
    }

    if (customId === 'exchange:calc_reverse') {
      await interaction.showModal(buildCalculatorModal('reverse', interaction.guild));
      return undefined;
    }

    // A2) Przycisk "Wystaw Legit Check" na przypiętym panelu #legit-check (prawdziwy Ephemeral "Dismiss message")
    if (customId === 'legit:open_modal') {
      await interaction.showModal(buildLegitCheckModal());
      return undefined;
    }

    // B) Przycisk "Oznacz jako zrealizowane" na panelu ticketa
    if (customId.startsWith('ticket:complete_btn:')) {
      const rawTicketId = customId.slice('ticket:complete_btn:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono aktywnego ticketa.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      if (!isSeller(interaction.member, guildConfig)) {
        return safeEphemeralError(
          interaction,
          '❌ Tylko osoby z rolą **Realizator** (lub Administracja) mogą oznaczyć wymianę jako zrealizowaną.'
        );
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await ticketService.handleCompleteTransaction(interaction, ticket, guildConfig);
      return interaction.editReply({
        content: result.ok
          ? '✅ Wymiana została oznaczona jako zrealizowana i wysłano panel Legit Check.'
          : `❌ ${result.error}`,
      });
    }

    // B2) Przycisk "Wystaw automatycznie" (wysyła +rep webhookiem jako klient na #legit-check)
    if (customId.startsWith('ticket:auto_vouch:')) {
      const rawTicketId = customId.slice('ticket:auto_vouch:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await ticketService.handleAutoVouch(interaction, ticket, guildConfig);
      return interaction.editReply({
        content: result.ok
          ? `✅ Twój Legit Check został automatycznie wystawiony na <#${result.channelId}>!\n🔗 [Zobacz swoją opinię](${result.jumpUrl})`
          : `❌ ${result.error}`,
      });
    }

    // B3) Przycisk "Kopiuj wzór" (zwraca gotową treść +rep do ręcznego skopiowania)
    if (customId.startsWith('ticket:copy_vouch:')) {
      const rawTicketId = customId.slice('ticket:copy_vouch:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa.');
      }
      const realizatorId = ticket.claimedBy || ticket.completedBy;
      const text = formatLegitCheckText(ticket, realizatorId);
      return interaction.reply({
        content: `\`\`\`\n${text}\n\`\`\``,
        flags: MessageFlags.Ephemeral,
        allowedMentions: safeAllowedMentions(),
      });
    }

    // C) Przycisk "Powiadom Wymieniającego 🔔"
    if (customId.startsWith('ticket:notify_seller:')) {
      const rawTicketId = customId.slice('ticket:notify_seller:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono aktywnego ticketa.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await ticketService.handleNotifySeller(interaction, ticket, guildConfig);
      return interaction.editReply({
        content: result.ok ? '✅ Powiadomiono wymieniającego!' : `❌ ${result.error}`,
      });
    }

    // C) Przycisk "🎲 Dołącz" w losowaniu przejęcia
    if (customId.startsWith('ticket:raffle_join:')) {
      const rawTicketId = customId.slice('ticket:raffle_join:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono aktywnego ticketa.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await raffleManager.joinRaffle({
        ticket,
        member: interaction.member,
        guildConfig,
      });
      return interaction.editReply({
        content: result.ok ? '🎲 Dołączyłeś do losowania przejęcia ticketa!' : `❌ ${result.error}`,
      });
    }

    // D) Szybki przycisk "🔒 Zamknij ticketa" pod zakończoną transakcją
    if (customId.startsWith('ticket:quick_close:')) {
      const rawTicketId = customId.slice('ticket:quick_close:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket || ticket.status === 'CLOSED') {
        return safeEphemeralError(interaction, '❌ Ten ticket został już zamknięty.');
      }
      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      if (!canCloseTicket(interaction.member, ticket, guildConfig)) {
        return safeEphemeralError(interaction, '❌ Nie masz uprawnień do zamknięcia tego ticketa.');
      }
      await interaction.showModal(buildCloseReasonModal(ticket.id));
      return undefined;
    }

    return undefined;
  }

  async function handleModalSubmit(interaction) {
    const customId = interaction.customId;

    // A) Wynik kalkulatora (forward / reverse)
    if (customId.startsWith('exchange:calc_modal:')) {
      const mode = customId.slice('exchange:calc_modal:'.length);
      const isReverse = mode === 'reverse';

      const rawAmount = interaction.fields.getTextInputValue('amount');
      const fromMethod = interaction.fields.getStringSelectValues('from_method')?.[0];
      const toMethod = interaction.fields.getStringSelectValues('to_method')?.[0];
      const currencyCode = interaction.fields.getStringSelectValues('currency')?.[0] || 'PLN';

      const parsed = parseCurrencyAmount(rawAmount);
      if (!parsed.ok) {
        return safeEphemeralError(interaction, `❌ ${parsed.error}`);
      }

      const calc = isReverse
        ? calculateReverseExchange(parsed.cents, fromMethod, toMethod, currencyCode)
        : calculateExchange(parsed.cents, fromMethod, toMethod, currencyCode);

      if (!calc.ok) {
        return safeEphemeralError(interaction, `❌ ${calc.error}`);
      }

      const payload = buildCalculatorResultPayload(calc, {
        reverse: isReverse,
        guild: interaction.guild,
      });
      await interaction.reply({
        ...payload,
        allowedMentions: safeAllowedMentions(),
      });
      return undefined;
    }

    // B0) Utworzenie ticketa pomocy z oddzielnego systemu ("Chciałbym otrzymać pomoc.")
    if (customId === 'support:modal_create') {
      const createRate = rateLimiter.consume(`create_support:${interaction.guildId}:${interaction.user.id}`, 3, 120_000);
      if (!createRate.allowed) {
        return safeEphemeralError(
          interaction,
          `⏳ Otwierasz tickety pomocy zbyt szybko. Spróbuj ponownie za **${Math.ceil(createRate.retryAfterMs / 1000)}s**.`
        );
      }

      const fromPanelMessage = typeof interaction.isFromMessage === 'function' && interaction.isFromMessage();
      if (fromPanelMessage) {
        await interaction.deferUpdate();
      } else {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }
      const result = await supportTicketService.createSupportTicketFromModal(interaction);
      if (!result.ok) {
        if (fromPanelMessage) {
          await resetTicketPanelSelect(interaction.message, interaction.guildId, interaction.guild);
          return interaction.followUp({
            content: `❌ ${result.error}`,
            flags: MessageFlags.Ephemeral,
          });
        }
        return interaction.editReply({ content: `❌ ${result.error}` });
      }

      if (fromPanelMessage) {
        await resetTicketPanelSelect(interaction.message, interaction.guildId, interaction.guild);
      } else {
        await interaction.deleteReply().catch(() => {});
      }
      return undefined;
    }

    // B0b) Dodanie osoby do ticketa pomocy
    if (customId.startsWith('support:modal_add_user:')) {
      const rawTicketId = customId.slice('support:modal_add_user:'.length);
      const supportTicket = resolveVerifiedSupportTicket(interaction, rawTicketId, db);
      if (!supportTicket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa pomocy dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      if (!isSupportStaff(interaction.member, guildConfig)) {
        return safeEphemeralError(
          interaction,
          '❌ Tylko **Moderator**, **Realizator** lub **Administracja** mogą dodawać osoby do ticketa pomocy.'
        );
      }

      const selectedUsers = interaction.fields.getSelectedUsers('target_user');
      const targetUser = selectedUsers?.first();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await supportTicketService.handleSupportAddUser(interaction, supportTicket, guildConfig, targetUser);
      return interaction.editReply({
        content: result.ok ? `✅ Dodano <@${targetUser.id}> do ticketa pomocy.` : `❌ ${result.error}`,
      });
    }

    // B0b2) Usunięcie osoby z ticketa pomocy
    if (customId.startsWith('support:modal_remove_user:')) {
      const rawTicketId = customId.slice('support:modal_remove_user:'.length);
      const supportTicket = resolveVerifiedSupportTicket(interaction, rawTicketId, db);
      if (!supportTicket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa pomocy dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      if (!isSupportStaff(interaction.member, guildConfig)) {
        return safeEphemeralError(
          interaction,
          '❌ Tylko **Moderator**, **Realizator** lub **Administracja** mogą usuwać osoby z ticketa pomocy.'
        );
      }

      const selectedUsers = interaction.fields.getSelectedUsers('target_user');
      const targetUser = selectedUsers?.first();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await supportTicketService.handleSupportRemoveUser(interaction, supportTicket, guildConfig, targetUser);
      return interaction.editReply({
        content: result.ok ? `✅ Usunięto <@${targetUser.id}> z ticketa pomocy.` : `❌ ${result.error}`,
      });
    }

    // B0c) Zamknięcie ticketa pomocy z podaniem powodu
    if (customId.startsWith('support:modal_close:')) {
      const rawTicketId = customId.slice('support:modal_close:'.length);
      const supportTicket = resolveVerifiedSupportTicket(interaction, rawTicketId, db);
      if (!supportTicket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa pomocy dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      const reason = interaction.fields.getTextInputValue('reason') || '';
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await supportTicketService.handleSupportClose(interaction, supportTicket, guildConfig, reason);
      return interaction.editReply({
        content: result.ok ? '✅ Ticket pomocy został zamknięty. Kanał zniknie za kilka sekund.' : `❌ ${result.error}`,
      });
    }

    // B0d) Zamknięcie troll-ticketa pomocy + dodanie autora na czarną listę
    if (customId.startsWith('support:modal_close_blacklist:')) {
      const rawTicketId = customId.slice('support:modal_close_blacklist:'.length);
      const supportTicket = resolveVerifiedSupportTicket(interaction, rawTicketId, db);
      if (!supportTicket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa pomocy dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      const reason = interaction.fields.getTextInputValue('reason') || '';
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await supportTicketService.handleSupportCloseAndBlacklist(
        interaction,
        supportTicket,
        guildConfig,
        reason
      );
      return interaction.editReply({
        content: result.ok
          ? `🚫 Autor <@${supportTicket.creatorId}> został dodany na czarną listę na **10 minut**${result.expiresAt ? ` (wygasa <t:${Math.floor(result.expiresAt / 1000)}:R>)` : ''}, a ticket pomocy został zamknięty.`
          : `❌ ${result.error}`,
      });
    }

    // B) Utworzenie ticketa z formularza
    if (customId.startsWith('ticket:modal_create:')) {
      const categoryId = customId.slice('ticket:modal_create:'.length);
      if (!CATEGORY_MAP.has(categoryId)) {
        return safeEphemeralError(interaction, '❌ Nieprawidłowa kategoria ticketa.');
      }

      const createRate = rateLimiter.consume(`create_ticket:${interaction.guildId}:${interaction.user.id}`, 3, 120_000);
      if (!createRate.allowed) {
        return safeEphemeralError(
          interaction,
          `⏳ Otwierasz tickety zbyt szybko. Spróbuj ponownie za **${Math.ceil(createRate.retryAfterMs / 1000)}s**.`
        );
      }

      const fromPanelMessage = typeof interaction.isFromMessage === 'function' && interaction.isFromMessage();
      if (fromPanelMessage) {
        await interaction.deferUpdate();
      } else {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }
      const result = await ticketService.createTicketFromModal(interaction, categoryId);
      if (!result.ok) {
        if (fromPanelMessage) {
          await resetTicketPanelSelect(interaction.message, interaction.guildId, interaction.guild);
          return interaction.followUp({
            content: `❌ ${result.error}`,
            flags: MessageFlags.Ephemeral,
          });
        }
        return interaction.editReply({ content: `❌ ${result.error}` });
      }

      if (fromPanelMessage) {
        await resetTicketPanelSelect(interaction.message, interaction.guildId, interaction.guild);
      } else {
        await interaction.deleteReply().catch(() => {});
      }
      return undefined;
    }

    // C) Zablokowany stary modal edycji ustawień ticketa
    if (customId.startsWith('ticket:modal_edit:')) {
      return safeEphemeralError(
        interaction,
        '❌ Zmiana ustawień ticketa po jego utworzeniu jest wyłączona.'
      );
    }

    // C2) Dodanie osoby do ticketa (User Picker modal)
    if (customId.startsWith('ticket:modal_add_user:')) {
      const rawTicketId = customId.slice('ticket:modal_add_user:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      if (!isSeller(interaction.member, guildConfig)) {
        return safeEphemeralError(
          interaction,
          '❌ Tylko osoby z rolą **Realizator** (lub Administracja) mogą dodawać osoby do ticketa.'
        );
      }

      const selectedUsers = interaction.fields.getSelectedUsers('target_user');
      const targetUser = selectedUsers?.first();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await ticketService.handleAddUserToTicket(interaction, ticket, guildConfig, targetUser);
      return interaction.editReply({
        content: result.ok ? `✅ Dodano <@${targetUser.id}> do ticketa.` : `❌ ${result.error}`,
      });
    }

    // C3) Wysłanie Legit Checka przez modal z #legit-check (zawsze prawdziwy lokalny Ephemeral "Dismiss message")
    if (customId === 'legit:submit_modal') {
      const rawText = interaction.fields.getTextInputValue('vouch_text') || '';
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await ticketService.handleLegitCheckModalSubmit(interaction, rawText);
      return interaction.editReply({
        content: result.ok
          ? `✅ Twój Legit Check został wystawiony na <#${result.channelId}>, a ticket zamyka się automatycznie!\n🔗 [Zobacz swoją opinię](${result.jumpUrl})`
          : `❌ ${result.error}`,
      });
    }

    // D) Zamknięcie ticketa z podaniem powodu
    if (customId.startsWith('ticket:modal_close:')) {
      const rawTicketId = customId.slice('ticket:modal_close:'.length);
      const ticket = resolveVerifiedTicket(interaction, rawTicketId, db);
      if (!ticket) {
        return safeEphemeralError(interaction, '❌ Nie znaleziono ticketa dla tego kanału.');
      }

      const guildConfig = db.getOrCreateGuildConfig(interaction.guildId);
      const reason = interaction.fields.getTextInputValue('reason') || '';
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await ticketService.handleCloseTicket(interaction, ticket, guildConfig, reason);
      return interaction.editReply({
        content: result.ok ? '✅ Ticket został zamknięty. Kanał zniknie za kilka sekund.' : `❌ ${result.error}`,
      });
    }

    return undefined;
  }

  function parseReviewCustomId(customId, prefix) {
    const rest = customId.slice(prefix.length);
    const parts = rest.split(':');
    if (parts.length !== 2) return null;
    const [guildId, rawTicketId] = parts;
    if (!SNOWFLAKE_RE.test(guildId)) return null;
    const ticketId = parsePositiveInt(rawTicketId);
    if (!ticketId) return null;
    return { guildId, ticketId };
  }

  async function handleReviewOpenButton(interaction) {
    const parsed = parseReviewCustomId(interaction.customId, 'review:open:');
    if (!parsed) {
      return safeEphemeralError(interaction, '❌ Nieprawidłowy identyfikator opinii.');
    }

    const ticket = db.getTicketById(parsed.guildId, parsed.ticketId);
    if (!ticket) {
      return safeEphemeralError(interaction, '❌ Nie znaleziono tego ticketa.');
    }
    if (ticket.creatorId !== interaction.user.id) {
      return safeEphemeralError(interaction, '❌ Tylko autor tego ticketa może wystawić opinię.');
    }
    if (ticket.status !== 'CLOSED' || !isExchangeCompletedReason(ticket.closeReason)) {
      return safeEphemeralError(
        interaction,
        '❌ Opinia jest dostępna tylko dla ticketów zamkniętych z powodem **Wymiana Zrealizowana**.'
      );
    }
    if (db.getReviewByTicket(parsed.guildId, parsed.ticketId)) {
      return safeEphemeralError(interaction, '✅ Opinia dla tego ticketa została już wystawiona. Dziękujemy!');
    }

    await interaction.showModal(buildReviewModal(parsed.guildId, parsed.ticketId));
    return undefined;
  }

  async function handleReviewModalSubmit(interaction) {
    const parsed = parseReviewCustomId(interaction.customId, 'review:submit:');
    if (!parsed) {
      return safeEphemeralError(interaction, '❌ Nieprawidłowy identyfikator opinii.');
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await ticketService.handleReviewModalSubmit(interaction, parsed.guildId, parsed.ticketId);
    if (!result.ok) {
      return interaction.editReply({ content: `❌ ${result.error}` });
    }

    if (result.published && result.jumpUrl) {
      return interaction.editReply({
        content: `✅ Dziękujemy! Twoja opinia została opublikowana na <#${result.channelId}>.\n🔗 [Zobacz swoją opinię](${result.jumpUrl})`,
      });
    }

    return interaction.editReply({
      content: '✅ Dziękujemy! Twoja opinia została zapisana *(kanał `#opinie` nie został jeszcze skonfigurowany na serwerze)*.',
    });
  }
}

module.exports = { createInteractionHandler };
