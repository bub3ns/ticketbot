'use strict';

/**
 * Domyślna konfiguracja systemu Ticket Bot (Exchange + Support).
 * Wszystkie stawki prowizji, metody płatności i kursy walut można łatwo dostosować w jednym miejscu.
 */

const BRAND = Object.freeze({
  NAME: 'Ticket Bot',
  COPYRIGHT: '© 2026 Ticket Bot',
  PRESENCE_TEXT: 'Ticket Bot • Exchange & Tickety',
});

const FIXED_ROLES = Object.freeze({
  SELLER_ROLE_ID: '1581373881451806931',
  CUSTOMER_ROLE_ID: '1581759883488002138',
});

const COLORS = Object.freeze({
  BRAND_PURPLE: 0x9b59ff,
  PANEL_DARK: 0x2b2d31,
  TICKET_DARK: 0x2b2d31,
  WARNING_RED: 0xed4245,
  RAFFLE_DARK: 0x2b2d31,
  SUCCESS_GREEN: 0x57f287,
  INFO_BLUE: 0x9b59ff,
  SNOW_BLUE: 0xa5d8ff,
  WARN_YELLOW: 0xfee75c,
});

const LIMITS = Object.freeze({
  MIN_AMOUNT_PLN: 5,
  MAX_AMOUNT_PLN: 100000,
  MIN_COMMISSION_PLN: 3, // Minimalna prowizja: 3 PLN (zgodnie ze zrzutami)
  MAX_AUTO_VOUCH_PLN: 20, // Powyżej 20.00 PLN Legit Check musi być wystawiony ręcznie na #legit-check
  DEFAULT_RAFFLE_SECONDS: 10,
  MIN_RAFFLE_SECONDS: 3,
  MAX_RAFFLE_SECONDS: 60,
  DEFAULT_MAX_OPEN_TICKETS_PER_USER: 2,
  NOTIFY_SELLER_COOLDOWN_MS: 5 * 60 * 1000,
  CLOSE_DELETE_DELAY_MS: 1000,
  MAX_TRANSCRIPT_MESSAGES: 1000,
});

/**
 * Obsługiwane waluty (Zrzut #10).
 * rateToPlnBps: kurs przeliczenia na PLN w punktach bazowych (100 = 1.00 PLN, 400 = 4.00 PLN, 430 = 4.30 PLN).
 */
const CURRENCIES = Object.freeze([
  Object.freeze({ code: 'PLN', label: 'PLN', emoji: '🇵🇱', rateToPlnBps: 100 }),
  Object.freeze({ code: 'USD', label: 'USD', emoji: '🇺🇸', rateToPlnBps: 400 }),
  Object.freeze({ code: 'EUR', label: 'EUR', emoji: '🇪🇺', rateToPlnBps: 430 }),
]);

/**
 * Metody płatności obsługiwane w wymianach (Zrzuty #2, #3, #4, #8, #9).
 */
const EXCHANGE_METHODS = Object.freeze([
  Object.freeze({ id: 'blik', label: 'BLIK', description: 'Przelew na telefon BLIK', emoji: '💳', canSend: true, canReceive: true }),
  Object.freeze({ id: 'kod_blik', label: 'KOD BLIK', description: '6-cyfrowy kod BLIK', emoji: '🔢', canSend: true, canReceive: false }),
  Object.freeze({ id: 'psc', label: 'PSC', description: 'PaySafeCard z paragonem', emoji: '🔒', canSend: true, canReceive: true }),
  Object.freeze({ id: 'psc_no_receipt', label: 'PSC BEZ PARAGONU', description: 'PaySafeCard bez paragonu', emoji: '🔓', canSend: true, canReceive: false }),
  Object.freeze({ id: 'mypsc', label: 'MYPSC', description: 'Konto myPaysafeCard', emoji: '💼', canSend: true, canReceive: false }),
  Object.freeze({ id: 'paypal', label: 'PAYPAL', description: 'PayPal (Rodzina i Znajomi)', emoji: '🅿️', canSend: true, canReceive: true }),
  Object.freeze({ id: 'skrill', label: 'SKRILL', description: 'Portfel Skrill', emoji: '🟣', canSend: true, canReceive: true }),
  Object.freeze({ id: 'revolut', label: 'REVOLUT', description: 'Przelew Revolut', emoji: '🏦', canSend: true, canReceive: true }),
  Object.freeze({ id: 'zen', label: 'ZEN', description: 'Przelew ZEN', emoji: '💠', canSend: true, canReceive: true }),
  Object.freeze({ id: 'crypto', label: 'CRYPTO', description: 'Inne kryptowaluty (USDT itp.)', emoji: '🪙', canSend: true, canReceive: true }),
  Object.freeze({ id: 'ltc', label: 'LTC', description: 'Litecoin (LTC)', emoji: '⚡', canSend: true, canReceive: true }),
  Object.freeze({ id: 'btc', label: 'BTC', description: 'Bitcoin (BTC)', emoji: '₿', canSend: true, canReceive: true }),
  Object.freeze({ id: 'sol', label: 'SOL', description: 'Solana (SOL)', emoji: '🟣', canSend: true, canReceive: true }),
  Object.freeze({ id: 'eth', label: 'ETH', description: 'Ethereum (ETH)', emoji: '💠', canSend: true, canReceive: true }),
]);

/**
 * Macierz prowizji (%) dla każdej pary Z CZEGO -> NA CO.
 * Stawki dla BLIK i KOD BLIK odwzorowują dokładnie przesłane zrzuty #3 i #4.
 */
const FEE_MATRIX = Object.freeze({
  blik: Object.freeze({
    paypal: 2,
    crypto: 8,
    ltc: 8,
    btc: 8,
    sol: 8,
    eth: 8,
    skrill: 2,
    revolut: 3,
    zen: 3,
    psc: 5,
  }),
  kod_blik: Object.freeze({
    paypal: 6,
    crypto: 11,
    ltc: 11,
    btc: 11,
    sol: 11,
    eth: 11,
    skrill: 6,
    revolut: 6,
    zen: 6,
    psc: 8,
  }),
  psc: Object.freeze({
    blik: 15,
    paypal: 15,
    revolut: 15,
    zen: 15,
    skrill: 15,
    crypto: 18,
    ltc: 18,
    btc: 18,
    sol: 18,
    eth: 18,
  }),
  psc_no_receipt: Object.freeze({
    blik: 25,
    paypal: 25,
    revolut: 25,
    zen: 25,
    skrill: 25,
    crypto: 28,
    ltc: 28,
    btc: 28,
    sol: 28,
    eth: 28,
  }),
  mypsc: Object.freeze({
    blik: 12,
    paypal: 12,
    revolut: 12,
    zen: 12,
    skrill: 12,
    crypto: 15,
    ltc: 15,
    btc: 15,
    sol: 15,
    eth: 15,
  }),
  paypal: Object.freeze({
    blik: 5,
    revolut: 5,
    zen: 5,
    skrill: 5,
    crypto: 9,
    ltc: 9,
    btc: 9,
    sol: 9,
    eth: 9,
    psc: 7,
  }),
  skrill: Object.freeze({
    blik: 5,
    paypal: 5,
    revolut: 5,
    zen: 5,
    crypto: 9,
    ltc: 9,
    btc: 9,
    sol: 9,
    eth: 9,
    psc: 7,
  }),
  revolut: Object.freeze({
    blik: 3,
    paypal: 3,
    zen: 3,
    skrill: 3,
    crypto: 8,
    ltc: 8,
    btc: 8,
    sol: 8,
    eth: 8,
    psc: 5,
  }),
  zen: Object.freeze({
    blik: 3,
    paypal: 3,
    revolut: 3,
    skrill: 3,
    crypto: 8,
    ltc: 8,
    btc: 8,
    sol: 8,
    eth: 8,
    psc: 5,
  }),
  crypto: Object.freeze({
    blik: 4,
    paypal: 5,
    revolut: 4,
    zen: 4,
    skrill: 5,
    psc: 6,
    ltc: 3,
    btc: 3,
    sol: 3,
    eth: 3,
  }),
  ltc: Object.freeze({
    blik: 4,
    paypal: 5,
    revolut: 4,
    zen: 4,
    skrill: 5,
    psc: 6,
    crypto: 3,
    btc: 3,
    sol: 3,
    eth: 3,
  }),
  btc: Object.freeze({
    blik: 4,
    paypal: 5,
    revolut: 4,
    zen: 4,
    skrill: 5,
    psc: 6,
    crypto: 3,
    ltc: 3,
    sol: 3,
    eth: 3,
  }),
  sol: Object.freeze({
    blik: 4,
    paypal: 5,
    revolut: 4,
    zen: 4,
    skrill: 5,
    psc: 6,
    crypto: 3,
    ltc: 3,
    btc: 3,
    eth: 3,
  }),
  eth: Object.freeze({
    blik: 4,
    paypal: 5,
    revolut: 4,
    zen: 4,
    skrill: 5,
    psc: 6,
    crypto: 3,
    ltc: 3,
    btc: 3,
    sol: 3,
  }),
});

/**
 * Kategorie w panelu "Stwórz Ticket" (Zrzut #6).
 */
const TICKET_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'exchange',
    label: 'Chciałbym dokonać wymiany.',
    title: 'Wymiana',
    modalTitle: 'Potrzebne informacje.',
    emoji: '💱',
    channelPrefix: 'wymiana',
    hasExchangeForm: true,
  }),
  Object.freeze({
    id: 'support',
    label: 'Chciałbym otrzymać pomoc.',
    title: 'Pomoc',
    modalTitle: 'Potrzebne informacje.',
    emoji: '🛠️',
    channelPrefix: 'pomoc',
    hasExchangeForm: false,
  }),
]);

const FROM_METHODS = Object.freeze(EXCHANGE_METHODS.filter((m) => m.canSend));
const TO_METHODS = Object.freeze(EXCHANGE_METHODS.filter((m) => m.canReceive));

/**
 * Metody, dla których realizator może zapisać swój adres portfela krypto lub dane do wpłaty.
 * - kind: 'wallet'  -> wymagany adres portfela kryptowalutowego
 * - kind: 'payment' -> dane do przelewu / konta (BLIK tel., PayPal, Revolut, itp.)
 */
const SELLER_PAYMENT_METHODS = Object.freeze([
  Object.freeze({ id: 'btc', label: 'Bitcoin (BTC)', shortLabel: 'BTC', kind: 'wallet', placeholder: 'bc1q... / 1... / 3...' }),
  Object.freeze({ id: 'ltc', label: 'Litecoin (LTC)', shortLabel: 'LTC', kind: 'wallet', placeholder: 'ltc1q... / L... / M...' }),
  Object.freeze({ id: 'eth', label: 'Ethereum (ETH)', shortLabel: 'ETH', kind: 'wallet', placeholder: '0x...' }),
  Object.freeze({ id: 'sol', label: 'Solana (SOL)', shortLabel: 'SOL', kind: 'wallet', placeholder: 'Adres Solana (Base58)' }),
  Object.freeze({ id: 'crypto', label: 'Crypto (USDT / inne)', shortLabel: 'CRYPTO', kind: 'wallet', placeholder: 'np. USDT TRC20: T... / ERC20: 0x...' }),
  Object.freeze({ id: 'blik', label: 'BLIK (Przelew na telefon)', shortLabel: 'BLIK', kind: 'payment', placeholder: 'np. +48 500 123 456' }),
  Object.freeze({ id: 'paypal', label: 'PayPal', shortLabel: 'PAYPAL', kind: 'payment', placeholder: 'np. email@example.com lub paypal.me/nick' }),
  Object.freeze({ id: 'skrill', label: 'Skrill', shortLabel: 'SKRILL', kind: 'payment', placeholder: 'np. email@example.com' }),
  Object.freeze({ id: 'revolut', label: 'Revolut', shortLabel: 'REVOLUT', kind: 'payment', placeholder: 'np. @revtag lub revolut.me/nick' }),
  Object.freeze({ id: 'zen', label: 'ZEN', shortLabel: 'ZEN', kind: 'payment', placeholder: 'np. @zentag lub numer konta' }),
  Object.freeze({ id: 'mypsc', label: 'myPaysafeCard', shortLabel: 'MYPSC', kind: 'payment', placeholder: 'np. email / login myPSC' }),
]);

const SELLER_PAYMENT_METHOD_MAP = new Map(SELLER_PAYMENT_METHODS.map((m) => [m.id, m]));

const CATEGORY_MAP = new Map(TICKET_CATEGORIES.map((c) => [c.id, c]));
const METHOD_MAP = new Map(EXCHANGE_METHODS.map((m) => [m.id, m]));
const CURRENCY_MAP = new Map(CURRENCIES.map((c) => [c.code, c]));

module.exports = {
  BRAND,
  FIXED_ROLES,
  COLORS,
  LIMITS,
  CURRENCIES,
  EXCHANGE_METHODS,
  FROM_METHODS,
  TO_METHODS,
  SELLER_PAYMENT_METHODS,
  SELLER_PAYMENT_METHOD_MAP,
  FEE_MATRIX,
  TICKET_CATEGORIES,
  CATEGORY_MAP,
  METHOD_MAP,
  CURRENCY_MAP,
};
