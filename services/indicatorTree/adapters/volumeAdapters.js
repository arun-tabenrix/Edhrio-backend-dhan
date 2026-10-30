'use strict';

const path = require('path');
const indicatorsDir = path.resolve(__dirname, '../../../Indicators');

// Require default files without modification
const { calculateVolumeIndicator } = require(path.join(indicatorsDir, 'volume.js'));
const { calculateVolumeOscillator } = require(path.join(indicatorsDir, 'volume-oscillator.js'));
const { calculateOBV } = require(path.join(indicatorsDir, 'obv.js'));
const { calculateVWAP } = require(path.join(indicatorsDir, 'vwap-indcator.js'));
const { calculateCMF } = require(path.join(indicatorsDir, 'Chaikin_Money_Flow _CMF.js'));
const { calculateMFI } = require(path.join(indicatorsDir, 'mfi-indicator.js'));
const { calculatePVO } = require(path.join(indicatorsDir, 'Percentage_Volume_Oscillator_PVO.js'));
const { calculateNVI } = require(path.join(indicatorsDir, 'nagative-volume-index.js'));
const { calculatePVI } = require(path.join(indicatorsDir, 'positivie-volume-index.js'));
const { calculateAD } = require(path.join(indicatorsDir, 'accumulative-discribution.js'));
const { calculateKlingerOscillator } = require(path.join(indicatorsDir, 'Klinger-Oscillator.js'));
const { calculateEOM } = require(path.join(indicatorsDir, 'ease-of-movement.js'));
const { calculateVolumeProfile } = require(path.join(indicatorsDir, 'volume-profile.js'));
const { calculateSessionVolumeProfile } = require(path.join(indicatorsDir, 'Session_Volume_Profile.js'));
const { calculateFixedRangeVolumeProfile } = require(path.join(indicatorsDir, 'Fixed_Range_Volume_Profile.js'));
const { calculateVisibleRangeVolumeProfile } = require(path.join(indicatorsDir, 'Visible_Range_Volume_Profile.js'));

const { normalizeParams } = require('../normalizer');

const volumeDefinitions = [
  {
    id: 'VOL',
    name: 'Volume & Moving Average',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['vol', 'volume', 'volumema', 'volume_ma'],
    defaultParams: { maLength: 20 },
    outputKeys: ['volume', 'volumeMA', 'rising', 'falling', 'crossAboveMA', 'crossBelowMA'],
    primaryValueKey: 'volume',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateVolumeIndicator(candles, {
        maLength: params.maLength || params.length || 20,
        colorByPrevious: params.colorByPrevious ?? 'false',
        ...params
      });
    }
  },
  {
    id: 'VO',
    name: 'Volume Oscillator',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['vo', 'volume_oscillator', 'volumeoscillator'],
    defaultParams: { shortPeriod: 5, longPeriod: 10 },
    outputKeys: ['vo'],
    primaryValueKey: 'vo',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateVolumeOscillator(candles, params);
    }
  },
  {
    id: 'OBV',
    name: 'On-Balance Volume',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['obv', 'on_balance_volume'],
    defaultParams: { maType: 'None', maLength: 14, bbMult: 2 },
    outputKeys: ['obv', 'smoothingMA', 'bbMiddle', 'bbUpper', 'bbLower'],
    primaryValueKey: 'obv',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateOBV(candles, {
        maType: params.maType ?? params.ma_type ?? 'None',
        maLength: params.maLength ?? params.ma_length ?? 14,
        bbLength: params.bbLength ?? params.bb_length,
        bbMult: params.bbMult ?? params.bbStdDev ?? 2,
        ...params
      });
    }
  },
  {
    id: 'VWAP',
    name: 'Volume Weighted Average Price',
    category: 'VOLUME',
    subcategory: 'PROFILE',
    aliases: ['vwap', 'volume_weighted_average_price'],
    defaultParams: { anchorPeriod: 'Session', calculateMode: 'CUMULATIVE', source: 'hlc3', band1: 1, band2: 2, band3: 3 },
    outputKeys: ['vwap', 'upperBand1', 'lowerBand1', 'upperBand2', 'lowerBand2', 'upperBand3', 'lowerBand3'],
    primaryValueKey: 'vwap',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateVWAP(candles, {
        anchorPeriod: params.anchorPeriod || 'Session',
        hideOnDailyOrAbove: params.hideOnDailyOrAbove !== undefined ? params.hideOnDailyOrAbove : true,
        calculateMode: params.calculateMode || 'CUMULATIVE',
        band1: params.band1 || 1,
        band2: params.band2 || 2,
        band3: params.band3 || 3,
        source: params.source || 'hlc3',
        offset: params.offset || 0,
        bandMode: params.bandMode || 'STD',
        ...params
      });
    }
  },
  {
    id: 'CMF',
    name: 'Chaikin Money Flow',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['cmf', 'chaikin_money_flow'],
    defaultParams: { length: 20 },
    outputKeys: ['cmf'],
    primaryValueKey: 'cmf',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateCMF(candles, { length: params.length || 20, ...params });
    }
  },
  {
    id: 'MFI',
    name: 'Money Flow Index',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['mfi', 'money_flow_index'],
    defaultParams: { length: 14 },
    outputKeys: ['mfi'],
    primaryValueKey: 'mfi',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateMFI(candles, { length: params.length || 14, ...params });
    }
  },
  {
    id: 'PVO',
    name: 'Percentage Volume Oscillator',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['pvo', 'percentage_volume_oscillator'],
    defaultParams: { fastLen: 12, slowLen: 26, sigLen: 9, oscType: 'EMA', sigType: 'EMA' },
    outputKeys: ['pvo', 'signal', 'hist'],
    primaryValueKey: 'pvo',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculatePVO(candles, {
        fastLen: params.fastLen || params.fastLength || 12,
        slowLen: params.slowLen || params.slowLength || 26,
        sigLen: params.sigLen || params.signalLength || 9,
        oscType: params.oscType || params.oscillatorMAType || 'EMA',
        sigType: params.sigType || params.signalMAType || 'EMA',
        ...params
      });
    }
  },
  {
    id: 'NVI',
    name: 'Negative Volume Index',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['nvi', 'negative_volume_index'],
    defaultParams: { length: 255 },
    outputKeys: ['nvi', 'nviEma'],
    primaryValueKey: 'nvi',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const len = params.length || 255;
      return calculateNVI(candles, { length: len, maLength: len, ...params });
    }
  },
  {
    id: 'PVI',
    name: 'Positive Volume Index',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['pvi', 'positive_volume_index'],
    defaultParams: { length: 255 },
    outputKeys: ['pvi', 'pviEma'],
    primaryValueKey: 'pvi',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const len = params.length || 255;
      return calculatePVI(candles, { length: len, maLength: len, ...params });
    }
  },
  {
    id: 'AD',
    name: 'Accumulation / Distribution',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['ad', 'accumulation_distribution', 'acc_dist'],
    defaultParams: {},
    outputKeys: ['AD', 'ad'],
    primaryValueKey: 'AD',
    calculate: async (candles) => {
      return calculateAD(candles);
    }
  },
  {
    id: 'KVO',
    name: 'Klinger Volume Oscillator',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['kvo', 'klinger', 'klinger_oscillator'],
    defaultParams: { fastLength: 34, slowLength: 55, signalLength: 13 },
    outputKeys: ['klinger', 'klingerSignal'],
    primaryValueKey: 'klinger',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateKlingerOscillator(candles, {
        fastLength: params.fastLength || 34,
        slowLength: params.slowLength || 55,
        signalLength: params.signalLength || 13,
        ...params
      });
    }
  },
  {
    id: 'EOM',
    name: 'Ease of Movement',
    category: 'VOLUME',
    subcategory: 'FLOW',
    aliases: ['eom', 'ease_of_movement'],
    defaultParams: { length: 14, divisor: 10000 },
    outputKeys: ['eom'],
    primaryValueKey: 'eom',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateEOM(candles, { length: params.length || 14, divisor: params.divisor || 10000, ...params });
    }
  },
  {
    id: 'VP',
    name: 'Volume Profile',
    category: 'VOLUME',
    subcategory: 'PROFILE',
    aliases: ['vp', 'volume_profile', 'volumeprofile'],
    defaultParams: { lookback: 200, rows: 20, valueArea: 0.7, source: 'hlc3' },
    outputKeys: ['vp'],
    primaryValueKey: 'vp',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateVolumeProfile(candles, {
        lookback: params.lookback || 200,
        rows: params.rows || 20,
        valueArea: params.valueArea || 0.7,
        source: params.source || 'hlc3',
        ...params
      });
    }
  },
  {
    id: 'SVP',
    name: 'Session Volume Profile',
    category: 'VOLUME',
    subcategory: 'PROFILE',
    aliases: ['svp', 'session_volume_profile'],
    defaultParams: { valueArea: 0.7, source: 'hlc3' },
    outputKeys: ['svp'],
    primaryValueKey: 'svp',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateSessionVolumeProfile(candles, {
        valueArea: params.valueArea || 0.7,
        source: params.source || 'hlc3',
        ...params
      });
    }
  },
  {
    id: 'FRVP',
    name: 'Fixed Range Volume Profile',
    category: 'VOLUME',
    subcategory: 'PROFILE',
    aliases: ['frvp', 'fixed_range_volume_profile'],
    defaultParams: { lookback: 200, valueArea: 0.7, source: 'hlc3' },
    outputKeys: ['frvp'],
    primaryValueKey: 'frvp',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateFixedRangeVolumeProfile(candles, {
        lookback: params.lookback || 200,
        valueArea: params.valueArea || 0.7,
        source: params.source || 'hlc3',
        ...params
      });
    }
  },
  {
    id: 'VRVP',
    name: 'Visible Range Volume Profile',
    category: 'VOLUME',
    subcategory: 'PROFILE',
    aliases: ['vrvp', 'visible_range_volume_profile'],
    defaultParams: {},
    outputKeys: ['vrvp'],
    primaryValueKey: 'vrvp',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      return calculateVisibleRangeVolumeProfile(candles, params);
    }
  }
];

module.exports = volumeDefinitions;
