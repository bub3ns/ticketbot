'use strict';

const {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { COLORS, CATEGORY_MAP } = require('../../config/defaults');
const { isAdmin, isSeller, isSupportStaff } = require('../security/permissions');
const { formatPln, safeAllowedMentions, sanitizeUserText } = require('../security/sanitize');
const { generateTranscriptAttachment } = require('../services/transcript');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Narzędzia zarządzania ticketami oraz czarna lista')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Dodaje użytkownika do bieżącego ticketa (Realizator/Admin)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Użytkownik do dodania').setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Usuwa użytkownika z bieżącego ticketa (Realizator/Admin)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Użytkownik do usunięcia').setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('info').setDescription('Wyświetla szczegóły techniczne bieżącego ticketa')
    )
    .addSubcommand((sub) =>
      sub
        .setName('transcript')
        .setDescription('Eksportuje bezpieczny transkrypt HTML bieżącego ticketa (Realizator/Admin)')
    )
    .addSubcommand((sub) =>
      sub
        .setName('force-close')
        .setDescription('Wymusza zamknięcie ticketa (wyłącznie Administrator)')
        .addStringOption((opt) =>
          opt.setName('powod').setDescription('Powód zamknięcia').setMaxLength(200)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('blacklist-add')
        .setDescription('Blokuje użytkownikowi możliwość otwierania ticketów (Admin)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Użytkownik do zablokowania').setRequired(true)
        )
        .addStringOption((opt) =>
          opt.setName('powod').setDescription('Powód blokady').setMaxLength(200)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('blacklist-remove')
        .setDescription('Usuwa użytkownika z czarnej listy ticketów (Admin)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Użytkownik do odblokowania').setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('blacklist-list').setDescription('Wyświetla czarną listę użytkowników ticketów (Admin)')
    ),

  async execute(interaction, ctx) {
    const guildConfig = ctx.db.getOrCreateGuildConfig(interaction.guildId);
    const sub = interaction.options.getSubcommand();

    // Podkomendy czarnej listy (działają z dowolnego kanału dla Admina)
    if (sub.startsWith('blacklist-')) {
      if (!isAdmin(interaction.member, guildConfig)) {
        return interaction.reply({
          content: '❌ Tylko Administrator może zarządzać czarną listą.',
          flags: MessageFlags.Ephemeral,
        });
      }

      if (sub === 'blacklist-add') {
        const target = interaction.options.getUser('uzytkownik', true);
        if (target.bot || target.id === interaction.user.id || target.id === interaction.guild.ownerId) {
          return interaction.reply({
            content: '❌ Nie można dodać bota, samego siebie ani właściciela serwera do czarnej listy.',
            flags: MessageFlags.Ephemeral,
          });
        }
        const targetMember = await interaction.guild.members.fetch(target.id).catch(() => null);
        if (targetMember && isAdmin(targetMember, guildConfig)) {
          return interaction.reply({
            content: '❌ Nie można dodać Administratora do czarnej listy.',
            flags: MessageFlags.Ephemeral,
          });
        }
        const reason = sanitizeUserText(interaction.options.getString('powod') || 'Naruszenie regulaminu', 200);
        ctx.db.addBlacklist(interaction.guildId, target.id, reason, interaction.user.id);
        ctx.db.logAudit(interaction.guildId, null, interaction.user.id, 'BLACKLIST_ADD', {
          targetId: target.id,
          reason,
        });
        return interaction.reply({
          content: `🚫 Dodano <@${target.id}> do czarnej listy ticketów.\n**Powód:** ${reason}`,
          flags: MessageFlags.Ephemeral,
        });
      }

      if (sub === 'blacklist-remove') {
        const target = interaction.options.getUser('uzytkownik', true);
        const removed = ctx.db.removeBlacklist(interaction.guildId, target.id);
        if (removed) {
          ctx.db.logAudit(interaction.guildId, null, interaction.user.id, 'BLACKLIST_REMOVE', {
            targetId: target.id,
          });
        }
        return interaction.reply({
          content: removed
            ? `✅ Usunięto <@${target.id}> z czarnej listy ticketów.`
            : `ℹ️ Użytkownik <@${target.id}> nie znajduje się na czarnej liście.`,
          flags: MessageFlags.Ephemeral,
        });
      }

      const rows = ctx.db.listBlacklist(interaction.guildId);
      const description =
        rows.length > 0
          ? rows
              .map(
                (r) =>
                  `» <@${r.userId}> — ${sanitizeUserText(r.reason || 'Brak powodu', 120)} (<t:${Math.floor(r.createdAt / 1000)}:R>${
                    r.expiresAt ? `, wygasa <t:${Math.floor(r.expiresAt / 1000)}:R>` : ', stała'
                  })`
              )
              .join('\n')
          : 'Czarna lista jest pusta.';

      const embed = new EmbedBuilder()
        .setColor(COLORS.BRAND_PURPLE)
        .setTitle('🚫 Czarna Lista Ticketów')
        .setDescription(description)
        .setTimestamp();

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    // Podkomendy wymagające bycia na kanale ticketa (wymiany lub oddzielnego ticketa pomocy)
    const exchangeTicket = ctx.db.getTicketByChannel(interaction.guildId, interaction.channelId);
    const supportTicket = exchangeTicket
      ? null
      : ctx.db.getSupportTicketByChannel(interaction.guildId, interaction.channelId);
    const ticket = exchangeTicket || supportTicket;
    const isSupportChannel = Boolean(supportTicket) || ticket?.categoryType === 'support';

    if (!ticket) {
      return interaction.reply({
        content: '❌ Ta komenda może zostać użyta wyłącznie wewnątrz kanału ticketa.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const canManageThisChannel = isSupportChannel
      ? isSupportStaff(interaction.member, guildConfig)
      : isSeller(interaction.member, guildConfig);

    if (sub === 'info') {
      if (!canManageThisChannel && interaction.user.id !== ticket.creatorId) {
        return interaction.reply({ content: '❌ Brak uprawnień.', flags: MessageFlags.Ephemeral });
      }

      if (isSupportChannel) {
        const embed = new EmbedBuilder()
          .setColor(COLORS.BRAND_PURPLE)
          .setTitle(`Ticket Pomocy #${ticket.ticketNumber}`)
          .addFields(
            { name: 'Status', value: `\`${ticket.status}\``, inline: true },
            { name: 'System', value: '`Pomoc`', inline: true },
            { name: 'Zgłaszający', value: `<@${ticket.creatorId}>`, inline: true },
            {
              name: 'Obsługujący',
              value: ticket.claimedBy ? `<@${ticket.claimedBy}>` : '`Oczekuje na moderatora`',
              inline: true,
            },
            {
              name: 'Temat',
              value: sanitizeUserText(ticket.subject || 'Brak tematu', 120),
              inline: true,
            },
            {
              name: 'Utworzono',
              value: `<t:${Math.floor(ticket.createdAt / 1000)}:R>`,
              inline: true,
            }
          );

        return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      }

      const category = CATEGORY_MAP.get(ticket.categoryType);
      const embed = new EmbedBuilder()
        .setColor(COLORS.BRAND_PURPLE)
        .setTitle(`Ticket #${ticket.ticketNumber}`)
        .addFields(
          { name: 'Status', value: `\`${ticket.status}\``, inline: true },
          { name: 'Kategoria', value: `\`${category?.title || ticket.categoryType}\``, inline: true },
          { name: 'Klient', value: `<@${ticket.creatorId}>`, inline: true },
          {
            name: 'Realizator',
            value: ticket.claimedBy ? `<@${ticket.claimedBy}>` : '`Nieprzejęty`',
            inline: true,
          },
          {
            name: 'Kwota (PLN)',
            value: ticket.amountGrosze ? `\`${formatPln(ticket.amountGrosze)} PLN\`` : '`—`',
            inline: true,
          },
          {
            name: 'Utworzono',
            value: `<t:${Math.floor(ticket.createdAt / 1000)}:R>`,
            inline: true,
          }
        );

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'transcript') {
      if (!canManageThisChannel) {
        return interaction.reply({
          content: isSupportChannel
            ? '❌ Tylko Moderatorzy, Realizatorzy i Administratorzy mogą eksportować transkrypt ticketa pomocy.'
            : '❌ Tylko Realizatorzy i Administratorzy mogą eksportować transkrypt.',
          flags: MessageFlags.Ephemeral,
        });
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const attachment = await generateTranscriptAttachment(interaction.channel, ticket, {
        workerPool: ctx.workerPool,
      });
      ctx.db.logAudit(
        interaction.guildId,
        supportTicket ? null : ticket.id,
        interaction.user.id,
        supportTicket ? 'SUPPORT_TRANSCRIPT_EXPORTED' : 'TRANSCRIPT_EXPORTED',
        supportTicket ? { supportTicketId: ticket.id } : null
      );
      return interaction.editReply({
        content: `📄 Wygenerowano transkrypt dla ${isSupportChannel ? 'ticketa pomocy' : 'ticketa'} **#${ticket.ticketNumber}**:`,
        files: [attachment],
      });
    }

    if (sub === 'force-close') {
      if (!isAdmin(interaction.member, guildConfig)) {
        return interaction.reply({
          content: '❌ Tylko Administrator może użyć `/ticket force-close`.',
          flags: MessageFlags.Ephemeral,
        });
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const reason = interaction.options.getString('powod') || 'Wymuszone zamknięcie przez Administrację';
      const result = supportTicket
        ? await ctx.supportTicketService.handleSupportClose(interaction, supportTicket, guildConfig, reason)
        : await ctx.ticketService.handleCloseTicket(interaction, ticket, guildConfig, reason);
      return interaction.editReply({
        content: result.ok ? '✅ Ticket został zamknięty.' : `❌ ${result.error}`,
      });
    }

    if (!canManageThisChannel) {
      return interaction.reply({
        content: isSupportChannel
          ? '❌ Tylko Moderatorzy, Realizatorzy i Administratorzy mogą dodawać lub usuwać osoby z ticketa pomocy.'
          : '❌ Tylko Realizatorzy i Administratorzy mogą dodawać lub usuwać osoby z ticketa.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const target = interaction.options.getUser('uzytkownik', true);
    if (target.bot) {
      return interaction.reply({
        content: '❌ Nie można modyfikować uprawnień botów tą komendą.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'add') {
      await interaction.channel.permissionOverwrites.edit(target.id, {
        ViewChannel: true,
        SendMessages: true,
        ReadMessageHistory: true,
        AttachFiles: true,
        EmbedLinks: true,
      });
      ctx.db.logAudit(
        interaction.guildId,
        supportTicket ? null : ticket.id,
        interaction.user.id,
        supportTicket ? 'SUPPORT_USER_ADDED' : 'USER_ADDED',
        supportTicket ? { supportTicketId: ticket.id, targetId: target.id } : { targetId: target.id }
      );
      return interaction.reply({
        content: `✅ Dodano <@${target.id}> do tego ${isSupportChannel ? 'ticketa pomocy' : 'ticketa'}.`,
        allowedMentions: safeAllowedMentions({ users: [target.id] }),
      });
    }

    if (sub === 'remove') {
      if (target.id === ticket.creatorId) {
        return interaction.reply({
          content: '❌ Nie można usunąć autora ticketa.',
          flags: MessageFlags.Ephemeral,
        });
      }
      const targetMember = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (targetMember && (targetMember.permissions.has(PermissionFlagsBits.Administrator) || isAdmin(targetMember, guildConfig))) {
        return interaction.reply({
          content: '❌ Nie można usunąć Administratora z ticketa.',
          flags: MessageFlags.Ephemeral,
        });
      }

      await interaction.channel.permissionOverwrites.delete(target.id).catch(() => {});
      ctx.db.logAudit(
        interaction.guildId,
        supportTicket ? null : ticket.id,
        interaction.user.id,
        supportTicket ? 'SUPPORT_USER_REMOVED' : 'USER_REMOVED',
        supportTicket ? { supportTicketId: ticket.id, targetId: target.id } : { targetId: target.id }
      );
      return interaction.reply({
        content: `✅ Usunięto <@${target.id}> z tego ${isSupportChannel ? 'ticketa pomocy' : 'ticketa'}.`,
        allowedMentions: safeAllowedMentions(),
      });
    }

    return undefined;
  },
};
