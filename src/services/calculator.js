'use strict';

const {
  CURRENCY_MAP,
  METHOD_MAP,
} = require('../../config/defaults');
const { getFeeConfig } = require('./feeConfig');
const { formatAmount2, formatPln } = require('../security/sanitize');

/**
 * Zwraca stawkę prowizji (%) dla pary Z CZEGO -> NA CO lub null jeśli para jest niedostępna.
 */
function getFeePercent(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return null;
  const cfg = getFeeConfig();
  const row = cfg.matrix[fromId];
  if (!row || !Object.prototype.hasOwnProperty.call(row, toId)) return null;
  return row[toId];
}

/**
 * Zwraca listę wszystkich dostępnych par wymiany dla danej metody źródłowej (do Listy Prowizji).
 */
function getFeeListForSource(fromId) {
  const cfg = getFeeConfig();
  const row = cfg.matrix[fromId];
  const source = METHOD_MAP.get(fromId);
  if (!row || !source) return null;

  const pairs = [];
  for (const [toId, feePercent] of Object.entries(row)) {
    const target = METHOD_MAP.get(toId);
    if (!target) continue;
    pairs.push({
      from: source,
      to: target,
      feePercent,
    });
  }
  return {
    source,
    pairs,
    minCommissionPln: cfg.minCommissionPln,
  };
}

/**
 * Przelicza grosze/centy w wybranej walucie (PLN/USD/EUR) na grosze PLN.
 */
function toPlnGrosze(amountCents, currencyCode) {
  const cur = CURRENCY_MAP.get(currencyCode);
  if (!cur || !Number.isSafeInteger(amountCents) || amountCents < 0) return null;
  const cfg = getFeeConfig();
  const rateBps = cfg.currencyRatesBps[cur.code] || cur.rateToPlnBps;
  return Math.round((amountCents * rateBps) / 100);
}

/**
 * Przelicza minimalną prowizję (z prowizje.json) na centy/grosze w wybranej walucie.
 */
function minFeeInCurrencyCents(currencyCode) {
  const cfg = getFeeConfig();
  const cur = CURRENCY_MAP.get(currencyCode);
  const rateBps = cur ? cfg.currencyRatesBps[cur.code] || cur.rateToPlnBps : 100;
  return Math.round((cfg.minCommissionPln * 100 * 100) / rateBps);
}

/**
 * Kalkulator podstawowy: klient wysyła `amountCents` w walucie `currencyCode` -> ile otrzyma netto.
 * Pełna arytmetyka całkowitoliczbowa (zero błędów IEEE-754).
 */
function calculateExchange(amountCents, fromId, toId, currencyCode = 'PLN') {
  const from = METHOD_MAP.get(fromId);
  const to = METHOD_MAP.get(toId);
  const currency = CURRENCY_MAP.get(currencyCode);
  const cfg = getFeeConfig();

  if (!from || !to) {
    return { ok: false, error: 'Wybrano nieprawidłową metodę płatności.' };
  }
  if (fromId === toId) {
    return { ok: false, error: 'Metoda **Z CZEGO** i **NA CO** nie mogą być takie same.' };
  }
  if (!currency) {
    return { ok: false, error: 'Wybrano nieprawidłową walutę.' };
  }

  const feePercent = getFeePercent(fromId, toId);
  if (feePercent === null) {
    return {
      ok: false,
      error: `Wymiana **${from.label} → ${to.label}** nie jest obecnie obsługiwana. Sprawdź listę prowizji.`,
    };
  }

  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { ok: false, error: 'Kwota musi być dodatnią liczbą.' };
  }

  const amountPlnGrosze = toPlnGrosze(amountCents, currency.code);
  const minPlnGrosze = Math.round(cfg.minAmountPln * 100);
  const maxPlnGrosze = Math.round(cfg.maxAmountPln * 100);

  if (amountPlnGrosze < minPlnGrosze) {
    return {
      ok: false,
      error: `Minimalna wartość wymiany to równowartość **${formatAmount2(cfg.minAmountPln)} PLN** (Twoja kwota ≈ **${formatPln(amountPlnGrosze)} PLN**).`,
    };
  }
  if (amountPlnGrosze > maxPlnGrosze) {
    return {
      ok: false,
      error: `Maksymalna wartość pojedynczej wymiany to równowartość **${formatAmount2(cfg.maxAmountPln)} PLN**.`,
    };
  }

  const percentFeeCents = Math.round((amountCents * feePercent) / 100);
  const minFeeCents = minFeeInCurrencyCents(currency.code);
  const usedMinFee = percentFeeCents < minFeeCents;
  const effectiveFeeCents = Math.max(percentFeeCents, minFeeCents);
  const netCents = amountCents - effectiveFeeCents;

  if (netCents <= 0) {
    return {
      ok: false,
      error: `Kwota jest zbyt niska, aby pokryć minimalną prowizję (**${formatAmount2(cfg.minCommissionPln)} PLN**).`,
    };
  }

  const effectiveFeePlnGrosze = toPlnGrosze(effectiveFeeCents, currency.code);
  const netPlnGrosze = Math.max(0, amountPlnGrosze - effectiveFeePlnGrosze);

  return {
    ok: true,
    from,
    to,
    currency,
    feePercent,
    minCommissionPln: cfg.minCommissionPln,
    usedMinFee,
    amountCents,
    amountFormatted: formatPln(amountCents),
    amountPlnGrosze,
    amountPlnFormatted: formatPln(amountPlnGrosze),
    effectiveFeeCents,
    effectiveFeeFormatted: formatPln(effectiveFeeCents),
    effectiveFeePlnGrosze,
    effectiveFeePlnFormatted: formatPln(effectiveFeePlnGrosze),
    netCents,
    netFormatted: formatPln(netCents),
    netPlnGrosze,
    netPlnFormatted: formatPln(netPlnGrosze),
  };
}

/**
 * Odwrócony kalkulator: klient chce OTRZYMAĆ dokładnie `desiredNetCents` -> ile musi WYSŁAĆ.
 */
function calculateReverseExchange(desiredNetCents, fromId, toId, currencyCode = 'PLN') {
  const from = METHOD_MAP.get(fromId);
  const to = METHOD_MAP.get(toId);
  const currency = CURRENCY_MAP.get(currencyCode);

  if (!from || !to) {
    return { ok: false, error: 'Wybrano nieprawidłową metodę płatności.' };
  }
  if (fromId === toId) {
    return { ok: false, error: 'Metoda **Z CZEGO** i **NA CO** nie mogą być takie same.' };
  }
  if (!currency) {
    return { ok: false, error: 'Wybrano nieprawidłową walutę.' };
  }

  const feePercent = getFeePercent(fromId, toId);
  if (feePercent === null) {
    return {
      ok: false,
      error: `Wymiana **${from.label} → ${to.label}** nie jest obecnie obsługiwana.`,
    };
  }

  if (!Number.isSafeInteger(desiredNetCents) || desiredNetCents <= 0) {
    return { ok: false, error: 'Podaj poprawną docelową kwotę.' };
  }

  const minFeeCents = minFeeInCurrencyCents(currency.code);
  const sendByMinFee = desiredNetCents + minFeeCents;
  const sendByPercent = Math.ceil((desiredNetCents * 100) / (100 - feePercent));

  let requiredSendCents = Math.max(sendByMinFee, sendByPercent);

  for (let i = 0; i < 3; i += 1) {
    const checkFee = Math.max(Math.round((requiredSendCents * feePercent) / 100), minFeeCents);
    if (requiredSendCents - checkFee >= desiredNetCents) break;
    requiredSendCents += 1;
  }

  const forward = calculateExchange(requiredSendCents, fromId, toId, currencyCode);
  if (!forward.ok) return forward;

  return {
    ...forward,
    desiredNetCents,
    desiredNetFormatted: formatPln(desiredNetCents),
  };
}

module.exports = {
  getFeePercent,
  getFeeListForSource,
  toPlnGrosze,
  minFeeInCurrencyCents,
  calculateExchange,
  calculateReverseExchange,
};
