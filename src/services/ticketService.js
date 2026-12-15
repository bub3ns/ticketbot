'use strict';

const {
  AttachmentBuilder,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');
const {
  CATEGORY_MAP,
  COLORS,
  CURRENCY_MAP,
  FIXED_ROLES,
  LIMITS,
  METHOD_MAP,
} = require('../../config/defaults');
const {
  buildSafeChannelName,
  formatPln,
  parseCurrencyAmount,
  safeAllowedMentions,
  sanitizeUserText,
  sanitizeWebhookUsername,
} = require('../security/sanitize');
const {
  canActAsClaimer,
  canCloseTicket,
  canEditTicket,
  getEligibleLimitRoles,
  getGuildLimitRoles,
  isAdmin,
  isSeller,
  resolveSellerLimitGrosze,
} = require('../security/permissions');
const { calculateExchange } = require('./calculator');
const { createEmojiResolver } = require('./emojiResolver');
const {
  buildLegitCheckInfoPayload,
  buildPublishedReviewPayload,
  buildReviewPromptDmPayload,
  buildTicketClaimedPayload,
  buildTicketCompletedVouchPayload,
  buildTicketSummaryComponents,
  buildWelcomeCardPayload,
  formatLegitCheckText,
  isAutoVouchAllowed,
  isExchangeCompletedReason,
  isTicketEligibleForReview,
  matchesLegitCheckPattern,
} = require('./ui');
const { generateTranscriptAttachment } = require('./transcript');
const { matchesGeneralLegitCheckFormat } = require('./legitCounter');
const {
  buildTicketSafetyAlertPayload,
  evaluateTicketSafety,
} = require('./safetyChecks');
const {
  findExistingChannelBySlug,
  findPriceTierCategoryByAmount,
} = require('./serverSetup');

class TicketService {
  constructor({
    client,
    db,
    logger,
    locks,
    raffleManager,
    legitCounter = null,
    reviewsCounter = null,
    ephemeralTracker = null,
    workerPool = null,
  }) {
    this.client = client;
    this.db = db;
    this.logger = logger;
    this.locks = locks;
    this.raffleManager = raffleManager;
    this.legitCounter = legitCounter;
    this.reviewsCounter = reviewsCounter;
    this.ephemeralTracker = ephemeralTracker;
    this.workerPool = workerPool;
    this.stickyRefreshPending = new Map();
  }

  /**
   * Dobiera kategorię Discord dla nowo otwieranego ticketa:
   * - Wymiana: 7 progów cenowych w PLN (0-20, 20-50, 50-100, 100-200, 200-500, 500-1000, 1000+)
   *   z automatycznym wykrywaniem istniejących kategorii po nazwie (np. "(0-20) PLN", "(20-50) PLN", "(1000+) PLN"),
   *   gdy ID kategorii nie zostały jeszcze ręcznie zapisane w konfiguracji bazy danych.
   * - Pomoc: kategoria otherCategoryId lub automatycznie wykryta kategoria "Pomoc".
   */
  resolveTargetCategoryId(guild, guildConfig, categoryType, amountPlnGrosze) {
    const isValidCategory = (id) => {
      if (!id || !guild?.channels?.cache) return false;
      const ch = guild.channels.cache.get(id);
      return Boolean(ch && ch.type === ChannelType.GuildCategory);
    };

    if (categoryType === 'exchange') {
      const amountPln = typeof amountPlnGrosze === 'number' ? amountPlnGrosze / 100 : 0;

      // 1. Najpierw sprawdź jawnie zapisane ID kategorii dla dokładnego progu (0-20 .. 1000+)
      let exactConfiguredId = null;
      if (amountPln <= 20) {
        exactConfiguredId = guildConfig.buyTier1CategoryId;
      } else if (amountPln <= 50) {
        exactConfiguredId = guildConfig.buyTier2CategoryId;
      } else if (amountPln <= 100) {
        exactConfiguredId = guildConfig.buyTier3CategoryId;
      } else if (amountPln <= 200) {
        exactConfiguredId = guildConfig.buyTier4CategoryId;
      } else if (amountPln <= 500) {
        exactConfiguredId = guildConfig.buyTier5CategoryId;
      } else if (amountPln <= 1000) {
        exactConfiguredId = guildConfig.buyTier6CategoryId;
      } else {
        exactConfiguredId = guildConfig.buyTier7CategoryId;
      }

      if (isValidCategory(exactConfiguredId)) {
        return exactConfiguredId;
      }

      // 2. Automatyczne dopasowanie istniejących kategorii na serwerze po zakresie cenowym w nazwie
      //    (np. "(0-20) PLN", "(20-50) PLN", "(50-100) PLN", "(100-200) PLN", "(200-500) PLN", "(500-1000) PLN", "(1000+) PLN")
      const autoMatched = findPriceTierCategoryByAmount(guild, amountPln);
      if (autoMatched) {
        return autoMatched.id;
      }

      // 3. Fallback dla starszych konfiguracji 5-progowych (buyTier5CategoryId = 200+) oraz defaultCategoryId
      if (amountPln > 200 && isValidCategory(guildConfig.buyTier5CategoryId)) {
        return guildConfig.buyTier5CategoryId;
      }
      if (isValidCategory(guildConfig.defaultCategoryId)) {
        return guildConfig.defaultCategoryId;
      }
      return null;
    }

    if (isValidCategory(guildConfig.otherCategoryId)) {
      return guildConfig.otherCategoryId;
    }

    const autoSupport = findExistingChannelBySlug(guild, ChannelType.GuildCategory, 'pomoc');
    if (autoSupport) {
      return autoSupport.id;
    }

    if (isValidCategory(guildConfig.defaultCategoryId)) {
      return guildConfig.defaultCategoryId;
    }
    return null;
  }

  /**
   * Wyznacza role wymieniających uprawnione do widzenia i pingu na kanale:
   * - Dla wymian z kwotą (przeliczoną na grosze PLN):
   *   dostęp mają WYŁĄCZNIE role limitowe z limitem >= kwoty!
   *   Np. dla 21 PLN -> limit 20 NIE WIDZI kanału, widzą: limit 50, limit 100, limit 200, NO LIMIT.
   *   Dla 20 PLN -> limit 20 WIDZI kanał.
   * - Rola ogólna Sprzedawca nie dostaje dostępu na kanałach z kwotą, gdy istnieją role limitowe,
   *   aby uniemożliwić obejście limitu przez sprzedawcę z niższą rolą.
   */
  /**
   * Buduje nazwę kanału zgodnie z formatem:
   * - Wymiana: <ZMetoda>-<NaMetoda>-<kwota>-<id> (np. blik-paypal-100pln-1, kod-blik-ltc-50eur-7)
   * - Pomoc: pomoc-<id> (np. pomoc-8)
   */
  formatTicketChannelName({ categoryType, fromMethod, toMethod, amountOriginalCents, currencyCode, ticketNumber }) {
    if (categoryType === 'exchange' && fromMethod && toMethod && typeof amountOriginalCents === 'number') {
      const fromLabel = METHOD_MAP.get(fromMethod)?.label || fromMethod;
      const toLabel = METHOD_MAP.get(toMethod)?.label || toMethod;
      const wholeOrDecimal =
        amountOriginalCents % 100 === 0
          ? String(amountOriginalCents / 100)
          : formatPln(amountOriginalCents).replace('.', '-');
      const cur = (currencyCode || 'PLN').toLowerCase();
      return buildSafeChannelName([fromLabel, toLabel, `${wholeOrDecimal}${cur}`, String(ticketNumber)]);
    }
    const category = CATEGORY_MAP.get(categoryType);
    return buildSafeChannelName([category?.channelPrefix || 'ticket', String(ticketNumber)]);
  }

  resolveAccessRoleIds(guild, guildConfig, amountPlnGrosze) {
    const isPriced = typeof amountPlnGrosze === 'number' && amountPlnGrosze > 0;
    const { all, eligible, ineligible } = getEligibleLimitRoles(guild, amountPlnGrosze, guildConfig);

    if (isPriced && all.length > 0) {
      return {
        useLimitRoles: true,
        allowedRoleIds: eligible.map((item) => item.role.id),
        deniedRoleIds: ineligible.map((item) => item.role.id),
      };
    }

    const fallback = [];
    if (guildConfig.sellerRoleId && guild.roles.cache.has(guildConfig.sellerRoleId)) {
      fallback.push(guildConfig.sellerRoleId);
    }
    if (fallback.length === 0 && all.length > 0) {
      for (const item of all) fallback.push(item.role.id);
    }

    return {
      useLimitRoles: false,
      allowedRoleIds: fallback,
      deniedRoleIds: [],
    };
  }

  buildChannelOverwrites(guild, creatorId, guildConfig, amountPlnGrosze) {
    const overwrites = [
      {
        id: guild.roles.everyone.id,
        deny: [PermissionFlagsBits.ViewChannel],
      },
      {
        id: creatorId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
        ],
      },
    ];

    if (this.client.user?.id) {
      overwrites.push({
        id: this.client.user.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ManageChannels,
          PermissionFlagsBits.ManageMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
        ],
      });
    }

    const { allowedRoleIds } = this.resolveAccessRoleIds(guild, guildConfig, amountPlnGrosze);
    const addedIds = new Set(overwrites.map((o) => o.id));

    for (const roleId of allowedRoleIds) {
      if (addedIds.has(roleId)) continue;
      addedIds.add(roleId);
      overwrites.push({
        id: roleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
        ],
      });
    }

    if (
      guildConfig.adminRoleId &&
      !addedIds.has(guildConfig.adminRoleId) &&
      guild.roles.cache.has(guildConfig.adminRoleId)
    ) {
      overwrites.push({
        id: guildConfig.adminRoleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ManageMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
        ],
      });
    }

    return overwrites;
  }

  buildMentionHeader(guild, guildConfig, ticket) {
    const { allowedRoleIds } = this.resolveAccessRoleIds(guild, guildConfig, ticket.amountGrosze);
    const parts = allowedRoleIds.map((id) => `<@&${id}>`);
    parts.push(`<@${ticket.creatorId}>`);
    return {
      mentionLine: parts.join(' '),
      allowedRoleIds,
    };
  }

  async syncChannelRolePermissions(channel, guildConfig, amountPlnGrosze, { muteSellers = false } = {}) {
    const guild = channel.guild;
    const { useLimitRoles, allowedRoleIds, deniedRoleIds } = this.resolveAccessRoleIds(
      guild,
      guildConfig,
      amountPlnGrosze
    );

    for (const roleId of deniedRoleIds) {
      await channel.permissionOverwrites.delete(roleId).catch(() => { });
    }

    if (
      useLimitRoles &&
      guildConfig.sellerRoleId &&
      !allowedRoleIds.includes(guildConfig.sellerRoleId) &&
      guildConfig.sellerRoleId !== guildConfig.adminRoleId
    ) {
      await channel.permissionOverwrites.delete(guildConfig.sellerRoleId).catch(() => { });
    }

    for (const roleId of allowedRoleIds) {
      await channel.permissionOverwrites
        .edit(roleId, {
          ViewChannel: true,
          SendMessages: !muteSellers,
          ReadMessageHistory: true,
          AttachFiles: !muteSellers,
          EmbedLinks: !muteSellers,
        })
        .catch(() => { });
    }
  }

  /**
   * Po wygraniu losowania odcina widoczność kanału wszystkim pozostałym realizatorom
   * (wszystkim rolom limitowym + roli Realizator).
   * Dostęp zachowują wyłącznie: zwycięzca losowania (member overwrite), klient (member overwrite),
   * bot oraz Administracja (Administrator / adminRoleId).
   */
  async hideChannelFromOtherSellers(channel, guildConfig) {
    const guild = channel.guild;
    const rolesToHide = new Set();

    for (const item of getGuildLimitRoles(guild, guildConfig)) {
      rolesToHide.add(item.role.id);
    }
    if (guildConfig.sellerRoleId && guild.roles.cache.has(guildConfig.sellerRoleId)) {
      rolesToHide.add(guildConfig.sellerRoleId);
    }

    // Nigdy nie ukrywaj kanału przed rolą admina ani @everyone (który już ma deny)
    if (guildConfig.adminRoleId) {
      rolesToHide.delete(guildConfig.adminRoleId);
    }
    rolesToHide.delete(guild.roles.everyone.id);

    for (const roleId of rolesToHide) {
      await channel.permissionOverwrites
        .edit(roleId, {
          ViewChannel: false,
          SendMessages: false,
        })
        .catch(() => { });
    }
  }

  async createTicketFromModal(interaction, categoryId) {
    const guild = interaction.guild;
    const user = interaction.user;
    const category = CATEGORY_MAP.get(categoryId);

    if (!guild || !category) {
      return { ok: false, error: 'Nieprawidłowa kategoria ticketa.' };
    }

    const bl = this.db.getBlacklistEntry(guild.id, user.id);
    if (bl) {
      const expiresLine = bl.expiresAt ? `\n**Wygasa:** <t:${Math.floor(bl.expiresAt / 1000)}:R>` : '';
      return {
        ok: false,
        error: `Nie możesz otwierać ticketów (jesteś na czarnej liście).\n**Powód:** ${sanitizeUserText(bl.reason || 'Brak powodu', 200)}${expiresLine}`,
      };
    }

    const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
    if (
      !botMember?.permissions.has(PermissionFlagsBits.ManageChannels) ||
      !botMember?.permissions.has(PermissionFlagsBits.ManageRoles)
    ) {
      return {
        ok: false,
        error:
          'Bot nie posiada wymaganych uprawnień (**Zarządzanie kanałami** oraz **Zarządzanie rolami**), aby ustawić prywatny kanał ticketa.',
      };
    }

    let fromMethod = null;
    let toMethod = null;
    let currencyCode = 'PLN';
    let amountOriginalCents = null;
    let amountPlnGrosze = null;
    let subject = null;
    let details = null;

    if (category.hasExchangeForm) {
      const rawAmount = interaction.fields.getTextInputValue('amount');
      fromMethod = interaction.fields.getStringSelectValues('from_method')?.[0];
      toMethod = interaction.fields.getStringSelectValues('to_method')?.[0];
      currencyCode = interaction.fields.getStringSelectValues('currency')?.[0] || 'PLN';

      const parsed = parseCurrencyAmount(rawAmount);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }

      const calc = calculateExchange(parsed.cents, fromMethod, toMethod, currencyCode);
      if (!calc.ok) {
        return { ok: false, error: calc.error };
      }

      amountOriginalCents = calc.amountCents;
      amountPlnGrosze = calc.amountPlnGrosze;
    } else {
      subject = sanitizeUserText(interaction.fields.getTextInputValue('subject'), 100);
      details = sanitizeUserText(interaction.fields.getTextInputValue('details'), 1000);
      if (subject.length < 3 || details.length < 5) {
        return { ok: false, error: 'Wypełnij poprawnie temat oraz opis sprawy.' };
      }
    }

    const lockKey = `create:${guild.id}:${user.id}`;
    const locked = await this.locks.runExclusive(lockKey, async () => {
      const guildConfig = this.db.getOrCreateGuildConfig(guild.id);
      const maxOpen = Math.max(1, Number(guildConfig.maxOpenTickets) || LIMITS.DEFAULT_MAX_OPEN_TICKETS_PER_USER);
      const currentOpen = this.db.countOpenTicketsByCreator(guild.id, user.id);

      if (currentOpen >= maxOpen) {
        return {
          ok: false,
          error: `Masz już maksymalną liczbę otwartych ticketów (**${currentOpen}/${maxOpen}**). Zamknij poprzedni ticket, aby otworzyć nowy.`,
        };
      }

      const ticketNumber = this.db.nextTicketNumber(guild.id);
      const channelName = this.formatTicketChannelName({
        categoryType: category.id,
        fromMethod,
        toMethod,
        amountOriginalCents,
        currencyCode,
        ticketNumber,
      });

      const parentId = this.resolveTargetCategoryId(guild, guildConfig, category.id, amountPlnGrosze);
      const permissionOverwrites = this.buildChannelOverwrites(guild, user.id, guildConfig, amountPlnGrosze);

      const channel = await guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        parent: parentId || undefined,
        topic: `Ticket #${ticketNumber} | ${category.title} | Twórca: ${user.id}`,
        permissionOverwrites,
        reason: `Utworzono ticket #${ticketNumber} przez ${user.tag} (${user.id})`,
      });

      let ticket;
      try {
        ticket = this.db.createTicket({
          guildId: guild.id,
          ticketNumber,
          channelId: channel.id,
          creatorId: user.id,
          categoryType: category.id,
          fromMethod,
          toMethod,
          currencyCode,
          amountOriginalCents,
          amountGrosze: amountPlnGrosze,
          subject,
          details,
        });

        const { mentionLine, allowedRoleIds } = this.buildMentionHeader(guild, guildConfig, ticket);
        const components = buildTicketSummaryComponents(ticket, { mentionLine, guild });

        const mainMsg = await channel.send({
          components,
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: safeAllowedMentions({
            users: [user.id],
            roles: allowedRoleIds,
          }),
        });

        // Transakcyjny Safety Check dla nowych ticketów wymiany (alert przy nowym koncie, wysokiej kwocie, PSC bez paragonu itp.)
        if (category.id === 'exchange') {
          const safety = evaluateTicketSafety({
            db: this.db,
            guildId: guild.id,
            user,
            amountPlnGrosze,
            fromMethod,
            toMethod,
          });
          if (safety.warnings.length > 0) {
            const alertPayload = buildTicketSafetyAlertPayload(safety, guild);
            await channel
              .send({
                ...alertPayload,
                allowedMentions: safeAllowedMentions(),
              })
              .catch(() => {});
            this.db.logAudit(guild.id, ticket.id, user.id, 'SAFETY_ALERT', {
              riskLevel: safety.riskLevel,
              score: safety.score,
              codes: safety.warnings.map((w) => w.code),
            });
          }
        }

        this.db.updateTicketMessages(guild.id, ticket.id, mainMsg.id, null);
        this.db.logAudit(guild.id, ticket.id, user.id, 'TICKET_CREATED', {
          categoryType: category.id,
          fromMethod,
          toMethod,
          currencyCode,
          amountOriginalCents,
          amountPlnGrosze,
        });

        return { ok: true, ticket, channel };
      } catch (err) {
        await channel.delete('Rollback po błędzie tworzenia ticketa').catch(() => { });
        if (ticket) {
          this.db.closeTicket(guild.id, ticket.id, this.client.user?.id || 'system', 'Rollback błędu tworzenia');
        }
        throw err;
      }
    });

    if (!locked.acquired) {
      return { ok: false, error: 'Twój ticket jest właśnie tworzony — poczekaj chwilę.' };
    }

    return locked.result;
  }

  async refreshTicketMainMessage(channel, ticket) {
    if (!ticket?.mainMessageId || !channel) return;
    try {
      const guildConfig = this.db.getOrCreateGuildConfig(ticket.guildId);
      const { mentionLine } = this.buildMentionHeader(channel.guild, guildConfig, ticket);
      const msg = await channel.messages.fetch(ticket.mainMessageId);
      await msg.edit({
        components: buildTicketSummaryComponents(ticket, { mentionLine, guild: channel.guild }),
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: safeAllowedMentions(),
      });
    } catch (err) {
      this.logger.warn(`Nie udało się odświeżyć wiadomości ticketa #${ticket.ticketNumber}:`, err.message);
    }
  }

  async handleDirectClaim(interaction, ticket, guildConfig) {
    if (!isSeller(interaction.member, guildConfig)) {
      return { ok: false, error: 'Tylko osoby z rolą **Realizator** (lub Administracja) mogą przejmować tickety.' };
    }

    if (ticket.creatorId === interaction.member.id) {
      return { ok: false, error: 'Nie możesz przejąć własnego ticketa.' };
    }

    if (ticket.status !== 'OPEN' || ticket.claimedBy) {
      return { ok: false, error: 'Ten ticket jest już przejęty lub zamknięty.' };
    }

    const lock = await this.locks.runExclusive(`ticket:${ticket.id}`, async () => {
      const fresh = this.db.getTicketById(ticket.guildId, ticket.id);
      if (!fresh || fresh.status !== 'OPEN' || fresh.claimedBy) {
        return { ok: false, error: 'Ten ticket jest już przejęty lub zamknięty.' };
      }

      const claimed = this.db.claimTicket(ticket.guildId, ticket.id, interaction.member.id);
      if (!claimed) {
        return { ok: false, error: 'Ten ticket jest już przejęty lub zamknięty.' };
      }

      this.db.logAudit(ticket.guildId, ticket.id, interaction.member.id, 'TICKET_CLAIMED', {
        direct: true,
      });

      await this.handleClaimWinner({
        channel: interaction.channel,
        guildId: ticket.guildId,
        ticketId: ticket.id,
        winnerId: interaction.member.id,
      });

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Na tym tickecie wykonywana jest właśnie inna operacja.' };
    }
    return lock.result;
  }

  async handleClaimWinner({ channel, guildId, ticketId, winnerId }) {
    const ticket = this.db.getTicketById(guildId, ticketId);
    if (!ticket) return;

    const guildConfig = this.db.getOrCreateGuildConfig(guildId);
    await this.refreshTicketMainMessage(channel, ticket);

    // 1. Najpierw nadaj jawnemu zwycięzcy losowania dostęp (member overwrite ma wyższy priorytet niż role deny)
    await channel.permissionOverwrites
      .edit(winnerId, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
        AttachFiles: true,
        EmbedLinks: true,
      })
      .catch(() => { });

    // 2. Odetnij widoczność kanału wszystkim pozostałym realizatorom (zostaje tylko zwycięzca, klient i admin)
    await this.hideChannelFromOtherSellers(channel, guildConfig);

    const sellerWallets = this.db.getSellerWallets(guildId, winnerId);
    const claimedPayload = buildTicketClaimedPayload({
      ticket,
      winnerId,
      guild: channel.guild,
      sellerWallets,
    });

    await channel
      .send({
        ...claimedPayload,
        allowedMentions: safeAllowedMentions({ users: [ticket.creatorId, winnerId] }),
      })
      .catch(() => { });
  }

  async handleUnclaim(interaction, ticket, guildConfig) {
    if (!ticket.claimedBy) {
      return { ok: false, error: 'Ten ticket nie jest obecnie przez nikogo przejęty.' };
    }

    if (!canActAsClaimer(interaction.member, ticket, guildConfig)) {
      return { ok: false, error: 'Tylko wymieniający, który przejął ten ticket, lub Administrator może go odprzejmować.' };
    }

    const lock = await this.locks.runExclusive(`ticket:${ticket.id}`, async () => {
      const prevClaimer = ticket.claimedBy;
      const ok = this.db.unclaimTicket(ticket.guildId, ticket.id);
      if (!ok) {
        return { ok: false, error: 'Nie udało się odprzejmować ticketa (status uległ zmianie).' };
      }

      this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'TICKET_UNCLAIMED', {
        previousClaimer: prevClaimer,
      });

      const updated = this.db.getTicketById(ticket.guildId, ticket.id);
      await this.refreshTicketMainMessage(interaction.channel, updated);

      // 1. Przywróć widoczność uprawnionym rolom limitowym (wg kwoty ticketa)
      await this.syncChannelRolePermissions(interaction.channel, guildConfig, ticket.amountGrosze, {
        muteSellers: false,
      });

      // 2. Usuń indywidualny dostęp poprzedniego realizatora (wraca do dostępu wynikającego ze swojej roli)
      if (prevClaimer && prevClaimer !== ticket.creatorId) {
        await interaction.channel.permissionOverwrites.delete(prevClaimer).catch(() => { });
      }

      const em = createEmojiResolver(interaction.guild);
      const unclaimMessage =
        ticket.categoryType === 'support'
          ? `${em.uiText('hammer')} Ticket został odprzejęty przez <@${interaction.user.id}> i ponownie oczekuje na moderatora.`
          : `${em.uiText('hammer')} Ticket został odprzejęty przez <@${interaction.user.id}> i jest ponownie dostępny dla wymieniających.`;
      const embed = new EmbedBuilder()
        .setColor(COLORS.WARN_YELLOW)
        .setDescription(unclaimMessage);

      await interaction.channel.send({
        embeds: [embed],
        allowedMentions: safeAllowedMentions(),
      });

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Na tym tickecie wykonywana jest właśnie inna operacja.' };
    }
    return lock.result;
  }

  async handleEditSettings(interaction, ticket, guildConfig) {
    if (ticket.status === 'CLOSED' || ticket.status === 'COMPLETED') {
      return { ok: false, error: 'Nie można edytować zakończonego lub zamkniętego ticketa.' };
    }

    if (!canEditTicket(interaction.member, ticket, guildConfig)) {
      return { ok: false, error: 'Nie masz uprawnień do zmiany ustawień tego ticketa.' };
    }

    const rawAmount = interaction.fields.getTextInputValue('amount');
    const fromMethod = interaction.fields.getStringSelectValues('from_method')?.[0];
    const toMethod = interaction.fields.getStringSelectValues('to_method')?.[0];
    const currencyCode = interaction.fields.getStringSelectValues('currency')?.[0] || 'PLN';

    const parsed = parseCurrencyAmount(rawAmount);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }

    const calc = calculateExchange(parsed.cents, fromMethod, toMethod, currencyCode);
    if (!calc.ok) {
      return { ok: false, error: calc.error };
    }

    const lock = await this.locks.runExclusive(`ticket:${ticket.id}`, async () => {
      const updatedOk = this.db.updateTicketTransaction(ticket.guildId, ticket.id, {
        fromMethod,
        toMethod,
        currencyCode: calc.currency.code,
        amountOriginalCents: calc.amountCents,
        amountGrosze: calc.amountPlnGrosze,
      });
      if (!updatedOk) {
        return { ok: false, error: 'Nie udało się zaktualizować ustawień ticketa.' };
      }

      this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'TICKET_EDITED', {
        fromMethod,
        toMethod,
        currencyCode: calc.currency.code,
        amountOriginalCents: calc.amountCents,
        amountPlnGrosze: calc.amountPlnGrosze,
      });

      // Ochrona przed obejściem limitu po podniesieniu kwoty!
      let autoUnclaimedFrom = null;
      if (ticket.claimedBy) {
        const claimerMember = await interaction.guild.members.fetch(ticket.claimedBy).catch(() => null);
        if (claimerMember) {
          const claimerLimit = resolveSellerLimitGrosze(claimerMember, guildConfig, this.db);
          if (typeof claimerLimit === 'number' && calc.amountPlnGrosze > claimerLimit) {
            if (this.db.unclaimTicket(ticket.guildId, ticket.id)) {
              autoUnclaimedFrom = ticket.claimedBy;
              this.db.logAudit(ticket.guildId, ticket.id, 'system', 'AUTO_UNCLAIM_LIMIT_EXCEEDED', {
                previousClaimer: ticket.claimedBy,
                limitGrosze: claimerLimit,
                newAmountPlnGrosze: calc.amountPlnGrosze,
              });
              if (ticket.claimedBy !== ticket.creatorId) {
                await interaction.channel.permissionOverwrites.delete(ticket.claimedBy).catch(() => { });
              }
            }
          }
        }
      }

      const updated = this.db.getTicketById(ticket.guildId, ticket.id);
      await this.refreshTicketMainMessage(interaction.channel, updated);

      // Zaktualizuj dostęp ról limitowych dla nowej kwoty (np. 20 -> 21 PLN zabiera dostęp limit 20!)
      await this.syncChannelRolePermissions(interaction.channel, guildConfig, calc.amountPlnGrosze, {
        muteSellers: Boolean(guildConfig.lockOnClaim && updated.claimedBy),
      });

      // Przenieś kanał do odpowiedniej kategorii cenowej
      const targetParentId = this.resolveTargetCategoryId(
        interaction.guild,
        guildConfig,
        updated.categoryType,
        calc.amountPlnGrosze
      );
      if (targetParentId && interaction.channel.parentId !== targetParentId) {
        await interaction.channel
          .setParent(targetParentId, { lockPermissions: false, reason: 'Zmiana progu cenowego wymiany' })
          .catch(() => { });
      }

      const newName = this.formatTicketChannelName({
        categoryType: updated.categoryType,
        fromMethod: updated.fromMethod,
        toMethod: updated.toMethod,
        amountOriginalCents: calc.amountCents,
        currencyCode: calc.currency.code,
        ticketNumber: updated.ticketNumber,
      });
      if (interaction.channel.name !== newName) {
        await interaction.channel.setName(newName, 'Zmiana ustawień wymiany').catch(() => { });
      }

      const em = createEmojiResolver(interaction.guild);
      const descLines = [
        `${em.uiText('developer')} <@${interaction.user.id}> zaktualizował wymianę: **${calc.from.label} ${em.uiText('arrow')} ${calc.to.label}**, **${calc.amountFormatted} ${calc.currency.code}** (do otrzymania: **${calc.netFormatted} ${calc.currency.code}**).`,
      ];
      if (autoUnclaimedFrom) {
        descLines.push(
          `${em.uiText('info')} Nowa kwota przekracza limit wymieniającego <@${autoUnclaimedFrom}> — ticket został automatycznie odprzejęty.`
        );
      }

      const embed = new EmbedBuilder()
        .setColor(autoUnclaimedFrom ? COLORS.WARN_YELLOW : COLORS.BRAND_PURPLE)
        .setDescription(descLines.join('\n'));

      await interaction.channel.send({
        embeds: [embed],
        allowedMentions: safeAllowedMentions(),
      });

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Na tym tickecie wykonywana jest właśnie inna operacja.' };
    }
    return lock.result;
  }

  async handleCompleteTransaction(interaction, ticket, guildConfig) {
    if (ticket.categoryType === 'support') {
      return {
        ok: false,
        error: 'Tickety pomocy nie mają opcji oznaczania jako zrealizowane — po rozwiązaniu sprawy po prostu zamknij ticket.',
      };
    }
    if (ticket.status === 'CLOSED') {
      return { ok: false, error: 'Ten ticket jest już zamknięty.' };
    }
    if (ticket.status === 'COMPLETED') {
      return { ok: false, error: 'Ta transakcja została już oznaczona jako zrealizowana.' };
    }
    if (!ticket.claimedBy || ticket.status !== 'CLAIMED') {
      return {
        ok: false,
        error: 'Nie można oznaczyć wymiany jako zrealizowanej, dopóki żaden **Realizator** nie przejmie tego ticketa!',
      };
    }
    if (!canActAsClaimer(interaction.member, ticket, guildConfig)) {
      return {
        ok: false,
        error: 'Tylko Realizator, który przejął ten ticket, lub Administrator może oznaczyć go jako zrealizowany.',
      };
    }

    const lock = await this.locks.runExclusive(`ticket:${ticket.id}`, async () => {
      this.raffleManager.cancelRaffle(ticket.id);

      const ok = this.db.completeTicket(ticket.guildId, ticket.id, interaction.user.id);
      if (!ok) {
        return { ok: false, error: 'Nie udało się zakończyć transakcji.' };
      }

      this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'TICKET_COMPLETED', {
        amountPlnGrosze: ticket.amountGrosze,
      });

      const updated = this.db.getTicketById(ticket.guildId, ticket.id);
      await this.refreshTicketMainMessage(interaction.channel, updated);

      const fromLabel = ticket.fromMethod ? METHOD_MAP.get(ticket.fromMethod)?.label || ticket.fromMethod : '—';
      const toLabel = ticket.toMethod ? METHOD_MAP.get(ticket.toMethod)?.label || ticket.toMethod : '—';
      const cur = CURRENCY_MAP.get(ticket.currencyCode || 'PLN')?.code || 'PLN';
      const amountLabel = ticket.amountOriginalCents
        ? `${formatPln(ticket.amountOriginalCents)} ${cur}`
        : '—';

      const realizatorId = ticket.claimedBy || interaction.user.id;
      const vouchPayload = buildTicketCompletedVouchPayload(
        updated,
        realizatorId,
        guildConfig,
        interaction.guild,
        { vouchSent: updated.vouchSent }
      );

      await interaction.channel.send({
        ...vouchPayload,
        allowedMentions: safeAllowedMentions({ users: [ticket.creatorId, realizatorId] }),
      });

      // Nadaj klientowi stałą rolę Customer po zakończonej wymianie
      const customerRoleGranted = await this.grantCustomerRole(
        interaction.guild,
        guildConfig,
        ticket.creatorId
      );
      if (customerRoleGranted) {
        this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'CUSTOMER_ROLE_GRANTED', {
          userId: ticket.creatorId,
          roleId: guildConfig?.customerRoleId || FIXED_ROLES.CUSTOMER_ROLE_ID,
        });
      }

      // Odblokuj klientowi pisanie na #legit-check na czas wystawienia opinii (jeśli kanał jest read-only dla @everyone)
      await this.grantLegitCheckWriteAccess(interaction.guild, guildConfig, ticket.creatorId);

      // Wyślij klientowi na DM wiadomość z przyciskiem "⭐ Wystaw opinię" od razu po oznaczeniu wymiany jako zrealizowanej
      await this.sendReviewPromptToClient(interaction.guild, updated, interaction.user);

      await this.sendLogNotification(interaction.guild, guildConfig, {
        title: `✅ Zakończono wymianę — Ticket #${ticket.ticketNumber}`,
        color: COLORS.SUCCESS_GREEN,
        fields: [
          { name: 'Klient', value: `<@${ticket.creatorId}> (\`${ticket.creatorId}\`)`, inline: true },
          { name: 'Realizator', value: `<@${realizatorId}>`, inline: true },
          { name: 'Kwota', value: `\`${amountLabel}\``, inline: true },
          { name: 'Para', value: `\`${fromLabel} → ${toLabel}\``, inline: false },
        ],
      });

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Na tym tickecie wykonywana jest właśnie inna operacja.' };
    }
    return lock.result;
  }

  /**
   * Wysyła automatyczny Legit Check na kanał #legit-check poprzez bezpieczny webhook jako autor ticketa:
   * `+rep <@realizator> wymiana <ilosc> <waluta> <metoda> na <metoda2>`
   * - Wyłącznie autor ticketa może kliknąć (brak możliwości podszywania się przez inne osoby).
   * - Jednorazowo per ticket (atomowa flaga vouch_sent w SQLite + mutex).
   * - Ponownie używa jednego zarządzanego webhooka bota, aby nigdy nie wyczerpać limitu 15 webhooków kanału!
   */
  async handleAutoVouch(interaction, ticket, guildConfig) {
    if (interaction.user.id !== ticket.creatorId) {
      return {
        ok: false,
        error: 'Tylko autor ticketa (klient) może wystawić automatyczny Legit Check w swoim imieniu.',
      };
    }

    if (ticket.status !== 'COMPLETED') {
      return {
        ok: false,
        error: 'Wymiana musi najpierw zostać oznaczona jako zrealizowana.',
      };
    }

    if (ticket.vouchSent) {
      return {
        ok: false,
        error: 'Legit Check dla tego ticketa został już wystawiony.',
      };
    }

    // Wymiany powyżej 20.00 PLN wymagają ręcznego wystawienia na #legit-check (brak auto-webhooka)
    if (!isAutoVouchAllowed(ticket)) {
      const legitMention = guildConfig.legitCheckChannelId
        ? `<#${guildConfig.legitCheckChannelId}>`
        : '`#legit-check`';
      return {
        ok: false,
        error: `Wymiany powyżej **${LIMITS.MAX_AUTO_VOUCH_PLN}.00 PLN** nie mogą być wystawiane automatycznie. Skopiuj wzór i wklej go ręcznie na kanale ${legitMention} — ticket zamknie się automatycznie!`,
      };
    }

    if (!guildConfig.legitCheckChannelId) {
      return {
        ok: false,
        error: 'Kanał `#legit-check` nie jest skonfigurowany. Administrator powinien uruchomić `/setup all` lub `/setup configure`.',
      };
    }

    const guild = interaction.guild;
    const legitChannel =
      guild.channels.cache.get(guildConfig.legitCheckChannelId) ||
      (await guild.channels.fetch(guildConfig.legitCheckChannelId).catch(() => null));

    if (!legitChannel || !legitChannel.isTextBased()) {
      return { ok: false, error: 'Skonfigurowany kanał `#legit-check` nie istnieje lub jest niedostępny.' };
    }

    const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
    if (!botMember?.permissionsIn(legitChannel).has(PermissionFlagsBits.ManageWebhooks)) {
      return {
        ok: false,
        error:
          'Bot nie posiada uprawnienia **Zarządzanie webhookami (`Manage Webhooks`)** na kanale `#legit-check`. Nadaj je roli `Ticket Bot`.',
      };
    }

    const lock = await this.locks.runExclusive(`vouch:${ticket.id}`, async () => {
      const fresh = this.db.getTicketById(ticket.guildId, ticket.id);
      if (!fresh || fresh.status !== 'COMPLETED' || fresh.vouchSent) {
        return { ok: false, error: 'Legit Check dla tego ticketa nie jest dostępny lub został już wystawiony.' };
      }

      const realizatorId = fresh.claimedBy || fresh.completedBy;
      if (!realizatorId) {
        return { ok: false, error: 'Brak przypisanego realizatora do wystawienia opinii.' };
      }

      // Znajdź istniejący webhook należący do tego bota lub utwórz jeden wielokrotnego użytku
      const webhooks = await legitChannel.fetchWebhooks();
      let webhook = webhooks.find((wh) => wh.owner?.id === this.client.user.id);
      if (!webhook) {
        webhook = await legitChannel.createWebhook({
          name: 'Ticket Bot Legit Check',
          reason: 'Automatyczne wystawianie Legit Check — Ticket Bot',
        });
      }

      const displayName = sanitizeWebhookUsername(
        interaction.member?.displayName || interaction.user.globalName || interaction.user.username
      );
      const avatarURL = interaction.user.displayAvatarURL({ extension: 'png', size: 256 });
      const content = formatLegitCheckText(fresh, realizatorId);

      // Atomowo oznacz jako wystawiony PRZED wysyłką tylko jeśli wysyłka się uda -> najpierw wysyłamy pod lockiem, potem oznaczamy
      const sentMsg = await webhook.send({
        content,
        username: displayName,
        avatarURL,
        allowedMentions: safeAllowedMentions({ users: [realizatorId] }),
      });

      this.db.markVouchSent(ticket.guildId, ticket.id);
      this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'VOUCH_SENT', {
        realizatorId,
        channelId: legitChannel.id,
        messageId: sentMsg.id,
      });

      // Zareaguj ikoną sukcesu pod automatycznie wystawionym Legit Checkiem
      await this.reactSuccessOnLegitCheck(guild, legitChannel, sentMsg);

      // Zaktualizuj przyciski pod wiadomością w tickecie (wyłącz "Wystaw automatycznie")
      const updated = this.db.getTicketById(ticket.guildId, ticket.id);
      const updatedPayload = buildTicketCompletedVouchPayload(
        updated,
        realizatorId,
        guildConfig,
        guild,
        { vouchSent: true, includeFiles: false }
      );
      await interaction.message
        ?.edit({
          components: updatedPayload.components,
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: safeAllowedMentions(),
        })
        .catch(() => { });

      const jumpUrl = `https://discord.com/channels/${guild.id}/${legitChannel.id}/${sentMsg.id}`;

      // Zlicz nowy Legit Check i odśwież przypięty panel na dole #legit-check z aktualnym licznikiem
      const updatedCount = await this.legitCounter?.recordVouch(legitChannel, { updateSticky: false });
      await this.refreshLegitCheckStickyMessage(legitChannel, guildConfig, updatedCount);

      // Automatycznie zamknij kanał ticketa po wystawieniu Legit Checka (nawet dla klienta bez rangi Realizator)
      await this.autoCloseTicketAfterVouch(
        guild,
        updated,
        guildConfig,
        interaction.user,
        'Automatyczny Legit Check wystawiony przez klienta'
      );

      return { ok: true, jumpUrl, channelId: legitChannel.id };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Twój Legit Check jest właśnie wysyłany — poczekaj sekundę.' };
    }
    return lock.result;
  }

  /**
   * Automatycznie zamyka kanał ticketa po poprawnym wystawieniu Legit Checka (automatycznym lub ręcznym na #legit-check).
   * Działa również dla klientów bez roli Realizator (zamykanie wykonuje sam system po weryfikacji opinii).
   */
  async autoCloseTicketAfterVouch(guild, ticket, guildConfig, actorUser, reason = 'Legit Check wystawiony') {
    const lock = await this.locks.runExclusive(`ticket:${ticket.id}`, async () => {
      const fresh = this.db.getTicketById(ticket.guildId, ticket.id);
      if (!fresh || fresh.status === 'CLOSED') {
        return { ok: false };
      }

      this.raffleManager.cancelRaffle(ticket.id);

      const closed = this.db.closeTicket(ticket.guildId, ticket.id, actorUser?.id || 'system', reason);
      if (!closed) return { ok: false };

      await this.ephemeralTracker?.dismiss(`exchange:${ticket.id}`);

      await this.revokeLegitCheckWriteAccessIfDone(guild, guildConfig, fresh.creatorId);

      this.db.logAudit(ticket.guildId, ticket.id, actorUser?.id || 'system', 'TICKET_AUTO_CLOSED_VOUCH', {
        reason,
      });

      const channel =
        guild.channels.cache.get(fresh.channelId) ||
        (await guild.channels.fetch(fresh.channelId).catch(() => null));

      const updated = this.db.getTicketById(ticket.guildId, ticket.id);
      if (channel && channel.isTextBased()) {
        await this.refreshTicketMainMessage(channel, updated);
      }

      let transcriptBuffer = null;
      const transcriptFileName = `transcript-ticket-${fresh.ticketNumber}.html`;
      if (channel && channel.isTextBased()) {
        try {
          const att = await generateTranscriptAttachment(channel, updated, {
            workerPool: this.workerPool,
          });
          transcriptBuffer = att.attachment;
        } catch (err) {
          this.logger.error(`Błąd generowania transkryptu dla ticketa #${fresh.ticketNumber}:`, err);
        }
      }

      const logFiles = transcriptBuffer
        ? [new AttachmentBuilder(transcriptBuffer, { name: transcriptFileName })]
        : [];

      await this.sendLogNotification(
        guild,
        guildConfig,
        {
          title: `🔒 Auto-zamknięto Ticket #${fresh.ticketNumber} (Legit Check)`,
          color: COLORS.SUCCESS_GREEN,
          fields: [
            { name: 'Klient', value: `<@${fresh.creatorId}> (\`${fresh.creatorId}\`)`, inline: true },
            {
              name: 'Realizator',
              value: fresh.claimedBy ? `<@${fresh.claimedBy}>` : '`Nieprzejęty`',
              inline: true,
            },
            { name: 'Powód', value: reason, inline: false },
          ],
        },
        logFiles
      );

      if (guildConfig.dmTranscripts) {
        const creatorUser = await this.client.users.fetch(fresh.creatorId).catch(() => null);
        if (creatorUser) {
          const dmEmbed = new EmbedBuilder()
            .setColor(COLORS.SUCCESS_GREEN)
            .setTitle(`✅ Ticket #${fresh.ticketNumber} zamknięty po wystawieniu Legit Checka`)
            .setDescription(
              [
                `> 🏠 **Serwer:** ${sanitizeUserText(guild.name, 100)}`,
                `> 📝 **Powód:** ${reason}`,
              ].join('\n')
            )
            .setTimestamp();

          const dmFiles = transcriptBuffer
            ? [new AttachmentBuilder(transcriptBuffer, { name: transcriptFileName })]
            : [];

          await creatorUser
            .send({
              embeds: [dmEmbed],
              files: dmFiles,
              allowedMentions: safeAllowedMentions(),
            })
            .catch(() => { });
        }
      }

      if (channel && channel.isTextBased()) {
        const em = createEmojiResolver(guild);
        // Fallback: jeśli DM z prośbą o opinię nie został jeszcze wysłany przy oznaczaniu jako zrealizowany, wyślij teraz
        if (isTicketEligibleForReview(updated)) {
          await this.sendReviewPromptToClient(guild, updated, actorUser);
        }

        const closingEmbed = new EmbedBuilder()
          .setColor(COLORS.SUCCESS_GREEN)
          .setDescription(
            `${em.uiText('success')} Legit Check został zweryfikowany! Kanał zostanie automatycznie zamknięty za **${Math.max(1, Math.round(LIMITS.CLOSE_DELETE_DELAY_MS / 1000))}s**.`
          );

        await channel
          .send({
            embeds: [closingEmbed],
            allowedMentions: safeAllowedMentions(),
          })
          .catch(() => { });

        const timer = setTimeout(() => {
          channel.delete(`Auto-zamknięcie ticketa #${fresh.ticketNumber} po wystawieniu Legit Checka`).catch(() => { });
        }, LIMITS.CLOSE_DELETE_DELAY_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }

      return { ok: true };
    });

    return lock.acquired ? lock.result : { ok: false };
  }

  /**
   * Nasłuchuje wiadomości na kanale #legit-check (Events.MessageCreate):
   * - Wyłącznie klient ze ZREALIZOWANYM ticketem (status = 'COMPLETED' i vouch_sent = 0) może wysłać dokładny wzór swojej wymiany!
   * - Bez zrealizowanego ticketa każda wiadomość (w tym nawet poprawny wzór "+rep ...") jest natychmiast usuwana dla każdego, bez odświeżania panelu i bez zliczania.
   * - Błędnie wpisany wzór "+rep" od osoby ze zrealizowanym ticketem jest usuwany, a poprawny wzór wysyłany wyłącznie na PV (DM).
   * - Po poprawnym wystawieniu wzoru bot oznacza vouch_sent = 1, reaguje :success:, aktualizuje licznik i automatycznie zamyka kanał ticketa!
   */
  async handleLegitCheckMessage(message) {
    if (!message || !message.guild || message.author?.bot || message.webhookId) return;

    const guild = message.guild;
    const guildConfig = this.db.getOrCreateGuildConfig(guild.id);
    if (!guildConfig.legitCheckChannelId || message.channelId !== guildConfig.legitCheckChannelId) {
      return;
    }

    // 1. Brak zrealizowanego ticketa oczekującego na Legit Check (brak ticketa, ticket otwarty/przejęty/zamknięty lub opinia już wystawiona):
    //    -> natychmiastowe ciche usunięcie KAŻDEJ wiadomości (nawet pasującej do wzoru "+rep ..."), bez odświeżania panelu i bez zliczania!
    const pendingTickets = this.db.getPendingVouchTicketsByCreator(guild.id, message.author.id);
    if (pendingTickets.length === 0) {
      await message.delete().catch(() => { });
      await this.revokeLegitCheckWriteAccessIfDone(guild, guildConfig, message.author.id);
      return;
    }

    const trimmedContent = String(message.content || '').trim();
    const startsWithRep = /^\+rep\b/i.test(trimmedContent);

    // 2. Zwykła wiadomość (niezaczynająca się od +rep, np. "ss", "sdjasdsajd") -> natychmiastowe ciche usunięcie, bez odświeżania panelu!
    if (!startsWithRep) {
      await message.delete().catch(() => { });
      return;
    }

    let matchedTicket = null;
    let primaryExpected = null;

    for (const t of pendingTickets) {
      const realizatorId = t.claimedBy || t.completedBy;
      const expected = formatLegitCheckText(t, realizatorId);
      if (!primaryExpected) primaryExpected = expected;
      if (matchesLegitCheckPattern(message.content, expected)) {
        matchedTicket = t;
        break;
      }
    }

    // 3. Błędnie zrobiony +rep od osoby ze zrealizowanym ticketem -> usuwa wiadomość i powiadamia wyłącznie na PV (DM)
    if (!matchedTicket) {
      await message.delete().catch(() => { });
      await message.author
        .send({
          content: `❌ Nieprawidłowy wzór Legit Check na <#${message.channelId}> (**${sanitizeUserText(guild.name, 80)}**)! Wklej dokładnie poniższą treść:\n\`${primaryExpected}\``,
          allowedMentions: safeAllowedMentions(),
        })
        .catch(() => { });
      return;
    }

    const lock = await this.locks.runExclusive(`vouch:${matchedTicket.id}`, async () => {
      const marked = this.db.markVouchSent(guild.id, matchedTicket.id);
      if (!marked) {
        // Już wcześniej wystawiony
        await message.delete().catch(() => { });
        return;
      }

      this.db.logAudit(guild.id, matchedTicket.id, message.author.id, 'VOUCH_SENT_MANUAL', {
        realizatorId: matchedTicket.claimedBy || matchedTicket.completedBy,
        channelId: message.channelId,
        messageId: message.id,
      });

      // Zareaguj ikoną sukcesu na zweryfikowanym Legit Checku
      const em = createEmojiResolver(guild);
      const reactEmoji = em.uiComp('success');
      await message.react(typeof reactEmoji === 'string' ? reactEmoji : reactEmoji.id).catch(() => {
        message.react('✅').catch(() => { });
      });

      // Zlicz nowy Legit Check i odśwież panel ze wzorem na sam dół kanału #legit-check (zawsze najnowsza wiadomość)
      const updatedCount = await this.legitCounter?.recordVouch(message.channel, { updateSticky: false });
      await this.refreshLegitCheckStickyMessage(message.channel, guildConfig, updatedCount);

      // Automatycznie zamknij kanał ticketa klienta
      const updated = this.db.getTicketById(guild.id, matchedTicket.id);
      await this.autoCloseTicketAfterVouch(
        guild,
        updated,
        guildConfig,
        message.author,
        'Legit Check wystawiony ręcznie na #legit-check'
      );
    });

    return lock;
  }

  /**
   * Obsługuje edycję wiadomości na kanale #legit-check (Events.MessageUpdate):
   * - Jeśli użytkownik edytuje swój Legit Check na treść niezgodną ze wzorem, wiadomość jest usuwana, a licznik przeliczany.
   */
  async handleLegitCheckMessageUpdate(oldMessage, newMessage) {
    if (!newMessage?.guildId) return;
    const guild = newMessage.guild || this.client.guilds.cache.get(newMessage.guildId);
    if (!guild) return;

    const guildConfig = this.db.getOrCreateGuildConfig(guild.id);
    if (!guildConfig.legitCheckChannelId || newMessage.channelId !== guildConfig.legitCheckChannelId) {
      return;
    }

    let msg = newMessage;
    if (msg.partial) {
      msg = await msg.fetch().catch(() => null);
      if (!msg) return;
    }

    if (msg.author?.bot && !msg.webhookId) return;

    const trimmedContent = String(msg.content || '').trim();
    if (!matchesGeneralLegitCheckFormat(trimmedContent)) {
      await msg.delete().catch(() => { });
      await this.legitCounter?.syncGuild(guild, msg.channel, { updateSticky: true });
      return;
    }

    const wasValid =
      oldMessage && !oldMessage.partial && matchesGeneralLegitCheckFormat(oldMessage.content);
    if (!wasValid) {
      await this.legitCounter?.syncGuild(guild, msg.channel, { updateSticky: true });
    }
  }

  /**
   * Usuwa poprzednią wiadomość informacyjną (wzór + licznik) na #legit-check i wysyła ją ponownie na sam dół,
   * aby zawsze była najnowszą wiadomością na kanale. Chronione mutexem z kolejką ostatniego odświeżenia.
   */
  async refreshLegitCheckStickyMessage(legitChannel, guildConfig, countOverride = null) {
    if (!legitChannel || !legitChannel.isTextBased()) return;
    const guild = legitChannel.guild;

    const lockRes = await this.locks.runExclusive(`sticky_legit:${guild.id}`, async () => {
      const freshCfg = this.db.getOrCreateGuildConfig(guild.id);
      const deletedIds = new Set();

      if (freshCfg.legitCheckStickyMessageId) {
        try {
          const oldMsg = await legitChannel.messages.fetch(freshCfg.legitCheckStickyMessageId);
          await oldMsg.delete();
          deletedIds.add(oldMsg.id);
        } catch {
          // Wiadomość mogła już zostać usunięta
        }
      }

      // Usuń również ewentualne wcześniejsze wiadomości bota (niebędące webhookami) z ostatnich 10 wpisów
      const recent = await legitChannel.messages.fetch({ limit: 10 }).catch(() => null);
      if (recent) {
        for (const msg of recent.values()) {
          if (
            msg.author?.id === this.client.user?.id &&
            !msg.webhookId &&
            !deletedIds.has(msg.id)
          ) {
            await msg.delete().catch(() => { });
          }
        }
      }

      const resolvedCount =
        typeof countOverride === 'number'
          ? countOverride
          : this.legitCounter?.getCount?.(guild.id) ?? null;

      const payload = buildLegitCheckInfoPayload(freshCfg, guild, resolvedCount);
      const sent = await legitChannel
        .send({
          ...payload,
          allowedMentions: safeAllowedMentions(),
        })
        .catch((err) => {
          this.logger.warn('Nie udało się odświeżyć wiadomości sticky na #legit-check:', err.message);
          return null;
        });

      if (sent) {
        this.db.updateGuildConfig(guild.id, { legitCheckStickyMessageId: sent.id });
      }
    });

    if (!lockRes.acquired) {
      this.stickyRefreshPending.set(guild.id, {
        mode: 'repost',
        channel: legitChannel,
        guildConfig,
        count: countOverride,
      });
      return;
    }

    await this.drainPendingStickyUpdate(guild.id);
  }

  /**
   * Aktualizuje licznik w istniejącej wiadomości sticky na #legit-check w miejscu (bez podbijania kanału).
   */
  async updateLegitCheckStickyCount(legitChannel, count) {
    if (!legitChannel || !legitChannel.isTextBased() || typeof count !== 'number') return;
    const guild = legitChannel.guild;

    const lockRes = await this.locks.runExclusive(`sticky_legit:${guild.id}`, async () => {
      const freshCfg = this.db.getOrCreateGuildConfig(guild.id);
      let stickyMsg = null;

      if (freshCfg.legitCheckStickyMessageId) {
        stickyMsg = await legitChannel.messages
          .fetch(freshCfg.legitCheckStickyMessageId)
          .catch(() => null);
      }

      if (!stickyMsg && this.client.user?.id) {
        const recent = await legitChannel.messages.fetch({ limit: 10 }).catch(() => null);
        if (recent) {
          stickyMsg =
            Array.from(recent.values()).find(
              (m) => m.author?.id === this.client.user.id && !m.webhookId
            ) || null;
          if (stickyMsg) {
            this.db.updateGuildConfig(guild.id, { legitCheckStickyMessageId: stickyMsg.id });
          }
        }
      }

      if (!stickyMsg) return;

      const payload = buildLegitCheckInfoPayload(freshCfg, guild, count);
      await stickyMsg
        .edit({
          components: payload.components,
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: safeAllowedMentions(),
        })
        .catch((err) => {
          this.logger.warn('Nie udało się zaktualizować licznika w panelu #legit-check:', err.message);
        });
    });

    if (!lockRes.acquired) {
      const existing = this.stickyRefreshPending.get(guild.id);
      if (existing?.mode === 'repost') {
        existing.count = count;
      } else {
        this.stickyRefreshPending.set(guild.id, {
          mode: 'edit',
          channel: legitChannel,
          count,
        });
      }
      return;
    }

    await this.drainPendingStickyUpdate(guild.id);
  }

  async drainPendingStickyUpdate(guildId) {
    const pending = this.stickyRefreshPending.get(guildId);
    if (!pending) return;
    this.stickyRefreshPending.delete(guildId);

    const latestCount =
      typeof pending.count === 'number'
        ? pending.count
        : this.legitCounter?.getCount?.(guildId) ?? null;

    if (pending.mode === 'repost') {
      await this.refreshLegitCheckStickyMessage(pending.channel, pending.guildConfig, latestCount);
    } else if (typeof latestCount === 'number') {
      await this.updateLegitCheckStickyCount(pending.channel, latestCount);
    }
  }

  /**
   * Obsługuje wysłanie Legit Checka przez modal przycisku "Wystaw Legit Check" na #legit-check.
   * Dzięki temu wszelkie błędy wzoru zwracane są jako prawdziwe lokalne "Only you can see this / Dismiss message"!
   */
  async handleLegitCheckModalSubmit(interaction, rawText) {
    const guild = interaction.guild;
    const guildConfig = this.db.getOrCreateGuildConfig(guild.id);

    if (!guildConfig.legitCheckChannelId) {
      return { ok: false, error: 'Kanał `#legit-check` nie został jeszcze skonfigurowany (`/setup all`).' };
    }

    const pendingTickets = this.db.getPendingVouchTicketsByCreator(guild.id, interaction.user.id);
    if (pendingTickets.length === 0) {
      return {
        ok: false,
        error: 'Nie masz żadnej zakończonej wymiany oczekującej na wystawienie Legit Checka.',
      };
    }

    let matchedTicket = null;
    let primaryExpected = null;

    for (const t of pendingTickets) {
      const realizatorId = t.claimedBy || t.completedBy;
      const expected = formatLegitCheckText(t, realizatorId);
      if (!primaryExpected) primaryExpected = expected;
      if (matchesLegitCheckPattern(rawText, expected)) {
        matchedTicket = t;
        break;
      }
    }

    if (!matchedTicket) {
      return {
        ok: false,
        error: `Nieprawidłowy wzór! Wklej dokładnie poniższą linijkę:\n\`\`\`\n${primaryExpected}\n\`\`\``,
      };
    }

    const legitChannel =
      guild.channels.cache.get(guildConfig.legitCheckChannelId) ||
      (await guild.channels.fetch(guildConfig.legitCheckChannelId).catch(() => null));

    if (!legitChannel || !legitChannel.isTextBased()) {
      return { ok: false, error: 'Kanał `#legit-check` jest niedostępny.' };
    }

    const botMember = guild.members.me || (await guild.members.fetchMe().catch(() => null));
    if (!botMember?.permissionsIn(legitChannel).has(PermissionFlagsBits.ManageWebhooks)) {
      return {
        ok: false,
        error: 'Bot potrzebuje uprawnienia **Zarządzanie webhookami (`Manage Webhooks`)** na `#legit-check`.',
      };
    }

    const lock = await this.locks.runExclusive(`vouch:${matchedTicket.id}`, async () => {
      const fresh = this.db.getTicketById(guild.id, matchedTicket.id);
      if (!fresh || fresh.status !== 'COMPLETED' || fresh.vouchSent) {
        return { ok: false, error: 'Legit Check dla tego ticketa nie jest dostępny lub został już wystawiony.' };
      }

      const realizatorId = fresh.claimedBy || fresh.completedBy;
      const webhooks = await legitChannel.fetchWebhooks();
      let webhook = webhooks.find((wh) => wh.owner?.id === this.client.user.id);
      if (!webhook) {
        webhook = await legitChannel.createWebhook({
          name: 'Ticket Bot Legit Check',
          reason: 'Wystawianie Legit Check — Ticket Bot',
        });
      }

      const displayName = sanitizeWebhookUsername(
        interaction.member?.displayName || interaction.user.globalName || interaction.user.username
      );
      const avatarURL = interaction.user.displayAvatarURL({ extension: 'png', size: 256 });
      const content = formatLegitCheckText(fresh, realizatorId);

      const sentMsg = await webhook.send({
        content,
        username: displayName,
        avatarURL,
        allowedMentions: safeAllowedMentions({ users: [realizatorId] }),
      });

      this.db.markVouchSent(guild.id, matchedTicket.id);
      this.db.logAudit(guild.id, matchedTicket.id, interaction.user.id, 'VOUCH_SENT_MODAL', {
        realizatorId,
        channelId: legitChannel.id,
        messageId: sentMsg.id,
      });

      // Zareaguj ikoną sukcesu pod Legit Checkiem wystawionym z modala
      await this.reactSuccessOnLegitCheck(guild, legitChannel, sentMsg);

      const updatedCount = await this.legitCounter?.recordVouch(legitChannel, { updateSticky: false });
      await this.refreshLegitCheckStickyMessage(legitChannel, guildConfig, updatedCount);

      const updated = this.db.getTicketById(guild.id, matchedTicket.id);
      await this.autoCloseTicketAfterVouch(
        guild,
        updated,
        guildConfig,
        interaction.user,
        'Legit Check wystawiony przez panel #legit-check'
      );

      const jumpUrl = `https://discord.com/channels/${guild.id}/${legitChannel.id}/${sentMsg.id}`;
      return { ok: true, jumpUrl, channelId: legitChannel.id };
    });

    return lock.acquired ? lock.result : { ok: false, error: 'Trwa przetwarzanie Twojego Legit Checka.' };
  }

  /**
   * Dodaje dowolnego członka serwera do bieżącego kanału ticketa (opcja "Dodaj osobę").
   */
  async handleAddUserToTicket(interaction, ticket, guildConfig, targetUser) {
    if (ticket.status === 'CLOSED') {
      return { ok: false, error: 'Nie można dodawać osób do zamkniętego ticketa.' };
    }
    if (!targetUser || targetUser.bot) {
      return { ok: false, error: 'Nie można dodać bota do ticketa.' };
    }

    const member = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (!member) {
      return { ok: false, error: 'Wybrany użytkownik nie znajduje się na tym serwerze.' };
    }

    await interaction.channel.permissionOverwrites.edit(targetUser.id, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true,
      AttachFiles: true,
      EmbedLinks: true,
    });

    this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'USER_ADDED', {
      targetId: targetUser.id,
    });

    const em = createEmojiResolver(interaction.guild);
    await interaction.channel.send({
      content: `${em.uiText('success')} <@${interaction.user.id}> dodał <@${targetUser.id}> do tego ticketa.`,
      allowedMentions: safeAllowedMentions({ users: [targetUser.id] }),
    });

    await this.refreshTicketMainMessage(interaction.channel, ticket);
    return { ok: true };
  }

  async handleNotifySeller(interaction, ticket, guildConfig) {
    if (ticket.status === 'CLOSED' || ticket.status === 'COMPLETED') {
      return { ok: false, error: 'Ten ticket jest już zakończony lub zamknięty.' };
    }

    const isCreator = interaction.user.id === ticket.creatorId;
    if (!isCreator && !isAdmin(interaction.member, guildConfig)) {
      return { ok: false, error: 'Tylko autor ticketa może użyć przycisku powiadomienia.' };
    }

    const now = Date.now();
    const elapsed = now - (ticket.lastNotifyAt || 0);
    if (elapsed < LIMITS.NOTIFY_SELLER_COOLDOWN_MS) {
      const remainingSec = Math.ceil((LIMITS.NOTIFY_SELLER_COOLDOWN_MS - elapsed) / 1000);
      const mins = Math.floor(remainingSec / 60);
      const secs = remainingSec % 60;
      return {
        ok: false,
        error: `Możesz ponownie powiadomić wymieniającego za **${mins}m ${secs}s**.`,
      };
    }

    this.db.updateLastNotify(ticket.guildId, ticket.id, now);
    this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'SELLER_NOTIFIED');

    let mention = '';
    const allowed = { users: [], roles: [] };
    if (ticket.claimedBy) {
      mention = `<@${ticket.claimedBy}>`;
      allowed.users.push(ticket.claimedBy);
    } else {
      const { allowedRoleIds } = this.resolveAccessRoleIds(
        interaction.guild,
        guildConfig,
        ticket.amountGrosze
      );
      if (allowedRoleIds.length > 0) {
        mention = allowedRoleIds.map((id) => `<@&${id}>`).join(' ');
        allowed.roles.push(...allowedRoleIds);
      } else {
        return { ok: false, error: 'Brak skonfigurowanej roli wymieniających lub ról limitowych (użyj `/setup`).' };
      }
    }

    const em = createEmojiResolver(interaction.guild);
    await interaction.channel.send({
      content: `${em.uiText('bell')} ${mention} — klient <@${ticket.creatorId}> oczekuje na odpowiedź!`,
      allowedMentions: safeAllowedMentions(allowed),
    });

    return { ok: true };
  }

  async handleCloseTicket(interaction, ticket, guildConfig, rawReason = '') {
    if (ticket.status === 'CLOSED') {
      return { ok: false, error: 'Ten ticket jest już zamykany lub zamknięty.' };
    }

    if (!canCloseTicket(interaction.member, ticket, guildConfig)) {
      return { ok: false, error: 'Nie masz uprawnień do zamknięcia tego ticketa.' };
    }

    const reason = sanitizeUserText(rawReason, 200) || 'Brak podanego powodu';

    const lock = await this.locks.runExclusive(`ticket:${ticket.id}`, async () => {
      this.raffleManager.cancelRaffle(ticket.id);

      const closed = this.db.closeTicket(ticket.guildId, ticket.id, interaction.user.id, reason);
      if (!closed) {
        return { ok: false, error: 'Ticket został już zamknięty.' };
      }

      await this.ephemeralTracker?.dismiss(`exchange:${ticket.id}`);

      await this.revokeLegitCheckWriteAccessIfDone(interaction.guild, guildConfig, ticket.creatorId);

      this.db.logAudit(ticket.guildId, ticket.id, interaction.user.id, 'TICKET_CLOSED', { reason });

      const updated = this.db.getTicketById(ticket.guildId, ticket.id);
      await this.refreshTicketMainMessage(interaction.channel, updated);

      let transcriptBuffer = null;
      let transcriptFileName = `transcript-ticket-${ticket.ticketNumber}.html`;
      try {
        const att = await generateTranscriptAttachment(interaction.channel, updated, {
          workerPool: this.workerPool,
        });
        transcriptBuffer = att.attachment;
        transcriptFileName = att.name;
      } catch (err) {
        this.logger.error(`Błąd generowania transkryptu dla ticketa #${ticket.ticketNumber}:`, err);
      }

      const logFiles = transcriptBuffer
        ? [new AttachmentBuilder(transcriptBuffer, { name: transcriptFileName })]
        : [];

      await this.sendLogNotification(
        interaction.guild,
        guildConfig,
        {
          title: `🔒 Zamknięto Ticket #${ticket.ticketNumber}`,
          color: COLORS.WARNING_RED,
          fields: [
            { name: 'Klient', value: `<@${ticket.creatorId}> (\`${ticket.creatorId}\`)`, inline: true },
            { name: 'Zamknął', value: `<@${interaction.user.id}>`, inline: true },
            {
              name: 'Wymieniający',
              value: ticket.claimedBy ? `<@${ticket.claimedBy}>` : '`Nieprzejęty`',
              inline: true,
            },
            { name: 'Powód', value: reason, inline: false },
          ],
        },
        logFiles
      );

      if (guildConfig.dmTranscripts) {
        const creatorUser = await this.client.users.fetch(ticket.creatorId).catch(() => null);
        if (creatorUser) {
          const dmEmbed = new EmbedBuilder()
            .setColor(COLORS.BRAND_PURPLE)
            .setTitle(`🔒 Ticket #${ticket.ticketNumber} został zamknięty`)
            .setDescription(
              [
                `> 🏠 **Serwer:** ${sanitizeUserText(interaction.guild.name, 100)}`,
                `> 👤 **Zamknięty przez:** <@${interaction.user.id}>`,
                `> 📝 **Powód:** ${reason}`,
              ].join('\n')
            )
            .setTimestamp();

          const dmFiles = transcriptBuffer
            ? [new AttachmentBuilder(transcriptBuffer, { name: transcriptFileName })]
            : [];

          await creatorUser
            .send({
              embeds: [dmEmbed],
              files: dmFiles,
              allowedMentions: safeAllowedMentions(),
            })
            .catch(() => { });
        }
      }

      // Jeśli powód zamknięcia to "Wymiana Zrealizowana", wyślij klientowi DM z przyciskiem otwierającym okienko opinii (1–5 ⭐)
      if (isExchangeCompletedReason(reason)) {
        await this.sendReviewPromptToClient(interaction.guild, updated, interaction.user);
      }

      const closingEmbed = new EmbedBuilder()
        .setColor(COLORS.WARNING_RED)
        .setDescription(
          `🔒 Ticket zostanie usunięty za **${LIMITS.CLOSE_DELETE_DELAY_MS / 1000}s**.\n**Zamknięty przez:** <@${interaction.user.id}>\n**Powód:** ${reason}`
        );

      await interaction.channel
        .send({
          embeds: [closingEmbed],
          allowedMentions: safeAllowedMentions(),
        })
        .catch(() => { });

      const channelToDelete = interaction.channel;
      const timer = setTimeout(() => {
        channelToDelete.delete(`Ticket #${ticket.ticketNumber} zamknięty przez ${interaction.user.tag}`).catch(() => { });
      }, LIMITS.CLOSE_DELETE_DELAY_MS);
      if (typeof timer.unref === 'function') timer.unref();

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Ten ticket jest już w trakcie zamykania.' };
    }
    return lock.result;
  }

  async reactSuccessOnLegitCheck(guild, legitChannel, sentMsg) {
    if (!sentMsg?.id) return;
    const em = createEmojiResolver(guild);
    const reactEmoji = em.uiComp('success');
    const emojiArg = typeof reactEmoji === 'string' ? reactEmoji : reactEmoji.id;

    const tryReact = async (emoji) => {
      if (typeof sentMsg.react === 'function') {
        return sentMsg.react(emoji);
      }
      if (typeof legitChannel?.messages?.react === 'function') {
        return legitChannel.messages.react(sentMsg.id, emoji);
      }
      const fetched = await legitChannel?.messages?.fetch?.(sentMsg.id).catch(() => null);
      if (fetched && typeof fetched.react === 'function') {
        return fetched.react(emoji);
      }
      return null;
    };

    await tryReact(emojiArg).catch(() => tryReact('✅').catch(() => {}));
  }

  async grantLegitCheckWriteAccess(guild, guildConfig, userId) {
    if (!guildConfig?.legitCheckChannelId || !userId) return;
    const legitCh =
      guild.channels.cache.get(guildConfig.legitCheckChannelId) ||
      (await guild.channels.fetch(guildConfig.legitCheckChannelId).catch(() => null));
    if (!legitCh || !legitCh.permissionOverwrites) return;
    await legitCh.permissionOverwrites
      .edit(userId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true })
      .catch(() => { });
  }

  async revokeLegitCheckWriteAccessIfDone(guild, guildConfig, userId) {
    if (!guildConfig?.legitCheckChannelId || !userId) return;
    const stillPending = this.db.getPendingVouchTicketsByCreator(guild.id, userId);
    if (stillPending.length > 0) return;

    const legitCh =
      guild.channels.cache.get(guildConfig.legitCheckChannelId) ||
      (await guild.channels.fetch(guildConfig.legitCheckChannelId).catch(() => null));
    if (!legitCh || !legitCh.permissionOverwrites) return;
    if (legitCh.permissionOverwrites.cache && !legitCh.permissionOverwrites.cache.has(userId)) {
      return;
    }
    await legitCh.permissionOverwrites.delete(userId).catch(() => { });
  }

  /**
   * Rozwiązuje kanał #opinie (z zapisanego ID lub auto-wykrywania po nazwie: opinie / recenzje).
   */
  async resolveReviewsChannel(guild, guildConfig) {
    if (!guild) return null;
    const cfg = guildConfig || this.db.getOrCreateGuildConfig(guild.id);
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

  /**
   * Wysyła do klienta na DM wiadomość z przyciskiem "⭐ Wystaw opinię" po oznaczeniu ticketa jako zrealizowany
   * (z deduplikacją w bazie danych, aby jeden ticket wysyłał DM maksymalnie raz).
   */
  async sendReviewPromptToClient(guild, ticket, closedByUser = null) {
    if (!guild || !ticket || !ticket.creatorId) return { ok: false, reason: 'invalid_args' };
    if (this.db.getReviewByTicket(guild.id, ticket.id)) {
      return { ok: false, reason: 'already_reviewed' };
    }

    const promptMetaKey = `review_prompt_sent:${guild.id}:${ticket.id}`;
    if (typeof this.db?.getMeta === 'function' && this.db.getMeta(promptMetaKey)) {
      return { ok: false, reason: 'already_sent' };
    }

    const creatorUser = await this.client.users.fetch(ticket.creatorId).catch(() => null);
    if (!creatorUser) return { ok: false, reason: 'user_not_found' };

    const exchangerId = ticket.claimedBy || ticket.completedBy || ticket.closedBy || closedByUser?.id || null;
    let exchangerLabel = null;
    if (exchangerId) {
      const exUser =
        (closedByUser && closedByUser.id === exchangerId ? closedByUser : null) ||
        (await this.client.users.fetch(exchangerId).catch(() => null));
      if (exUser) {
        exchangerLabel = exUser.globalName || exUser.username;
      }
    }

    const payload = buildReviewPromptDmPayload({
      guildName: guild.name,
      ticket,
      exchangerId,
      exchangerLabel,
      disabled: false,
    });

    try {
      await creatorUser.send({
        ...payload,
        allowedMentions: safeAllowedMentions(),
      });
      if (typeof this.db?.setMeta === 'function') {
        this.db.setMeta(promptMetaKey, String(Date.now()));
      }
      return { ok: true };
    } catch (err) {
      this.logger.warn(
        `Nie udało się wysłać DM z prośbą o opinię dla klienta ${ticket.creatorId} (Ticket #${ticket.ticketNumber}):`,
        err.message
      );
      return { ok: false, reason: err.message };
    }
  }

  /**
   * Przetwarza wysłane okienko (modal) opinii klienta (działa również z DM), zapisuje w SQLite i publikuje na #opinie.
   */
  async handleReviewModalSubmit(interaction, guildId, ticketId) {
    const ticket = this.db.getTicketById(guildId, ticketId);
    if (!ticket) {
      return { ok: false, error: 'Nie znaleziono tego ticketa.' };
    }

    if (ticket.creatorId !== interaction.user.id) {
      return { ok: false, error: 'Tylko osoba, która utworzyła ten ticket, może wystawić do niego opinię.' };
    }

    if (!isTicketEligibleForReview(ticket)) {
      return { ok: false, error: 'Opinia jest dostępna wyłącznie dla zrealizowanych wymian.' };
    }

    const parseRating = (fieldId) => {
      const raw = interaction.fields.getStringSelectValues(fieldId)?.[0];
      if (!/^[1-5]$/.test(String(raw ?? ''))) return null;
      return Number.parseInt(raw, 10);
    };

    const speedRating = parseRating('speed_rating');
    const flowRating = parseRating('flow_rating');
    const executionRating = parseRating('execution_rating');

    if (!speedRating || !flowRating || !executionRating) {
      return { ok: false, error: 'Wybierz wszystkie oceny od **1 do 5 gwiazdek**.' };
    }

    const rawComment = interaction.fields.getTextInputValue('comment') || '';
    const cleanComment = sanitizeUserText(rawComment, 500);

    const lock = await this.locks.runExclusive(`review:${guildId}:${ticketId}`, async () => {
      if (this.db.getReviewByTicket(guildId, ticketId)) {
        return { ok: false, error: 'Opinia dla tego ticketa została już wystawiona.' };
      }

      const guild =
        this.client.guilds.cache.get(guildId) ||
        (await this.client.guilds.fetch(guildId).catch(() => null));
      if (!guild) {
        return { ok: false, error: 'Bot nie jest już obecny na tym serwerze.' };
      }

      const guildConfig = this.db.getOrCreateGuildConfig(guild.id);
      const exchangerId = ticket.claimedBy || ticket.completedBy || ticket.closedBy || '0';
      const exchangerUser =
        exchangerId && exchangerId !== '0'
          ? await this.client.users.fetch(exchangerId).catch(() => null)
          : null;

      const reviewsChannel = await this.resolveReviewsChannel(guild, guildConfig);
      let sentMsg = null;

      if (reviewsChannel) {
        const reviewPayload = buildPublishedReviewPayload({
          ticket,
          authorUser: interaction.user,
          exchangerUser,
          exchangerId,
          speedRating,
          flowRating,
          executionRating,
          comment: cleanComment,
          guild,
        });

        sentMsg = await reviewsChannel
          .send({
            ...reviewPayload,
            allowedMentions: safeAllowedMentions(),
          })
          .catch((err) => {
            this.logger.error('Błąd publikowania opinii na kanale #opinie:', err);
            return null;
          });
      }

      const saved = this.db.createTicketReview({
        guildId: guild.id,
        ticketId: ticket.id,
        ticketNumber: ticket.ticketNumber,
        authorId: interaction.user.id,
        exchangerId,
        speedRating,
        flowRating,
        executionRating,
        comment: cleanComment || null,
        messageId: sentMsg?.id || null,
        channelId: reviewsChannel?.id || null,
      });

      if (!saved) {
        if (sentMsg) await sentMsg.delete().catch(() => {});
        return { ok: false, error: 'Opinia dla tego ticketa została już wcześniej zapisana.' };
      }

      this.db.logAudit(guild.id, ticket.id, interaction.user.id, 'REVIEW_SUBMITTED', {
        exchangerId,
        speedRating,
        flowRating,
        executionRating,
        hasComment: Boolean(cleanComment),
        channelId: reviewsChannel?.id || null,
        messageId: sentMsg?.id || null,
      });

      if (sentMsg && reviewsChannel) {
        await this.reviewsCounter?.recordReview(reviewsChannel);
      }

      // Zaktualizuj wiadomość DM z przyciskiem, aby oznaczyć ją jako wystawioną
      if (interaction.message && typeof interaction.message.edit === 'function') {
        const disabledPrompt = buildReviewPromptDmPayload({
          guildName: guild.name,
          ticket,
          exchangerId,
          exchangerLabel: exchangerUser ? exchangerUser.globalName || exchangerUser.username : null,
          disabled: true,
        });
        await interaction.message.edit(disabledPrompt).catch(() => {});
      }

      const jumpUrl =
        sentMsg && reviewsChannel
          ? `https://discord.com/channels/${guild.id}/${reviewsChannel.id}/${sentMsg.id}`
          : null;

      return {
        ok: true,
        published: Boolean(sentMsg),
        channelId: reviewsChannel?.id || null,
        jumpUrl,
      };
    });

    return lock.acquired
      ? lock.result
      : { ok: false, error: 'Trwa zapisywanie Twojej opinii — spróbuj ponownie za chwilę.' };
  }

  /**
   * Rozwiązuje kanał #powitalnia (z zapisanego ID lub auto-wykrywania po nazwie: powitalnia / witamy / welcome).
   */
  async resolveWelcomeChannel(guild, guildConfig) {
    if (!guild) return null;
    const cfg = guildConfig || this.db.getOrCreateGuildConfig(guild.id);
    let channel = null;

    if (cfg.welcomeChannelId) {
      channel =
        guild.channels.cache.get(cfg.welcomeChannelId) ||
        (await guild.channels.fetch(cfg.welcomeChannelId).catch(() => null));
    }

    if (!channel) {
      await guild.channels.fetch().catch(() => {});
      channel =
        findExistingChannelBySlug(guild, ChannelType.GuildText, 'powitalnia') ||
        findExistingChannelBySlug(guild, ChannelType.GuildText, 'witamy') ||
        findExistingChannelBySlug(guild, ChannelType.GuildText, 'welcome');
      if (channel && channel.id !== cfg.welcomeChannelId) {
        this.db.updateGuildConfig(guild.id, { welcomeChannelId: channel.id });
      }
    }

    return channel && channel.isTextBased() ? channel : null;
  }

  /**
   * Nadaje klientowi stałą rolę Customer po pomyślnie zakończonej wymianie.
   */
  async grantCustomerRole(guild, guildConfig, userId) {
    const roleId = guildConfig?.customerRoleId || FIXED_ROLES.CUSTOMER_ROLE_ID;
    if (!guild || !roleId || !userId) return false;

    const role = guild.roles?.cache?.get?.(roleId);
    if (!role || role.id === guild.id || role.managed) return false;

    const botMember =
      guild.members?.me ||
      (typeof guild.members?.fetchMe === 'function'
        ? await guild.members.fetchMe().catch(() => null)
        : null);
    if (botMember?.permissions && !botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return false;
    }
    if (botMember?.roles?.highest && role.position >= botMember.roles.highest.position) {
      return false;
    }

    const member =
      guild.members?.cache?.get?.(userId) ||
      (typeof guild.members?.fetch === 'function'
        ? await guild.members.fetch(userId).catch(() => null)
        : null);
    if (!member?.roles?.add || member.roles.cache?.has?.(roleId)) return false;

    try {
      await member.roles.add(roleId, 'Zakończona wymiana — automatyczna rola Customer');
      return true;
    } catch (err) {
      this.logger?.warn?.(
        `Nie udało się nadać roli Customer (${roleId}) użytkownikowi ${userId}:`,
        err.message
      );
      return false;
    }
  }

  /**
   * Wysyła kartę powitalną na #powitalnia, gdy nowy użytkownik dołączy na serwer.
   */
  async handleGuildMemberAdd(member) {
    if (!member || !member.guild || member.user?.bot) return;
    const guild = member.guild;
    const guildConfig = this.db.getOrCreateGuildConfig(guild.id);
    const welcomeChannel = await this.resolveWelcomeChannel(guild, guildConfig);
    if (!welcomeChannel) return;

    await guild.emojis.fetch().catch(() => {});
    const payload = buildWelcomeCardPayload({ member, guild });
    await welcomeChannel
      .send({
        ...payload,
        allowedMentions: safeAllowedMentions({ users: [member.id] }),
      })
      .catch((err) => {
        this.logger.warn(`Nie udało się wysłać wiadomości powitalnej na #${welcomeChannel.name}:`, err.message);
      });
  }

  async sendLogNotification(guild, guildConfig, embedSpec, files = []) {
    if (!guildConfig?.logChannelId) return;
    const logChannel =
      guild.channels.cache.get(guildConfig.logChannelId) ||
      (await guild.channels.fetch(guildConfig.logChannelId).catch(() => null));

    if (!logChannel || !logChannel.isTextBased()) return;

    const embed = new EmbedBuilder()
      .setColor(embedSpec.color || COLORS.BRAND_PURPLE)
      .setTitle(embedSpec.title)
      .addFields(embedSpec.fields || [])
      .setTimestamp();

    await logChannel
      .send({
        embeds: [embed],
        files,
        allowedMentions: safeAllowedMentions(),
      })
      .catch((err) => {
        this.logger.warn('Nie udało się wysłać logu na kanał logów:', err.message);
      });
  }
}

module.exports = { TicketService };
