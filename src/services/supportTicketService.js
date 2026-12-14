'use strict';

const {
  AttachmentBuilder,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');
const { COLORS, LIMITS } = require('../../config/defaults');
const {
  buildSafeChannelName,
  safeAllowedMentions,
  sanitizeUserText,
} = require('../security/sanitize');
const {
  canActAsSupportClaimer,
  canCloseSupportTicket,
  isAdmin,
  isSupportStaff,
} = require('../security/permissions');
const { createEmojiResolver } = require('./emojiResolver');
const {
  buildSupportClaimedPayload,
  buildSupportSummaryComponents,
} = require('./ui');
const { generateTranscriptAttachment } = require('./transcript');
const { findExistingChannelBySlug } = require('./serverSetup');

/**
 * Oddzielny, niezależny system ticketów pomocy ("Chciałbym otrzymać pomoc."):
 * - własna tabela SQLite (support_tickets) i osobna numeracja (pomoc-1, pomoc-2, ...)
 * - osobny limit otwartych ticketów (nie blokuje wymian ani nie miesza się ze statystykami wymian)
 * - dostęp dla: Administracja + osobna rola Moderatora (supportRoleId) + Realizatorzy (sellerRoleId), bez ról limitowych
 * - brak losowania przejęcia, brak oznaczania wymiany, brak Legit Check i brak prośby o opinię wymiany
 * - dedykowane komunikaty (Zgłaszający / Moderator / Obsługujący) i opcjonalny osobny kanał logów pomocy.
 */
class SupportTicketService {
  constructor({ client, db, logger, locks, workerPool = null }) {
    this.client = client;
    this.db = db;
    this.logger = logger;
    this.locks = locks;
    this.workerPool = workerPool;
  }

  formatSupportChannelName(ticketNumber) {
    return buildSafeChannelName(['pomoc', String(ticketNumber)]);
  }

  resolveSupportCategoryId(guild, guildConfig) {
    if (guildConfig.otherCategoryId && guild?.channels?.cache) {
      const ch = guild.channels.cache.get(guildConfig.otherCategoryId);
      if (ch && ch.type === ChannelType.GuildCategory) {
        return ch.id;
      }
    }

    const autoSupport = findExistingChannelBySlug(guild, ChannelType.GuildCategory, 'pomoc');
    if (autoSupport) {
      return autoSupport.id;
    }

    if (guildConfig.defaultCategoryId && guild?.channels?.cache) {
      const fallback = guild.channels.cache.get(guildConfig.defaultCategoryId);
      if (fallback && fallback.type === ChannelType.GuildCategory) {
        return fallback.id;
      }
    }
    return null;
  }

  /**
   * Role mające dostęp do ticketów pomocy:
   * - osobna rola Moderatora (supportRoleId)
   * - rola Realizatora (sellerRoleId)
   * - rola Administratora (adminRoleId) — dodawana z ManageMessages
   * Nigdy nie dodaje ról limitowych (limit 20/50/100/200/NO LIMIT).
   */
  resolveSupportStaffRoleIds(guild, guildConfig) {
    const staffRoleIds = [];
    const seen = new Set();

    const addIfValid = (roleId) => {
      if (!roleId || seen.has(roleId) || roleId === guild.roles.everyone.id) return;
      if (!guild.roles.cache.has(roleId)) return;
      seen.add(roleId);
      staffRoleIds.push(roleId);
    };

    addIfValid(guildConfig.supportRoleId);
    addIfValid(guildConfig.sellerRoleId);

    // Fallback przed konfiguracją /setup: wykryj role Moderator/Support po nazwie
    if (!guildConfig.supportRoleId && guild.roles?.cache) {
      for (const role of guild.roles.cache.values()) {
        if (role.id === guild.roles.everyone.id || role.managed) continue;
        if (/^@?(?:moderator|support|pomoc)/i.test(role.name)) {
          addIfValid(role.id);
        }
      }
    }

    return staffRoleIds;
  }

  buildSupportChannelOverwrites(guild, creatorId, guildConfig) {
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

    const addedIds = new Set(overwrites.map((o) => o.id));
    const staffRoleIds = this.resolveSupportStaffRoleIds(guild, guildConfig);

    for (const roleId of staffRoleIds) {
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

  buildSupportMentionHeader(guild, guildConfig, ticket) {
    const roleIds = [...this.resolveSupportStaffRoleIds(guild, guildConfig)];
    if (
      guildConfig.adminRoleId &&
      !roleIds.includes(guildConfig.adminRoleId) &&
      guild.roles.cache.has(guildConfig.adminRoleId)
    ) {
      roleIds.push(guildConfig.adminRoleId);
    }

    const parts = roleIds.map((id) => `<@&${id}>`);
    parts.push(`<@${ticket.creatorId}>`);

    return {
      mentionLine: parts.join(' '),
      allowedRoleIds: roleIds,
    };
  }

  async hideSupportChannelFromOtherStaff(channel, guildConfig) {
    const guild = channel.guild;
    const rolesToHide = new Set(this.resolveSupportStaffRoleIds(guild, guildConfig));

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
        .catch(() => {});
    }
  }

  async restoreSupportChannelRolePermissions(channel, guildConfig) {
    const guild = channel.guild;
    const staffRoleIds = this.resolveSupportStaffRoleIds(guild, guildConfig);
    for (const roleId of staffRoleIds) {
      await channel.permissionOverwrites
        .edit(roleId, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true,
          EmbedLinks: true,
        })
        .catch(() => {});
    }
  }

  async createSupportTicketFromModal(interaction) {
    const guild = interaction.guild;
    const user = interaction.user;

    if (!guild) {
      return { ok: false, error: 'Tickety pomocy działają wyłącznie na serwerze.' };
    }

    const bl = this.db.getBlacklistEntry(guild.id, user.id);
    if (bl) {
      return {
        ok: false,
        error: `Nie możesz otwierać ticketów (jesteś na czarnej liście).\n**Powód:** ${sanitizeUserText(bl.reason || 'Brak powodu', 200)}`,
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
          'Bot nie posiada wymaganych uprawnień (**Zarządzanie kanałami** oraz **Zarządzanie rolami**), aby utworzyć prywatny kanał pomocy.',
      };
    }

    const subject = sanitizeUserText(interaction.fields.getTextInputValue('subject'), 100);
    const details = sanitizeUserText(interaction.fields.getTextInputValue('details'), 1000);
    if (subject.length < 3 || details.length < 5) {
      return { ok: false, error: 'Wypełnij poprawnie temat oraz opis sprawy.' };
    }

    const lockKey = `create_support:${guild.id}:${user.id}`;
    const locked = await this.locks.runExclusive(lockKey, async () => {
      const guildConfig = this.db.getOrCreateGuildConfig(guild.id);
      const maxOpen = Math.max(1, Number(guildConfig.maxOpenTickets) || LIMITS.DEFAULT_MAX_OPEN_TICKETS_PER_USER);
      const currentOpen = this.db.countOpenSupportTicketsByCreator(guild.id, user.id);

      if (currentOpen >= maxOpen) {
        return {
          ok: false,
          error: `Masz już maksymalną liczbę otwartych ticketów pomocy (**${currentOpen}/${maxOpen}**). Zamknij poprzedni ticket pomocy, aby otworzyć nowy.`,
        };
      }

      const ticketNumber = this.db.nextSupportTicketNumber(guild.id);
      const channelName = this.formatSupportChannelName(ticketNumber);
      const parentId = this.resolveSupportCategoryId(guild, guildConfig);
      const permissionOverwrites = this.buildSupportChannelOverwrites(guild, user.id, guildConfig);

      const channel = await guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        parent: parentId || undefined,
        topic: `Pomoc #${ticketNumber} | Zgłaszający: ${user.id}`,
        permissionOverwrites,
        reason: `Utworzono ticket pomocy #${ticketNumber} przez ${user.tag} (${user.id})`,
      });

      let ticket;
      try {
        ticket = this.db.createSupportTicket({
          guildId: guild.id,
          ticketNumber,
          channelId: channel.id,
          creatorId: user.id,
          subject,
          details,
        });

        const { mentionLine, allowedRoleIds } = this.buildSupportMentionHeader(guild, guildConfig, ticket);
        const components = buildSupportSummaryComponents(ticket, { mentionLine, guild });

        const mainMsg = await channel.send({
          components,
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: safeAllowedMentions({
            users: [user.id],
            roles: allowedRoleIds,
          }),
        });

        this.db.updateSupportTicketMessage(guild.id, ticket.id, mainMsg.id);
        this.db.logAudit(guild.id, null, user.id, 'SUPPORT_TICKET_CREATED', {
          supportTicketId: ticket.id,
          ticketNumber,
          subject,
        });

        return { ok: true, ticket, channel };
      } catch (err) {
        await channel.delete('Rollback po błędzie tworzenia ticketa pomocy').catch(() => {});
        if (ticket) {
          this.db.closeSupportTicket(guild.id, ticket.id, this.client.user?.id || 'system', 'Rollback błędu tworzenia');
        }
        throw err;
      }
    });

    if (!locked.acquired) {
      return { ok: false, error: 'Twój ticket pomocy jest właśnie tworzony — poczekaj chwilę.' };
    }

    return locked.result;
  }

  async refreshSupportMainMessage(channel, ticket) {
    if (!ticket?.mainMessageId || !channel) return;
    try {
      const guildConfig = this.db.getOrCreateGuildConfig(ticket.guildId);
      const { mentionLine } = this.buildSupportMentionHeader(channel.guild, guildConfig, ticket);
      const msg = await channel.messages.fetch(ticket.mainMessageId);
      await msg.edit({
        components: buildSupportSummaryComponents(ticket, { mentionLine, guild: channel.guild }),
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: safeAllowedMentions(),
      });
    } catch (err) {
      this.logger.warn(`Nie udało się odświeżyć wiadomości ticketa pomocy #${ticket.ticketNumber}:`, err.message);
    }
  }

  async handleSupportClaim(interaction, ticket, guildConfig) {
    if (!isSupportStaff(interaction.member, guildConfig)) {
      return {
        ok: false,
        error: 'Tylko **Moderator**, **Realizator** lub **Administracja** mogą przejmować tickety pomocy.',
      };
    }

    if (ticket.creatorId === interaction.member.id) {
      return { ok: false, error: 'Nie możesz przejąć własnego ticketa pomocy.' };
    }

    if (ticket.status !== 'OPEN' || ticket.claimedBy) {
      return { ok: false, error: 'Ten ticket pomocy jest już przejęty lub zamknięty.' };
    }

    const lock = await this.locks.runExclusive(`support:${ticket.id}`, async () => {
      const fresh = this.db.getSupportTicketById(ticket.guildId, ticket.id);
      if (!fresh || fresh.status !== 'OPEN' || fresh.claimedBy) {
        return { ok: false, error: 'Ten ticket pomocy jest już przejęty lub zamknięty.' };
      }

      const claimed = this.db.claimSupportTicket(ticket.guildId, ticket.id, interaction.member.id);
      if (!claimed) {
        return { ok: false, error: 'Ten ticket pomocy jest już przejęty lub zamknięty.' };
      }

      this.db.logAudit(ticket.guildId, null, interaction.member.id, 'SUPPORT_TICKET_CLAIMED', {
        supportTicketId: ticket.id,
        ticketNumber: ticket.ticketNumber,
      });

      const updated = this.db.getSupportTicketById(ticket.guildId, ticket.id);
      await this.refreshSupportMainMessage(interaction.channel, updated);

      // 1. Jawny dostęp dla przejmującego moderatora / obsługi
      await interaction.channel.permissionOverwrites
        .edit(interaction.member.id, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true,
          EmbedLinks: true,
        })
        .catch(() => {});

      // 2. Odetnij widoczność pozostałym członkom obsługi (zostaje przejmujący, zgłaszający i Administracja)
      await this.hideSupportChannelFromOtherStaff(interaction.channel, guildConfig);

      const claimedPayload = buildSupportClaimedPayload({
        ticket: updated,
        claimerId: interaction.member.id,
        guild: interaction.channel.guild,
      });

      await interaction.channel
        .send({
          ...claimedPayload,
          allowedMentions: safeAllowedMentions({ users: [updated.creatorId, interaction.member.id] }),
        })
        .catch(() => {});

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Na tym tickecie pomocy wykonywana jest właśnie inna operacja.' };
    }
    return lock.result;
  }

  async handleSupportUnclaim(interaction, ticket, guildConfig) {
    if (!ticket.claimedBy) {
      return { ok: false, error: 'Ten ticket pomocy nie jest obecnie przez nikogo przejęty.' };
    }

    if (!canActAsSupportClaimer(interaction.member, ticket, guildConfig)) {
      return {
        ok: false,
        error: 'Tylko moderator/obsługa, który przejął ten ticket, lub Administrator może go odprzejmować.',
      };
    }

    const lock = await this.locks.runExclusive(`support:${ticket.id}`, async () => {
      const prevClaimer = ticket.claimedBy;
      const ok = this.db.unclaimSupportTicket(ticket.guildId, ticket.id);
      if (!ok) {
        return { ok: false, error: 'Nie udało się odprzejmować ticketa pomocy (status uległ zmianie).' };
      }

      this.db.logAudit(ticket.guildId, null, interaction.user.id, 'SUPPORT_TICKET_UNCLAIMED', {
        supportTicketId: ticket.id,
        previousClaimer: prevClaimer,
      });

      const updated = this.db.getSupportTicketById(ticket.guildId, ticket.id);
      await this.refreshSupportMainMessage(interaction.channel, updated);

      await this.restoreSupportChannelRolePermissions(interaction.channel, guildConfig);

      if (prevClaimer && prevClaimer !== ticket.creatorId) {
        await interaction.channel.permissionOverwrites.delete(prevClaimer).catch(() => {});
      }

      const em = createEmojiResolver(interaction.guild);
      const embed = new EmbedBuilder()
        .setColor(COLORS.WARN_YELLOW)
        .setDescription(
          `${em.uiText('hammer')} Ticket pomocy został odprzejęty przez <@${interaction.user.id}> i ponownie oczekuje na moderatora.`
        );

      await interaction.channel.send({
        embeds: [embed],
        allowedMentions: safeAllowedMentions(),
      });

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Na tym tickecie pomocy wykonywana jest właśnie inna operacja.' };
    }
    return lock.result;
  }

  async handleSupportAddUser(interaction, ticket, guildConfig, targetUser) {
    if (ticket.status === 'CLOSED') {
      return { ok: false, error: 'Nie można dodawać osób do zamkniętego ticketa pomocy.' };
    }
    if (!isSupportStaff(interaction.member, guildConfig)) {
      return {
        ok: false,
        error: 'Tylko **Moderator**, **Realizator** lub **Administracja** mogą dodawać osoby do ticketa pomocy.',
      };
    }
    if (!targetUser || targetUser.bot) {
      return { ok: false, error: 'Nie można dodać bota do ticketa pomocy.' };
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

    this.db.logAudit(ticket.guildId, null, interaction.user.id, 'SUPPORT_USER_ADDED', {
      supportTicketId: ticket.id,
      targetId: targetUser.id,
    });

    const em = createEmojiResolver(interaction.guild);
    await interaction.channel.send({
      content: `${em.uiText('success')} <@${interaction.user.id}> dodał <@${targetUser.id}> do tego ticketa pomocy.`,
      allowedMentions: safeAllowedMentions({ users: [targetUser.id] }),
    });

    await this.refreshSupportMainMessage(interaction.channel, ticket);
    return { ok: true };
  }

  async handleSupportNotify(interaction, ticket, guildConfig) {
    if (ticket.status === 'CLOSED') {
      return { ok: false, error: 'Ten ticket pomocy jest już zamknięty.' };
    }

    const isCreator = interaction.user.id === ticket.creatorId;
    if (!isCreator && !isAdmin(interaction.member, guildConfig)) {
      return { ok: false, error: 'Tylko zgłaszający (autor ticketa) może powiadomić moderatora.' };
    }

    const now = Date.now();
    const elapsed = now - (ticket.lastNotifyAt || 0);
    if (elapsed < LIMITS.NOTIFY_SELLER_COOLDOWN_MS) {
      const remainingSec = Math.ceil((LIMITS.NOTIFY_SELLER_COOLDOWN_MS - elapsed) / 1000);
      const mins = Math.floor(remainingSec / 60);
      const secs = remainingSec % 60;
      return {
        ok: false,
        error: `Możesz ponownie powiadomić moderatora za **${mins}m ${secs}s**.`,
      };
    }

    this.db.updateSupportLastNotify(ticket.guildId, ticket.id, now);
    this.db.logAudit(ticket.guildId, null, interaction.user.id, 'SUPPORT_STAFF_NOTIFIED', {
      supportTicketId: ticket.id,
    });

    let mention = '';
    const allowed = { users: [], roles: [] };
    if (ticket.claimedBy) {
      mention = `<@${ticket.claimedBy}>`;
      allowed.users.push(ticket.claimedBy);
    } else {
      const { allowedRoleIds } = this.buildSupportMentionHeader(interaction.guild, guildConfig, ticket);
      if (allowedRoleIds.length > 0) {
        mention = allowedRoleIds.map((id) => `<@&${id}>`).join(' ');
        allowed.roles.push(...allowedRoleIds);
      } else {
        return {
          ok: false,
          error: 'Brak skonfigurowanej roli Moderatora, Realizatora ani Administratora (użyj `/setup configure`).',
        };
      }
    }

    const em = createEmojiResolver(interaction.guild);
    await interaction.channel.send({
      content: `${em.uiText('bell')} ${mention} — zgłaszający <@${ticket.creatorId}> oczekuje na odpowiedź moderatora!`,
      allowedMentions: safeAllowedMentions(allowed),
    });

    return { ok: true };
  }

  async handleSupportClose(interaction, ticket, guildConfig, rawReason = '') {
    if (ticket.status === 'CLOSED') {
      return { ok: false, error: 'Ten ticket pomocy jest już zamykany lub zamknięty.' };
    }

    if (!canCloseSupportTicket(interaction.member, ticket, guildConfig)) {
      return {
        ok: false,
        error: 'Tylko przejmujący **Moderator / Obsługa** lub **Administracja** może zamknąć ten ticket pomocy.',
      };
    }

    const reason = sanitizeUserText(rawReason, 200) || 'Sprawa zakończona';

    const lock = await this.locks.runExclusive(`support:${ticket.id}`, async () => {
      const closed = this.db.closeSupportTicket(ticket.guildId, ticket.id, interaction.user.id, reason);
      if (!closed) {
        return { ok: false, error: 'Ticket pomocy został już zamknięty.' };
      }

      this.db.logAudit(ticket.guildId, null, interaction.user.id, 'SUPPORT_TICKET_CLOSED', {
        supportTicketId: ticket.id,
        ticketNumber: ticket.ticketNumber,
        reason,
      });

      const updated = this.db.getSupportTicketById(ticket.guildId, ticket.id);
      await this.refreshSupportMainMessage(interaction.channel, updated);

      let transcriptBuffer = null;
      let transcriptFileName = `transcript-pomoc-${ticket.ticketNumber}.html`;
      try {
        const att = await generateTranscriptAttachment(interaction.channel, updated, {
          workerPool: this.workerPool,
        });
        transcriptBuffer = att.attachment;
        transcriptFileName = att.name;
      } catch (err) {
        this.logger.error(`Błąd generowania transkryptu ticketa pomocy #${ticket.ticketNumber}:`, err);
      }

      const logFiles = transcriptBuffer
        ? [new AttachmentBuilder(transcriptBuffer, { name: transcriptFileName })]
        : [];

      await this.sendSupportLogNotification(
        interaction.guild,
        guildConfig,
        {
          title: `🔒 Zamknięto Ticket Pomocy #${ticket.ticketNumber}`,
          color: COLORS.WARNING_RED,
          fields: [
            { name: 'Zgłaszający', value: `<@${ticket.creatorId}> (\`${ticket.creatorId}\`)`, inline: true },
            { name: 'Zamknął', value: `<@${interaction.user.id}>`, inline: true },
            {
              name: 'Obsługujący',
              value: ticket.claimedBy ? `<@${ticket.claimedBy}>` : '`Nieprzejęty`',
              inline: true,
            },
            { name: 'Temat', value: sanitizeUserText(ticket.subject || 'Brak tematu', 120), inline: false },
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
            .setTitle(`🔒 Ticket pomocy #${ticket.ticketNumber} został zamknięty`)
            .setDescription(
              [
                `> 🏠 **Serwer:** ${sanitizeUserText(interaction.guild.name, 100)}`,
                `> 📌 **Temat:** ${sanitizeUserText(ticket.subject || 'Brak tematu', 120)}`,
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
            .catch(() => {});
        }
      }

      const closingEmbed = new EmbedBuilder()
        .setColor(COLORS.WARNING_RED)
        .setDescription(
          `🔒 Ticket pomocy zostanie usunięty za **${LIMITS.CLOSE_DELETE_DELAY_MS / 1000}s**.\n**Zamknięty przez:** <@${interaction.user.id}>\n**Powód:** ${reason}`
        );

      await interaction.channel
        .send({
          embeds: [closingEmbed],
          allowedMentions: safeAllowedMentions(),
        })
        .catch(() => {});

      const channelToDelete = interaction.channel;
      const timer = setTimeout(() => {
        channelToDelete
          .delete(`Ticket pomocy #${ticket.ticketNumber} zamknięty przez ${interaction.user.tag}`)
          .catch(() => {});
      }, LIMITS.CLOSE_DELETE_DELAY_MS);
      if (typeof timer.unref === 'function') timer.unref();

      return { ok: true };
    });

    if (!lock.acquired) {
      return { ok: false, error: 'Ten ticket pomocy jest już w trakcie zamykania.' };
    }
    return lock.result;
  }

  async sendSupportLogNotification(guild, guildConfig, embedSpec, files = []) {
    const targetLogId = guildConfig?.supportLogChannelId || guildConfig?.logChannelId;
    if (!targetLogId) return;

    const logChannel =
      guild.channels.cache.get(targetLogId) ||
      (await guild.channels.fetch(targetLogId).catch(() => null));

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
        this.logger.warn('Nie udało się wysłać logu ticketa pomocy:', err.message);
      });
  }
}

module.exports = { SupportTicketService };
