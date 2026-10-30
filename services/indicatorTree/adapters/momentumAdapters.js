'use strict';

const path = require('path');
const indicatorsDir = path.resolve(__dirname, '../../../Indicators');

// Require default files without modification
const { calculateRSIIndicator } = require(path.join(indicatorsDir, 'rsi-indicator.js'));
const { calculateStochastic } = require(path.join(indicatorsDir, 'stochastic.js'));
const { calculateStochRSI } = require(path.join(indicatorsDir, 'Stochastic-Rsi-indicator.js'));
const { calculateMACD } = require(path.join(indicatorsDir, 'MACD-indicator.js'));
const { calculateCCI } = require(path.join(indicatorsDir, 'CCI-Indicator.js'));
const { calculatedROC } = require(path.join(indicatorsDir, 'Roc-Indicator.js'));
const { calculateAwesomeOscillator } = require(path.join(indicatorsDir, 'awesome-oscillator.js'));
const { calculateAroonOscillator } = require(path.join(indicatorsDir, 'aroon-oscillator.js'));
const { calculateChandeMO } = require(path.join(indicatorsDir, 'CMO.js'));
const { calculateWilliamsR } = require(path.join(indicatorsDir, 'william-R-indicator.js'));
const { calculateUltimateOscillator } = require(path.join(indicatorsDir, 'ultimate-oscillator.js'));
const { calculateFisherTransform } = require(path.join(indicatorsDir, 'Fisher_Transform.js'));
const { calculateTRIX } = require(path.join(indicatorsDir, 'TRIX.js'));
const { calculateMomentum } = require(path.join(indicatorsDir, 'momentum-indcator.js'));

const { normalizeParams, normalizeOutputRows } = require('../normalizer');

const momentumDefinitions = [
  {
    id: 'RSI',
    name: 'Relative Strength Index',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['rsi', 'relative_strength_index'],
    defaultParams: { length: 14, source: 'close', maType: 'None', maLength: 14, bbStdDev: 2 },
    outputKeys: ['rsi', 'smoothingMA', 'bbUpper', 'bbLower'],
    primaryValueKey: 'rsi',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateRSIIndicator(candles, {
        length: params.length || 14,
        source: params.source || 'close',
        maType: params.maType ?? params.matype ?? params.ma_type ?? 'None',
        maLength: params.maLength ?? params.malength ?? params.ma_length ?? 14,
        bbStdDev: params.bbStdDev ?? params.bb_std_dev ?? params.bbMult ?? params.bbmult ?? 2,
        ...params
      });
    }
  },
  {
    id: 'STOCH',
    name: 'Stochastic Oscillator',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['stoch', 'stochastic', 'stochastic_oscillator'],
    defaultParams: { kLength: 14, kSmoothing: 1, dSmoothing: 3 },
    outputKeys: ['stochastick', 'stochasticd', 'fastStochasticK', 'fastStochasticD', 'slowStochasticK', 'slowStochasticD'],
    primaryValueKey: 'stochastick',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateStochastic(candles, {
        kLength: params.kLength || params.length || 14,
        kSmoothing: params.kSmoothing || 1,
        dSmoothing: params.dSmoothing || 3,
        ...params
      });
    }
  },
  {
    id: 'STOCHRSI',
    name: 'Stochastic RSI',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['stochrsi', 'stochastic_rsi', 'stoch_rsi'],
    defaultParams: { lengthRSI: 14, lengthStoch: 14, smoothK: 3, smoothD: 3, source: 'close' },
    outputKeys: ['stochRsi', 'stochRsiK', 'stochRsiD'],
    primaryValueKey: 'stochRsi',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const res = await calculateStochRSI(candles, {
        lengthRSI: params.lengthRSI || params.length || 14,
        lengthStoch: params.lengthStoch || params.length || 14,
        smoothK: params.smoothK || 3,
        smoothD: params.smoothD || 3,
        source: params.source || 'close',
        ...params
      });
      const rows = res?.candles || res || [];
      return normalizeOutputRows(candles, rows, 'stochRsi');
    }
  },
  {
    id: 'MACD',
    name: 'Moving Average Convergence Divergence',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['macd', 'moving_average_convergence_divergence'],
    defaultParams: { fastLength: 12, slowLength: 26, signalLength: 9, oscillatorMAType: 'EMA', signalMAType: 'EMA', source: 'close' },
    outputKeys: ['macd', 'signal', 'hist', 'histColor'],
    primaryValueKey: 'macd',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateMACD(candles, {
        fastLength: params.fastLength || 12,
        slowLength: params.slowLength || 26,
        signalLength: params.signalLength || 9,
        oscillatorMAType: params.oscillatorMAType || 'EMA',
        signalMAType: params.signalMAType || 'EMA',
        source: params.source || 'close',
        ...params
      });
    }
  },
  {
    id: 'CCI',
    name: 'Commodity Channel Index',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['cci', 'commodity_channel_index'],
    defaultParams: { length: 20 },
    outputKeys: ['cci'],
    primaryValueKey: 'cci',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateCCI(candles, { length: params.length || 20, ...params });
    }
  },
  {
    id: 'ROC',
    name: 'Rate of Change',
    category: 'MOMENTUM',
    subcategory: 'VELOCITY',
    aliases: ['roc', 'rate_of_change'],
    defaultParams: { length: 9, source: 'close' },
    outputKeys: ['roc'],
    primaryValueKey: 'roc',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculatedROC(candles, { length: params.length || 9, source: params.source || 'close', ...params });
    }
  },
  {
    id: 'AO',
    name: 'Aroon Oscillator',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['ao', 'aroon_oscillator', 'aroonoscillator'],
    defaultParams: { length: 14 },
    outputKeys: ['aroonOsc'],
    primaryValueKey: 'aroonOsc',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateAroonOscillator(candles, { length: params.length || 14, ...params });
    }
  },
  {
    id: 'AWO',
    name: 'Awesome Oscillator',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['awo', 'awesome_oscillator', 'awesomeoscillator'],
    defaultParams: {},
    outputKeys: ['ao'],
    primaryValueKey: 'ao',
    calculate: async (candles, config = {}) => {
      return calculateAwesomeOscillator(candles, config);
    }
  },
  {
    id: 'CMO',
    name: 'Chande Momentum Oscillator',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['cmo', 'chande_momentum_oscillator'],
    defaultParams: { length: 9, source: 'close' },
    outputKeys: ['cmo'],
    primaryValueKey: 'cmo',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateChandeMO(candles, { length: params.length || 9, source: params.source || 'close', ...params });
    }
  },
  {
    id: 'WPR',
    name: 'Williams %R',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['wpr', 'williamsr', 'williams %r', 'williams_r'],
    defaultParams: { length: 14, source: 'close' },
    outputKeys: ['williamsr'],
    primaryValueKey: 'williamsr',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateWilliamsR(candles, { length: params.length || 14, source: params.source || 'close', ...params });
    }
  },
  {
    id: 'UO',
    name: 'Ultimate Oscillator',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['uo', 'ultimate_oscillator', 'ultimateoscillator'],
    defaultParams: { length1: 7, length2: 14, length3: 28 },
    outputKeys: ['uo', 'ultimate'],
    primaryValueKey: 'uo',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateUltimateOscillator(candles, {
        length1: params.length1 || params.shortLength || 7,
        length2: params.length2 || params.middleLength || 14,
        length3: params.length3 || params.longLength || 28,
        ...params
      });
    }
  },
  {
    id: 'FT',
    name: 'Fisher Transform',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['ft', 'fisher', 'fisher_transform', 'fishertransform'],
    defaultParams: { length: 9 },
    outputKeys: ['fish', 'trigger'],
    primaryValueKey: 'fish',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateFisherTransform(candles, { length: params.length || 9, ...params });
    }
  },
  {
    id: 'TRIX',
    name: 'TRIX Indicator',
    category: 'MOMENTUM',
    subcategory: 'OSCILLATORS',
    aliases: ['trix'],
    defaultParams: { length: 18, source: 'close' },
    outputKeys: ['trix'],
    primaryValueKey: 'trix',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateTRIX(candles, { length: params.length || 18, source: params.source || 'close', ...params });
    }
  },
  {
    id: 'MOM',
    name: 'Momentum Indicator',
    category: 'MOMENTUM',
    subcategory: 'VELOCITY',
    aliases: ['mom', 'momentum'],
    defaultParams: { length: 10, source: 'close' },
    outputKeys: ['momentum'],
    primaryValueKey: 'momentum',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateMomentum(candles, { length: params.length || 10, source: params.source || 'close', ...params });
    }
  }
];

module.exports = momentumDefinitions;
