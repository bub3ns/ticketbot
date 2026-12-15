'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} = require('discord.js');
const {
  BRAND,
  CATEGORY_MAP,
  COLORS,
  CURRENCIES,
  CURRENCY_MAP,
  FROM_METHODS,
  LIMITS,
  METHOD_MAP,
  SELLER_PAYMENT_METHOD_MAP,
  TICKET_CATEGORIES,
  TO_METHODS,
} = require('../../config/defaults');
const { calculateExchange, getFeeListForSource } = require('./calculator');
const { createEmojiResolver } = require('./emojiResolver');
const {
  formatAmount2,
  formatPln,
  isSafeHttpUrl,
  sanitizeInlineCode,
  sanitizeUserText,
} = require('../security/sanitize');

const DEFAULT_BANNER_PATH = path.resolve(__dirname, '..', 'branding', 'ticket-banner.jpg');
const DEFAULT_AVATAR_PATH = path.resolve(__dirname, '..', 'branding', 'bot-avatar.jpg');

/**
 * Kategorie spraw dostępne w formularzu ticketa pomocy (wyłącznie dla systemu Pomoc).
 */
const SUPPORT_ISSUE_TYPES = Object.freeze([
  Object.freeze({
    id: 'exchange_issue',
    label: 'Problem z wymianą / Reklamacja',
    description: 'Spór, opóźnienie lub problem podczas wymiany',
    emoji: '⚠️',
  }),
  Object.freeze({
    id: 'user_report',
    label: 'Zgłoszenie użytkownika / realizatora',
    description: 'Skarga, oszustwo lub złamanie regulaminu',
    emoji: '🚨',
  }),
  Object.freeze({
    id: 'general_question',
    label: 'Pytanie ogólne / Pomoc',
    description: 'Pytanie o serwer, prowizje lub działanie bota',
    emoji: '❓',
  }),
  Object.freeze({
    id: 'other',
    label: 'Współpraca / Inne',
    description: 'Propozycje, partnerstwo lub inna sprawa',
    emoji: '📂',
  }),
]);

const SUPPORT_ISSUE_TYPE_MAP = new Map(SUPPORT_ISSUE_TYPES.map((t) => [t.id, t]));

function getSupportIssueTypeLabel(issueTypeId) {
  return SUPPORT_ISSUE_TYPE_MAP.get(issueTypeId)?.label || null;
}

function resolveBannerMedia(guildConfig) {
  const files = [];
  let url = null;
  if (guildConfig?.panelBannerUrl && isSafeHttpUrl(guildConfig.panelBannerUrl)) {
    url = guildConfig.panelBannerUrl;
  } else if (fs.existsSync(DEFAULT_BANNER_PATH)) {
    files.push(new AttachmentBuilder(DEFAULT_BANNER_PATH, { name: 'ticket-banner.jpg' }));
    url = 'attachment://ticket-banner.jpg';
  }
  return { url, files };
}

function smallDivider() {
  return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
}

/**
 * 1) Panel "Stwórz Ticket" (Components V2 Container + customowe ikony serwera).
 */
function buildTicketPanelPayload(guildConfig, guild = null) {
  const em = createEmojiResolver(guild);
  const { url, files } = resolveBannerMedia(guildConfig);

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('ticket:panel_select')
    .setPlaceholder('Nie wybrano żadnej opcji.')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      TICKET_CATEGORIES.map((cat) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(cat.label)
          .setValue(cat.id)
          .setEmoji(cat.id === 'exchange' ? em.uiComp('cart') : em.uiComp('shield'))
      )
    );

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('ticket')} **Chcesz wymienić swoją kaskę** lub **potrzebujesz pomocy** od administracji? Bądź **cokolwiek innego?**`
      ),
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('info')} **Wybierz** kategorię z **listy poniżej**, a my się **tym zajmiemy.**`
      )
    )
    .addSeparatorComponents(smallDivider());

  if (url) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(url))
    );
  }

  container
    .addActionRowComponents(new ActionRowBuilder().addComponents(selectMenu))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * 2) Panel "Lista Prowizji" (Components V2 Container + customowe ikony serwera).
 */
function buildFeesPanelPayload(guildConfig, guild = null) {
  const em = createEmojiResolver(guild);
  const { url, files } = resolveBannerMedia(guildConfig);

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('exchange:fees_select')
    .setPlaceholder('Nie wybrano żadnej opcji.')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      FROM_METHODS.map((m) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(m.label)
          .setDescription(m.description)
          .setValue(m.id)
          .setEmoji(em.methodComp(m.id, m.emoji))
      )
    );

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('cart')} **Ciekawy naszych prowizji?** A może chcesz **po prostu dowiedzieć się, kto ma najlepsze prowizje** na rynku **exchange**?`
      ),
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('info')} **Wybierz** typ **wymiany**, jakim jesteś **zainteresowany**, aby dowiedzieć się **więcej**.`
      )
    )
    .addSeparatorComponents(smallDivider());

  if (url) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(url))
    );
  }

  container
    .addActionRowComponents(new ActionRowBuilder().addComponents(selectMenu))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * 2b) Efemeryczna odpowiedź po wybraniu metody w Liście Prowizji.
 */
function buildFeesDetailPayload(fromId, guild = null) {
  const data = getFeeListForSource(fromId);
  if (!data) return null;

  const em = createEmojiResolver(guild);
  const arrow = em.uiText('arrow');

  const lines = data.pairs.map(({ from, to, feePercent }) => {
    const fromIcon = em.methodText(from.id, from.emoji);
    const toIcon = em.methodText(to.id, to.emoji);
    return `> ${fromIcon} **${from.label}** ${arrow} ${toIcon} **${to.label}** — prowizja wynosi: **${feePercent}%**`;
  });

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('info')} **Minimalna prowizja** wynosi: **${formatAmount2(data.minCommissionPln)} PLN**.`
      ),
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
  };
}

/**
 * 3) Panel "Oblicz Prowizję" — interaktywne kalkulatory.
 */
function buildCalculatorPanelPayload(guildConfig, guild = null) {
  const em = createEmojiResolver(guild);
  const { url, files } = resolveBannerMedia(guildConfig);

  const forwardBtn = new ButtonBuilder()
    .setCustomId('exchange:calc_forward')
    .setLabel('Oblicz ile otrzymasz')
    .setEmoji(em.uiComp('cart'))
    .setStyle(ButtonStyle.Primary);

  const reverseBtn = new ButtonBuilder()
    .setCustomId('exchange:calc_reverse')
    .setLabel('Oblicz ile musisz wysłać')
    .setEmoji(em.uiComp('timer'))
    .setStyle(ButtonStyle.Secondary);

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('developer')} **Chcesz szybko obliczyć ile dokładnie otrzymasz** po odliczeniu prowizji lub **ile wysłać**, aby dostać konkretną kwotę?`
      ),
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('info')} Wybierz kalkulator poniżej — obsługujemy **PLN**, **USD** oraz **EUR**.`
      )
    )
    .addSeparatorComponents(smallDivider());

  if (url) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(url))
    );
  }

  container
    .addActionRowComponents(new ActionRowBuilder().addComponents(forwardBtn, reverseBtn))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * 3b) Efemeryczny wynik kalkulatora prowizji (Components V2).
 */
function buildCalculatorResultPayload(calc, { reverse = false, guild = null } = {}) {
  const em = createEmojiResolver(guild);
  const arrow = em.uiText('arrow');
  const cur = calc.currency.code;
  const plnNoteSend = cur !== 'PLN' ? ` *(≈ ${calc.amountPlnFormatted} PLN)*` : '';
  const plnNoteNet = cur !== 'PLN' ? ` *(≈ ${calc.netPlnFormatted} PLN)*` : '';
  const feeNote = calc.usedMinFee
    ? `\`${calc.effectiveFeeFormatted} ${cur}\` *(minimalna prowizja ${formatAmount2(calc.minCommissionPln ?? LIMITS.MIN_COMMISSION_PLN)} PLN)*`
    : `**${calc.feePercent}%** (\`${calc.effectiveFeeFormatted} ${cur}\`)`;

  const heading = reverse
    ? `### ${em.uiText('timer')} Wynik kalkulatora — Ile musisz wysłać`
    : `### ${em.uiText('developer')} Wynik kalkulatora — Ile otrzymasz`;

  const fromIcon = em.methodText(calc.from.id, calc.from.emoji);
  const toIcon = em.methodText(calc.to.id, calc.to.emoji);

  const lines = [
    `> ${em.uiText('cart')} **Wymiana:** ${fromIcon} **${calc.from.label}** ${arrow} ${toIcon} **${calc.to.label}**`,
    reverse
      ? `> ${em.uiText('timer')} **Docelowa kwota do otrzymania:** \`${calc.desiredNetFormatted} ${cur}\``
      : null,
    `> ${arrow} **Kwota wysyłana:** **\`${calc.amountFormatted} ${cur}\`**${plnNoteSend}`,
    `> ${em.uiText('info')} **Prowizja:** ${feeNote}`,
    `> ${em.uiText('success')} **Otrzymasz na ${calc.to.label}:** **\`${calc.netFormatted} ${cur}\`**${plnNoteNet}`,
  ].filter(Boolean);

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(heading))
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('ticket')} Podoba Ci się wynik? Przejdź na kanał tworzenia ticketów i otwórz wymianę!`
      ),
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
  };
}

/**
 * Wspólny builder 4 pól wymiany w modalu (z customowymi ikonami metod płatności).
 */
function buildExchangeModalLabels({
  amountLabel = 'JAKA KWOTA:',
  amountPlaceholder = 'Przykład: 100',
  defaultAmount = null,
  defaultFrom = null,
  defaultTo = null,
  defaultCurrency = 'PLN',
  guild = null,
} = {}) {
  const em = createEmojiResolver(guild);

  const amountInput = new TextInputBuilder()
    .setCustomId('amount')
    .setPlaceholder(amountPlaceholder)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(1)
    .setMaxLength(14);

  if (defaultAmount) {
    amountInput.setValue(String(defaultAmount));
  }

  const fromSelect = new StringSelectMenuBuilder()
    .setCustomId('from_method')
    .setPlaceholder('Nie wybrano żadnej opcji.')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      FROM_METHODS.map((m) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(m.label)
          .setValue(m.id)
          .setEmoji(em.methodComp(m.id, m.emoji))
          .setDefault(defaultFrom === m.id)
      )
    );

  const toSelect = new StringSelectMenuBuilder()
    .setCustomId('to_method')
    .setPlaceholder('Nie wybrano żadnej opcji.')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      TO_METHODS.map((m) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(m.label)
          .setValue(m.id)
          .setEmoji(em.methodComp(m.id, m.emoji))
          .setDefault(defaultTo === m.id)
      )
    );

  const currencySelect = new StringSelectMenuBuilder()
    .setCustomId('currency')
    .setPlaceholder('Wybierz walutę')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      CURRENCIES.map((c) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(c.label)
          .setValue(c.code)
          .setEmoji(em.currencyComp(c.code, c.emoji))
          .setDefault((defaultCurrency || 'PLN') === c.code)
      )
    );

  return [
    new LabelBuilder().setLabel(amountLabel).setTextInputComponent(amountInput),
    new LabelBuilder().setLabel('Z CZEGO:').setStringSelectMenuComponent(fromSelect),
    new LabelBuilder().setLabel('NA CO:').setStringSelectMenuComponent(toSelect),
    new LabelBuilder().setLabel('JAKĄ WALUTĘ POSIADASZ:').setStringSelectMenuComponent(currencySelect),
  ];
}

/**
 * Modal otwierany po wybraniu kategorii w panelu ticketów.
 */
function buildCategoryModal(categoryId, guild = null) {
  const category = CATEGORY_MAP.get(categoryId);
  if (!category) return null;

  if (category.hasExchangeForm) {
    return new ModalBuilder()
      .setCustomId(`ticket:modal_create:${category.id}`)
      .setTitle(category.modalTitle)
      .addLabelComponents(...buildExchangeModalLabels({ guild }));
  }

  return buildSupportCreateModal(guild);
}

/**
 * Dedykowany modal tworzenia ticketa pomocy ("Chciałbym otrzymać pomoc.").
 */
function buildSupportCreateModal(guild = null) {
  const em = createEmojiResolver(guild);

  const issueTypeSelect = new StringSelectMenuBuilder()
    .setCustomId('issue_type')
    .setPlaceholder('Wybierz kategorię zgłoszenia...')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      SUPPORT_ISSUE_TYPES.map((item) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(item.label)
          .setDescription(item.description)
          .setValue(item.id)
          .setEmoji(item.id === 'other' ? em.uiComp('sup_category') : item.emoji)
      )
    );

  const subjectInput = new TextInputBuilder()
    .setCustomId('subject')
    .setPlaceholder('Krótki temat sprawy (troll-tickety = czarna lista)')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(3)
    .setMaxLength(100);

  const detailsInput = new TextInputBuilder()
    .setCustomId('details')
    .setPlaceholder('Opisz dokładnie w czym możemy pomóc...')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMinLength(5)
    .setMaxLength(1000);

  return new ModalBuilder()
    .setCustomId('support:modal_create')
    .setTitle('Potrzebne informacje — Pomoc')
    .addLabelComponents(
      new LabelBuilder().setLabel('TYP ZGŁOSZENIA:').setStringSelectMenuComponent(issueTypeSelect),
      new LabelBuilder().setLabel('TEMAT:').setTextInputComponent(subjectInput),
      new LabelBuilder().setLabel('OPIS SPRAWY:').setTextInputComponent(detailsInput)
    );
}

/**
 * Modale kalkulatorów prowizji.
 */
function buildCalculatorModal(mode = 'forward', guild = null) {
  const isReverse = mode === 'reverse';
  return new ModalBuilder()
    .setCustomId(`exchange:calc_modal:${isReverse ? 'reverse' : 'forward'}`)
    .setTitle(isReverse ? 'Kalkulator: Ile wysłać?' : 'Kalkulator prowizji')
    .addLabelComponents(
      ...buildExchangeModalLabels({
        amountLabel: isReverse ? 'ILE CHCESZ OTRZYMAĆ:' : 'JAKA KWOTA:',
        amountPlaceholder: 'Przykład: 100',
        guild,
      })
    );
}

/**
 * Modal edycji ustawień istniejącego ticketa wymiany ("Zmień ustawienia").
 */
function buildEditTicketModal(ticket, guild = null) {
  const defaultAmount =
    typeof ticket.amountOriginalCents === 'number' && ticket.amountOriginalCents > 0
      ? formatPln(ticket.amountOriginalCents)
      : null;

  return new ModalBuilder()
    .setCustomId(`ticket:modal_edit:${ticket.id}`)
    .setTitle('Zmień ustawienia wymiany')
    .addLabelComponents(
      ...buildExchangeModalLabels({
        defaultAmount,
        defaultFrom: ticket.fromMethod,
        defaultTo: ticket.toMethod,
        defaultCurrency: ticket.currencyCode || 'PLN',
        guild,
      })
    );
}

/**
 * Modal zamknięcia ticketa z opcjonalnym powodem.
 */
function buildCloseReasonModal(ticketId) {
  const reasonInput = new TextInputBuilder()
    .setCustomId('reason')
    .setPlaceholder('Np. Wymiana zrealizowana / Brak odpowiedzi / Rezygnacja')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(200);

  return new ModalBuilder()
    .setCustomId(`ticket:modal_close:${ticketId}`)
    .setTitle('Zamknij ticketa')
    .addLabelComponents(
      new LabelBuilder().setLabel('Powód zamknięcia (opcjonalnie)').setTextInputComponent(reasonInput)
    );
}

/**
 * Dedykowany modal zamknięcia ticketa pomocy (bez opcji wymian).
 */
function buildSupportCloseReasonModal(ticketId) {
  const reasonInput = new TextInputBuilder()
    .setCustomId('reason')
    .setPlaceholder('Np. Sprawa rozwiązana / Brak odpowiedzi / Zakończono')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(200);

  return new ModalBuilder()
    .setCustomId(`support:modal_close:${ticketId}`)
    .setTitle('Zamknij ticket pomocy')
    .addLabelComponents(
      new LabelBuilder().setLabel('Powód zamknięcia (opcjonalnie)').setTextInputComponent(reasonInput)
    );
}

/**
 * Dedykowany modal dodawania osoby do ticketa pomocy.
 */
function buildSupportAddUserModal(ticketId) {
  const userSelect = new UserSelectMenuBuilder()
    .setCustomId('target_user')
    .setPlaceholder('Wyszukaj i wybierz osobę z serwera...')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1);

  return new ModalBuilder()
    .setCustomId(`support:modal_add_user:${ticketId}`)
    .setTitle('Dodaj osobę do ticketa pomocy')
    .addLabelComponents(
      new LabelBuilder().setLabel('Wybierz użytkownika').setUserSelectMenuComponent(userSelect)
    );
}

/**
 * Dedykowany modal usuwania osoby z ticketa pomocy.
 */
function buildSupportRemoveUserModal(ticketId) {
  const userSelect = new UserSelectMenuBuilder()
    .setCustomId('target_user')
    .setPlaceholder('Wyszukaj osobę do usunięcia z kanału...')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1);

  return new ModalBuilder()
    .setCustomId(`support:modal_remove_user:${ticketId}`)
    .setTitle('Usuń osobę z ticketa pomocy')
    .addLabelComponents(
      new LabelBuilder().setLabel('Wybierz użytkownika do usunięcia').setUserSelectMenuComponent(userSelect)
    );
}

/**
 * Dedykowany modal zamknięcia troll-ticketa pomocy wraz z dodaniem autora na czarną listę.
 */
function buildSupportCloseBlacklistModal(ticketId) {
  const reasonInput = new TextInputBuilder()
    .setCustomId('reason')
    .setPlaceholder('Np. Troll-ticket / spam / nadużycie systemu pomocy')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(200);

  return new ModalBuilder()
    .setCustomId(`support:modal_close_blacklist:${ticketId}`)
    .setTitle('Zamknij + Blacklista 10 min')
    .addLabelComponents(
      new LabelBuilder().setLabel('Powód blokady na 10 min i zamknięcia').setTextInputComponent(reasonInput)
    );
}

/**
 * Modal dodawania dowolnego użytkownika do kanału ticketa (natywny Discord User Picker).
 */
function buildAddUserModal(ticketId) {
  const userSelect = new UserSelectMenuBuilder()
    .setCustomId('target_user')
    .setPlaceholder('Wyszukaj i wybierz osobę z serwera...')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1);

  return new ModalBuilder()
    .setCustomId(`ticket:modal_add_user:${ticketId}`)
    .setTitle('Dodaj osobę do ticketa')
    .addLabelComponents(
      new LabelBuilder().setLabel('Wybierz użytkownika').setUserSelectMenuComponent(userSelect)
    );
}

/**
 * Modal ręcznego wystawiania Legit Checka na #legit-check (zwraca prawdziwe komunikaty Ephemeral "Dismiss message").
 */
function buildLegitCheckModal() {
  const vouchInput = new TextInputBuilder()
    .setCustomId('vouch_text')
    .setPlaceholder('+rep <@ID> wymiana 50.00 PLN BLIK na LTC')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(10)
    .setMaxLength(200);

  return new ModalBuilder()
    .setCustomId('legit:submit_modal')
    .setTitle('Wystaw Legit Check')
    .addLabelComponents(
      new LabelBuilder().setLabel('Wklej dokładny wzór swojej wymiany:').setTextInputComponent(vouchInput)
    );
}

/**
 * Wiadomość podsumowująca ticket w stylu Components V2 + customowe ikony + ping ról wymieniających.
 */
function buildTicketSummaryComponents(ticket, { mentionLine = null, guild = null } = {}) {
  const em = createEmojiResolver(guild);
  const arrow = em.uiText('arrow');
  const category = CATEGORY_MAP.get(ticket.categoryType) || {
    title: 'Ticket',
    hasExchangeForm: false,
  };
  const isSupport = ticket.categoryType === 'support' || !category.hasExchangeForm;
  const isClosed = ticket.status === 'CLOSED';
  const isCompleted = ticket.status === 'COMPLETED';

  let statusText = isSupport ? '`Oczekuje na moderatora`' : '`Oczekuje na wymieniającego`';
  if (isClosed) {
    statusText = '`ZAMKNIĘTY`';
  } else if (isCompleted) {
    statusText = `${em.uiText('success')} \`${isSupport ? 'ROZWIĄZANY' : 'ZAKOŃCZONA WYMIANA'}\`${ticket.claimedBy ? ` (<@${ticket.claimedBy}>)` : ''}`;
  } else if (ticket.claimedBy) {
    statusText = `Przejęty przez <@${ticket.claimedBy}> ${em.uiText('success')}`;
  }

  const creatorLabel = isSupport ? 'Zgłaszający' : 'Klient';
  const detailLines = [`> ${em.uiText('user')} **${creatorLabel}:** <@${ticket.creatorId}>`];

  if (category.hasExchangeForm && ticket.fromMethod && ticket.toMethod && ticket.amountOriginalCents) {
    const cur = CURRENCY_MAP.get(ticket.currencyCode || 'PLN') || CURRENCIES[0];
    const calc = calculateExchange(ticket.amountOriginalCents, ticket.fromMethod, ticket.toMethod, cur.code);

    if (calc.ok) {
      const fromIcon = em.methodText(calc.from.id, calc.from.emoji);
      const toIcon = em.methodText(calc.to.id, calc.to.emoji);
      const plnSendNote = cur.code !== 'PLN' ? ` *(≈ ${calc.amountPlnFormatted} PLN)*` : '';
      const plnNetNote = cur.code !== 'PLN' ? ` *(≈ ${calc.netPlnFormatted} PLN)*` : '';
      const feeText = calc.usedMinFee
        ? `\`${calc.effectiveFeeFormatted} ${cur.code}\` *(min. prowizja ${formatAmount2(calc.minCommissionPln ?? LIMITS.MIN_COMMISSION_PLN)} PLN)*`
        : `**${calc.feePercent}%** (\`${calc.effectiveFeeFormatted} ${cur.code}\`)`;

      detailLines.push(
        `> ${em.uiText('cart')} **Wymiana:** ${fromIcon} **${calc.from.label}** ${arrow} ${toIcon} **${calc.to.label}**`,
        `> ${arrow} **Kwota wysyłana:** \`${calc.amountFormatted} ${cur.code}\`${plnSendNote}`,
        `> ${em.uiText('info')} **Prowizja:** ${feeText}`,
        `> ${em.uiText('success')} **Do otrzymania:** **\`${calc.netFormatted} ${cur.code}\`**${plnNetNote}`
      );
    } else {
      const fromLabel = METHOD_MAP.get(ticket.fromMethod)?.label || ticket.fromMethod;
      const toLabel = METHOD_MAP.get(ticket.toMethod)?.label || ticket.toMethod;
      detailLines.push(
        `> ${em.uiText('cart')} **Wymiana:** \`${sanitizeInlineCode(fromLabel)} → ${sanitizeInlineCode(toLabel)}\``,
        `> ${arrow} **Kwota:** \`${formatPln(ticket.amountOriginalCents)} ${cur.code}\``
      );
    }
  } else {
    detailLines.push(
      `> ${em.uiText('info')} **Temat:** \`${sanitizeInlineCode(ticket.subject || 'Brak tematu')}\``,
      `> ${arrow} **Szczegóły:** ${sanitizeUserText(ticket.details || 'Brak opisu.', 1000)}`
    );
  }

  detailLines.push(`> ${em.uiText('shield')} **Status:** ${statusText}`);

  const options = [
    new StringSelectMenuOptionBuilder().setLabel('Przejmij ticketa').setValue('claim').setEmoji(em.uiComp('timer')),
    ...(isSupport
      ? []
      : [
          new StringSelectMenuOptionBuilder()
            .setLabel('Oznacz jako zrealizowane')
            .setValue('complete')
            .setEmoji(em.uiComp('success')),
        ]),
    new StringSelectMenuOptionBuilder().setLabel('Dodaj osobę').setValue('add_user').setEmoji(em.uiComp('user')),
    new StringSelectMenuOptionBuilder()
      .setLabel(isSupport ? 'Powiadom Moderatora' : 'Powiadom Wymieniającego')
      .setValue('notify')
      .setEmoji(em.uiComp('bell')),
    new StringSelectMenuOptionBuilder().setLabel('Odprzejmij ticketa').setValue('unclaim').setEmoji(em.uiComp('hammer')),
    new StringSelectMenuOptionBuilder().setLabel('Zamknij ticketa').setValue('close').setEmoji(em.uiComp('shield')),
  ];

  const manageMenu = new StringSelectMenuBuilder()
    .setCustomId(`ticket:manage:${ticket.id}`)
    .setPlaceholder(isSupport ? 'Zarządzaj ticketem...' : 'Zarządzaj wymianą...')
    .setDisabled(isClosed)
    .addOptions(options);

  const container = new ContainerBuilder().setAccentColor(
    isCompleted ? COLORS.SUCCESS_GREEN : COLORS.BRAND_PURPLE
  );

  if (!isSupport) {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`### ${em.uiText('ticket')} Ticket #${ticket.ticketNumber} — ${category.title}`)
      )
      .addSeparatorComponents(smallDivider());
  }

  container
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(detailLines.join('\n')))
    .addSeparatorComponents(smallDivider());

  if (category.hasExchangeForm) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('info')} **WAŻNE:** Wyślij środki dopiero gdy wymieniający przejmie ticketa! Nie podawaj kodów przed przejęciem.`
      )
    );
  }

  container
    .addActionRowComponents(new ActionRowBuilder().addComponents(manageMenu))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  const components = [];
  if (mentionLine) {
    components.push(new TextDisplayBuilder().setContent(mentionLine));
  }
  components.push(container);

  return components;
}

/**
 * Dedykowana karta podsumowująca ticket pomocy (Components V2, całkowicie oddzielona od wymian).
 */
function buildSupportSummaryComponents(ticket, { mentionLine = null, guild = null } = {}) {
  const em = createEmojiResolver(guild);
  const isClosed = ticket.status === 'CLOSED';
  const isClaimed = Boolean(ticket.claimedBy) && !isClosed;
  const issueTypeLabel = getSupportIssueTypeLabel(ticket.issueType);

  let statusText = '`Oczekuje na moderatora`';
  if (isClosed) {
    statusText = '`ZAMKNIĘTY`';
  } else if (isClaimed) {
    statusText = `Przejęty przez <@${ticket.claimedBy}> ${em.uiText('success')}`;
  } else if (ticket.escalatedAt) {
    statusText = '`Przekazany do Administracji`';
  }

  const statusIcon = isClaimed
    ? em.uiText('sup_status')
    : isClosed
      ? em.uiText('sup_close')
      : em.uiText('sup_status_loading');

  const detailLines = [
    `> ${em.uiText('sup_reporter')} **Zgłaszający:** <@${ticket.creatorId}>`,
    ...(issueTypeLabel
      ? [`> ${em.uiText('sup_category')} **Typ zgłoszenia:** \`${sanitizeInlineCode(issueTypeLabel)}\``]
      : []),
    `> ${em.uiText('sup_topic')} **Temat:** \`${sanitizeInlineCode(ticket.subject || 'Brak tematu')}\``,
    `> ${em.uiText('sup_details')} **Szczegóły:** ${sanitizeUserText(ticket.details || 'Brak opisu.', 1000)}`,
    `> ${statusIcon} **Status:** ${statusText}`,
  ];

  // Dynamiczne menu: przed przejęciem tylko "Przejmij ticketa", po przejęciu "Przejmij" znika i pojawia się "Odprzejmij ticketa"
  const options = [
    ...(!isClaimed
      ? [
          new StringSelectMenuOptionBuilder()
            .setLabel('Przejmij ticketa')
            .setDescription('Przejmij obsługę tego zgłoszenia (Obsługa)')
            .setValue('claim')
            .setEmoji(em.uiComp('sup_claim')),
        ]
      : [
          new StringSelectMenuOptionBuilder()
            .setLabel('Odprzejmij ticketa')
            .setDescription('Zwolnij ticket z powrotem do puli (Obsługa)')
            .setValue('unclaim')
            .setEmoji(em.uiComp('hammer')),
        ]),
    new StringSelectMenuOptionBuilder()
      .setLabel('Dodaj osobę')
      .setDescription('Nadaj wybranej osobie dostęp do kanału (Obsługa)')
      .setValue('add_user')
      .setEmoji(em.uiComp('sup_add_user')),
    new StringSelectMenuOptionBuilder()
      .setLabel('Usuń osobę')
      .setDescription('Odbierz wybranej osobie dostęp do kanału (Obsługa)')
      .setValue('remove_user')
      .setEmoji(em.uiComp('sup_remove_user')),
    new StringSelectMenuOptionBuilder()
      .setLabel('Powiadom Moderatora')
      .setDescription('Wyślij przypomnienie do obsługi (Zgłaszający)')
      .setValue('notify')
      .setEmoji(em.uiComp('sup_bell')),
    new StringSelectMenuOptionBuilder()
      .setLabel('Przekaż do Admina')
      .setDescription('Eskaluj sprawę do Administracji (Obsługa)')
      .setValue('escalate')
      .setEmoji(em.uiComp('sup_escalate')),
    new StringSelectMenuOptionBuilder()
      .setLabel('Zamknij ticketa')
      .setDescription('Zamknij zgłoszenie i zapisz transkrypt (Obsługa)')
      .setValue('close')
      .setEmoji(em.uiComp('sup_close')),
    new StringSelectMenuOptionBuilder()
      .setLabel('Zamknij + Blacklista (10 min)')
      .setDescription('Zamknij troll-ticket i zablokuj autora na 10 min (Mod/Admin)')
      .setValue('close_blacklist')
      .setEmoji(em.uiComp('sup_blacklist')),
  ];

  const manageMenu = new StringSelectMenuBuilder()
    .setCustomId(`support:manage:${ticket.id}`)
    .setPlaceholder('Zarządzaj ticketem...')
    .setDisabled(isClosed)
    .addOptions(options);

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${em.uiText('shield')} Pomoc #${ticket.ticketNumber}`)
    )
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(detailLines.join('\n')))
    .addSeparatorComponents(smallDivider())
    .addActionRowComponents(new ActionRowBuilder().addComponents(manageMenu))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  const components = [];
  if (mentionLine) {
    components.push(new TextDisplayBuilder().setContent(mentionLine));
  }
  components.push(container);

  return components;
}

/**
 * Karta Components V2 wysyłana po eskalacji ticketa pomocy do Administracji.
 */
function buildSupportEscalatedPayload({ ticket, actorId, adminRoleId = null, guild = null }) {
  const em = createEmojiResolver(guild);

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.WARN_YELLOW)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          `> ${em.uiText('sup_escalate')} **Ticket pomocy #${ticket.ticketNumber} został przekazany do Administracji przez:** <@${actorId}>`,
          `> ${em.uiText('info')} **Administracja może teraz przejąć zgłoszenie z menu powyżej.**`,
        ].join('\n')
      )
    )
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  const components = [];
  if (adminRoleId) {
    components.push(new TextDisplayBuilder().setContent(`<@&${adminRoleId}>`));
  }
  components.push(container);

  return {
    components,
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * Dedykowana karta Components V2 wysyłana po przejęciu ticketa pomocy przez moderatora / obsługę.
 */
function buildSupportClaimedPayload({ ticket, claimerId, guild = null }) {
  const em = createEmojiResolver(guild);

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          `> ${em.uiText('success')} **Ticket pomocy został przejęty przez:** <@${claimerId}>`,
          `> ${em.uiText('info')} **Moderator wkrótce pomoże Ci w rozwiązaniu sprawy.**`,
        ].join('\n')
      )
    )
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  const components = [];
  if (ticket?.creatorId) {
    components.push(new TextDisplayBuilder().setContent(`<@${ticket.creatorId}> <@${claimerId}>`));
  }
  components.push(container);

  return {
    components,
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * Buduje sekcję danych realizatora (adres portfela krypto lub dane do wpłaty)
 * dopasowaną do metody wysyłanej przez klienta (`ticket.fromMethod`).
 */
function buildSellerPaymentSection(ticket, sellerWallets, em) {
  const fromMethod = ticket?.fromMethod ? String(ticket.fromMethod).toLowerCase() : null;
  if (!fromMethod) return null;

  const wallets = sellerWallets && typeof sellerWallets === 'object' ? sellerWallets : {};
  const sellerMethod = SELLER_PAYMENT_METHOD_MAP.get(fromMethod);
  const methodInfo = METHOD_MAP.get(fromMethod);
  const methodEmoji = em.methodText(fromMethod, methodInfo?.emoji || '💳');
  const savedValue = typeof wallets[fromMethod] === 'string' ? wallets[fromMethod].trim() : '';

  if (sellerMethod) {
    if (savedValue) {
      if (sellerMethod.kind === 'wallet') {
        return [
          `${em.uiText('exchanger')} **Dane realizatora do wpłaty**`,
          `> ${methodEmoji} **Portfel ${sellerMethod.label}:**`,
          `> \`${sanitizeInlineCode(savedValue, 140)}\``,
          `-# ${em.uiText('shield')} Sprawdź dokładnie adres i sieć przed wysłaniem środków.`,
        ].join('\n');
      }

      return [
        `${em.uiText('exchanger')} **Dane realizatora do wpłaty**`,
        `> ${methodEmoji} **${sellerMethod.label}:** \`${sanitizeInlineCode(savedValue, 140)}\``,
        `-# ${em.uiText('shield')} Zweryfikuj dane odbiorcy przed wykonaniem przelewu.`,
      ].join('\n');
    }

    const missingNoun = sellerMethod.kind === 'wallet' ? 'dodanego portfela' : 'dodanych danych płatności';

    return [
      `${em.uiText('exchanger')} **Dane realizatora do wpłaty**`,
      `> ⚠️ **Realizator nie ma ${missingNoun} dla** ${methodEmoji} **${sellerMethod.label}**`,
    ].join('\n');
  }

  // Metody oparte na kodzie / PIN-ie (np. KOD BLIK, PSC)
  const methodLabel = methodInfo?.label || fromMethod.toUpperCase();
  return [
    `${em.uiText('exchanger')} **Dane realizatora do wpłaty**`,
    `> ${methodEmoji} **Metoda wpłaty:** \`${methodLabel}\` — nie wymaga adresu portfela.`,
    `-# ${em.uiText('info')} Przekaż kod / PIN na tym kanale po potwierdzeniu przez realizatora.`,
  ].join('\n');
}

/**
 * Karta Components V2 wysyłana na kanale ticketa po przejęciu go przez moderatora / wymieniającego.
 */
function buildTicketClaimedPayload({ ticket, winnerId, guild = null, sellerWallets = null }) {
  const em = createEmojiResolver(guild);
  const isSupport = ticket?.categoryType === 'support';
  const noteLine = isSupport
    ? `> ${em.uiText('info')} **Moderator wkrótce pomoże Ci w rozwiązaniu sprawy.**`
    : `> ${em.uiText('info')} **Możesz teraz bezpiecznie przejść do wymiany.**`;

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.SNOW_BLUE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [`> ${em.uiText('success')} **Ticket został przejęty przez:** <@${winnerId}>`, noteLine].join('\n')
      )
    );

  if (!isSupport) {
    const paymentSection = buildSellerPaymentSection(ticket, sellerWallets, em);
    if (paymentSection) {
      container
        .addSeparatorComponents(smallDivider())
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(paymentSection));
    }
  }

  container
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  const components = [];
  if (ticket?.creatorId) {
    components.push(new TextDisplayBuilder().setContent(`<@${ticket.creatorId}> <@${winnerId}>`));
  }
  components.push(container);

  return {
    components,
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * Embed losowania przejęcia ticketa (z customowymi ikonami).
 */
function buildRaffleEmbed({ secondsLeft, participants, finished = false, winnerId = null, guild = null }) {
  const em = createEmojiResolver(guild);
  const arrow = em.uiText('arrow');

  const participantText =
    participants.length > 0
      ? participants
        .map((p) => {
          const limitTag =
            typeof p.limitGrosze === 'number'
              ? ` [ LIMIT ${Math.floor(p.limitGrosze / 100)} ]`
              : ' [ NO LIMIT ]';
          return `<@${p.userId}>${limitTag}`;
        })
        .join(' ')
      : '`Brak uczestników`';

  if (finished && winnerId) {
    return new EmbedBuilder()
      .setColor(COLORS.SUCCESS_GREEN)
      .setDescription(
        [
          `### ${em.uiText('success')} Przejmowanie ticketa`,
          `${arrow} Losowanie zakończone! Ticket przejmuje: <@${winnerId}>`,
          `${arrow} Brali udział : ${participantText}`,
        ].join('\n')
      );
  }

  return new EmbedBuilder()
    .setColor(COLORS.RAFFLE_DARK)
    .setDescription(
      [
        `### ${em.uiText('timer')} Przejmowanie ticketa`,
        `${arrow} Koniec losowania za \`${Math.max(0, secondsLeft)}s\``,
        `${arrow} Bierze udział : ${participantText}`,
      ].join('\n')
    );
}

function buildRaffleComponents(ticketId, disabled = false, guild = null) {
  const em = createEmojiResolver(guild);
  const joinBtn = new ButtonBuilder()
    .setCustomId(`ticket:raffle_join:${ticketId}`)
    .setLabel('Dołącz')
    .setEmoji(em.uiComp('cart'))
    .setStyle(ButtonStyle.Success)
    .setDisabled(disabled);

  return [new ActionRowBuilder().addComponents(joinBtn)];
}

function buildCompletedTicketComponents(ticketId, guild = null) {
  const em = createEmojiResolver(guild);
  const closeBtn = new ButtonBuilder()
    .setCustomId(`ticket:quick_close:${ticketId}`)
    .setLabel('Zamknij ticketa')
    .setEmoji(em.uiComp('shield'))
    .setStyle(ButtonStyle.Danger);

  return [new ActionRowBuilder().addComponents(closeBtn)];
}

/**
 * Buduje dokładną treść wiadomości Legit Check:
 * `+rep <@realizator> wymiana <ilosc> <waluta> <metoda> na <metoda2>`
 */
function formatLegitCheckText(ticket, realizatorId) {
  const targetMention = realizatorId ? `<@${realizatorId}>` : '@Realizator';
  if (ticket.categoryType === 'exchange' && ticket.fromMethod && ticket.toMethod && ticket.amountOriginalCents) {
    const fromLabel = METHOD_MAP.get(ticket.fromMethod)?.label || ticket.fromMethod;
    const toLabel = METHOD_MAP.get(ticket.toMethod)?.label || ticket.toMethod;
    const cur = CURRENCY_MAP.get(ticket.currencyCode || 'PLN')?.code || 'PLN';
    const amount = formatPln(ticket.amountOriginalCents);
    return `+rep ${targetMention} wymiana ${amount} ${cur} ${fromLabel} na ${toLabel}`;
  }
  return `+rep ${targetMention} szybka i bezproblemowa obsługa!`;
}

/**
 * Informacyjny panel kanału #legit-check (kompaktowy wzór + przykład + automatyczny licznik bez banera i bez przycisku).
 */
function buildLegitCheckInfoPayload(guildConfig, guild = null, legitCount = null) {
  const em = createEmojiResolver(guild);
  const safeCount =
    typeof legitCount === 'number' && Number.isFinite(legitCount)
      ? Math.max(0, Math.floor(legitCount))
      : null;

  const textBlocks = [
    new TextDisplayBuilder().setContent(
      `> ${em.uiText('info')} **Wzór:**\n\`+rep @realizator wymiana [KWOTA] [WALUTA] [Z CZEGO] na [NA CO]\``
    ),
    new TextDisplayBuilder().setContent(
      `> ${em.uiText('success')} **Przykład:**\n+rep @bub3ns wymiana 100.00 PLN BLIK na LTC`
    ),
  ];

  if (safeCount !== null) {
    textBlocks.push(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('shield')} **Łącznie Legit Checków:** **\`${safeCount}\`**`
      )
    );
  }

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(...textBlocks)
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * Informacyjny panel bezpieczeństwa na kanale #czy-legit / zaufanie.
 */
function buildTrustGuidePayload(guildConfig, guild = null, legitChannelId = null) {
  const em = createEmojiResolver(guild);
  const { url, files } = resolveBannerMedia(guildConfig);
  const legitMention = legitChannelId ? `<#${legitChannelId}>` : '`#legit-check`';

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${em.uiText('shield')} Bezpieczeństwo i Weryfikacja — ${BRAND.NAME}`),
      new TextDisplayBuilder().setContent(
        [
          `> ${em.uiText('success')} Wszystkie zweryfikowane opinie klientów znajdziesz na kanale ${legitMention}.`,
          `> ${em.uiText('info')} Po każdej zakończonej wymianie klient może kliknąć **Wystaw automatycznie** w tickecie, co publikuje autentyczny wpis z jego nickiem i avatarem.`,
          `> ${em.uiText('shield')} **Zasady bezpieczeństwa:**`,
          `> • Nigdy nie wysyłaj pieniędzy ani kodów **przed przejęciem ticketa** przez osobę z rolą **Realizator**.`,
          `> • Realizatorzy nigdy nie piszą pierwsi w prywatnych wiadomościach (DM) z prośbą o przelew.`,
          `> • Zawsze sprawdzaj wyliczenie kwoty i prowizji w podsumowaniu bota.`,
        ].join('\n')
      )
    )
    .addSeparatorComponents(smallDivider());

  if (url) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(url))
    );
  }

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
  );

  return {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * Czy ticket kwalifikuje się do automatycznego wystawienia Legit Checka (<= 20.00 PLN).
 */
function isAutoVouchAllowed(ticket) {
  if (!ticket) return false;
  if (typeof ticket.amountGrosze !== 'number' || ticket.amountGrosze <= 0) return true;
  return ticket.amountGrosze <= LIMITS.MAX_AUTO_VOUCH_PLN * 100;
}

/**
 * Ścisłe porównanie wiadomości wysłanej na #legit-check z oczekiwanym wzorem.
 * Obsługuje wielkie/małe litery oraz <@!ID> -> <@ID>; odrzuca bloki kodu (``` / `) oraz każdy zmieniony/dodatkowy tekst.
 */
function normalizeLegitCheckInput(text) {
  return String(text || '')
    .replace(/<@!(\d{17,20})>/g, '<@$1>')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function matchesLegitCheckPattern(rawContent, expectedText) {
  if (!rawContent || !expectedText) return false;
  return normalizeLegitCheckInput(rawContent) === normalizeLegitCheckInput(expectedText);
}

/**
 * Wiadomość wysyłana na czat ticketa po wybraniu "Oznacz jako zrealizowane":
 * Wzór + Przykład z danymi tej wymiany + Baner + lista opcji (Select Menu zamiast przycisków).
 * Dla kwot > 20.00 PLN opcja automatycznego wystawienia jest wyłączona — wymagane ręczne wklejenie na #legit-check.
 */
function buildTicketCompletedVouchPayload(ticket, realizatorId, guildConfig, guild = null, { vouchSent = false, includeFiles = true } = {}) {
  const em = createEmojiResolver(guild);
  const { url, files } = resolveBannerMedia(guildConfig);
  const vouchPreview = formatLegitCheckText(ticket, realizatorId);
  const allowAuto = isAutoVouchAllowed(ticket);
  const legitChanMention = guildConfig?.legitCheckChannelId
    ? `<#${guildConfig.legitCheckChannelId}>`
    : '`#legit-check`';

  const menuOptions = [];
  if (allowAuto && !vouchSent) {
    menuOptions.push(
      new StringSelectMenuOptionBuilder()
        .setLabel('Wystaw automatycznie')
        .setDescription('Wystawia Legit Check za Ciebie i zamyka ticket (do 20.00 PLN)')
        .setValue('auto_vouch')
        .setEmoji(em.uiComp('success'))
    );
  }
  menuOptions.push(
    new StringSelectMenuOptionBuilder()
      .setLabel('Kopiuj wzór')
      .setDescription('Wyświetla gotowy tekst +rep do wklejenia na #legit-check')
      .setValue('copy_vouch')
      .setEmoji(em.uiComp('info')),
    new StringSelectMenuOptionBuilder()
      .setLabel('Zamknij ticketa')
      .setDescription('Ręczne zamknięcie ticketa (tylko Realizator / Admin)')
      .setValue('close')
      .setEmoji(em.uiComp('shield'))
  );

  const vouchMenu = new StringSelectMenuBuilder()
    .setCustomId(`ticket:vouch_menu:${ticket.id}`)
    .setPlaceholder(vouchSent ? 'Legit Check został już wystawiony' : 'Wybierz opcję...')
    .setDisabled(ticket.status === 'CLOSED')
    .addOptions(menuOptions);

  const instructionLine = allowAuto
    ? `> ${em.uiText('info')} Możesz wybrać **Wystaw automatycznie** poniżej lub wkleić dokładny wzór na ${legitChanMention} — po wystawieniu ticket zamknie się automatycznie.`
    : `> ${em.uiText('info')} Wymiana przekracza **${formatAmount2(LIMITS.MAX_AUTO_VOUCH_PLN)} PLN** — wklej powyższy **dokładny wzór** ręcznie na kanale ${legitChanMention}, a ticket zamknie się automatycznie!`;

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${em.uiText('success')} Wymiana zrealizowana! Wystaw Legit Check`),
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('info')} **Wzór:**\n\`+rep @realizator wymiana [KWOTA] [Z CZEGO] na [NA CO]\``
      ),
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('success')} **Twój dokładny wzór:**\n${vouchPreview}`
      ),
      new TextDisplayBuilder().setContent(instructionLine)
    )
    .addSeparatorComponents(smallDivider());

  if (url) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(url))
    );
  }

  container
    .addActionRowComponents(new ActionRowBuilder().addComponents(vouchMenu))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    ...(includeFiles ? { files } : {}),
    flags: MessageFlags.IsComponentsV2,
  };
}

function isExchangeCompletedReason(reason) {
  const normalized = String(reason || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  return normalized === 'wymiana zrealizowana' || normalized.startsWith('wymiana zrealizowana');
}

function isTicketEligibleForReview(ticket) {
  if (!ticket || ticket.categoryType === 'support') return false;
  return (
    ticket.status === 'COMPLETED' ||
    Boolean(ticket.completedAt) ||
    (ticket.status === 'CLOSED' && isExchangeCompletedReason(ticket.closeReason))
  );
}

function formatStars(rating) {
  const n = Math.min(5, Math.max(1, Math.round(Number(rating) || 1)));
  return '⭐'.repeat(n) + '☆'.repeat(5 - n);
}

function buildStarOptions(descriptions) {
  return [5, 4, 3, 2, 1].map((n) =>
    new StringSelectMenuOptionBuilder()
      .setLabel(`${'⭐'.repeat(n)} (${n}/5) — ${descriptions[n]}`)
      .setValue(String(n))
  );
}

/**
 * Wiadomość DM wysyłana klientowi po zamknięciu ticketa z powodem "Wymiana Zrealizowana"
 * z przyciskiem otwierającym okienko (modal) wystawiania opinii.
 */
function buildReviewPromptDmPayload({ guildName, ticket, exchangerId, exchangerLabel = null, disabled = false }) {
  const fromLabel = ticket.fromMethod ? METHOD_MAP.get(ticket.fromMethod)?.label || ticket.fromMethod : null;
  const toLabel = ticket.toMethod ? METHOD_MAP.get(ticket.toMethod)?.label || ticket.toMethod : null;
  const amountLine =
    fromLabel && toLabel && typeof ticket.amountOriginalCents === 'number'
      ? `> 💱 **Wymiana:** **${fromLabel} → ${toLabel}** (\`${formatPln(ticket.amountOriginalCents)} ${ticket.currencyCode || 'PLN'}\`)`
      : null;

  const exchangerLine = exchangerId
    ? `> 👤 **Exchanger:** <@${exchangerId}>${exchangerLabel ? ` (\`${sanitizeInlineCode(exchangerLabel)}\`)` : ''}`
    : null;

  const embed = new EmbedBuilder()
    .setColor(disabled ? COLORS.SUCCESS_GREEN : 0xfacc15)
    .setTitle(
      disabled
        ? `✅ Dziękujemy za opinię — Ticket #${ticket.ticketNumber}`
        : `⭐ Wystaw opinię o wymianie — Ticket #${ticket.ticketNumber}`
    )
    .setDescription(
      [
        `> 🏠 **Serwer:** ${sanitizeUserText(guildName || 'Serwer Discord', 100)}`,
        exchangerLine,
        amountLine,
        '',
        disabled
          ? 'Twoja opinia została już zapisana i opublikowana. Dziękujemy!'
          : 'Twoja wymiana została oznaczona jako **Zrealizowana**.\nKliknij przycisk **Wystaw opinię** poniżej, aby otworzyć okienko i ocenić transakcję (1–5 ⭐ + opcjonalna treść).',
      ]
        .filter((line) => line !== null)
        .join('\n')
    )
    .setTimestamp();

  const btn = new ButtonBuilder()
    .setCustomId(`review:open:${ticket.guildId}:${ticket.id}`)
    .setLabel(disabled ? 'Opinia wystawiona' : 'Wystaw opinię')
    .setEmoji(disabled ? '✅' : '⭐')
    .setStyle(disabled ? ButtonStyle.Secondary : ButtonStyle.Success)
    .setDisabled(disabled);

  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(btn)],
  };
}

/**
 * Okienko (Modal) wystawiania opinii z 3 listami ocen 1–5 gwiazdek oraz opcjonalną treścią.
 */
function buildReviewModal(guildId, ticketId) {
  const speedSelect = new StringSelectMenuBuilder()
    .setCustomId('speed_rating')
    .setPlaceholder('Wybierz ocenę (1–5 gwiazdek)')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      buildStarOptions({
        5: 'Błyskawicznie',
        4: 'Szybko',
        3: 'Przeciętnie',
        2: 'Wolno',
        1: 'Bardzo wolno',
      })
    );

  const flowSelect = new StringSelectMenuBuilder()
    .setCustomId('flow_rating')
    .setPlaceholder('Wybierz ocenę (1–5 gwiazdek)')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      buildStarOptions({
        5: 'Bezproblemowo',
        4: 'Bardzo dobrze',
        3: 'Poprawnie',
        2: 'Były problemy',
        1: 'Bardzo źle',
      })
    );

  const executionSelect = new StringSelectMenuBuilder()
    .setCustomId('execution_rating')
    .setPlaceholder('Wybierz ocenę (1–5 gwiazdek)')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(
      buildStarOptions({
        5: 'Idealnie',
        4: 'Dobrze',
        3: 'Średnio',
        2: 'Słabo',
        1: 'Tragicznie',
      })
    );

  const commentInput = new TextInputBuilder()
    .setCustomId('comment')
    .setPlaceholder('Napisz kilka słów o swojej wymianie (opcjonalnie)...')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(500);

  return new ModalBuilder()
    .setCustomId(`review:submit:${guildId}:${ticketId}`)
    .setTitle('Wystaw opinię o wymianie')
    .addLabelComponents(
      new LabelBuilder().setLabel('Czas realizacji (1–5 ⭐):').setStringSelectMenuComponent(speedSelect),
      new LabelBuilder().setLabel('Przebieg transakcji (1–5 ⭐):').setStringSelectMenuComponent(flowSelect),
      new LabelBuilder().setLabel('Realizacja wymiany (1–5 ⭐):').setStringSelectMenuComponent(executionSelect),
      new LabelBuilder().setLabel('Treść opinii (opcjonalnie):').setTextInputComponent(commentInput)
    );
}

/**
 * Karta opublikowanej opinii wysyłana na kanał #opinie (Components V2).
 */
function buildPublishedReviewPayload({
  ticket,
  authorUser,
  exchangerUser = null,
  exchangerId,
  speedRating,
  flowRating,
  executionRating,
  comment = '',
  guild = null,
}) {
  const em = createEmojiResolver(guild);
  const arrow = em.uiText('arrow');

  const authorDisplay = sanitizeInlineCode(
    authorUser?.globalName || authorUser?.username || ticket.creatorId
  );
  const exchangerDisplay = exchangerUser
    ? sanitizeInlineCode(exchangerUser.globalName || exchangerUser.username)
    : null;

  const avgNum = (speedRating + flowRating + executionRating) / 3;
  const avgStr = avgNum.toFixed(1);
  const accentColor =
    avgNum >= 4 ? 0xfacc15 : avgNum >= 3 ? COLORS.WARN_YELLOW : COLORS.WARNING_RED;

  const infoLines = [
    `> ${em.uiText('user')} **Twórca opinii:** <@${authorUser.id}> (\`${authorDisplay}\`)`,
    `> ${em.uiText('exchanger')} **Nick exchangera:** <@${exchangerId}>${exchangerDisplay ? ` (\`${exchangerDisplay}\`)` : ''}`,
  ];

  if (ticket.fromMethod && ticket.toMethod && typeof ticket.amountOriginalCents === 'number') {
    const from = METHOD_MAP.get(ticket.fromMethod);
    const to = METHOD_MAP.get(ticket.toMethod);
    if (from && to) {
      const fromIcon = em.methodText(from.id, from.emoji);
      const toIcon = em.methodText(to.id, to.emoji);
      infoLines.push(
        `> ${em.uiText('cart')} **Wymiana:** ${fromIcon} **${from.label}** ${arrow} ${toIcon} **${to.label}** (\`${formatPln(ticket.amountOriginalCents)} ${ticket.currencyCode || 'PLN'}\`)`
      );
    }
  }

  const cleanComment = sanitizeUserText(comment || '', 500);
  const contentLine = cleanComment
    ? `> ${em.uiText('info')} **Treść:**\n> ${cleanComment.replace(/\n/g, '\n> ')}`
    : `> ${em.uiText('info')} **Treść:** *Brak*`;

  const ratingLines = [
    `> ${em.uiText('timer')} **Czas realizacji:** ${formatStars(speedRating)} (\`${speedRating}/5\`)`,
    `> ${arrow} **Przebieg transakcji:** ${formatStars(flowRating)} (\`${flowRating}/5\`)`,
    `> ${em.uiText('success')} **Realizacja wymiany:** ${formatStars(executionRating)} (\`${executionRating}/5\`)`,
    `> ⭐ **Średnia ocena:** **\`${avgStr} / 5\`**`,
  ];

  const container = new ContainerBuilder()
    .setAccentColor(accentColor)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent('### \u2800\u2800\u2800\u2800\u2800\u2800\u2800⭐ Nowa opinia ⭐'),
      new TextDisplayBuilder().setContent(infoLines.join('\n'))
    )
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(contentLine))
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(ratingLines.join('\n')),
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

/**
 * Karta powitalna wysyłana na kanał #powitalnia po dołączeniu nowego członka (Components V2, bez obrazków).
 */
function buildWelcomeCardPayload({ member = null, user = null, guild = null, memberNumber = null }) {
  const em = createEmojiResolver(guild);
  const targetUser = user || member?.user;
  const userId = targetUser?.id || member?.id || '0';
  const serverName = sanitizeUserText(guild?.name || BRAND.NAME, 100);
  let resolvedCount = Number(memberNumber);
  if (!Number.isFinite(resolvedCount) || resolvedCount < 1) {
    const rawCount = Number(guild?.memberCount) || 1;
    const cachedBots = guild?.members?.cache
      ? Array.from(guild.members.cache.values()).filter((m) => m.user?.bot).length
      : 0;
    const botSubtract = Math.max(cachedBots, rawCount > 1 ? 1 : 0);
    resolvedCount = Math.max(1, rawCount - botSubtract);
  }
  const year = new Date().getFullYear();

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          `> ${em.uiText('welcome')} **Witamy** <@${userId}> na serwerze **${serverName}**.`,
          `> ${em.uiText('members')} **Jesteś** naszym **${resolvedCount}** członkiem.`,
        ].join('\n')
      )
    )
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('heart')} **Mamy nadzieję**, że zostaniesz **z nami na dłużej.**`
      )
    )
    .addSeparatorComponents(smallDivider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} © ${year} ${serverName}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

module.exports = {
  buildTicketPanelPayload,
  buildFeesPanelPayload,
  buildFeesDetailPayload,
  buildCalculatorPanelPayload,
  buildCalculatorResultPayload,
  buildLegitCheckInfoPayload,
  buildTrustGuidePayload,
  buildTicketCompletedVouchPayload,
  formatLegitCheckText,
  isAutoVouchAllowed,
  matchesLegitCheckPattern,
  isExchangeCompletedReason,
  isTicketEligibleForReview,
  formatStars,
  buildReviewPromptDmPayload,
  buildReviewModal,
  buildPublishedReviewPayload,
  buildWelcomeCardPayload,
  buildCategoryModal,
  buildSupportCreateModal,
  buildSupportSummaryComponents,
  buildSupportClaimedPayload,
  buildSupportEscalatedPayload,
  buildSupportCloseReasonModal,
  buildSupportCloseBlacklistModal,
  buildSupportAddUserModal,
  buildSupportRemoveUserModal,
  SUPPORT_ISSUE_TYPES,
  getSupportIssueTypeLabel,
  buildCalculatorModal,
  buildEditTicketModal,
  buildCloseReasonModal,
  buildAddUserModal,
  buildLegitCheckModal,
  buildTicketSummaryComponents,
  buildTicketClaimedPayload,
  buildRaffleEmbed,
  buildRaffleComponents,
  buildCompletedTicketComponents,
  DEFAULT_BANNER_PATH,
  DEFAULT_AVATAR_PATH,
};
