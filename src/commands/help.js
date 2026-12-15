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
const { createEmojiResolver } = require('../services/emojiResolver');
const { safeAllowedMentions } = require('../security/sanitize');

function divider() {
  return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
}

/**
 * Pełna dokumentacja wszystkich komend bota wyświetlana przez /help oraz /help komenda:<nazwa>.
 */
const HELP_DOCS = Object.freeze({
  setup: {
    name: 'setup',
    role: 'Administrator',
    short: 'Konfiguracja całego serwera od zera, wgrywanie ikon z `src/assets`, ról, kategorii i paneli.',
    subcommands: [
      {
        usage: '/setup all [odswiez_panele]',
        desc: 'Buduje cały serwer od zera: wgrywa ikony z `src/assets`, tworzy role (`Realizator`, `NO LIMIT`, `limit 200/100/50/20`) z zapisem ID, tworzy kategorie `ZAUFANIE` (`#czy-legit`, `#legit-check`), `PROWIZJE`, `TICKET`, kategorie cenowe, `#logi-ticketow` oraz wysyła wszystkie panele.',
        params: [
          '`odswiez_panele` *(opcjonalny, Tak/Nie)* — czy usunąć poprzednie wiadomości paneli bota i wysłać nowe (domyślnie `Nie`).',
        ],
      },
      {
        usage: '/setup icons [nadpisz]',
        desc: 'Wgrywa na serwer brakujące (lub podmienia istniejące) customowe ikony emoji z folderu `src/assets`.',
        params: [
          '`nadpisz` *(opcjonalny, Tak/Nie)* — czy usunąć i ponownie wgrać istniejące już emoji nowszymi plikami z `src/assets` (domyślnie `Nie`).',
        ],
      },
      {
        usage: '/setup panels',
        desc: 'Odświeża panele bota wyłącznie na istniejących już kanałach (rozpoznaje ozdobne nazwy z emoji i polskimi znakami) — NIE tworzy nowych kanałów ani kategorii.',
        params: ['*Brak parametrów.*'],
      },
      {
        usage: '/setup configure [...]',
        desc: 'Ręczna zmiana dowolnego ustawienia bota (ról, kategorii cenowych, logów, czasu losowania, limitu otwartych ticketów, banera).',
        params: [
          '`rola_realizatora` / `rola_moderatora` / `rola_admina` *(Rola)* — role Realizatora, Moderatora (Pomoc) i Admina.',
          '`rola_limit_20` / `50` / `100` / `200` / `rola_no_limit` *(Rola)* — ręczne podpięcie ID ról limitowych.',
          '`kategoria_wymiana_0_20` / `20_50` / `50_100` / `100_200` / `200_plus` / `kategoria_pomoc` *(Kategoria)* — kategorie dla ticketów.',
          '`kanal_logow` / `kanal_logow_pomocy` / `kanal_legit_check` / `kanal_opinii` / `kanal_powitalni` *(Kanał)* — logi, logi pomocy, Legit Check, opinie i powitalnia.',
          '`czas_losowania` *(Liczba 3–60)* — czas trwania losowania przejęcia w sekundach.',
          '`max_otwartych` *(Liczba 1–5)* — max otwartych ticketów jednocześnie na użytkownika.',
          '`url_banera` *(Tekst)* — własny link `https://` do banera lub `default`.',
          '`blokuj_po_przejeciu` *(Tak/Nie)* — wycisza pozostałych realizatorów na kanale po przejęciu ticketa.',
          '`transkrypt_dm` *(Tak/Nie)* — wysyła klientowi transkrypt HTML na DM przy zamknięciu.',
        ],
      },
      {
        usage: '/setup view',
        desc: 'Wyświetla aktualną konfigurację serwera oraz wszystkie zapisane/wykryte role limitowe.',
        params: ['*Brak parametrów.*'],
      },
    ],
    examples: [
      '`/setup all` — pełna instalacja serwera od zera',
      '`/setup all odswiez_panele:True` — odświeżenie wszystkich paneli',
      '`/setup configure czas_losowania:15 blokuj_po_przejeciu:True`',
    ],
  },

  panel: {
    name: 'panel',
    role: 'Administrator',
    short: 'Wysyła wybrany interaktywny panel (Stwórz Ticket, Lista Prowizji lub Kalkulator).',
    subcommands: [
      {
        usage: '/panel [typ] [kanal] [zastap]',
        desc: 'Wysyła nowoczesny panel Components V2 z customowymi ikonami serwera.',
        params: [
          '`typ` *(opcjonalny, wybór)* — `Stwórz Ticket`, `Lista Prowizji`, `Kalkulator Prowizji`, `Legit Check`, `Zaufanie` lub `Powitalnia`.',
          '`kanal` *(opcjonalny, Kanał tekstowy)* — kanał docelowy (domyślnie kanał, na którym wpisano komendę).',
          '`zastap` *(opcjonalny, Tak/Nie)* — usuwa poprzednią wiadomość panelu bota z tego kanału przed wysłaniem nowej.',
        ],
      },
    ],
    examples: [
      '`/panel typ:Stwórz Ticket kanal:#stworz-ticket`',
      '`/panel typ:Lista Prowizji kanal:#lista-prowizji`',
      '`/panel typ:Kalkulator Prowizji kanal:#oblicz-prowizje`',
    ],
  },

  prowizje: {
    name: 'prowizje',
    role: 'Administrator',
    short: 'Zarządzanie stawkami prowizji `%`, minimalną prowizją i kursami walut w `prowizje.json` na żywo.',
    subcommands: [
      {
        usage: '/prowizje ustaw <z_czego> <na_co> <procent>',
        desc: 'Ustawia lub zmienia prowizję procentową dla wybranej pary wymiany (działa natychmiast bez restartu).',
        params: [
          '`z_czego` *(wymagany, wybór)* — metoda wysyłana przez klienta (np. `BLIK`, `KOD BLIK`, `PSC`, `BTC`).',
          '`na_co` *(wymagany, wybór)* — metoda otrzymywana przez klienta (np. `PAYPAL`, `LTC`, `REVOLUT`).',
          '`procent` *(wymagany, liczba 0–99)* — wysokość prowizji w procentach (np. `2` lub `3.5`).',
        ],
      },
      {
        usage: '/prowizje usun <z_czego> <na_co>',
        desc: 'Wyłącza / usuwa wskazaną parę wymiany z listy prowizji i kalkulatorów.',
        params: [
          '`z_czego` *(wymagany, wybór)* — metoda źródłowa.',
          '`na_co` *(wymagany, wybór)* — metoda docelowa.',
        ],
      },
      {
        usage: '/prowizje limity [minimalna_prowizja_pln] [minimalna_kwota_pln] [maksymalna_kwota_pln] [kurs_usd] [kurs_eur]',
        desc: 'Zmienia globalne limity prowizji oraz kursy przeliczania `USD` i `EUR` na `PLN`.',
        params: [
          '`minimalna_prowizja_pln` *(opcjonalny, 0–1000)* — minimalna opłata w PLN (domyślnie `3`).',
          '`minimalna_kwota_pln` *(opcjonalny, 1–10000)* — minimalna wartość wymiany w PLN.',
          '`maksymalna_kwota_pln` *(opcjonalny, 10–1000000)* — maksymalna wartość wymiany w PLN.',
          '`kurs_usd` *(opcjonalny, 0.1–100)* — kurs 1 USD w PLN.',
          '`kurs_eur` *(opcjonalny, 0.1–100)* — kurs 1 EUR w PLN.',
        ],
      },
      {
        usage: '/prowizje podglad [z_czego]',
        desc: 'Pokazuje aktualne stawki dla wybranej metody lub podsumowanie limitów i kursów walut.',
        params: ['`z_czego` *(opcjonalny, wybór)* — metoda, której stawki chcesz wyświetlić.'],
      },
    ],
    examples: [
      '`/prowizje ustaw z_czego:BLIK na_co:PAYPAL procent:2.5`',
      '`/prowizje limity minimalna_prowizja_pln:4 kurs_usd:4.05`',
      '`/prowizje podglad z_czego:BLIK`',
    ],
  },

  newseller: {
    name: 'newseller',
    role: 'Administrator',
    short: 'Dodaje lub aktualizuje realizatora: zapisuje adres LTC, limit PLN i automatycznie nadaje role.',
    subcommands: [
      {
        usage: '/newseller <uzytkownik> <adres_litecoin> <kwota>',
        desc: 'Rejestruje realizatora w bazie oraz nadaje mu zapisaną rolę `Realizator` i pasującą rolę limitową (`limit 20/50/100/200` lub `NO LIMIT`). Przy zmianie limitu automatycznie zdejmuje starą rolę limitową.',
        params: [
          '`uzytkownik` *(wymagany, Użytkownik)* — członek serwera, który zostaje realizatorem.',
          '`adres_litecoin` *(wymagany, Tekst)* — poprawny adres Litecoin mainnet (`ltc1...`, `L...`, `M...`, `3...`).',
          '`kwota` *(wymagany, Liczba 0–100000)* — maksymalny limit w PLN (np. `20`, `50`, `100`, `200`, albo `0` = `NO LIMIT`).',
        ],
      },
    ],
    examples: [
      '`/newseller uzytkownik:@Jan adres_litecoin:ltc1q... kwota:50` — nadaje `Realizator` + `limit 50`',
      '`/newseller uzytkownik:@Jan adres_litecoin:ltc1q... kwota:0` — nadaje `Realizator` + `NO LIMIT`',
    ],
  },

  seller: {
    name: 'seller',
    role: 'Realizator / Administrator',
    short: 'Profile realizatorów, portfele krypto i dane płatności (BTC, LTC, ETH, SOL, BLIK...), lista oraz statystyki.',
    subcommands: [
      {
        usage: '/seller info [uzytkownik]',
        desc: 'Wyświetla profil realizatora: zapisane portfele/dane płatności, aktywny limit PLN, liczbę zakończonych wymian oraz obrót.',
        params: [
          '`uzytkownik` *(opcjonalny, Użytkownik)* — kogo sprawdzić (domyślnie Ty).',
        ],
      },
      {
        usage: '/seller portfel-ustaw <metoda> <dane> [uzytkownik]',
        desc: 'Zapisuje lub aktualizuje adres portfela krypto (BTC, LTC, ETH, SOL, Crypto) albo dane wpłaty (BLIK, PayPal, Skrill, Revolut, ZEN, myPSC) wyświetlane automatycznie po przejęciu ticketa.',
        params: [
          '`metoda` *(wymagany, wybór)* — np. `Bitcoin (BTC)`, `Litecoin (LTC)`, `Ethereum (ETH)`, `Solana (SOL)`, `BLIK`, `PayPal`...',
          '`dane` *(wymagany, Tekst)* — adres portfela lub dane do wpłaty.',
          '`uzytkownik` *(opcjonalny, tylko Admin)* — realizator, któremu chcesz ustawić dane.',
        ],
      },
      {
        usage: '/seller portfel-usun <metoda> [uzytkownik]',
        desc: 'Usuwa zapisany portfel lub dane płatności dla wybranej metody.',
        params: [
          '`metoda` *(wymagany, wybór)* — metoda do usunięcia.',
          '`uzytkownik` *(opcjonalny, tylko Admin)* — realizator, któremu chcesz usunąć dane.',
        ],
      },
      {
        usage: '/seller list',
        desc: 'Wyświetla listę wszystkich zarejestrowanych realizatorów wraz z ich limitami i zapisanymi metodami.',
        params: ['*Brak parametrów.*'],
      },
      {
        usage: '/seller stats [uzytkownik]',
        desc: 'Pokazuje ogólne statystyki serwera i ranking TOP 10 realizatorów lub statystyki wybranej osoby.',
        params: [
          '`uzytkownik` *(opcjonalny, Użytkownik)* — konkretny realizator (puste = ranking całego serwera).',
        ],
      },
      {
        usage: '/seller remove <uzytkownik>',
        desc: '*(Wyłącznie Administrator)* Usuwa realizatora z bazy (wraz z portfelami) i odbiera mu role `Realizator` oraz role limitowe.',
        params: [
          '`uzytkownik` *(wymagany, Użytkownik)* — realizator do usunięcia.',
        ],
      },
    ],
    examples: [
      '`/seller portfel-ustaw metoda:Bitcoin (BTC) dane:bc1q...` — zapisuje Twój portfel BTC',
      '`/seller portfel-ustaw metoda:BLIK (Przelew na telefon) dane:+48 500 123 456`',
      '`/seller info` — Twój profil i zapisane portfele',
      '`/seller stats` — statystyki serwera i TOP realizatorów',
    ],
  },

  ticket: {
    name: 'ticket',
    role: 'Realizator / Administrator',
    short: 'Narzędzia wewnątrz kanałów ticketów (dodawanie osób, transkrypt, zamykanie) oraz czarna lista.',
    subcommands: [
      {
        usage: '/ticket add <uzytkownik>',
        desc: 'Dodaje wybranego użytkownika do bieżącego kanału ticketa.',
        params: ['`uzytkownik` *(wymagany, Użytkownik)* — osoba do dodania.'],
      },
      {
        usage: '/ticket remove <uzytkownik>',
        desc: 'Usuwa użytkownika z bieżącego kanału ticketa (nie można usunąć autora ani Admina).',
        params: ['`uzytkownik` *(wymagany, Użytkownik)* — osoba do usunięcia.'],
      },
      {
        usage: '/ticket info',
        desc: 'Wyświetla dane techniczne bieżącego ticketa (numer, status, klient, realizator, kwota PLN).',
        params: ['*Brak parametrów (użyj wewnątrz ticketa).*'],
      },
      {
        usage: '/ticket transcript',
        desc: 'Generuje i pobiera bezpieczny transkrypt HTML bieżącego ticketa bez zamykania kanału.',
        params: ['*Brak parametrów (użyj wewnątrz ticketa).*'],
      },
      {
        usage: '/ticket force-close [powod]',
        desc: '*(Wyłącznie Administrator)* Wymusza natychmiastowe zamknięcie ticketa, zapis transkryptu i usunięcie kanału.',
        params: ['`powod` *(opcjonalny, Tekst do 200 znaków)* — powód zamknięcia.'],
      },
      {
        usage: '/ticket blacklist-add <uzytkownik> [powod]',
        desc: '*(Wyłącznie Administrator)* Blokuje użytkownikowi możliwość otwierania ticketów.',
        params: [
          '`uzytkownik` *(wymagany, Użytkownik)* — osoba do zablokowania.',
          '`powod` *(opcjonalny, Tekst)* — powód blokady.',
        ],
      },
      {
        usage: '/ticket blacklist-remove <uzytkownik>',
        desc: '*(Wyłącznie Administrator)* Zdejmuje blokadę z użytkownika.',
        params: ['`uzytkownik` *(wymagany, Użytkownik)* — osoba do odblokowania.'],
      },
      {
        usage: '/ticket blacklist-list',
        desc: '*(Wyłącznie Administrator)* Wyświetla listę zablokowanych użytkowników.',
        params: ['*Brak parametrów.*'],
      },
    ],
    examples: [
      '`/ticket add uzytkownik:@Pomocnik`',
      '`/ticket transcript`',
      '`/ticket blacklist-add uzytkownik:@Scammer powod:Próba oszustwa`',
    ],
  },

  orders: {
    name: 'orders',
    role: 'Wszyscy / Realizator',
    short: 'System zamówień (`ORD-XXXX`): podgląd własnych wymian, kolejki do przejęcia, pełnej listy i szczegółów.',
    subcommands: [
      {
        usage: '/orders moje [status]',
        desc: 'Wyświetla listę Twoich zamówień wymiany wraz z aktualnym statusem i realizatorem.',
        params: ['`status` *(opcjonalny, wybór)* — `Wszystkie`, `Aktywne`, `Zrealizowane`, `Zamknięte`.'],
      },
      {
        usage: '/orders kolejka',
        desc: '*(Realizator / Admin)* Pokazuje otwarte zamówienia oczekujące na przejęcie z linkami do kanałów.',
        params: ['*Brak parametrów.*'],
      },
      {
        usage: '/orders lista [status] [klient] [realizator] [strona]',
        desc: '*(Realizator / Admin)* Pełny rejestr zamówień serwera z filtrami i podsumowaniem wolumenu.',
        params: [
          '`status` *(opcjonalny, wybór)* — filtr statusu zamówienia.',
          '`klient` / `realizator` *(opcjonalny, Użytkownik)* — filtr po kliencie lub realizatorze.',
          '`strona` *(opcjonalny, Liczba)* — numer strony wyników.',
        ],
      },
      {
        usage: '/orders info <numer>',
        desc: 'Wyświetla szczegóły zamówienia `ORD-XXXX` (para, kwota, status Legit Check i opinii ⭐).',
        params: ['`numer` *(wymagany, Liczba)* — numer zamówienia / ticketa.'],
      },
    ],
    examples: [
      '`/orders moje` — sprawdź swoje zamówienia',
      '`/orders kolejka` — otwarte zlecenia do przejęcia',
      '`/orders info numer:5` — szczegóły zamówienia `ORD-0005`',
    ],
  },

  safetycheck: {
    name: 'safetycheck',
    role: 'Realizator / Administrator',
    short: 'Audyt bezpieczeństwa systemu (Worker Threads, SQLite, uprawnienia) oraz ocena ryzyka klienta.',
    subcommands: [
      {
        usage: '/safetycheck system',
        desc: '*(Administrator)* Sprawdza integralność SQLite, żywotność i ping wątków Worker Threads, uprawnienia bota, 7 kategorii cenowych oraz ochronę `#legit-check`.',
        params: ['*Brak parametrów.*'],
      },
      {
        usage: '/safetycheck user <uzytkownik> [kwota_pln]',
        desc: '*(Realizator / Admin)* Ocenia profil ryzyka klienta (wiek konta, czarna lista, historia wymian, nieukończone tickety w 24h).',
        params: [
          '`uzytkownik` *(wymagany, Użytkownik)* — klient do sprawdzenia.',
          '`kwota_pln` *(opcjonalny, Liczba)* — opcjonalna planowana kwota wymiany w PLN.',
        ],
      },
    ],
    examples: [
      '`/safetycheck system` — pełny audyt zdrowia i bezpieczeństwa bota',
      '`/safetycheck user uzytkownik:@Jan kwota_pln:1000` — ocena ryzyka transakcji',
    ],
  },

  kalkulator: {
    name: 'kalkulator',
    role: 'Wszyscy',
    short: 'Interaktywny kalkulator prowizji (`PLN`, `USD`, `EUR`) — oblicza ile otrzymasz lub ile wysłać.',
    subcommands: [
      {
        usage: '/kalkulator [tryb] [kwota] [z_czego] [na_co] [waluta]',
        desc: 'Jeśli nie podasz parametrów, otwiera wygodny formularz. Po podaniu parametrów od razu wyświetla wynik.',
        params: [
          '`tryb` *(opcjonalny, wybór)* — `Ile otrzymam po prowizji` lub `Ile muszę wysłać`.',
          '`kwota` *(opcjonalny, Tekst)* — kwota liczbowa (np. `100` lub `25.50`).',
          '`z_czego` *(opcjonalny, wybór)* — metoda wysyłki.',
          '`na_co` *(opcjonalny, wybór)* — metoda odbioru.',
          '`waluta` *(opcjonalny, wybór)* — `PLN` (domyślnie), `USD` lub `EUR`.',
        ],
      },
    ],
    examples: [
      '`/kalkulator` — otwiera okienko formularza kalkulatora',
      '`/kalkulator kwota:100 z_czego:BLIK na_co:PAYPAL waluta:PLN`',
    ],
  },

  help: {
    name: 'help',
    role: 'Wszyscy',
    short: 'Wyświetla listę wszystkich komend lub szczegółową instrukcję i parametry wybranej komendy.',
    subcommands: [
      {
        usage: '/help [komenda]',
        desc: 'Bez parametru wyświetla przegląd komend; z parametrem pokazuje wszystkie podkomendy, parametry i przykłady.',
        params: ['`komenda` *(opcjonalny, wybór)* — nazwa komendy (np. `seller`, `newseller`, `setup`, `prowizje`).'],
      },
    ],
    examples: [
      '`/help` — ogólna lista komend',
      '`/help komenda:seller` — szczegóły i parametry `/seller`',
    ],
  },
});

const HELP_CHOICES = Object.keys(HELP_DOCS).map((key) => ({
  name: `/${key}`,
  value: key,
}));

function buildOverviewPayload(guild) {
  const em = createEmojiResolver(guild);
  const arrow = em.uiText('arrow');

  const userLines = [
    `> ${arrow} \`/kalkulator\` — ${HELP_DOCS.kalkulator.short}`,
    `> ${arrow} \`/orders moje\` — podgląd własnych zamówień i ich statusu`,
    `> ${arrow} \`/help [komenda]\` — ${HELP_DOCS.help.short}`,
  ];

  const sellerLines = [
    `> ${arrow} \`/orders\` — ${HELP_DOCS.orders.short}`,
    `> ${arrow} \`/safetycheck\` — ${HELP_DOCS.safetycheck.short}`,
    `> ${arrow} \`/seller\` — ${HELP_DOCS.seller.short}`,
    `> ${arrow} \`/ticket\` — ${HELP_DOCS.ticket.short}`,
  ];

  const adminLines = [
    `> ${arrow} \`/setup\` — ${HELP_DOCS.setup.short}`,
    `> ${arrow} \`/panel\` — ${HELP_DOCS.panel.short}`,
    `> ${arrow} \`/prowizje\` — ${HELP_DOCS.prowizje.short}`,
    `> ${arrow} \`/newseller\` — ${HELP_DOCS.newseller.short}`,
  ];

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${em.uiText('info')} Centrum Pomocy — ${BRAND.NAME}`),
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('developer')} Wpisz \`/help komenda:<nazwa>\` (np. \`/help komenda:seller\`), aby zobaczyć **wszystkie podkomendy, parametry i przykłady**.`
      )
    )
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`**${em.uiText('cart')} Dla wszystkich**\n${userLines.join('\n')}`),
      new TextDisplayBuilder().setContent(`**${em.uiText('ticket')} Realizator / Obsługa**\n${sellerLines.join('\n')}`),
      new TextDisplayBuilder().setContent(`**${em.uiText('shield')} Administracja**\n${adminLines.join('\n')}`)
    )
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
  };
}

function buildCommandDetailPayload(commandKey, guild) {
  const doc = HELP_DOCS[commandKey];
  if (!doc) return null;

  const em = createEmojiResolver(guild);
  const arrow = em.uiText('arrow');

  const subBlocks = doc.subcommands.map((sub) => {
    const paramLines = sub.params.map((p) => `  • ${p}`).join('\n');
    return `**${arrow} \`${sub.usage}\`**\n${sub.desc}\n**Parametry:**\n${paramLines}`;
  });

  const exampleLines = doc.examples.map((ex) => `> ${arrow} ${ex}`).join('\n');

  const container = new ContainerBuilder()
    .setAccentColor(COLORS.BRAND_PURPLE)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### ${em.uiText('info')} Pomoc dla komendy \`/${doc.name}\``),
      new TextDisplayBuilder().setContent(
        `> ${em.uiText('shield')} **Wymagane uprawnienia:** \`${doc.role}\`\n> ${em.uiText('developer')} ${doc.short}`
      )
    )
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(subBlocks.join('\n\n')))
    .addSeparatorComponents(divider())
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`**${em.uiText('success')} Przykłady użycia**\n${exampleLines}`),
      new TextDisplayBuilder().setContent(`-# ${em.uiText('bot')} ${BRAND.COPYRIGHT}`)
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
  };
}

module.exports = {
  HELP_DOCS,
  buildOverviewPayload,
  buildCommandDetailPayload,

  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Lista wszystkich komend oraz szczegółowy opis ich parametrów')
    .setDMPermission(false)
    .addStringOption((opt) =>
      opt
        .setName('komenda')
        .setDescription('Wybierz komendę, aby zobaczyć jej dokładny opis, parametry i przykłady')
        .setRequired(false)
        .addChoices(...HELP_CHOICES)
    ),

  async execute(interaction) {
    const selected = interaction.options.getString('komenda');
    const payload = selected
      ? buildCommandDetailPayload(selected, interaction.guild)
      : buildOverviewPayload(interaction.guild);

    if (!payload) {
      return interaction.reply({
        content: '❌ Nie znaleziono dokumentacji dla tej komendy.',
        flags: MessageFlags.Ephemeral,
      });
    }

    return interaction.reply({
      ...payload,
      allowedMentions: safeAllowedMentions(),
    });
  },
};
