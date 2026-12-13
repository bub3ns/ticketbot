'use strict';

const { MessageFlags, SlashCommandBuilder } = require('discord.js');
const { CURRENCIES, FROM_METHODS, TO_METHODS } = require('../../config/defaults');
const { calculateExchange, calculateReverseExchange } = require('../services/calculator');
const { buildCalculatorModal, buildCalculatorResultPayload } = require('../services/ui');
const { parseCurrencyAmount, safeAllowedMentions } = require('../security/sanitize');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('kalkulator')
    .setDescription('Kalkulator prowizji wymiany (PLN / USD / EUR)')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('tryb')
        .setDescription('Co chcesz obliczyć?')
        .setRequired(false)
        .addChoices(
          { name: 'Ile otrzymam po prowizji', value: 'forward' },
          { name: 'Ile muszę wysłać, aby otrzymać dokładną kwotę', value: 'reverse' }
        )
    )
    .addStringOption((opt) =>
      opt
        .setName('kwota')
        .setDescription('Kwota (np. 100) — zostaw puste, aby otworzyć formularz')
        .setRequired(false)
        .setMaxLength(14)
    )
    .addStringOption((opt) =>
      opt
        .setName('z_czego')
        .setDescription('Metoda wysyłki (Z CZEGO)')
        .setRequired(false)
        .addChoices(...FROM_METHODS.map((m) => ({ name: m.label, value: m.id })))
    )
    .addStringOption((opt) =>
      opt
        .setName('na_co')
        .setDescription('Metoda odbioru (NA CO)')
        .setRequired(false)
        .addChoices(...TO_METHODS.map((m) => ({ name: m.label, value: m.id })))
    )
    .addStringOption((opt) =>
      opt
        .setName('waluta')
        .setDescription('Waluta (domyślnie PLN)')
        .setRequired(false)
        .addChoices(...CURRENCIES.map((c) => ({ name: c.label, value: c.code })))
    ),

  async execute(interaction) {
    const mode = interaction.options.getString('tryb') || 'forward';
    const rawAmount = interaction.options.getString('kwota');
    const fromMethod = interaction.options.getString('z_czego');
    const toMethod = interaction.options.getString('na_co');
    const currency = interaction.options.getString('waluta') || 'PLN';

    // Jeśli użytkownik nie podał wszystkich parametrów w komendzie, otwórz wygodny modal kalkulatora!
    if (!rawAmount || !fromMethod || !toMethod) {
      await interaction.showModal(buildCalculatorModal(mode, interaction.guild));
      return undefined;
    }

    const parsed = parseCurrencyAmount(rawAmount);
    if (!parsed.ok) {
      return interaction.reply({
        content: `❌ ${parsed.error}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const isReverse = mode === 'reverse';
    const calc = isReverse
      ? calculateReverseExchange(parsed.cents, fromMethod, toMethod, currency)
      : calculateExchange(parsed.cents, fromMethod, toMethod, currency);

    if (!calc.ok) {
      return interaction.reply({
        content: `❌ ${calc.error}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const payload = buildCalculatorResultPayload(calc, {
      reverse: isReverse,
      guild: interaction.guild,
    });
    return interaction.reply({
      ...payload,
      allowedMentions: safeAllowedMentions(),
    });
  },
};

