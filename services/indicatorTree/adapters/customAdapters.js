'use strict';

const path = require('path');
const indicatorsDir = path.resolve(__dirname, '../../../Indicators');

// Require default files without modification
const { calculateSSLHybrid } = require(path.join(indicatorsDir, 'ssl-hybrid.js'));
const { calculateSmaRibbonPriceDistanceOscillator } = require(path.join(indicatorsDir, 'SmaRibbonPriceDistanceOscillator.js'));
const { body915DNAOscillator } = require(path.join(indicatorsDir, 'Body915DNAOscillator.js'));
const { healthyCandleBoxOscillator } = require(path.join(indicatorsDir, 'HealthyCandleBoxOscillator.js'));
const { hma60BoxDistanceOscillator } = require(path.join(indicatorsDir, 'HMA60BoxDistanceOscillator.js'));
const { superSmootherMAOscillator } = require(path.join(indicatorsDir, 'SuperSmootherMAOscillator.js'));
const { volatilityMomentumAngleChannelPro } = require(path.join(indicatorsDir, 'VolatilityMomentumAngleChannelPro.js'));

// Supporting default calculations for composite indicators
const { calculateATR } = require(path.join(indicatorsDir, 'Average_True_Range_ATR.js'));
const { calculateHMA } = require(path.join(indicatorsDir, 'HMA.js'));

const { normalizeParams } = require('../normalizer');

const customDefinitions = [
  {
    id: 'SSL_HYBRID',
    name: 'SSL Hybrid',
    category: 'CUSTOM',
    subcategory: 'COMPOSITE',
    aliases: ['ssl_hybrid', 'sslhybrid', 'ssl-hybrid'],
    defaultParams: { ssl1Len: 60, ssl2Len: 5, ssl3Len: 15, baseLen: 60, atrLen: 14, atrMult: 1 },
    outputKeys: ['sslDown', 'sslUp', 'baseLine', 'exitHigh', 'exitLow'],
    primaryValueKey: 'sslUp',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateSSLHybrid(candles, {
        ssl1Len: 60, ssl2Len: 5, ssl3Len: 15, baseLen: 60, atrLen: 14, atrMult: 1,
        ...params
      });
    }
  },
  {
    id: 'SMA_RIBBON_DISTANCE',
    name: 'SMA Ribbon Price Distance Oscillator',
    category: 'CUSTOM',
    subcategory: 'COMPOSITE',
    aliases: [
      'sma_ribbon_distance',
      'smaribbondistance',
      'ribbondistance',
      'ribbon_distance',
      'smaribbondistanceoscillator',
      'smaribbonpricedistanceoscillator',
      'smaribbonpricedistanceoscillatorjs',
      'sma_ribbon_price_distance_oscillator'
    ],
    defaultParams: {},
    outputKeys: [
      'compressionScore', 'smaRibbonDistance', 'sma1', 'sma2', 'sma3', 'sma4',
      'highestSMA', 'lowestSMA', 'ribbonCenter', 'averagePairDistance',
      'maximumRibbonDistance', 'confirmedTightRibbon', 'bullishRelease', 'bearishRelease'
    ],
    primaryValueKey: 'compressionScore',
    calculate: async (candles, config = {}) => {
      return calculateSmaRibbonPriceDistanceOscillator(candles, config);
    }
  },
  {
    id: 'BODY915DNA',
    name: '9:15 DNA Candle Box Oscillator',
    category: 'CUSTOM',
    subcategory: 'COMPOSITE',
    aliases: ['body915dna', 'body915dnaoscillator', '915dna'],
    defaultParams: {},
    outputKeys: ['score', 'dnaValue'],
    primaryValueKey: 'score',
    calculate: async (candles, config = {}) => {
      return body915DNAOscillator(candles, config);
    }
  },
  {
    id: 'HEALTHY_BOX',
    name: 'Healthy Candle Box Oscillator',
    category: 'CUSTOM',
    subcategory: 'COMPOSITE',
    aliases: ['healthy_box', 'healthybox', 'healthycandleboxoscillator'],
    defaultParams: { atrLength: 14, smoothing: 'RMA' },
    outputKeys: ['boxValue', 'healthy'],
    primaryValueKey: 'boxValue',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const atrData = await calculateATR(candles, {
        length: params.atrLength || 14,
        smoothing: params.smoothing || 'RMA'
      });
      return candles.map((c, i) => {
        const atrValue = atrData[i]?.atr || 0;
        const res = healthyCandleBoxOscillator(c, atrValue, params);
        return { ...c, ...res };
      });
    }
  },
  {
    id: 'HMA60_BOX_DISTANCE',
    name: 'HMA 60 Box Distance Oscillator',
    category: 'CUSTOM',
    subcategory: 'COMPOSITE',
    aliases: ['hma60_box_distance', 'hma60boxdistance', 'hma60boxdistanceoscillator'],
    defaultParams: { atrLength: 14, hmaLength: 60, smoothing: 'RMA', source: 'close' },
    outputKeys: ['distance', 'oscillator'],
    primaryValueKey: 'distance',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const atrData = await calculateATR(candles, {
        length: params.atrLength || 14,
        smoothing: params.smoothing || 'RMA'
      });
      const hmaData = await calculateHMA(candles, {
        length: params.hmaLength || 60,
        source: params.source || 'close'
      });
      return candles.map((c, i) => {
        const atrValue = atrData[i]?.atr || 0;
        const hmaValue = hmaData[i]?.hma || 0;
        const res = hma60BoxDistanceOscillator(c, hmaValue, atrValue, params);
        return { ...c, ...res };
      });
    }
  },
  {
    id: 'SUPERSMOOTHER',
    name: 'SuperSmoother MA Oscillator',
    category: 'CUSTOM',
    subcategory: 'COMPOSITE',
    aliases: ['supersmoother', 'supersmoothermaoscillator'],
    defaultParams: {},
    outputKeys: ['smoother', 'oscillator'],
    primaryValueKey: 'smoother',
    calculate: async (candles, config = {}) => {
      return superSmootherMAOscillator(candles, config);
    }
  },
  {
    id: 'VOLATILITY_MOMENTUM_PRO',
    name: 'Volatility Momentum Angle Channel Pro',
    category: 'CUSTOM',
    subcategory: 'COMPOSITE',
    aliases: ['volatility_momentum_pro', 'volatilitymomentumanglechannelpro', 'angle_channel_pro'],
    defaultParams: {},
    outputKeys: ['angle', 'channelUpper', 'channelLower'],
    primaryValueKey: 'angle',
    calculate: async (candles, config = {}) => {
      return volatilityMomentumAngleChannelPro(candles, config);
    }
  }
];

module.exports = customDefinitions;
