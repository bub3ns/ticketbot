'use strict';

/**
 * Dynamiczny resolver customowych emoji serwera Discord.
 * - Automatycznie wyszukuje emoji po nazwie w `guild.emojis.cache` (bez ręcznego wpisywania ID).
 * - Jeśli użytkownik dogra nowe emoji (np. :zen:, :ltc:, :pln:, :usd:, :eur:), bot użyje ich automatycznie.
 * - Dla brakujących ikon stosuje bezpieczny fallback na pasującą customową ikonę lub Unicode.
 */

const METHOD_EMOJI_PREFERENCES = Object.freeze({
  blik: ['blik'],
  kod_blik: ['kod_blik', 'blik'],
  psc: ['psc'],
  psc_no_receipt: ['psc_no_receipt', 'psc'],
  mypsc: ['mypsc', 'psc'],
  paypal: ['paypal'],
  skrill: ['skrill'],
  revolut: ['revolut'],
  zen: ['zen', 'cart'],
  crypto: ['crypto'],
  ltc: ['litecoin', 'ltc', 'crypto'],
  btc: ['btc', 'bitcoin', 'crypto'],
  sol: ['sol', 'solana', 'crypto'],
  eth: ['eth', 'ethereum', 'crypto'],
});

const CURRENCY_EMOJI_PREFERENCES = Object.freeze({
  PLN: ['pln'],
  USD: ['usd'],
  EUR: ['eur'],
});

const UI_EMOJI_PREFERENCES = Object.freeze({
  success: ['success', 'succes'],
  developer: ['developer'],
  timer: ['timer'],
  cart: ['cart'],
  bot: ['bot'],
  ticket: ['ticket'],
  shield: ['shield'],
  info: ['info'],
  arrow: ['arrow'],
  hammer: ['hammer'],
  user: ['user'],
  exchanger: ['exchanger'],
  welcome: ['welcome'],
  members: ['members'],
  heart: ['heart'],
  calc: ['calc', 'calculator', 'developer'],
  bell: ['timer'],
  '20zl': ['20zl', 'pln20'],
  '50zl': ['50zl', 'pln50'],
  '100zl': ['100zl', 'pln100'],
  '200zl': ['200zl', 'pln200'],
  '500zl': ['500zl', 'pln500'],
  sup_reporter: ['sup_reporter', 'user'],
  sup_topic: ['sup_topic', 'info'],
  sup_details: ['sup_details', 'arrow'],
  sup_status: ['sup_status', 'shield'],
  sup_status_loading: ['sup_status_loading', 'sup_status', 'timer'],
  sup_category: ['sup_category', 'info'],
  sup_bell: ['sup_bell', 'timer'],
  sup_claim: ['sup_claim', 'success', 'timer'],
  sup_add_user: ['sup_add_user', 'user'],
  sup_remove_user: ['sup_remove_user', 'hammer'],
  sup_escalate: ['sup_escalate', 'exchanger'],
  sup_close: ['sup_close', 'shield'],
  sup_blacklist: ['sup_blacklist', 'hammer'],
});

const BANKNOTE_EMOJI_PREFERENCES = Object.freeze({
  20: ['20zl', 'pln20'],
  50: ['50zl', 'pln50'],
  100: ['100zl', 'pln100'],
  200: ['200zl', 'pln200'],
  500: ['500zl', 'pln500'],
  '20zl': ['20zl', 'pln20'],
  '50zl': ['50zl', 'pln50'],
  '100zl': ['100zl', 'pln100'],
  '200zl': ['200zl', 'pln200'],
  '500zl': ['500zl', 'pln500'],
  sup_reporter: ['sup_reporter', 'user'],
  sup_topic: ['sup_topic', 'info'],
  sup_details: ['sup_details', 'arrow'],
  sup_status: ['sup_status', 'shield'],
  sup_status_loading: ['sup_status_loading', 'sup_status', 'timer'],
  sup_category: ['sup_category', 'info'],
  sup_bell: ['sup_bell', 'timer'],
  sup_claim: ['sup_claim', 'success', 'timer'],
  sup_add_user: ['sup_add_user', 'user'],
  sup_remove_user: ['sup_remove_user', 'hammer'],
  sup_escalate: ['sup_escalate', 'exchanger'],
  sup_close: ['sup_close', 'shield'],
  sup_blacklist: ['sup_blacklist', 'hammer'],
});

const UI_UNICODE_FALLBACK = Object.freeze({
  success: '✅',
  developer: '✏️',
  timer: '⏱️',
  cart: '🛒',
  bot: '🤖',
  ticket: '🎫',
  shield: '🛡️',
  info: 'ℹ️',
  arrow: '»',
  hammer: '🔨',
  user: '👤',
  exchanger: '👑',
  welcome: '👋',
  members: '👥',
  heart: '💖',
  calc: '🧮',
  bell: '🔔',
  '20zl': '💵',
  '50zl': '💵',
  '100zl': '💵',
  '200zl': '💵',
  '500zl': '💵',
  sup_reporter: '👤',
  sup_topic: '🏷️',
  sup_details: '📝',
  sup_status: '🟢',
  sup_status_loading: '⏳',
  sup_category: '📂',
  sup_bell: '🔔',
  sup_claim: '✅',
  sup_add_user: '➕',
  sup_remove_user: '➖',
  sup_escalate: '⬆️',
  sup_close: '🔒',
  sup_blacklist: '🚫',
});

function buildEmojiIndex(guild) {
  const index = new Map();
  if (!guild?.emojis?.cache) return index;
  for (const emoji of guild.emojis.cache.values()) {
    if (!emoji || !emoji.name || !emoji.id) continue;
    // Ignoruj niedostępne emoji
    if (emoji.available === false) continue;
    index.set(emoji.name.toLowerCase(), emoji);
  }
  return index;
}

function findFirstCustom(index, candidates) {
  if (!Array.isArray(candidates)) return null;
  for (const name of candidates) {
    const found = index.get(String(name).toLowerCase());
    if (found) return found;
  }
  return null;
}

function formatTextEmoji(emoji) {
  return emoji.animated ? `<a:${emoji.name}:${emoji.id}>` : `<:${emoji.name}:${emoji.id}>`;
}

function formatComponentEmoji(emoji) {
  return {
    id: emoji.id,
    name: emoji.name,
    animated: Boolean(emoji.animated),
  };
}

/**
 * Tworzy obiekt pomocniczy `em` powiązany z konkretnym serwerem Discord.
 */
function createEmojiResolver(guild) {
  const index = buildEmojiIndex(guild);

  function uiText(key) {
    const custom = findFirstCustom(index, UI_EMOJI_PREFERENCES[key] || [key]);
    if (custom) return formatTextEmoji(custom);
    return UI_UNICODE_FALLBACK[key] || '•';
  }

  function uiComp(key) {
    const custom = findFirstCustom(index, UI_EMOJI_PREFERENCES[key] || [key]);
    if (custom) return formatComponentEmoji(custom);
    return UI_UNICODE_FALLBACK[key] || '•';
  }

  function methodText(methodId, fallbackUnicode = '💳') {
    const custom = findFirstCustom(index, METHOD_EMOJI_PREFERENCES[methodId] || [methodId]);
    if (custom) return formatTextEmoji(custom);
    return fallbackUnicode;
  }

  function methodComp(methodId, fallbackUnicode = '💳') {
    const custom = findFirstCustom(index, METHOD_EMOJI_PREFERENCES[methodId] || [methodId]);
    if (custom) return formatComponentEmoji(custom);
    return fallbackUnicode;
  }

  function currencyText(code, fallbackUnicode = '💵') {
    const custom = findFirstCustom(index, CURRENCY_EMOJI_PREFERENCES[code] || [code]);
    if (custom) return formatTextEmoji(custom);
    return fallbackUnicode;
  }

  function currencyComp(code, fallbackUnicode = '💵') {
    const custom = findFirstCustom(index, CURRENCY_EMOJI_PREFERENCES[code] || [code]);
    if (custom) return formatComponentEmoji(custom);
    return fallbackUnicode;
  }

  function banknoteText(denomination, fallbackUnicode = '💵') {
    const key = String(denomination).toLowerCase();
    const custom = findFirstCustom(index, BANKNOTE_EMOJI_PREFERENCES[key] || [key]);
    if (custom) return formatTextEmoji(custom);
    return fallbackUnicode;
  }

  function banknoteComp(denomination, fallbackUnicode = '💵') {
    const key = String(denomination).toLowerCase();
    const custom = findFirstCustom(index, BANKNOTE_EMOJI_PREFERENCES[key] || [key]);
    if (custom) return formatComponentEmoji(custom);
    return fallbackUnicode;
  }

  return {
    uiText,
    uiComp,
    methodText,
    methodComp,
    currencyText,
    currencyComp,
    banknoteText,
    banknoteComp,
    count: index.size,
  };
}

module.exports = {
  createEmojiResolver,
  METHOD_EMOJI_PREFERENCES,
  CURRENCY_EMOJI_PREFERENCES,
  UI_EMOJI_PREFERENCES,
  BANKNOTE_EMOJI_PREFERENCES,
};
