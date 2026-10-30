'use strict';

const path = require('path');
const indicatorsDir = path.resolve(__dirname, '../../../Indicators');

// Require default files without modification
const { calculateBollingerBands } = require(path.join(indicatorsDir, 'Bollinger_Bands_BB.js'));
const { calculateBBW } = require(path.join(indicatorsDir, 'Bollinger_BandWidth.js'));
const { calculateBBPERB } = require(path.join(indicatorsDir, 'bbperb.js'));
const { calculateATR } = require(path.join(indicatorsDir, 'Average_True_Range_ATR.js'));
const { trueRangeSeries } = require(path.join(indicatorsDir, 'truerange.js'));
const { calculateKeltnerChannels } = require(path.join(indicatorsDir, 'kelterner-indicator.js'));
const { calculateDonchianChannels } = require(path.join(indicatorsDir, 'Donchian_Channels.js'));
const { calculateHistoricalVolatility } = require(path.join(indicatorsDir, 'Historical Volatility_HV.js'));
const { calculateStdev } = require(path.join(indicatorsDir, 'Standard_Deviation.js'));
const { calculateCHOP } = require(path.join(indicatorsDir, 'choppiness-index.js'));

const { normalizeParams, normalizeOutputRows } = require('../normalizer');

const volatilityDefinitions = [
  {
    id: 'BB',
    name: 'Bollinger Bands',
    category: 'VOLATILITY',
    subcategory: 'BANDS_CHANNELS',
    aliases: ['bb', 'bollinger_bands', 'bollingerbands'],
    defaultParams: { length: 20, maType: 'SMA', stdDev: 2, source: 'close', offset: 0 },
    outputKeys: ['basis', 'upper', 'lower', 'bandwidth', 'percentB'],
    primaryValueKey: 'basis',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateBollingerBands(candles, {
        length: params.length || 20,
        maType: params.maType || 'SMA',
        stdDev: params.stdDev || params.bbStdDev || params.bbMult || 2,
        source: params.source || 'close',
        offset: params.offset || 0,
        ...params
      });
    }
  },
  {
    id: 'BBW',
    name: 'Bollinger BandWidth',
    category: 'VOLATILITY',
    subcategory: 'BANDS_CHANNELS',
    aliases: ['bbw', 'bollinger_bandwidth'],
    defaultParams: { length: 20, source: 'close', bbMult: 2, expansionLength: 125, contractionLength: 125 },
    outputKeys: ['bbw'],
    primaryValueKey: 'bbw',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateBBW(candles, {
        length: params.length || 20,
        source: params.source || 'close',
        bbMult: params.bbMult || params.stdDev || 2,
        expansionLength: params.expansionLength || 125,
        contractionLength: params.contractionLength || 125,
        ...params
      });
    }
  },
  {
    id: 'BBPERB',
    name: 'Bollinger %B',
    category: 'VOLATILITY',
    subcategory: 'BANDS_CHANNELS',
    aliases: ['bbperb', 'bollinger_percent_b', 'percent_b'],
    defaultParams: { length: 20, stdDev: 2 },
    outputKeys: ['percentB'],
    primaryValueKey: 'percentB',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateBBPERB(candles, params);
    }
  },
  {
    id: 'ATR',
    name: 'Average True Range',
    category: 'VOLATILITY',
    subcategory: 'RANGE_DISPERSION',
    aliases: ['atr', 'average_true_range'],
    defaultParams: { length: 14, smoothing: 'RMA' },
    outputKeys: ['atr'],
    primaryValueKey: 'atr',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateATR(candles, {
        length: params.length || 14,
        smoothing: params.smoothing || 'RMA',
        ...params
      });
    }
  },
  {
    id: 'TR',
    name: 'True Range',
    category: 'VOLATILITY',
    subcategory: 'RANGE_DISPERSION',
    aliases: ['tr', 'truerange', 'true_range'],
    defaultParams: {},
    outputKeys: ['trueRange'],
    primaryValueKey: 'trueRange',
    calculate: async (candles) => {
      const res = await trueRangeSeries(candles);
      return normalizeOutputRows(candles, res, 'trueRange');
    }
  },
  {
    id: 'KC',
    name: 'Keltner Channels',
    category: 'VOLATILITY',
    subcategory: 'BANDS_CHANNELS',
    aliases: ['kc', 'keltner_channels', 'keltnerchannels'],
    defaultParams: { length: 20, source: 'close', multiplier: 2, useExpMA: true, bandsStyle: 'Average True Range', atrLength: 10 },
    outputKeys: ['upper', 'middle', 'lower'],
    primaryValueKey: 'middle',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateKeltnerChannels(candles, {
        length: params.length || 20,
        source: params.source || 'close',
        multiplier: params.multiplier || 2,
        useExpMA: params.useExpMA !== undefined ? params.useExpMA : true,
        bandsStyle: params.bandsStyle || 'Average True Range',
        atrLength: params.atrLength || 10,
        ...params
      });
    }
  },
  {
    id: 'DC',
    name: 'Donchian Channels',
    category: 'VOLATILITY',
    subcategory: 'BANDS_CHANNELS',
    aliases: ['dc', 'donchian_channels', 'donchianchannels'],
    defaultParams: { length: 20, offset: 0 },
    outputKeys: ['upper', 'basis', 'lower'],
    primaryValueKey: 'basis',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateDonchianChannels(candles, {
        length: params.length || 20,
        offset: params.offset || 0,
        ...params
      });
    }
  },
  {
    id: 'HV',
    name: 'Historical Volatility',
    category: 'VOLATILITY',
    subcategory: 'RANGE_DISPERSION',
    aliases: ['hv', 'historical_volatility'],
    defaultParams: { length: 5 },
    outputKeys: ['hv'],
    primaryValueKey: 'hv',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateHistoricalVolatility(candles, params.length || 5, true, 1);
    }
  },
  {
    id: 'STDDEV',
    name: 'Standard Deviation',
    category: 'VOLATILITY',
    subcategory: 'RANGE_DISPERSION',
    aliases: ['stddev', 'stdev', 'standard_deviation'],
    defaultParams: { length: 20, source: 'close' },
    outputKeys: ['value'],
    primaryValueKey: 'value',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateStdev(candles, { length: params.length || 20, source: params.source || 'close', ...params });
    }
  },
  {
    id: 'CHOP',
    name: 'Choppiness Index',
    category: 'VOLATILITY',
    subcategory: 'RANGE_DISPERSION',
    aliases: ['chop', 'choppiness_index', 'choppiness'],
    defaultParams: { length: 14 },
    outputKeys: ['chop'],
    primaryValueKey: 'chop',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateCHOP(candles, params.length || 14);
    }
  }
];

module.exports = volatilityDefinitions;
