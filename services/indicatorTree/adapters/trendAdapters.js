'use strict';

const path = require('path');
const indicatorsDir = path.resolve(__dirname, '../../../Indicators');

// Require default files without modification
const { calculateSMA } = require(path.join(indicatorsDir, 'SMA.js'));
const { calculateEMAIndicator } = require(path.join(indicatorsDir, 'EMA.js'));
const { calculateWMA } = require(path.join(indicatorsDir, 'WMA.js'));
const { calculateHMA } = require(path.join(indicatorsDir, 'HMA.js'));
const { calculateDEMA } = require(path.join(indicatorsDir, 'DEMA.js'));
const { calculateTEMA } = require(path.join(indicatorsDir, 'TEMA.js'));
const { calculateKAMA } = require(path.join(indicatorsDir, 'KAMA.js'));
const { rmaSeries } = require(path.join(indicatorsDir, 'rma.js'));
const { tmaSeries } = require(path.join(indicatorsDir, 'tma.js'));
const { vwmaSeries } = require(path.join(indicatorsDir, 'vwma.js'));
const { calculateMARibbon } = require(path.join(indicatorsDir, 'ma-ribbon.js'));
const { calculateSupertrend } = require(path.join(indicatorsDir, 'Supertrend.js'));
const { calculateADX } = require(path.join(indicatorsDir, 'adx-indicator.js'));
const { calculateParabolicSAR } = require(path.join(indicatorsDir, 'parabolic-indicator.js'));
const { calculateIchimoku } = require(path.join(indicatorsDir, 'Ichimoku_Cloud.js'));
const { calculateZigZag } = require(path.join(indicatorsDir, 'zig-zag-indicator.js'));
const { calculateAroonFromCandles } = require(path.join(indicatorsDir, 'Aroon-indicator.js'));
const { calculateChandeKrollStop } = require(path.join(indicatorsDir, 'Chande_Kroll_Stop.js'));

const { normalizeParams, normalizeOutputRows, formatTimeFields } = require('../normalizer');

const trendDefinitions = [
  {
    id: 'SMA',
    name: 'Simple Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['sma', 'simple_moving_average', 'simplemovingaverage'],
    defaultParams: { length: 9, source: 'close' },
    outputKeys: ['sma', 'smoothingMA', 'bbUpper', 'bbLower'],
    primaryValueKey: 'sma',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateSMA(candles, params);
    }
  },
  {
    id: 'EMA',
    name: 'Exponential Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['ema', 'exponential_moving_average', 'exponentialmovingaverage'],
    defaultParams: { length: 9, source: 'close' },
    outputKeys: ['ema', 'smoothingMA', 'bbUpper', 'bbLower'],
    primaryValueKey: 'ema',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateEMAIndicator(candles, params);
    }
  },
  {
    id: 'WMA',
    name: 'Weighted Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['wma', 'weighted_moving_average'],
    defaultParams: { length: 9, source: 'close', offset: 0 },
    outputKeys: ['wma'],
    primaryValueKey: 'wma',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateWMA(candles, params);
    }
  },
  {
    id: 'HMA',
    name: 'Hull Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['hma', 'hull_moving_average'],
    defaultParams: { length: 9, source: 'close' },
    outputKeys: ['hma'],
    primaryValueKey: 'hma',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateHMA(candles, params);
    }
  },
  {
    id: 'DEMA',
    name: 'Double Exponential Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['dema', 'double_exponential_moving_average'],
    defaultParams: { length: 9, source: 'close' },
    outputKeys: ['dema'],
    primaryValueKey: 'dema',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateDEMA(candles, params);
    }
  },
  {
    id: 'TEMA',
    name: 'Triple Exponential Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['tema', 'triple_exponential_moving_average'],
    defaultParams: { length: 9, source: 'close' },
    outputKeys: ['tema'],
    primaryValueKey: 'tema',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateTEMA(candles, params);
    }
  },
  {
    id: 'KAMA',
    name: "Kaufman's Adaptive Moving Average",
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['kama', 'kaufman_adaptive_moving_average'],
    defaultParams: { length: 10, fastLength: 2, slowLength: 30, erLength: 2, source: 'close' },
    outputKeys: ['kama'],
    primaryValueKey: 'kama',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateKAMA(candles, params);
    }
  },
  {
    id: 'RMA',
    name: 'Rolling Moving Average (SMMA / Wilder)',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['rma', 'smma', 'wilder_moving_average', 'rolling_moving_average'],
    defaultParams: { period: 14, valueKey: 'close' },
    outputKeys: ['rma'],
    primaryValueKey: 'rma',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const res = await rmaSeries(candles, {
        period: params.length || params.period || 14,
        valueKey: params.source || 'close'
      });
      return normalizeOutputRows(candles, res, 'rma');
    }
  },
  {
    id: 'TMA',
    name: 'Triangular Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['tma', 'triangular_moving_average'],
    defaultParams: { period: 20, source: 'close' },
    outputKeys: ['tma'],
    primaryValueKey: 'tma',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const res = await tmaSeries(candles, {
        period: params.length || params.period || 20,
        source: params.source || 'close'
      });
      return normalizeOutputRows(candles, res, 'tma');
    }
  },
  {
    id: 'VWMA',
    name: 'Volume Weighted Moving Average',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['vwma', 'volume_weighted_moving_average'],
    defaultParams: { period: 20, priceKey: 'close', volumeKey: 'volume' },
    outputKeys: ['vwma'],
    primaryValueKey: 'vwma',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const res = await vwmaSeries(candles, {
        period: params.length || params.period || 20,
        priceKey: params.source || 'close',
        volumeKey: 'volume',
        ...config
      });
      return normalizeOutputRows(candles, res, 'vwma');
    }
  },
  {
    id: 'MA_RIBBON',
    name: 'Moving Average Ribbon',
    category: 'TREND',
    subcategory: 'MOVING_AVERAGES',
    aliases: ['ma_ribbon', 'maribbon', 'ribbon'],
    defaultParams: {},
    outputKeys: ['ma1', 'ma2', 'ma3', 'ma4', 'ma5', 'ma6', 'ma7', 'ma8'],
    primaryValueKey: 'ma1',
    calculate: async (candles, config = {}) => {
      return calculateMARibbon(candles, config);
    }
  },
  {
    id: 'SUPERTREND',
    name: 'Supertrend',
    category: 'TREND',
    subcategory: 'DIRECTIONAL',
    aliases: ['supertrend', 'super_trend'],
    defaultParams: { atrPeriod: 10, factor: 3 },
    outputKeys: ['supertrend', 'trendDirection', 'upTrend', 'downTrend', 'bodyMiddle'],
    primaryValueKey: 'supertrend',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateSupertrend(candles, {
        atrPeriod: params.atrPeriod || params.atrLength || 10,
        factor: params.factor || params.multiplier || 3,
        ...params
      });
    }
  },
  {
    id: 'ADX',
    name: 'Average Directional Index',
    category: 'TREND',
    subcategory: 'DIRECTIONAL',
    aliases: ['adx', 'average_directional_index', 'dmi'],
    defaultParams: { diLength: 14, smoothing: 14 },
    outputKeys: ['ADX', 'plusDI', 'minusDI'],
    primaryValueKey: 'ADX',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateADX(candles, {
        diLength: params.diLength || params.length || 14,
        smoothing: params.smoothing || params.adxlen || params.length || 14,
        ...params
      });
    }
  },
  {
    id: 'PSAR',
    name: 'Parabolic SAR',
    category: 'TREND',
    subcategory: 'DIRECTIONAL',
    aliases: ['psar', 'parabolic_sar', 'sar', 'parabolic'],
    defaultParams: { start: 0.02, increment: 0.02, maximum: 0.2 },
    outputKeys: ['sar'],
    primaryValueKey: 'sar',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateParabolicSAR(candles, {
        start: params.start ?? params.step ?? 0.02,
        increment: params.increment ?? params.step ?? 0.02,
        maximum: params.maximum ?? params.max ?? 0.2,
        ...params
      });
    }
  },
  {
    id: 'ICHIMOKU',
    name: 'Ichimoku Cloud',
    category: 'TREND',
    subcategory: 'DIRECTIONAL',
    aliases: ['ichimoku', 'ichimoku_cloud', 'kumo'],
    defaultParams: { conversionLength: 9, baseLength: 26, spanBLength: 52, laggingSpan: 26 },
    outputKeys: ['conversionLine', 'baseLine', 'leadLine1', 'leadLine2', 'cloudBottom', 'cloudTop', 'laggingSpan'],
    primaryValueKey: 'conversionLine',
    calculate: async (candles, config = {}) => {
      const ichiOptions = {
        conversionLength: config.conversionLength || config.conversionLinePeriod || config.conversion || config.baseline || 9,
        baseLength: config.baseLength || config.baseLinePeriod || config.base || config.span || 26,
        spanBLength: config.spanBLength || config.laggingSpan2Period || config.spanB || 52,
        laggingSpan: config.laggingSpan || config.displacement || config.lagging || 26
      };
      const ichi = await calculateIchimoku(candles, ichiOptions);
      return (ichi || []).map(item => {
        const l1 = item?.leadLine1;
        const l2 = item?.leadLine2;
        return {
          ...item,
          cloudBottom: l1 == null || l2 == null ? null : Math.min(l1, l2),
          cloudTop: l1 == null || l2 == null ? null : Math.max(l1, l2)
        };
      });
    }
  },
  {
    id: 'ZIGZAG',
    name: 'ZigZag Indicator',
    category: 'TREND',
    subcategory: 'DIRECTIONAL',
    aliases: ['zigzag', 'zig_zag', 'zig-zag'],
    defaultParams: { deviation: 5, depth: 10 },
    outputKeys: ['zigzag'],
    primaryValueKey: 'zigzag',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateZigZag(candles, { deviation: 5, depth: 10, ...params });
    }
  },
  {
    id: 'AROON',
    name: 'Aroon Indicator',
    category: 'TREND',
    subcategory: 'DIRECTIONAL',
    aliases: ['aroon', 'aroon_indicator'],
    defaultParams: { length: 14 },
    outputKeys: ['aroonUp', 'aroonDown'],
    primaryValueKey: 'aroonUp',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateAroonFromCandles(candles, params);
    }
  },
  {
    id: 'CKS',
    name: 'Chande Kroll Stop',
    category: 'TREND',
    subcategory: 'DIRECTIONAL',
    aliases: ['cks', 'ck', 'chande_kroll_stop', 'chandekrollstop'],
    defaultParams: { atrPeriod: 10, atrMultiplier: 1, stopLength: 9 },
    outputKeys: ['stopLong', 'stopShort'],
    primaryValueKey: 'stopLong',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateChandeKrollStop(candles, {
        atrPeriod: params.atrPeriod || 10,
        atrMultiplier: params.atrMultiplier || 1,
        stopLength: params.stopLength || 9,
        ...params
      });
    }
  }
];

module.exports = trendDefinitions;
