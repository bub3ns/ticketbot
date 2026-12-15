'use strict';

const {
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  TextDisplayBuilder,
} = require('discord.js');
const { BRAND, COLORS } = require('../../config/defaults');
const { isAdmin, isSeller } = require('../security/permissions');
const { formatPln, safeAllowedMentions } = require('../security/sanitize');
const { createEmojiResolver } = require('../services/emojiResolver');
const { evaluateTicketSafety, runGuildSafetyAudit } = require('../services/safetyChecks');

function divider() {
  return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('safetycheck')
    .setDescription('Audyt bezpieczeństwa systemu (multithreading, DB, uprawnienia) oraz weryfikacja ryzyka klienta')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('system')
        .setDescription('Przeprowadza pełny audyt bezpieczeństwa bota, bazy SQLite, wątków i uprawnień serwera')
    )
    .addSubcommand((sub) =>
      sub
        .setName('user')
        .setDescription('Sprawdza profil ryzyka klienta (wiek konta, historia wymian, czarna lista)')
        .addUserOption((opt) =>
          opt.setName('uzytkownik').setDescription('Użytkownik do sprawdzenia').setRequired(true)
        )
        .addNumberOption((opt) =>
          opt
            .setName('kwota_pln')
            .setDescription('Opcjonalna planowana kwota wymiany w PLN do symulacji oceny ryzyka')
            .setMinValue(1)
            .setMaxValue(1_000_000)
        )
    ),

  async execute(interaction, ctx) {
    const guildConfig = ctx.db.getOrCreateGuildConfig(interaction.guildId);
    const sub = interaction.options.getSubcommand();

    if (sub === 'system') {
      if (!isAdmin(interaction.member, guildConfig)) {
        return interaction.reply({
          content: '❌ Tylko Administrator może uruchomić pełny audyt `/safetycheck system`.',
          flags: MessageFlags.Ephemeral,
        });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const audit = await runGuildSafetyAudit({
        guild: interaction.guild,
        db: ctx.db,
        workerPool: ctx.workerPool,
        client: ctx.client,
      });

      const em = createEmojiResolver(interaction.guild);
      const color =
        audit.overall === 'FAIL'
          ? COLORS.WARNING_RED
          : audit.overall === 'WARN'
            ? COLORS.WARN_YELLOW
            : COLORS.SUCCESS_GREEN;
      const statusTitle =
        audit.overall === 'FAIL'
          ? '🔴 WYKRYTO BŁĘDY KRYTYCZNE'
          : audit.overall === 'WARN'
            ? '🟡 WYMAGA UWAGI'
            : '🟢 WSZYSTKO OK';

      const iconFor = (st) => (st === 'PASS' ? '✅' : st === 'WARN' ? '⚠️' : '❌');
      const lines = audit.checks.map((c) => `> ${iconFor(c.status)} **${c.name}:** ${c.detail}`);

      const container = new ContainerBuilder()
        .setAccentColor(color)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `### ${em.uiText('shield')} Safety Check — ${statusTitle}`
          )
        )
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
        );

      return interaction.editReply({
        components: [container],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: safeAllowedMentions(),
      });
    }

    // sub === 'user'
    if (!isSeller(interaction.member, guildConfig) && !isAdmin(interaction.member, guildConfig)) {
      return interaction.reply({
        content: '❌ Tylko Realizator lub Administrator może sprawdzać profil ryzyka klienta.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const targetUser = interaction.options.getUser('uzytkownik', true);
    const amountPln = interaction.options.getNumber('kwota_pln') || 0;
    const amountGrosze = Math.round(amountPln * 100);

    const safety = evaluateTicketSafety({
      db: ctx.db,
      guildId: interaction.guildId,
      user: targetUser,
      amountPlnGrosze: amountGrosze,
    });

    const em = createEmojiResolver(interaction.guild);
    const color =
      safety.riskLevel === 'HIGH'
        ? COLORS.WARNING_RED
        : safety.riskLevel === 'MEDIUM'
          ? COLORS.WARN_YELLOW
          : COLORS.SUCCESS_GREEN;
    const badge =
      safety.riskLevel === 'HIGH'
        ? '🔴 WYSOKIE RYZYKO'
        : safety.riskLevel === 'MEDIUM'
          ? '🟡 ŚREDNIE RYZYKO'
          : '🟢 NISKIE RYZYKO';

    const infoLines = [
      `> ${em.uiText('user')} **Klient:** <@${targetUser.id}> (\`${targetUser.id}\`)`,
      `> ${em.uiText('timer')} **Wiek konta:** ${safety.accountAgeDays !== null ? `\`${safety.accountAgeDays} dni\`` : '`Nieznany`'}`,
      `> ${em.uiText('shield')} **Czarna lista:** ${safety.blacklisted ? '🔴 **TAK**' : '🟢 Nie'}`,
      `> ${em.uiText('success')} **Zrealizowane wymiany:** \`${safety.history.completedCount}\` (\`${formatPln(safety.history.totalVolumeGrosze)} PLN\`)`,
      `> ${em.uiText('info')} **Aktywne / nieukończone (24h):** \`${safety.history.activeCount}\` / \`${safety.history.recentUncompletedCount}\``,
    ];

    const warningBlock =
      safety.warnings.length > 0
        ? safety.warnings
            .map((w) => `> ${w.severity === 'HIGH' ? '🚨' : '⚠️'} ${w.text}`)
            .join('\n')
        : `> ${em.uiText('success')} Brak wykrytych flag ryzyka dla tego użytkownika.`;

    const container = new ContainerBuilder()
      .setAccentColor(color)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `### ${em.uiText('shield')} Safety Check Klienta — ${badge} (\`${safety.score}/100\`)`
        ),
        new TextDisplayBuilder().setContent(infoLines.join('\n'))
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(warningBlock))
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
      );

    return interaction.reply({
      components: [container],
      flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
      allowedMentions: safeAllowedMentions(),
    });
  },
};
