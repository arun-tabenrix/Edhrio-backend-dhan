'use strict';

const path = require('path');
const indicatorsDir = path.resolve(__dirname, '../../../Indicators');

// Require default files without modification
const { calculateClassicPivots } = require(path.join(indicatorsDir, 'Classic Pivot Points.js'));
const { calculateCamarillaPivots } = require(path.join(indicatorsDir, 'Camarilla Pivot Points.js'));
const { calculateFibonacciPivots } = require(path.join(indicatorsDir, 'Fibonacci Pivot Points.js'));
const { calculateWoodiePivots } = require(path.join(indicatorsDir, 'Woodie Pivot Points.js'));
const { calculatePivotPoints } = require(path.join(indicatorsDir, 'pivot-point-standard.js'));

const { normalizeParams, expandPivotBuckets } = require('../normalizer');

function normalizePivotTimeframe(tf = 'Daily') {
  const lower = String(tf || 'Daily').toLowerCase();
  if (['1d', 'daily', 'd'].includes(lower)) return 'Daily';
  if (['1w', 'weekly', 'w'].includes(lower)) return 'Weekly';
  if (['1m', 'monthly', 'm', '1M'].includes(lower)) return 'Monthly';
  return 'Daily';
}

const pivotDefinitions = [
  {
    id: 'CLASSIC_PIVOT',
    name: 'Classic Pivot Points',
    category: 'PIVOTS',
    subcategory: 'PERIODIC_PIVOTS',
    aliases: ['classic_pivot', 'classic_pivots', 'pivot', 'pivots', 'pivot_point_standard'],
    defaultParams: { timeframe: 'Daily' },
    outputKeys: ['P', 'R1', 'S1', 'R2', 'S2', 'R3', 'S3', 'R4', 'S4'],
    primaryValueKey: 'P',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const tf = normalizePivotTimeframe(params.timeframe);
      const rawPivots = await calculateClassicPivots(candles, { timeframe: tf, ...params });
      return expandPivotBuckets(candles, rawPivots);
    }
  },
  {
    id: 'CAMARILLA_PIVOT',
    name: 'Camarilla Pivot Points',
    category: 'PIVOTS',
    subcategory: 'PERIODIC_PIVOTS',
    aliases: ['camarilla', 'camarilla_pivot', 'camarilla_pivots'],
    defaultParams: { timeframe: 'Daily' },
    outputKeys: ['P', 'R1', 'S1', 'R2', 'S2', 'R3', 'S3', 'R4', 'S4'],
    primaryValueKey: 'P',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const tf = normalizePivotTimeframe(params.timeframe);
      const rawPivots = await calculateCamarillaPivots(candles, { timeframe: tf, ...params });
      return expandPivotBuckets(candles, rawPivots);
    }
  },
  {
    id: 'FIBONACCI_PIVOT',
    name: 'Fibonacci Pivot Points',
    category: 'PIVOTS',
    subcategory: 'PERIODIC_PIVOTS',
    aliases: ['fibonacci_pivot', 'fibonacci_pivots', 'fib_pivot'],
    defaultParams: { timeframe: 'Daily' },
    outputKeys: ['P', 'R1', 'S1', 'R2', 'S2', 'R3', 'S3'],
    primaryValueKey: 'P',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const tf = normalizePivotTimeframe(params.timeframe);
      const rawPivots = await calculateFibonacciPivots(candles, { timeframe: tf, ...params });
      return expandPivotBuckets(candles, rawPivots);
    }
  },
  {
    id: 'WOODIE_PIVOT',
    name: 'Woodie Pivot Points',
    category: 'PIVOTS',
    subcategory: 'PERIODIC_PIVOTS',
    aliases: ['woodie_pivot', 'woodie_pivots', 'woodie'],
    defaultParams: { timeframe: 'Daily' },
    outputKeys: ['P', 'R1', 'S1', 'R2', 'S2', 'R3', 'S3', 'R4', 'S4'],
    primaryValueKey: 'P',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const tf = normalizePivotTimeframe(params.timeframe);
      const rawPivots = await calculateWoodiePivots(candles, { timeframe: tf, ...params });
      return expandPivotBuckets(candles, rawPivots);
    }
  },
  {
    id: 'STANDARD_PIVOT',
    name: 'Standard Pivot Points',
    category: 'PIVOTS',
    subcategory: 'PERIODIC_PIVOTS',
    aliases: ['pivot_points_standard', 'standard_pivot'],
    defaultParams: {},
    outputKeys: ['P', 'R1', 'S1', 'R2', 'S2'],
    primaryValueKey: 'P',
    calculate: async (candles, config = {}) => {
      const params = normalizeParams(config);
      const raw = await calculatePivotPoints(candles, params);
      return Array.isArray(raw) && raw.length === candles.length ? raw : expandPivotBuckets(candles, raw);
    }
  }
];

module.exports = pivotDefinitions;
