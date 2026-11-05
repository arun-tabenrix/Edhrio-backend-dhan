'use strict';

const express = require('express');
const router = express.Router();
const { getCache, getOrFetchCompanyInfo, syncNewsHeadlines } = require('../services/landingSyncService');
const { NEWS_LIMIT } = require('../constants/marketConfig');

/**
 * GET /api/public/news
 * Reads news headlines from fast in-memory RAM cache (0 DB queries, 0 Dhan calls).
 */
router.get('/news', async (req, res) => {
    try {
        let cached = getCache('news_headlines');
        if (!cached || !Array.isArray(cached.payload) || cached.payload.length === 0) {
            await syncNewsHeadlines();
            cached = getCache('news_headlines');
        }
        const limit = parseInt(req.query.limit, 10) || NEWS_LIMIT;
        const allArticles = Array.isArray(cached?.payload) ? cached.payload : [];
        res.json({
            success: true,
            updatedAt: cached?.updatedAt || null,
            data: allArticles.slice(0, limit)
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/public/movers
 * Reads market movers from fast in-memory RAM cache (0 DB queries, 0 Dhan calls).
 */
router.get('/movers', (req, res) => {
    try {
        const cached = getCache('market_movers');
        res.json({
            success: true,
            updatedAt: cached?.updatedAt || null,
            data: cached?.payload || { gainers: [], losers: [], topVolume: [] }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/public/company-info/:securityId
 * On-demand with 24-hour cache.
 */
router.get('/company-info/:securityId', async (req, res) => {
    try {
        const { securityId } = req.params;
        const forceRefresh = req.query.refresh === 'true' || req.query.force === 'true';
        const data = await getOrFetchCompanyInfo(securityId, forceRefresh);
        res.json({
            success: true,
            securityId,
            data
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/public/indices
 * Reads live indices snapshot from RAM cache (0 DB queries, 0 Dhan calls).
 */
router.get('/indices', (req, res) => {
    try {
        const { getAllIndices } = require('../services/indicesSocketService');
        const data = getAllIndices();
        res.json({
            success: true,
            count: data.length,
            updatedAt: new Date().toISOString(),
            data
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/public/indices/chart/:symbol
 * Serves 5-minute historical candles from Test_db.indices table for charts
 * Query params: ?days=5 (default 5 days)
 */
router.get('/indices/chart/:symbol', async (req, res) => {
    try {
        const { getIndex5mCandles } = require('../services/postMarketIndicesSyncService');
        const symbol = req.params.symbol.toUpperCase().trim();
        const days = parseInt(req.query.days, 10) || 5;
        const candles = await getIndex5mCandles(symbol, days);
        res.json({
            success: true,
            symbol,
            count: candles.length,
            data: candles
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
