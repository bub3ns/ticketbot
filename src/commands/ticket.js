'use strict';

const {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { COLORS, CATEGORY_MAP } = require('../../config/defaults');
const { isAdmin, isSeller } = require('../security/permissions');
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
                  `» <@${r.userId}> — ${sanitizeUserText(r.reason || 'Brak powodu', 120)} (<t:${Math.floor(r.createdAt / 1000)}:R>)`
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

    // Podkomendy wymagające bycia na kanale ticketa
    const ticket = ctx.db.getTicketByChannel(interaction.guildId, interaction.channelId);
    if (!ticket) {
      return interaction.reply({
        content: '❌ Ta komenda może zostać użyta wyłącznie wewnątrz kanału ticketa.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'info') {
      if (!isSeller(interaction.member, guildConfig) && interaction.user.id !== ticket.creatorId) {
        return interaction.reply({ content: '❌ Brak uprawnień.', flags: MessageFlags.Ephemeral });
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
      if (!isSeller(interaction.member, guildConfig)) {
        return interaction.reply({
          content: '❌ Tylko Realizatorzy i Administratorzy mogą eksportować transkrypt.',
          flags: MessageFlags.Ephemeral,
        });
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const attachment = await generateTranscriptAttachment(interaction.channel, ticket);
      ctx.db.logAudit(interaction.guildId, ticket.id, interaction.user.id, 'TRANSCRIPT_EXPORTED');
      return interaction.editReply({
        content: `📄 Wygenerowano transkrypt dla ticketa **#${ticket.ticketNumber}**:`,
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
      const result = await ctx.ticketService.handleCloseTicket(interaction, ticket, guildConfig, reason);
      return interaction.editReply({
        content: result.ok ? '✅ Ticket został zamknięty.' : `❌ ${result.error}`,
      });
    }

    if (!isSeller(interaction.member, guildConfig)) {
      return interaction.reply({
        content: '❌ Tylko Realizatorzy i Administratorzy mogą dodawać lub usuwać osoby z ticketa.',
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
      ctx.db.logAudit(interaction.guildId, ticket.id, interaction.user.id, 'USER_ADDED', {
        targetId: target.id,
      });
      return interaction.reply({
        content: `✅ Dodano <@${target.id}> do tego ticketa.`,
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
      ctx.db.logAudit(interaction.guildId, ticket.id, interaction.user.id, 'USER_REMOVED', {
        targetId: target.id,
      });
      return interaction.reply({
        content: `✅ Usunięto <@${target.id}> z tego ticketa.`,
        allowedMentions: safeAllowedMentions(),
      });
    }

    return undefined;
  },
};
