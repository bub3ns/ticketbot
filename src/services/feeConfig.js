'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  CURRENCIES,
  FEE_MATRIX,
  LIMITS,
  METHOD_MAP,
} = require('../../config/defaults');

const FEES_FILE_PATH = path.resolve(__dirname, '..', '..', 'prowizje.json');

function buildFallbackConfig() {
  const ratesBps = Object.create(null);
  for (const c of CURRENCIES) {
    ratesBps[c.code] = c.rateToPlnBps;
  }

  const matrix = Object.create(null);
  for (const [fromId, row] of Object.entries(FEE_MATRIX)) {
    const cleanRow = Object.create(null);
    for (const [toId, pct] of Object.entries(row)) {
      cleanRow[toId] = pct;
    }
    matrix[fromId] = cleanRow;
  }

  return Object.freeze({
    minCommissionPln: LIMITS.MIN_COMMISSION_PLN,
    minAmountPln: LIMITS.MIN_AMOUNT_PLN,
    maxAmountPln: LIMITS.MAX_AMOUNT_PLN,
    currencyRatesBps: Object.freeze(ratesBps),
    matrix: Object.freeze(matrix),
  });
}

/**
 * Ściśle waliduje dane wczytane z prowizje.json (ochrona przed NaN, ujemnymi/>=100% prowizjami i prototype pollution).
 */
function parseAndValidateFeeJson(rawObj) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new Error('Korzeń pliku prowizje.json musi być obiektem JSON.');
  }

  const fallback = buildFallbackConfig();

  const minCommissionPln =
    typeof rawObj.minimalna_prowizja_pln === 'number' &&
    Number.isFinite(rawObj.minimalna_prowizja_pln) &&
    rawObj.minimalna_prowizja_pln >= 0 &&
    rawObj.minimalna_prowizja_pln <= 1000
      ? Math.round(rawObj.minimalna_prowizja_pln * 100) / 100
      : fallback.minCommissionPln;

  const minAmountPln =
    typeof rawObj.minimalna_kwota_pln === 'number' &&
    Number.isFinite(rawObj.minimalna_kwota_pln) &&
    rawObj.minimalna_kwota_pln >= 1 &&
    rawObj.minimalna_kwota_pln <= 10000
      ? Math.round(rawObj.minimalna_kwota_pln * 100) / 100
      : fallback.minAmountPln;

  const maxAmountPln =
    typeof rawObj.maksymalna_kwota_pln === 'number' &&
    Number.isFinite(rawObj.maksymalna_kwota_pln) &&
    rawObj.maksymalna_kwota_pln >= minAmountPln &&
    rawObj.maksymalna_kwota_pln <= 1000000
      ? Math.round(rawObj.maksymalna_kwota_pln * 100) / 100
      : fallback.maxAmountPln;

  const currencyRatesBps = Object.create(null);
  for (const c of CURRENCIES) {
    const customRate = rawObj.kursy_walut_pln?.[c.code];
    if (
      typeof customRate === 'number' &&
      Number.isFinite(customRate) &&
      customRate > 0 &&
      customRate <= 100
    ) {
      currencyRatesBps[c.code] = Math.round(customRate * 100);
    } else {
      currencyRatesBps[c.code] = c.rateToPlnBps;
    }
  }
  currencyRatesBps.PLN = 100;

  const matrix = Object.create(null);
  const rawMatrix = rawObj.prowizje;
  if (rawMatrix && typeof rawMatrix === 'object' && !Array.isArray(rawMatrix)) {
    for (const [fromId, targets] of Object.entries(rawMatrix)) {
      if (!METHOD_MAP.has(fromId)) continue;
      if (!targets || typeof targets !== 'object' || Array.isArray(targets)) continue;

      const cleanRow = Object.create(null);
      for (const [toId, fee] of Object.entries(targets)) {
        if (!METHOD_MAP.has(toId) || toId === fromId) continue;
        if (typeof fee !== 'number' || !Number.isFinite(fee) || fee < 0 || fee >= 100) continue;
        cleanRow[toId] = Math.round(fee * 100) / 100;
      }
      matrix[fromId] = Object.freeze(cleanRow);
    }
  } else {
    return Object.freeze({
      minCommissionPln,
      minAmountPln,
      maxAmountPln,
      currencyRatesBps: Object.freeze(currencyRatesBps),
      matrix: fallback.matrix,
    });
  }

  return Object.freeze({
    minCommissionPln,
    minAmountPln,
    maxAmountPln,
    currencyRatesBps: Object.freeze(currencyRatesBps),
    matrix: Object.freeze(matrix),
  });
}

function serializeFeeConfigToJson(cfg) {
  const prowizje = {};
  for (const [fromId, row] of Object.entries(cfg.matrix)) {
    prowizje[fromId] = { ...row };
  }

  return JSON.stringify(
    {
      _instrukcja:
        'Edytuj liczby i zapisz plik (Ctrl+S) lub użyj komendy /prowizje — bot automatycznie wczyta nowe prowizje bez restartu! Stawki są w procentach (0-99).',
      minimalna_prowizja_pln: cfg.minCommissionPln,
      minimalna_kwota_pln: cfg.minAmountPln,
      maksymalna_kwota_pln: cfg.maxAmountPln,
      kursy_walut_pln: {
        PLN: 1.0,
        USD: Number(((cfg.currencyRatesBps.USD || 400) / 100).toFixed(2)),
        EUR: Number(((cfg.currencyRatesBps.EUR || 430) / 100).toFixed(2)),
      },
      prowizje,
    },
    null,
    2
  ) + '\n';
}

let cachedConfig = buildFallbackConfig();
let cachedMtimeMs = -1;

/**
 * Zwraca aktualną konfigurację prowizji (z automatycznym przeładowaniem po zmianie prowizje.json).
 */
function getFeeConfig(filePath = FEES_FILE_PATH) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.mtimeMs !== cachedMtimeMs) {
      const content = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(content);
      cachedConfig = parseAndValidateFeeJson(parsed);
      cachedMtimeMs = stat.mtimeMs;
    }
  } catch {
    // Brak pliku lub chwilowy błąd składni podczas edycji -> zwróć ostatnią poprawną konfigurację
  }
  return cachedConfig;
}

/**
 * Bezpieczny, atomowy zapis zaktualizowanej konfiguracji do prowizje.json.
 */
function saveFeeConfigAtomically(nextRawObj, filePath = FEES_FILE_PATH) {
  const validated = parseAndValidateFeeJson(nextRawObj);
  const serialized = serializeFeeConfigToJson(validated);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, filePath);

  if (filePath === FEES_FILE_PATH) {
    try {
      cachedMtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      cachedMtimeMs = Date.now();
    }
    cachedConfig = validated;
  }
  return validated;
}

function toMutableRaw(cfg) {
  const prowizje = {};
  for (const [fromId, row] of Object.entries(cfg.matrix)) {
    prowizje[fromId] = { ...row };
  }
  return {
    minimalna_prowizja_pln: cfg.minCommissionPln,
    minimalna_kwota_pln: cfg.minAmountPln,
    maksymalna_kwota_pln: cfg.maxAmountPln,
    kursy_walut_pln: {
      PLN: 1.0,
      USD: (cfg.currencyRatesBps.USD || 400) / 100,
      EUR: (cfg.currencyRatesBps.EUR || 430) / 100,
    },
    prowizje,
  };
}

function updateFeePair(fromId, toId, feePercent, filePath = FEES_FILE_PATH) {
  if (!METHOD_MAP.has(fromId) || !METHOD_MAP.has(toId)) {
    return { ok: false, error: 'Wybrano nieprawidłową metodę płatności.' };
  }
  if (fromId === toId) {
    return { ok: false, error: 'Metoda źródłowa i docelowa nie mogą być takie same.' };
  }
  if (typeof feePercent !== 'number' || !Number.isFinite(feePercent) || feePercent < 0 || feePercent >= 100) {
    return { ok: false, error: 'Prowizja musi być liczbą z zakresu **0% – 99.99%**.' };
  }

  const current = filePath === FEES_FILE_PATH
    ? getFeeConfig(filePath)
    : (() => {
        try {
          return parseAndValidateFeeJson(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        } catch {
          return buildFallbackConfig();
        }
      })();

  const raw = toMutableRaw(current);
  if (!raw.prowizje[fromId]) raw.prowizje[fromId] = {};
  const rounded = Math.round(feePercent * 100) / 100;
  raw.prowizje[fromId][toId] = rounded;

  const saved = saveFeeConfigAtomically(raw, filePath);
  return { ok: true, feePercent: rounded, config: saved };
}

function removeFeePair(fromId, toId, filePath = FEES_FILE_PATH) {
  if (!METHOD_MAP.has(fromId) || !METHOD_MAP.has(toId)) {
    return { ok: false, error: 'Wybrano nieprawidłową metodę płatności.' };
  }

  const current = filePath === FEES_FILE_PATH
    ? getFeeConfig(filePath)
    : (() => {
        try {
          return parseAndValidateFeeJson(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        } catch {
          return buildFallbackConfig();
        }
      })();

  const raw = toMutableRaw(current);
  if (!raw.prowizje[fromId] || !Object.prototype.hasOwnProperty.call(raw.prowizje[fromId], toId)) {
    return { ok: false, error: 'Ta para wymiany nie istnieje na liście prowizji.' };
  }

  delete raw.prowizje[fromId][toId];
  const saved = saveFeeConfigAtomically(raw, filePath);
  return { ok: true, config: saved };
}

function updateFeeLimits(patch, filePath = FEES_FILE_PATH) {
  const current = filePath === FEES_FILE_PATH
    ? getFeeConfig(filePath)
    : (() => {
        try {
          return parseAndValidateFeeJson(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        } catch {
          return buildFallbackConfig();
        }
      })();

  const raw = toMutableRaw(current);

  if (typeof patch.minCommissionPln === 'number') {
    if (!Number.isFinite(patch.minCommissionPln) || patch.minCommissionPln < 0 || patch.minCommissionPln > 1000) {
      return { ok: false, error: 'Minimalna prowizja musi być z zakresu **0 – 1000 PLN**.' };
    }
    raw.minimalna_prowizja_pln = patch.minCommissionPln;
  }
  if (typeof patch.minAmountPln === 'number') {
    if (!Number.isFinite(patch.minAmountPln) || patch.minAmountPln < 1 || patch.minAmountPln > 10000) {
      return { ok: false, error: 'Minimalna kwota wymiany musi być z zakresu **1 – 10000 PLN**.' };
    }
    raw.minimalna_kwota_pln = patch.minAmountPln;
  }
  if (typeof patch.maxAmountPln === 'number') {
    if (!Number.isFinite(patch.maxAmountPln) || patch.maxAmountPln < raw.minimalna_kwota_pln || patch.maxAmountPln > 1000000) {
      return { ok: false, error: 'Maksymalna kwota musi być większa od minimalnej (max 1 000 000 PLN).' };
    }
    raw.maksymalna_kwota_pln = patch.maxAmountPln;
  }
  if (typeof patch.usdRate === 'number') {
    if (!Number.isFinite(patch.usdRate) || patch.usdRate <= 0 || patch.usdRate > 100) {
      return { ok: false, error: 'Kurs USD musi być liczbą dodatnią (do 100 PLN).' };
    }
    raw.kursy_walut_pln.USD = patch.usdRate;
  }
  if (typeof patch.eurRate === 'number') {
    if (!Number.isFinite(patch.eurRate) || patch.eurRate <= 0 || patch.eurRate > 100) {
      return { ok: false, error: 'Kurs EUR musi być liczbą dodatnią (do 100 PLN).' };
    }
    raw.kursy_walut_pln.EUR = patch.eurRate;
  }

  const saved = saveFeeConfigAtomically(raw, filePath);
  return { ok: true, config: saved };
}

module.exports = {
  FEES_FILE_PATH,
  getFeeConfig,
  parseAndValidateFeeJson,
  updateFeePair,
  removeFeePair,
  updateFeeLimits,
};
