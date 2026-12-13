'use strict';

const {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { isAdmin } = require('../security/permissions');
const {
  buildCalculatorPanelPayload,
  buildFeesPanelPayload,
  buildLegitCheckInfoPayload,
  buildTicketPanelPayload,
  buildTrustGuidePayload,
} = require('../services/ui');
const { safeAllowedMentions } = require('../security/sanitize');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('panel')
    .setDescription('Wysyła wybrany panel systemu Ticket Bot (wyłącznie Administrator)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('typ')
        .setDescription('Rodzaj panelu do wysłania')
        .setRequired(false)
        .addChoices(
          { name: 'Stwórz Ticket (Wymiana / Pomoc)', value: 'ticket' },
          { name: 'Lista Prowizji', value: 'prowizje' },
          { name: 'Kalkulator Prowizji (Oblicz prowizję)', value: 'kalkulator' },
          { name: 'Legit Check (Wzór i przykład)', value: 'legit_check' },
          { name: 'Zaufanie / Bezpieczeństwo (#czy-legit)', value: 'zaufanie' }
        )
    )
    .addChannelOption((opt) =>
      opt
        .setName('kanal')
        .setDescription('Kanał, na który wysłać panel (domyślnie bieżący)')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false)
    ),

  async execute(interaction, ctx) {
    const guildConfig = ctx.db.getOrCreateGuildConfig(interaction.guildId);
    if (!isAdmin(interaction.member, guildConfig)) {
      return interaction.reply({
        content: '❌ Tylko Administrator może wysyłać panele.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const panelType = interaction.options.getString('typ') || 'ticket';
    const targetChannel = interaction.options.getChannel('kanal') || interaction.channel;

    if (!targetChannel || !targetChannel.isTextBased()) {
      return interaction.reply({
        content: '❌ Wybrany kanał nie obsługuje wiadomości tekstowych.',
        flags: MessageFlags.Ephemeral,
      });
    }

    let payload;
    let label;
    if (panelType === 'prowizje') {
      payload = buildFeesPanelPayload(guildConfig, interaction.guild);
      label = 'Lista Prowizji';
    } else if (panelType === 'kalkulator') {
      payload = buildCalculatorPanelPayload(guildConfig, interaction.guild);
      label = 'Kalkulator Prowizji';
    } else if (panelType === 'legit_check') {
      payload = buildLegitCheckInfoPayload(guildConfig, interaction.guild);
      label = 'Legit Check';
    } else if (panelType === 'zaufanie') {
      payload = buildTrustGuidePayload(guildConfig, interaction.guild, guildConfig.legitCheckChannelId);
      label = 'Informacje Zaufanie';
    } else {
      payload = buildTicketPanelPayload(guildConfig, interaction.guild);
      label = 'Stwórz Ticket';
    }

    const sentMsg = await targetChannel.send({
      ...payload,
      allowedMentions: safeAllowedMentions(),
    });

    if (panelType === 'legit_check') {
      ctx.db.updateGuildConfig(interaction.guildId, {
        legitCheckChannelId: targetChannel.id,
        legitCheckStickyMessageId: sentMsg.id,
      });
    }

    ctx.db.logAudit(interaction.guildId, null, interaction.user.id, 'PANEL_DEPLOYED', {
      panelType,
      channelId: targetChannel.id,
    });

    return interaction.reply({
      content: `✅ Panel **${label}** został wysłany na kanał <#${targetChannel.id}>.`,
      flags: MessageFlags.Ephemeral,
    });
  },
};
