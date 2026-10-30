'use strict';

const registry = require('./registry');
const { formatTimeFields, normalizeOutputRows } = require('./normalizer');

/**
 * Standard smoothing pass for indicators with secondary MA
 */
async function applySecondarySmoothing(values, maType, maLength) {
  const smaDef = registry.get('SMA');
  const bbDef = registry.get('BB');

  switch (String(maType || '').toUpperCase()) {
    case 'SMA':
      return smaDef ? smaDef.calculate(values, { length: maLength }) : values;
    case 'EMA':
      return bbDef ? bbDef.calculate(values, { length: maLength }) : values;
    default:
      return values;
  }
}

class IndicatorEngine {
  constructor(registryInstance = registry) {
    this.registry = registryInstance;
  }

  /**
   * Main calculation entrypoint.
   * Replaces prepareCandlesWithIndicators and indicatorEngine in helper.js
   */
  async calculate(type, candles, config = {}) {
    if (!Array.isArray(candles) || candles.length === 0) {
      return [];
    }

    const normalizedType = String(type || '').toUpperCase().trim();

    // Special composite: ALL indicators combined
    if (normalizedType === 'ALL') {
      return this._calculateAll(candles, config);
    }

    const indicatorDef = this.registry.get(normalizedType);
    if (!indicatorDef) {
      console.warn(`[IndicatorEngine] Unknown or unhandled indicator: ${type}`);
      return [];
    }

    try {
      let output = await indicatorDef.calculate(candles, config);

      if (config.smoothing && config.smoothing.maType && config.smoothing.maLength) {
        output = await applySecondarySmoothing(output, config.smoothing.maType, config.smoothing.maLength);
      }

      // Ensure every row has standard time and datetime
      if (Array.isArray(output) && output.length > 0 && (!output[0].datetime || output[0].time === undefined)) {
        output = normalizeOutputRows(candles, output, indicatorDef.primaryValueKey || 'value');
      }

      return output;
    } catch (err) {
      console.error(`[IndicatorEngine] Calculation error for ${indicatorDef.id}:`, err);
      return [];
    }
  }

  /**
   * Executes composite "ALL" indicators calculation
   */
  async _calculateAll(candles, config = {}) {
    const defaultBatch = [
      'RSI', 'SMA', 'EMA', 'MACD', 'VWAP', 'ATR', 'BB', 'ADX',
      'SUPERTREND', 'VWMA', 'AO', 'PSAR', 'STOCHRSI', 'SSL_HYBRID',
      'MA_RIBBON', 'SMA_RIBBON_DISTANCE', 'BBPERB', 'VO', 'SVP',
      'FRVP', 'BODY915DNA', 'HEALTHY_BOX', 'HMA60_BOX_DISTANCE', 'SUPERSMOOTHER'
    ];

    const resultsMap = new Map();
    candles.forEach((c) => {
      const timeFields = formatTimeFields(c.time || c.timestamp);
      resultsMap.set(timeFields.time, { ...c, ...timeFields });
    });

    for (const indType of defaultBatch) {
      try {
        const data = await this.calculate(indType, candles, config);
        if (Array.isArray(data)) {
          data.forEach((item) => {
            if (item && item.time) {
              const existing = resultsMap.get(item.time);
              if (existing) {
                Object.keys(item).forEach((key) => {
                  if (key !== 'time' && key !== 'timestamp') existing[key] = item[key];
                });
              }
            }
          });
        }
      } catch (e) {
        console.error(`[IndicatorEngine] Error calculating ${indType} in ALL:`, e.message);
      }
    }

    let finalResults = Array.from(resultsMap.values()).sort((a, b) => a.time - b.time);
    const warmupPeriod = 50;
    if (finalResults.length > warmupPeriod) {
      finalResults = finalResults.slice(warmupPeriod);
    }

    return finalResults.map((r) => ({
      ...r,
      ...formatTimeFields(r.time)
    }));
  }

  /**
   * Multi-symbol scanner application with custom key mapping.
   * Replaces applyIndicatorToCandleData in helper.js
   */
  async applyToCandles(candlesBySymbol = {}, type, options = {}, config = {}) {
    const result = {};
    const { keyMap = {} } = config;

    const indicatorDef = this.registry.get(type);
    if (!indicatorDef) {
      console.warn(`[IndicatorEngine] Cannot apply unknown indicator ${type} to candles`);
      return result;
    }

    await Promise.all(
      Object.keys(candlesBySymbol).map(async (symbol) => {
        try {
          const candles = candlesBySymbol[symbol];
          if (!Array.isArray(candles) || candles.length === 0) return;

          const indicatorResult = await indicatorDef.calculate(candles, options);

          result[symbol] = candles.map((candle, i) => {
            const timeFields = formatTimeFields(candle.time || candle.timestamp);
            const output = { time: timeFields.time };

            for (const originalKey in keyMap) {
              const customKey = keyMap[originalKey];
              const rowVal = indicatorResult[i];
              if (rowVal !== null && typeof rowVal === 'object') {
                output[customKey] = rowVal[originalKey] ?? null;
              } else {
                output[customKey] = rowVal ?? null;
              }
            }

            return output;
          });
        } catch (err) {
          console.warn(`[IndicatorEngine] Failed to apply ${type} for ${symbol}:`, err.message);
        }
      })
    );

    return result;
  }
}

const engineInstance = new IndicatorEngine();

module.exports = engineInstance;

