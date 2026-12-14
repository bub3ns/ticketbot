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
  buildWelcomeCardPayload,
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
          { name: 'Zaufanie / Bezpieczeństwo (#czy-legit)', value: 'zaufanie' },
          { name: 'Powitalnia (testowa karta powitalna)', value: 'powitalnia' }
        )
    )
    .addChannelOption((opt) =>
      opt
        .setName('kanal')
        .setDescription('Kanał, na który wysłać panel (domyślnie bieżący)')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false)
    )
    .addBooleanOption((opt) =>
      opt
        .setName('zastap')
        .setDescription('Czy usunąć poprzednią wiadomość panelu bota na tym kanale (domyślnie: nie)')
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
      const legitCount = ctx.legitCounter
        ? await ctx.legitCounter.countMessagesInChannel(targetChannel).catch(() => 0)
        : 0;
      payload = buildLegitCheckInfoPayload(guildConfig, interaction.guild, legitCount);
      label = 'Legit Check';
    } else if (panelType === 'zaufanie') {
      payload = buildTrustGuidePayload(guildConfig, interaction.guild, guildConfig.legitCheckChannelId);
      label = 'Informacje Zaufanie';
    } else if (panelType === 'powitalnia') {
      payload = buildWelcomeCardPayload({ member: interaction.member, user: interaction.user, guild: interaction.guild });
      label = 'Powitalnia (test)';
    } else {
      payload = buildTicketPanelPayload(guildConfig, interaction.guild);
      label = 'Stwórz Ticket';
    }

    const replaceExisting = Boolean(interaction.options.getBoolean('zastap'));
    if (replaceExisting && ctx.client?.user?.id) {
      const recent = await targetChannel.messages.fetch({ limit: 15 }).catch(() => null);
      if (recent) {
        for (const msg of recent.values()) {
          if (msg.author?.id === ctx.client.user.id) {
            await msg.delete().catch(() => {});
          }
        }
      }
    }

    const sentMsg = await targetChannel.send({
      ...payload,
      allowedMentions:
        panelType === 'powitalnia'
          ? safeAllowedMentions({ users: [interaction.user.id] })
          : safeAllowedMentions(),
    });

    if (panelType === 'legit_check') {
      ctx.db.updateGuildConfig(interaction.guildId, {
        legitCheckChannelId: targetChannel.id,
        legitCheckStickyMessageId: sentMsg.id,
      });
      ctx.legitCounter?.syncGuild(interaction.guild, targetChannel, { updateSticky: false }).catch(() => {});
    } else if (panelType === 'powitalnia') {
      ctx.db.updateGuildConfig(interaction.guildId, {
        welcomeChannelId: targetChannel.id,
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
