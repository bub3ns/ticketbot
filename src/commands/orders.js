'use strict';

const {
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  SlashCommandBuilder,
  TextDisplayBuilder,
} = require('discord.js');
const { BRAND, COLORS, METHOD_MAP } = require('../../config/defaults');
const { isAdmin, isSeller } = require('../security/permissions');
const { formatPln, safeAllowedMentions, sanitizeUserText } = require('../security/sanitize');
const { createEmojiResolver } = require('../services/emojiResolver');

const PAGE_SIZE = 8;

const STATUS_META = Object.freeze({
  OPEN: { icon: '🟢', label: 'Otwarte' },
  RAFFLING: { icon: '🎲', label: 'Losowanie' },
  CLAIMED: { icon: '🟡', label: 'Przejęte' },
  COMPLETED: { icon: '🟣', label: 'Zrealizowane (czeka na LC)' },
  CLOSED: { icon: '🔒', label: 'Zamknięte' },
});

function divider() {
  return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
}

function formatOrderCode(ticketNumber) {
  return `ORD-${String(ticketNumber).padStart(4, '0')}`;
}

function formatOrderRow(order, guild) {
  const em = createEmojiResolver(guild);
  const st = STATUS_META[order.status] || { icon: '⚪', label: order.status };
  const from = order.fromMethod ? METHOD_MAP.get(order.fromMethod) : null;
  const to = order.toMethod ? METHOD_MAP.get(order.toMethod) : null;
  const pairText =
    from && to
      ? `${em.methodText(from.id, from.emoji)} **${from.label}** → ${em.methodText(to.id, to.emoji)} **${to.label}**`
      : '`Brak pary`';
  const amountText =
    typeof order.amountOriginalCents === 'number'
      ? `\`${formatPln(order.amountOriginalCents)} ${order.currencyCode || 'PLN'}\``
      : '`—`';
  const claimerText = order.claimedBy ? `<@${order.claimedBy}>` : '*nieprzejęte*';
  const chanText = order.status !== 'CLOSED' && order.channelId ? ` • <#${order.channelId}>` : '';
  const ts = order.createdAt ? `<t:${Math.floor(order.createdAt / 1000)}:R>` : '';

  return `> ${st.icon} **\`${formatOrderCode(order.ticketNumber)}\`** • ${pairText} (${amountText})\n> ↳ Klient: <@${order.creatorId}> • Realizator: ${claimerText} • **${st.label}** ${ts}${chanText}`;
}

module.exports = {
  formatOrderCode,

  data: new SlashCommandBuilder()
    .setName('orders')
    .setDescription('System zamówień (Orders): podgląd własnych wymian, kolejki, listy i szczegółów zleceń')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('moje')
        .setDescription('Wyświetla listę Twoich zamówień wymiany i ich aktualny status')
        .addStringOption((opt) =>
          opt
            .setName('status')
            .setDescription('Filtruj po statusie zamówienia')
            .addChoices(
              { name: 'Wszystkie', value: 'ALL' },
              { name: 'Aktywne (w toku)', value: 'ACTIVE' },
              { name: 'Zrealizowane (czeka na LC)', value: 'COMPLETED' },
              { name: 'Zamknięte', value: 'CLOSED' }
            )
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('kolejka')
        .setDescription('Pokazuje aktualnie otwarte zamówienia oczekujące na przejęcie przez realizatora')
    )
    .addSubcommand((sub) =>
      sub
        .setName('lista')
        .setDescription('Lista wszystkich zamówień na serwerze z filtrami (Realizator / Admin)')
        .addStringOption((opt) =>
          opt
            .setName('status')
            .setDescription('Filtr statusu')
            .addChoices(
              { name: 'Wszystkie', value: 'ALL' },
              { name: 'Aktywne (w toku)', value: 'ACTIVE' },
              { name: 'Kolejka (Otwarte / Losowanie)', value: 'QUEUE' },
              { name: 'Przejęte', value: 'CLAIMED' },
              { name: 'Zrealizowane (czeka na LC)', value: 'COMPLETED' },
              { name: 'Zamknięte', value: 'CLOSED' }
            )
        )
        .addUserOption((opt) =>
          opt.setName('klient').setDescription('Filtruj zamówienia wybranego klienta')
        )
        .addUserOption((opt) =>
          opt.setName('realizator').setDescription('Filtruj zamówienia przejęte przez realizatora')
        )
        .addIntegerOption((opt) =>
          opt.setName('strona').setDescription('Numer strony (domyślnie 1)').setMinValue(1).setMaxValue(100)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('info')
        .setDescription('Wyświetla szczegóły konkretnego zamówienia po jego numerze (np. 5 dla ORD-0005)')
        .addIntegerOption((opt) =>
          opt
            .setName('numer')
            .setDescription('Numer zamówienia / ticketa (np. 5)')
            .setRequired(true)
            .setMinValue(1)
        )
    ),

  async execute(interaction, ctx) {
    const guildConfig = ctx.db.getOrCreateGuildConfig(interaction.guildId);
    const sub = interaction.options.getSubcommand();
    const em = createEmojiResolver(interaction.guild);
    const staff = isSeller(interaction.member, guildConfig) || isAdmin(interaction.member, guildConfig);

    // 1. /orders moje — dostępne dla każdego klienta (tylko własne zamówienia)
    if (sub === 'moje') {
      const statusOpt = interaction.options.getString('status') || 'ALL';
      const statusFilter = statusOpt === 'ALL' ? null : statusOpt;

      const { items, total } = ctx.db.listOrders(interaction.guildId, {
        status: statusFilter,
        creatorId: interaction.user.id,
        limit: PAGE_SIZE,
        offset: 0,
      });

      const body =
        items.length > 0
          ? items.map((o) => formatOrderRow(o, interaction.guild)).join('\n\n')
          : '> Nie znaleziono jeszcze żadnych zamówień wymiany dla tego filtra.';

      const container = new ContainerBuilder()
        .setAccentColor(COLORS.BRAND_PURPLE)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `### ${em.uiText('cart')} Twoje zamówienia (${total})`
          )
        )
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(body))
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `-# ${em.uiText('info')} Użyj \`/orders info numer:<nr>\`, aby zobaczyć pełne szczegóły zamówienia • ${BRAND.COPYRIGHT}`
          )
        );

      return interaction.reply({
        components: [container],
        flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
        allowedMentions: safeAllowedMentions(),
      });
    }

    // 2. /orders info <numer> — klient może podejrzeć własne, Realizator/Admin dowolne
    if (sub === 'info') {
      const orderNum = interaction.options.getInteger('numer', true);
      const order = ctx.db.getOrderByNumber(interaction.guildId, orderNum);
      if (!order) {
        return interaction.reply({
          content: `❌ Nie znaleziono zamówienia **\`${formatOrderCode(orderNum)}\`**.`,
          flags: MessageFlags.Ephemeral,
        });
      }

      if (!staff && order.creatorId !== interaction.user.id) {
        return interaction.reply({
          content: '❌ Możesz sprawdzać szczegóły wyłącznie własnych zamówień.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const st = STATUS_META[order.status] || { icon: '⚪', label: order.status };
      const from = order.fromMethod ? METHOD_MAP.get(order.fromMethod) : null;
      const to = order.toMethod ? METHOD_MAP.get(order.toMethod) : null;
      const review = ctx.db.getReviewByTicket(interaction.guildId, order.id);

      const detailLines = [
        `> ${em.uiText('info')} **Status:** ${st.icon} **${st.label}**`,
        `> ${em.uiText('user')} **Klient:** <@${order.creatorId}> (\`${order.creatorId}\`)`,
        `> ${em.uiText('exchanger')} **Realizator:** ${order.claimedBy ? `<@${order.claimedBy}>` : '*Nieprzejęte*'}`,
        from && to
          ? `> ${em.uiText('cart')} **Para:** ${em.methodText(from.id, from.emoji)} **${from.label}** → ${em.methodText(to.id, to.emoji)} **${to.label}**`
          : null,
        typeof order.amountOriginalCents === 'number'
          ? `> ${em.uiText('pln')} **Kwota:** \`${formatPln(order.amountOriginalCents)} ${order.currencyCode || 'PLN'}\`${
              order.currencyCode && order.currencyCode !== 'PLN' && order.amountGrosze
                ? ` (~${formatPln(order.amountGrosze)} PLN)`
                : ''
            }`
          : null,
        `> ${em.uiText('success')} **Legit Check:** ${order.vouchSent ? '✅ Wystawiony' : order.status === 'COMPLETED' ? '⏳ Oczekuje' : '—'}`,
        `> ⭐ **Opinia:** ${review ? `✅ Wystawiona (\`${((review.speedRating + review.flowRating + review.executionRating) / 3).toFixed(1)}/5\`)` : '—'}`,
        order.status !== 'CLOSED' && order.channelId ? `> 📺 **Kanał:** <#${order.channelId}>` : null,
        order.createdAt ? `> ${em.uiText('timer')} **Utworzono:** <t:${Math.floor(order.createdAt / 1000)}:F>` : null,
        order.completedAt ? `> ✅ **Zrealizowano:** <t:${Math.floor(order.completedAt / 1000)}:F>` : null,
        order.closeReason ? `> 🔒 **Powód zamknięcia:** ${sanitizeUserText(order.closeReason, 160)}` : null,
      ].filter(Boolean);

      const container = new ContainerBuilder()
        .setAccentColor(
          order.status === 'COMPLETED'
            ? COLORS.SUCCESS_GREEN
            : order.status === 'CLOSED'
              ? COLORS.WARNING_RED
              : COLORS.BRAND_PURPLE
        )
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `### ${em.uiText('cart')} Zamówienie \`${formatOrderCode(order.ticketNumber)}\``
          )
        )
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(detailLines.join('\n')))
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
        );

      return interaction.reply({
        components: [container],
        flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
        allowedMentions: safeAllowedMentions(),
      });
    }

    // Pozostałe podkomendy (kolejka, lista) wymagają roli Realizator lub Administrator
    if (!staff) {
      return interaction.reply({
        content: '❌ Tylko Realizator lub Administrator ma dostęp do listy i kolejki wszystkich zamówień. Użyj `/orders moje`.',
        flags: MessageFlags.Ephemeral,
      });
    }

    // 3. /orders kolejka — otwarte zlecenia oczekujące na przejęcie
    if (sub === 'kolejka') {
      const { items, total } = ctx.db.listOrders(interaction.guildId, {
        status: 'QUEUE',
        limit: 12,
        offset: 0,
      });
      const summary = ctx.db.getOrdersSummary(interaction.guildId);

      const body =
        items.length > 0
          ? items.map((o) => formatOrderRow(o, interaction.guild)).join('\n\n')
          : '> ✅ Kolejka jest pusta — brak otwartych zamówień oczekujących na przejęcie.';

      const container = new ContainerBuilder()
        .setAccentColor(total > 0 ? COLORS.WARN_YELLOW : COLORS.SUCCESS_GREEN)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            `### ${em.uiText('timer')} Kolejka zamówień do przejęcia (${total})`
          ),
          new TextDisplayBuilder().setContent(
            `> 🟢 Otwarte: **\`${summary.openCount}\`** • 🎲 Losowanie: **\`${summary.rafflingCount}\`** • 🟡 W trakcie: **\`${summary.claimedCount}\`** • 🟣 Czeka na LC: **\`${summary.pendingVouchCount}\`**`
          )
        )
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(body))
        .addSeparatorComponents(divider())
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
        );

      return interaction.reply({
        components: [container],
        flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
        allowedMentions: safeAllowedMentions(),
      });
    }

    // 4. /orders lista — pełny rejestr z filtrami i paginacją
    const statusOpt = interaction.options.getString('status') || 'ALL';
    const statusFilter = statusOpt === 'ALL' ? null : statusOpt;
    const clientFilter = interaction.options.getUser('klient');
    const sellerFilter = interaction.options.getUser('realizator');
    const page = interaction.options.getInteger('strona') || 1;
    const offset = (page - 1) * PAGE_SIZE;

    const { items, total } = ctx.db.listOrders(interaction.guildId, {
      status: statusFilter,
      creatorId: clientFilter?.id || null,
      claimerId: sellerFilter?.id || null,
      limit: PAGE_SIZE,
      offset,
    });
    const summary = ctx.db.getOrdersSummary(interaction.guildId);
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

    const summaryLine = `> 📊 Łącznie: **\`${summary.totalOrders}\`** • Aktywne: **\`${summary.openCount + summary.rafflingCount + summary.claimedCount + summary.completedCount}\`** • Zrealizowany wolumen: **\`${formatPln(summary.completedVolumeGrosze)} PLN\`**`;
    const body =
      items.length > 0
        ? items.map((o) => formatOrderRow(o, interaction.guild)).join('\n\n')
        : '> Brak zamówień spełniających wybrane kryteria na tej stronie.';

    const container = new ContainerBuilder()
      .setAccentColor(COLORS.BRAND_PURPLE)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `### ${em.uiText('cart')} Rejestr zamówień — Strona ${page}/${totalPages} (${total})`
        ),
        new TextDisplayBuilder().setContent(summaryLine)
      )
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(body))
      .addSeparatorComponents(divider())
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `-# ${em.uiText('info')} Szczegóły: \`/orders info numer:<nr>\` • ${BRAND.COPYRIGHT}`
        )
      );

    return interaction.reply({
      components: [container],
      flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
      allowedMentions: safeAllowedMentions(),
    });
  },
};
