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
        const data = await getOrFetchCompanyInfo(securityId);
        res.json({
            success: true,
            securityId,
            data
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
