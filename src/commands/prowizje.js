'use strict';

const {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { COLORS, FROM_METHODS, METHOD_MAP, TO_METHODS } = require('../../config/defaults');
const { isAdmin } = require('../security/permissions');
const {
  getFeeConfig,
  removeFeePair,
  updateFeeLimits,
  updateFeePair,
} = require('../services/feeConfig');
const { buildFeesDetailPayload } = require('../services/ui');
const { createEmojiResolver } = require('../services/emojiResolver');
const { formatAmount2, safeAllowedMentions } = require('../security/sanitize');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('prowizje')
    .setDescription('Zarządzanie stawkami prowizji i kursami walut na żywo (wyłącznie Administrator)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('ustaw')
        .setDescription('Ustawia lub zmienia prowizję % dla pary wymiany (np. BLIK -> PAYPAL)')
        .addStringOption((opt) =>
          opt
            .setName('z_czego')
            .setDescription('Metoda wysyłana przez klienta')
            .setRequired(true)
            .addChoices(...FROM_METHODS.map((m) => ({ name: m.label, value: m.id })))
        )
        .addStringOption((opt) =>
          opt
            .setName('na_co')
            .setDescription('Metoda otrzymywana przez klienta')
            .setRequired(true)
            .addChoices(...TO_METHODS.map((m) => ({ name: m.label, value: m.id })))
        )
        .addNumberOption((opt) =>
          opt
            .setName('procent')
            .setDescription('Wysokość prowizji w % (np. 2 lub 3.5)')
            .setMinValue(0)
            .setMaxValue(99)
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('usun')
        .setDescription('Usuwa / wyłącza daną parę wymiany z listy prowizji')
        .addStringOption((opt) =>
          opt
            .setName('z_czego')
            .setDescription('Metoda wysyłana przez klienta')
            .setRequired(true)
            .addChoices(...FROM_METHODS.map((m) => ({ name: m.label, value: m.id })))
        )
        .addStringOption((opt) =>
          opt
            .setName('na_co')
            .setDescription('Metoda otrzymywana przez klienta')
            .setRequired(true)
            .addChoices(...TO_METHODS.map((m) => ({ name: m.label, value: m.id })))
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('limity')
        .setDescription('Zmienia minimalną prowizję, minimalną/maksymalną kwotę lub kursy USD/EUR')
        .addNumberOption((opt) =>
          opt
            .setName('minimalna_prowizja_pln')
            .setDescription('Minimalna prowizja w PLN (np. 3)')
            .setMinValue(0)
            .setMaxValue(1000)
        )
        .addNumberOption((opt) =>
          opt
            .setName('minimalna_kwota_pln')
            .setDescription('Minimalna kwota wymiany w PLN (np. 10)')
            .setMinValue(1)
            .setMaxValue(10000)
        )
        .addNumberOption((opt) =>
          opt
            .setName('maksymalna_kwota_pln')
            .setDescription('Maksymalna kwota wymiany w PLN (np. 100000)')
            .setMinValue(10)
            .setMaxValue(1000000)
        )
        .addNumberOption((opt) =>
          opt
            .setName('kurs_usd')
            .setDescription('Kurs 1 USD w PLN (np. 4.0)')
            .setMinValue(0.1)
            .setMaxValue(100)
        )
        .addNumberOption((opt) =>
          opt
            .setName('kurs_eur')
            .setDescription('Kurs 1 EUR w PLN (np. 4.3)')
            .setMinValue(0.1)
            .setMaxValue(100)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('podglad')
        .setDescription('Wyświetla aktualne prowizje dla wybranej metody lub ogólne limity')
        .addStringOption((opt) =>
          opt
            .setName('z_czego')
            .setDescription('Wybierz metodę, aby zobaczyć jej wszystkie stawki')
            .setRequired(false)
            .addChoices(...FROM_METHODS.map((m) => ({ name: m.label, value: m.id })))
        )
    ),

  async execute(interaction, ctx) {
    const guildConfig = ctx.db.getOrCreateGuildConfig(interaction.guildId);
    if (!isAdmin(interaction.member, guildConfig)) {
      return interaction.reply({
        content: '❌ Tylko Administrator może zmieniać prowizje.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const sub = interaction.options.getSubcommand();
    const em = createEmojiResolver(interaction.guild);

    if (sub === 'podglad') {
      const fromId = interaction.options.getString('z_czego');
      if (fromId) {
        const payload = buildFeesDetailPayload(fromId, interaction.guild);
        if (!payload) {
          return interaction.reply({
            content: '❌ Brak zdefiniowanych par dla tej metody.',
            flags: MessageFlags.Ephemeral,
          });
        }
        return interaction.reply({
          ...payload,
          allowedMentions: safeAllowedMentions(),
        });
      }

      const cfg = getFeeConfig();
      const embed = new EmbedBuilder()
        .setColor(COLORS.BRAND_PURPLE)
        .setTitle('📊 Aktualne limity i kursy walut (prowizje.json)')
        .addFields(
          { name: 'Minimalna prowizja', value: `\`${formatAmount2(cfg.minCommissionPln)} PLN\``, inline: true },
          { name: 'Min. kwota wymiany', value: `\`${formatAmount2(cfg.minAmountPln)} PLN\``, inline: true },
          { name: 'Max. kwota wymiany', value: `\`${formatAmount2(cfg.maxAmountPln)} PLN\``, inline: true },
          { name: 'Kurs 1 USD', value: `\`${(cfg.currencyRatesBps.USD / 100).toFixed(2)} PLN\``, inline: true },
          { name: 'Kurs 1 EUR', value: `\`${(cfg.currencyRatesBps.EUR / 100).toFixed(2)} PLN\``, inline: true }
        )
        .setFooter({ text: 'Użyj /prowizje podglad z_czego:<metoda>, aby zobaczyć stawki konkretnej metody.' });

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'ustaw') {
      const fromId = interaction.options.getString('z_czego', true);
      const toId = interaction.options.getString('na_co', true);
      const percent = interaction.options.getNumber('procent', true);

      const lock = await ctx.locks.runExclusive('feeConfig:write', async () =>
        updateFeePair(fromId, toId, percent)
      );
      if (!lock.acquired) {
        return interaction.reply({
          content: '⏳ Trwa inny zapis prowizji — spróbuj ponownie za sekundę.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const res = lock.result;
      if (!res.ok) {
        return interaction.reply({ content: `❌ ${res.error}`, flags: MessageFlags.Ephemeral });
      }

      ctx.db.logAudit(interaction.guildId, null, interaction.user.id, 'FEE_UPDATED', {
        fromId,
        toId,
        feePercent: res.feePercent,
      });

      const from = METHOD_MAP.get(fromId);
      const to = METHOD_MAP.get(toId);
      return interaction.reply({
        content: `${em.uiText('success')} Zaktualizowano prowizję w \`prowizje.json\`:\n> ${em.methodText(from.id, from.emoji)} **${from.label}** ${em.uiText('arrow')} ${em.methodText(to.id, to.emoji)} **${to.label}** — **${res.feePercent}%**`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: safeAllowedMentions(),
      });
    }

    if (sub === 'usun') {
      const fromId = interaction.options.getString('z_czego', true);
      const toId = interaction.options.getString('na_co', true);

      const lock = await ctx.locks.runExclusive('feeConfig:write', async () =>
        removeFeePair(fromId, toId)
      );
      if (!lock.acquired) {
        return interaction.reply({
          content: '⏳ Trwa inny zapis prowizji — spróbuj ponownie za sekundę.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const res = lock.result;
      if (!res.ok) {
        return interaction.reply({ content: `❌ ${res.error}`, flags: MessageFlags.Ephemeral });
      }

      ctx.db.logAudit(interaction.guildId, null, interaction.user.id, 'FEE_REMOVED', { fromId, toId });

      const from = METHOD_MAP.get(fromId);
      const to = METHOD_MAP.get(toId);
      return interaction.reply({
        content: `${em.uiText('success')} Usunięto parę **${from?.label || fromId} → ${to?.label || toId}** z listy prowizji.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'limity') {
      const patch = {};
      const minComm = interaction.options.getNumber('minimalna_prowizja_pln');
      const minAmt = interaction.options.getNumber('minimalna_kwota_pln');
      const maxAmt = interaction.options.getNumber('maksymalna_kwota_pln');
      const usdRate = interaction.options.getNumber('kurs_usd');
      const eurRate = interaction.options.getNumber('kurs_eur');

      if (minComm !== null) patch.minCommissionPln = minComm;
      if (minAmt !== null) patch.minAmountPln = minAmt;
      if (maxAmt !== null) patch.maxAmountPln = maxAmt;
      if (usdRate !== null) patch.usdRate = usdRate;
      if (eurRate !== null) patch.eurRate = eurRate;

      if (Object.keys(patch).length === 0) {
        return interaction.reply({
          content: '❌ Podaj przynajmniej jeden parametr do zmiany.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const lock = await ctx.locks.runExclusive('feeConfig:write', async () => updateFeeLimits(patch));
      if (!lock.acquired) {
        return interaction.reply({
          content: '⏳ Trwa inny zapis prowizji — spróbuj ponownie za sekundę.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const res = lock.result;
      if (!res.ok) {
        return interaction.reply({ content: `❌ ${res.error}`, flags: MessageFlags.Ephemeral });
      }

      ctx.db.logAudit(interaction.guildId, null, interaction.user.id, 'FEE_LIMITS_UPDATED', patch);
      const cfg = res.config;
      return interaction.reply({
        content: `${em.uiText('success')} Zaktualizowano limity i kursy w \`prowizje.json\`:\n• Min. prowizja: **${formatAmount2(cfg.minCommissionPln)} PLN**\n• Zakres wymiany: **${formatAmount2(cfg.minAmountPln)} – ${formatAmount2(cfg.maxAmountPln)} PLN**\n• Kursy: **1 USD = ${(cfg.currencyRatesBps.USD / 100).toFixed(2)} PLN**, **1 EUR = ${(cfg.currencyRatesBps.EUR / 100).toFixed(2)} PLN**`,
        flags: MessageFlags.Ephemeral,
      });
    }

    return undefined;
  },
};
