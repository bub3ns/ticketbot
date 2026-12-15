'use strict';

const { LIMITS } = require('../../config/defaults');

const SNOWFLAKE_RE = /^\d{17,20}$/;
// Dozwolone: np. "20", "20.5", "20,50", "1500" — blokuje notację naukową (1e9), znaki ujemne, NaN, spacje w środku
const PLN_INPUT_RE = /^\d{1,6}(?:[.,]\d{1,2})?$/;

/**
 * Usuwa znaki kontrolne (poza \n i \t) oraz znaki kierunkowe Unicode (spoofing tekstu).
 */
function stripControlChars(value) {
  if (typeof value !== 'string') return '';
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    // Znaki BiDi override (Trojan Source / spoofing UI)
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
}

/**
 * Neutralizuje wszelkie wzmianki (@everyone, @here, <@&role>, <@user>) i ogranicza długość tekstu.
 */
function sanitizeUserText(value, maxLength = 500) {
  const clean = stripControlChars(value)
    .replace(/@(everyone|here)/gi, '@\u200b$1')
    .replace(/<@&(\d+)>/g, '[rola]')
    .replace(/```/g, '\u200b`\u200b`\u200b`');

  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(0, maxLength - 1))}…`;
}

/**
 * Bezpieczne formatowanie tekstu do inline code (`...`) w Discordzie.
 */
function sanitizeInlineCode(value, maxLength = 100) {
  const clean = stripControlChars(String(value ?? ''))
    .replace(/`/g, '\'')
    .replace(/[\r\n]+/g, ' ');
  return clean.slice(0, maxLength);
}

/**
 * Parsuje dodatnią kwotę w dowolnej walucie (PLN / USD / EUR) do całkowitych groszy/centów.
 * Blokuje NaN, Infinity, notację naukową (1e9), wartości ujemne i injection.
 */
function parseCurrencyAmount(rawInput) {
  if (typeof rawInput !== 'string' && typeof rawInput !== 'number') {
    return { ok: false, error: 'Podaj poprawną kwotę liczbową (np. `100` lub `25.50`).' };
  }

  const normalized = stripControlChars(String(rawInput))
    .replace(/\s+/g, '')
    .replace(/(?:pln|usd|eur|zł|\$|€)$/i, '')
    .replace(/^(?:\$|€)/i, '');

  if (!PLN_INPUT_RE.test(normalized)) {
    return {
      ok: false,
      error: 'Nieprawidłowa kwota. Wpisz samą liczbę (np. `100` lub `25.50`).',
    };
  }

  const [wholePart, fracPart = ''] = normalized.replace(',', '.').split('.');
  const whole = Number.parseInt(wholePart, 10);
  const frac = Number.parseInt(fracPart.padEnd(2, '0'), 10);

  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(frac)) {
    return { ok: false, error: 'Kwota jest poza bezpiecznym zakresem liczbowym.' };
  }

  const cents = whole * 100 + frac;
  if (cents <= 0) {
    return { ok: false, error: 'Kwota musi być większa od zera.' };
  }

  return {
    ok: true,
    cents,
    value: cents / 100,
    formatted: formatPln(cents),
  };
}

/**
 * Parsuje kwotę PLN z formularza i zwraca wynik w groszach (liczba całkowita) oraz w PLN.
 * Całkowicie odporne na błędy zmiennoprzecinkowe, NaN, Infinity, 1e999 i wartości ujemne.
 */
function parsePlnAmount(rawInput, minPln = LIMITS.MIN_AMOUNT_PLN, maxPln = LIMITS.MAX_AMOUNT_PLN) {
  if (typeof rawInput !== 'string' && typeof rawInput !== 'number') {
    return { ok: false, error: 'Podaj poprawną kwotę w PLN.' };
  }

  const normalized = stripControlChars(String(rawInput))
    .replace(/\s+/g, '')
    .replace(/pln$/i, '')
    .replace(/zł$/i, '');

  if (!PLN_INPUT_RE.test(normalized)) {
    return {
      ok: false,
      error: `Nieprawidłowa kwota. Wpisz samą liczbę (np. \`20\` lub \`25.50\`), minimum **${minPln} PLN**.`,
    };
  }

  const [wholePart, fracPart = ''] = normalized.replace(',', '.').split('.');
  const whole = Number.parseInt(wholePart, 10);
  const frac = Number.parseInt(fracPart.padEnd(2, '0'), 10);

  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(frac)) {
    return { ok: false, error: 'Kwota jest poza bezpiecznym zakresem liczbowym.' };
  }

  const grosze = whole * 100 + frac;
  const minGrosze = Math.round(minPln * 100);
  const maxGrosze = Math.round(maxPln * 100);

  if (grosze < minGrosze) {
    return { ok: false, error: `Minimalna kwota zamówienia to **${formatPln(minGrosze)} PLN**.` };
  }

  if (grosze > maxGrosze) {
    return { ok: false, error: `Maksymalna kwota pojedynczego ticketa to **${formatPln(maxGrosze)} PLN**.` };
  }

  return {
    ok: true,
    grosze,
    pln: grosze / 100,
    formatted: formatPln(grosze),
  };
}

/**
 * Formatuje grosze/centy zawsze do 2 miejsc po przecinku (np. 5000 -> "50.00", 2550 -> "25.50", 520 -> "5.20").
 */
function formatPln(grosze) {
  const safe = Number.isSafeInteger(grosze) ? grosze : 0;
  const sign = safe < 0 ? '-' : '';
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const cents = abs % 100;
  return `${sign}${whole}.${String(cents).padStart(2, '0')}`;
}

/**
 * Formatuje wartość liczbową (np. 3, 25.5, 50) zawsze do 2 miejsc po przecinku ("3.00", "25.50", "50.00").
 */
function formatAmount2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0.00';
  return formatPln(Math.round(num * 100));
}

/**
 * Buduje bezpieczną nazwę kanału Discord (tylko małe litery ASCII, cyfry i myślniki, max 100 znaków).
 */
function buildSafeChannelName(parts) {
  const raw = parts
    .filter((p) => p !== null && p !== undefined && String(p).length > 0)
    .map((p) =>
      String(p)
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/ł/g, 'l')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
    )
    .filter(Boolean)
    .join('-');

  return (raw || 'ticket').slice(0, 96);
}

/**
 * Waliduje URL (wyłącznie https:// lub http:// — blokuje javascript:, data:, file:, itp.).
 */
function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Pełny HTML escape chroniący przed XSS w eksportowanych transkryptach.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\//g, '&#x2F;');
}

function isValidSnowflake(id) {
  return typeof id === 'string' && SNOWFLAKE_RE.test(id);
}

// Walidacja adresu Litecoin mainnet:
// - Bech32 SegWit: ltc1... (26-90 znaków, alfabet Bech32)
// - Legacy P2PKH: L... (26-34 znaków Base58)
// - P2SH / SegWit: M... lub 3... (26-34 znaków Base58)
const LTC_BECH32_RE = /^ltc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,87}$/i;
const LTC_BASE58_RE = /^[LM3][a-km-zA-HJ-NP-Z1-9]{25,33}$/;

// Walidacja adresu Bitcoin mainnet:
// - Bech32 / Bech32m (SegWit / Taproot): bc1...
// - Legacy P2PKH (1...) lub P2SH (3...)
const BTC_BECH32_RE = /^bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,87}$/i;
const BTC_BASE58_RE = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/;

// Walidacja adresu Ethereum (0x + 40 znaków hex)
const ETH_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

// Walidacja adresu Solana (32-44 znaki Base58)
const SOL_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function isValidLitecoinAddress(rawAddress) {
  if (typeof rawAddress !== 'string') return false;
  const trimmed = rawAddress.trim();
  return LTC_BECH32_RE.test(trimmed) || LTC_BASE58_RE.test(trimmed);
}

function isValidBitcoinAddress(rawAddress) {
  if (typeof rawAddress !== 'string') return false;
  const trimmed = rawAddress.trim();
  return BTC_BECH32_RE.test(trimmed) || BTC_BASE58_RE.test(trimmed);
}

function isValidEthereumAddress(rawAddress) {
  if (typeof rawAddress !== 'string') return false;
  const trimmed = rawAddress.trim();
  return ETH_ADDRESS_RE.test(trimmed);
}

function isValidSolanaAddress(rawAddress) {
  if (typeof rawAddress !== 'string') return false;
  const trimmed = rawAddress.trim();
  return SOL_ADDRESS_RE.test(trimmed);
}

/**
 * Waliduje adres portfela krypto lub dane płatności realizatora dla wybranej metody.
 */
function validateSellerPaymentValue(methodId, rawValue) {
  const clean = stripControlChars(String(rawValue ?? ''))
    .replace(/[\r\n]+/g, ' ')
    .replace(/`/g, '\'')
    .trim();

  if (!clean) {
    return { ok: false, error: 'Podaj adres portfela lub dane płatności.' };
  }
  if (clean.length > 160) {
    return { ok: false, error: 'Wartość może mieć maksymalnie 160 znaków.' };
  }
  if (/@(everyone|here)/i.test(clean) || /<@&\d+>/.test(clean)) {
    return { ok: false, error: 'Dane płatności nie mogą zawierać wzmianek ról ani @everyone/@here.' };
  }

  switch (methodId) {
    case 'ltc':
      if (!isValidLitecoinAddress(clean)) {
        return {
          ok: false,
          error: 'Nieprawidłowy adres **Litecoin (LTC)**. Podaj poprawny adres mainnet (`ltc1...`, `L...`, `M...` lub `3...`).',
        };
      }
      return { ok: true, value: clean };

    case 'btc':
      if (!isValidBitcoinAddress(clean)) {
        return {
          ok: false,
          error: 'Nieprawidłowy adres **Bitcoin (BTC)**. Podaj poprawny adres mainnet (`bc1...`, `1...` lub `3...`).',
        };
      }
      return { ok: true, value: clean };

    case 'eth':
      if (!isValidEthereumAddress(clean)) {
        return {
          ok: false,
          error: 'Nieprawidłowy adres **Ethereum (ETH)**. Podaj poprawny adres zaczynający się od `0x` (42 znaki).',
        };
      }
      return { ok: true, value: clean };

    case 'sol':
      if (!isValidSolanaAddress(clean)) {
        return {
          ok: false,
          error: 'Nieprawidłowy adres **Solana (SOL)**. Podaj poprawny adres Base58 (32–44 znaki).',
        };
      }
      return { ok: true, value: clean };

    case 'crypto':
      if (clean.length < 8) {
        return {
          ok: false,
          error: 'Dane dla **Crypto** są zbyt krótkie (podaj sieć i adres portfela, min. 8 znaków).',
        };
      }
      return { ok: true, value: clean };

    case 'blik':
    case 'paypal':
    case 'skrill':
    case 'revolut':
    case 'zen':
    case 'mypsc':
      if (clean.length < 3 || clean.length > 120) {
        return {
          ok: false,
          error: 'Dane płatności muszą mieć od 3 do 120 znaków.',
        };
      }
      return { ok: true, value: clean };

    default:
      return { ok: false, error: 'Nieobsługiwana metoda płatności.' };
  }
}

/**
 * Domyślne bezpieczne opcje allowedMentions — nigdy nie pinguj @everyone/@here.
 */
function safeAllowedMentions({ users = [], roles = [] } = {}) {
  return {
    parse: [],
    users: users.filter(isValidSnowflake),
    roles: roles.filter(isValidSnowflake),
    repliedUser: false,
  };
}

/**
 * Bezpieczna nazwa dla webhooka Discord:
 * - usuwa znaki kontrolne/BiDi
 * - blokuje zastrzeżone przez Discorda słowa ("discord", "clyde")
 * - wymusza długość 2..32 znaki
 */
function sanitizeWebhookUsername(rawName) {
  let clean = stripControlChars(String(rawName || ''))
    .replace(/discord/gi, 'd_iscord')
    .replace(/clyde/gi, 'c_lyde')
    .replace(/```/g, '')
    .trim();

  if (clean.length < 2) clean = 'Klient';
  return clean.slice(0, 32);
}

module.exports = {
  stripControlChars,
  sanitizeUserText,
  sanitizeInlineCode,
  parseCurrencyAmount,
  parsePlnAmount,
  formatPln,
  formatAmount2,
  buildSafeChannelName,
  isSafeHttpUrl,
  escapeHtml,
  isValidSnowflake,
  isValidLitecoinAddress,
  isValidBitcoinAddress,
  isValidEthereumAddress,
  isValidSolanaAddress,
  validateSellerPaymentValue,
  sanitizeWebhookUsername,
  safeAllowedMentions,
};
