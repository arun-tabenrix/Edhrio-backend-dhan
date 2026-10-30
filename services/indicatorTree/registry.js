'use strict';

const { CATEGORIES } = require('./categories');
const trendAdapters = require('./adapters/trendAdapters');
const momentumAdapters = require('./adapters/momentumAdapters');
const volatilityAdapters = require('./adapters/volatilityAdapters');
const volumeAdapters = require('./adapters/volumeAdapters');
const pivotAdapters = require('./adapters/pivotAdapters');
const customAdapters = require('./adapters/customAdapters');

function cleanAlias(str = '') {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

class IndicatorRegistry {
  constructor() {
    this.indicatorsById = new Map();
    this.aliasMap = new Map();

    this._initialize();
  }

  _initialize() {
    const allDefs = [
      ...trendAdapters,
      ...momentumAdapters,
      ...volatilityAdapters,
      ...volumeAdapters,
      ...pivotAdapters,
      ...customAdapters
    ];

    allDefs.forEach((def) => this.register(def));
  }

  register(def) {
    if (!def || !def.id) {
      throw new Error('Indicator definition must have an id');
    }

    const canonicalId = String(def.id).toUpperCase();
    const enriched = {
      ...def,
      id: canonicalId,
      aliases: Array.isArray(def.aliases) ? def.aliases : []
    };

    this.indicatorsById.set(canonicalId, enriched);

    // Register canonical ID
    this.aliasMap.set(cleanAlias(canonicalId), enriched);

    // Register all aliases
    enriched.aliases.forEach((alias) => {
      this.aliasMap.set(cleanAlias(alias), enriched);
    });

    // Also register display name as an alias
    if (enriched.name) {
      this.aliasMap.set(cleanAlias(enriched.name), enriched);
    }
  }

  get(nameOrAlias) {
    if (!nameOrAlias) return null;
    const clean = cleanAlias(nameOrAlias);
    return this.aliasMap.get(clean) || null;
  }

  has(nameOrAlias) {
    if (!nameOrAlias) return false;
    const clean = cleanAlias(nameOrAlias);
    return this.aliasMap.has(clean);
  }

  getAll() {
    return Array.from(this.indicatorsById.values());
  }

  /**
   * Generates a nested taxonomy tree for UI navigation or API responses
   */
  getCategoryTree() {
    const tree = JSON.parse(JSON.stringify(CATEGORIES));

    // Populate subcategories with matching indicators
    for (const indicator of this.indicatorsById.values()) {
      const catKey = indicator.category;
      const subKey = indicator.subcategory;

      if (tree[catKey] && tree[catKey].subcategories && tree[catKey].subcategories[subKey]) {
        if (!tree[catKey].subcategories[subKey].indicators) {
          tree[catKey].subcategories[subKey].indicators = [];
        }

        tree[catKey].subcategories[subKey].indicators.push({
          id: indicator.id,
          name: indicator.name,
          category: indicator.category,
          subcategory: indicator.subcategory,
          defaultParams: indicator.defaultParams || {},
          outputKeys: indicator.outputKeys || [],
          primaryValueKey: indicator.primaryValueKey || 'value'
        });
      }
    }

    return tree;
  }

  search(query = '') {
    if (!query) return this.getAll();
    const q = String(query).toLowerCase().trim();

    return this.getAll().filter((item) => {
      const idMatch = item.id.toLowerCase().includes(q);
      const nameMatch = item.name && item.name.toLowerCase().includes(q);
      const aliasMatch = item.aliases && item.aliases.some((a) => a.toLowerCase().includes(q));
      const catMatch = item.category && item.category.toLowerCase().includes(q);
      return idMatch || nameMatch || aliasMatch || catMatch;
    });
  }
}

// Singleton instance
const registryInstance = new IndicatorRegistry();

module.exports = registryInstance;

