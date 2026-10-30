'use strict';

const { Indicator } = require('../models');
const indicatorTree = require('./indicatorTree');

class IndicatorSearchService {
  constructor() {
    this.cache = null;
    this.lastLoaded = 0;
    this.TTL_MS = 10 * 60 * 1000; // 10 minutes cache TTL
    this.inFlightPromise = null;
  }

  /**
   * Loads indicators from DB or fallback, and builds the in-memory search index.
   */
  async getOrBuildIndex(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.cache && now - this.lastLoaded < this.TTL_MS) {
      return this.cache;
    }

    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }

    this.inFlightPromise = (async () => {
      try {
        let rawList = [];
        try {
          rawList = await Indicator.findAll({ raw: true });
        } catch (dbErr) {
          console.warn('[IndicatorSearchService] Database unavailable, loading from Tree Registry:', dbErr.message);
        }

        // If DB is empty or failed, use indicatorTree definitions
        if (!Array.isArray(rawList) || rawList.length === 0) {
          rawList = indicatorTree.getAllIndicators().map((ind, idx) => ({
            id: String(idx + 1),
            label: ind.name,
            slug: ind.id,
            value: ind.defaultParams?.length || 14,
            config: ind.defaultParams || {},
            category: ind.category,
            subcategory: ind.subcategory
          }));
        }

        // Build normalized indexed entries for sub-millisecond search
        const indexed = rawList.map((item) => {
          const label = String(item.label || item.name || '').trim();
          const slug = String(item.slug || item.id || '').trim();
          const category = String(item.category || '').trim();

          const labelLower = label.toLowerCase();
          const slugLower = slug.toLowerCase();
          const tokens = labelLower.split(/[\s_\-]+/).filter(Boolean);

          return {
            ...item,
            _labelLower: labelLower,
            _slugLower: slugLower,
            _tokens: tokens,
            _categoryLower: category.toLowerCase()
          };
        });

        this.cache = indexed;
        this.lastLoaded = Date.now();
        return indexed;
      } finally {
        this.inFlightPromise = null;
      }
    })();

    return this.inFlightPromise;
  }

  /**
   * Invalidate the cache (call this when an indicator is created, updated, or deleted)
   */
  invalidate() {
    this.cache = null;
    this.lastLoaded = 0;
  }

  /**
   * High-performance in-memory search with relevance scoring.
   * Runs in < 0.5ms even with 1,000+ indicators, with 0 DB queries.
   */
  async search(options = {}) {
    const {
      q = '',
      category = '',
      page = 1,
      limit = 50
    } = options;

    const term = String(q || '').trim().toLowerCase();
    const catFilter = String(category || '').trim().toLowerCase();
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));

    const allItems = await this.getOrBuildIndex();

    // If no query and no category filter, return first page
    if (!term && !catFilter) {
      const total = allItems.length;
      const totalPages = Math.ceil(total / limitNum) || 1;
      const startIndex = (pageNum - 1) * limitNum;
      const data = allItems.slice(startIndex, startIndex + limitNum).map(this._cleanOutput);

      return {
        query: term,
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
        hasMore: pageNum < totalPages,
        data
      };
    }

    const scoredResults = [];

    for (let i = 0; i < allItems.length; i++) {
      const item = allItems[i];

      // Category filter check
      if (catFilter && item._categoryLower !== catFilter) {
        continue;
      }

      if (!term) {
        scoredResults.push({ score: 1, item });
        continue;
      }

      let score = 0;

      // 1. Exact match on slug / acronym (e.g. "rsi" === "rsi")
      if (item._slugLower === term) {
        score += 100;
      }
      // 2. Exact match on full label
      else if (item._labelLower === term) {
        score += 90;
      }
      // 3. Slug starts with search term (e.g. "sm" -> "sma")
      else if (item._slugLower.startsWith(term)) {
        score += 80;
      }
      // 4. Any word in the label starts with search term (e.g. "mov" -> "Moving")
      else if (item._tokens.some((token) => token.startsWith(term))) {
        score += 70;
      }
      // 5. Slug contains search term
      else if (item._slugLower.includes(term)) {
        score += 60;
      }
      // 6. Label contains search term
      else if (item._labelLower.includes(term)) {
        score += 50;
      }
      // 7. Category matches search term
      else if (item._categoryLower.includes(term)) {
        score += 30;
      }

      if (score > 0) {
        scoredResults.push({ score, item });
      }
    }

    // Sort by relevance score DESC, then alphabetically by label ASC
    scoredResults.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.item._labelLower.localeCompare(b.item._labelLower);
    });

    const total = scoredResults.length;
    const totalPages = Math.ceil(total / limitNum) || 1;
    const startIndex = (pageNum - 1) * limitNum;
    const paginated = scoredResults
      .slice(startIndex, startIndex + limitNum)
      .map((entry) => this._cleanOutput(entry.item));

    return {
      query: term,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
      hasMore: pageNum < totalPages,
      data: paginated
    };
  }

  /**
   * Strips internal indexing keys before returning to client
   */
  _cleanOutput(item) {
    const { _labelLower, _slugLower, _tokens, _categoryLower, ...clean } = item;
    return clean;
  }
}

const searchServiceInstance = new IndicatorSearchService();

module.exports = searchServiceInstance;

