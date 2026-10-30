'use strict';

const registry = require('./registry');
const engine = require('./engine');
const { CATEGORIES } = require('./categories');
const normalizer = require('./normalizer');

module.exports = {
  // Primary execution methods
  calculate: (type, candles, config) => engine.calculate(type, candles, config),
  applyToCandles: (candlesBySymbol, type, options, config) => engine.applyToCandles(candlesBySymbol, type, options, config),

  // Registry & Discovery
  getIndicator: (nameOrAlias) => registry.get(nameOrAlias),
  hasIndicator: (nameOrAlias) => registry.has(nameOrAlias),
  getAllIndicators: () => registry.getAll(),
  getCategoryTree: () => registry.getCategoryTree(),
  searchIndicators: (query) => registry.search(query),

  // Constants & instances
  categories: CATEGORIES,
  registry,
  engine,
  normalizer
};

