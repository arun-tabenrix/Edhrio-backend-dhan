'use strict';

/**
 * Normalizes an indicator parameter object, handling polymorphic inputs
 * (number, string, nested length objects, camelCase / snake_case).
 */
function toPositiveNumber(value, fallback = 14) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function normalizeParams(options = {}) {
  const opts = typeof options === 'object' && options !== null ? { ...options } : {};
  const lengthObj = typeof opts.length === 'object' && opts.length !== null ? opts.length : {};

  const length = toPositiveNumber(
    opts.length ??
    opts.period ??
    opts.len ??
    opts.maLength ??
    opts.ma_length ??
    opts.value ??
    lengthObj.length ??
    lengthObj.period ??
    lengthObj.len ??
    lengthObj.maLength ??
    lengthObj.ma_length ??
    lengthObj.value,
    14
  );

  const source = String(
    opts.source ??
    opts.sourceData ??
    opts.source_data ??
    opts.inputIndicator ??
    lengthObj.source ??
    lengthObj.sourceData ??
    lengthObj.source_data ??
    'close'
  ).toLowerCase().trim();

  const timeframe = String(
    opts.timeframe ??
    opts.interval ??
    lengthObj.timeframe ??
    lengthObj.interval ??
    'Daily'
  );

  const offset = Number(opts.offset ?? lengthObj.offset ?? 0) || 0;

  return {
    ...opts,
    ...lengthObj,
    length,
    period: length,
    source,
    timeframe,
    offset
  };
}

const timeFormatCache = new Map();
const dtfInstance = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});

/**
 * Standardizes time and datetime across candle rows.
 */
function formatTimeFields(timeValue) {
  let ms = typeof timeValue === 'number' ? timeValue : new Date(timeValue).getTime();
  if (!Number.isFinite(ms)) ms = Date.now();
  if (ms < 100000000000) ms *= 1000; // seconds to ms

  const sec = Math.floor(ms / 1000);
  const cached = timeFormatCache.get(sec);
  if (cached) return cached;

  const dt = new Date(ms);
  const datetime = dtfInstance.format(dt);
  const isoDate = dt.toISOString().split('T')[0];
  const res = { time: sec, datetime, isoDate };

  if (timeFormatCache.size > 200000) {
    timeFormatCache.clear();
  }
  timeFormatCache.set(sec, res);
  return res;
}

/**
 * Maps periodic pivot results (periodStart -> periodEnd) back to candle rows
 */
function expandPivotBuckets(candles = [], pivotResults = []) {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  if (!Array.isArray(pivotResults) || pivotResults.length === 0) {
    return candles.map(c => ({
      ...formatTimeFields(c.time || c.timestamp),
      P: null, R1: null, S1: null, R2: null, S2: null, R3: null, S3: null, R4: null, S4: null
    }));
  }

  // If pivotResults is already 1-to-1 array aligned with candles (e.g. Camarilla)
  if (pivotResults.length === candles.length && (pivotResults[0].R1 !== undefined || pivotResults[0].P !== undefined || pivotResults[0].R4 !== undefined)) {
    return candles.map((c, i) => {
      const row = pivotResults[i] || {};
      const copy = { ...row };
      delete copy.time;
      delete copy.timestamp;
      delete copy.datetime;
      delete copy.isoDate;
      return {
        ...formatTimeFields(c.time || c.timestamp),
        ...copy
      };
    });
  }

  return candles.map(c => {
    let cTime = typeof c.time === 'number' ? c.time : Math.floor(new Date(c.time || c.timestamp).getTime() / 1000);
    if (cTime > 100000000000) cTime = Math.floor(cTime / 1000);
    let activePivot = null;

    for (let i = 0; i < pivotResults.length; i++) {
      const p = pivotResults[i];
      let pStart = typeof p.periodStart === 'number' ? p.periodStart : Math.floor(new Date(p.periodStart).getTime() / 1000);
      let pEnd = typeof p.periodEnd === 'number' ? p.periodEnd : Math.floor(new Date(p.periodEnd).getTime() / 1000);
      if (pStart > 100000000000) pStart = Math.floor(pStart / 1000);
      if (pEnd > 100000000000) pEnd = Math.floor(pEnd / 1000);

      if (cTime >= pStart && cTime <= pEnd) {
        activePivot = p;
        break;
      }
    }

    const levels = activePivot?.levels || activePivot || {};
    return {
      ...formatTimeFields(c.time || c.timestamp),
      ...levels
    };
  });
}

/**
 * Standardizes output rows, guaranteeing time, datetime, and indicator fields.
 */
function normalizeOutputRows(candles = [], indicatorResults = [], defaultKey = 'value') {
  if (!Array.isArray(candles)) return [];
  if (!Array.isArray(indicatorResults)) return [];

  return candles.map((c, i) => {
    const timeFields = formatTimeFields(c.time || c.timestamp);
    const rawVal = indicatorResults[i];

    if (rawVal !== null && typeof rawVal === 'object') {
      const copy = { ...rawVal };
      delete copy.time;
      delete copy.timestamp;
      delete copy.datetime;
      delete copy.isoDate;
      return {
        ...timeFields,
        ...copy
      };
    }

    return {
      ...timeFields,
      [defaultKey]: rawVal !== undefined ? rawVal : null
    };
  });
}

module.exports = {
  toPositiveNumber,
  normalizeParams,
  formatTimeFields,
  expandPivotBuckets,
  normalizeOutputRows
};
