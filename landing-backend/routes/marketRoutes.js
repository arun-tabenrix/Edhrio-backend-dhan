'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db');
const http = require('http');
const { NEWS_LIMIT } = require('../config/constants');

const TRADING_BACKEND_URL = process.env.TRADING_BACKEND_URL || 'http://localhost:4000';

/**
 * Helper to fetch JSON from internal core backend (Port 4000)
 */
function fetchInternalJson(urlPath) {
    return new Promise((resolve) => {
        const fullUrl = `${TRADING_BACKEND_URL}${urlPath}`;
        http.get(fullUrl, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    resolve(null);
                }
            });
        }).on('error', () => {
            resolve(null);
        });
    });
}

/**
 * Helper to cache data in local landing database (landing_page)
 */
async function saveCacheToDb(key, payload) {
    if (!payload) return;
    try {
        await db.query(`
            INSERT INTO landing_market_cache (key, payload, "updatedAt")
            VALUES ($1, $2, NOW())
            ON CONFLICT (key) DO UPDATE 
            SET payload = EXCLUDED.payload, "updatedAt" = NOW();
        `, [key, JSON.stringify(payload)]);
    } catch (e) {
        console.error(`[MarketRoutes] Cache save error for '${key}':`, e.message);
    }
}

/**
 * GET /api/market/news
 * PURE READ-ONLY: Always serves existing news from local DB.
 * Never clears, overwrites, or mutates the database on user calls.
 */
router.get('/news', async (req, res) => {
    try {
        const result = await db.query(
            `SELECT payload, "updatedAt" FROM landing_market_cache WHERE key = 'news_headlines'`
        );

        const existingData = result.rows[0]?.payload;
        const hasValidNews = Array.isArray(existingData) && existingData.length > 0;
        const limit = parseInt(req.query.limit, 10) || NEWS_LIMIT;

        // If database already contains valid news articles, return them directly
        if (hasValidNews) {
            return res.json({
                success: true,
                updatedAt: result.rows[0].updatedAt,
                data: existingData.slice(0, limit)
            });
        }

        // If DB has no news or an empty array (stale/unseeded), fetch fresh news from trading backend
        const internalRes = await fetchInternalJson(`/api/public/news?limit=${limit}`);
        if (internalRes && internalRes.success && Array.isArray(internalRes.data) && internalRes.data.length > 0) {
            await saveCacheToDb('news_headlines', internalRes.data);
            return res.json(internalRes);
        }

        res.json({ success: true, data: (existingData || []).slice(0, limit), updatedAt: result.rows[0]?.updatedAt || null });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/market/movers
 * PURE READ-ONLY: Always serves existing market movers from local DB.
 * Never clears, overwrites, or mutates the database on user calls.
 */
router.get('/movers', async (req, res) => {
    try {
        const result = await db.query(
            `SELECT payload, "updatedAt" FROM landing_market_cache WHERE key = 'market_movers'`
        );

        const existingData = result.rows[0]?.payload;
        const hasMovers = (existingData?.gainers && existingData.gainers.length > 0) ||
            (existingData?.losers && existingData.losers.length > 0);

        // Always return existing data from database if populated
        if (hasMovers) {
            return res.json({
                success: true,
                updatedAt: result.rows[0].updatedAt,
                data: existingData
            });
        }

        // Only on an empty database: initial one-time seed
        const internalRes = await fetchInternalJson('/api/public/movers');
        const internalHasMovers = (internalRes?.data?.gainers && internalRes.data.gainers.length > 0) ||
            (internalRes?.data?.losers && internalRes.data.losers.length > 0);

        if (internalRes && internalRes.success && internalHasMovers) {
            await saveCacheToDb('market_movers', internalRes.data);
            return res.json(internalRes);
        }

        res.json({
            success: true,
            data: existingData || { gainers: [], losers: [], topVolume: [] },
            updatedAt: result.rows[0]?.updatedAt || null
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/market/company-info/:securityId
 * PURE READ-ONLY: Always serves existing company fundamentals from local DB.
 * Never clears or mutates on repeated calls.
 */
router.get('/company-info/:securityId', async (req, res) => {
    try {
        const { securityId } = req.params;
        const key = `company_info_${securityId}`;

        const result = await db.query(
            `SELECT payload, "updatedAt" FROM landing_market_cache WHERE key = $1`,
            [key]
        );

        // Always return existing data if already present in database
        if (result.rows.length > 0) {
            return res.json({
                success: true,
                securityId,
                updatedAt: result.rows[0].updatedAt,
                data: result.rows[0].payload
            });
        }

        // Fetch once only if this stock has never been fetched before
        const internalRes = await fetchInternalJson(`/api/public/company-info/${securityId}`);
        if (internalRes && internalRes.success && internalRes.data) {
            await saveCacheToDb(key, internalRes.data);
            const dataObj = internalRes.data;
            if (dataObj.symbol && `company_info_${dataObj.symbol}` !== key) {
                await saveCacheToDb(`company_info_${dataObj.symbol}`, dataObj);
            }
            if (dataObj.securityId && `company_info_${dataObj.securityId}` !== key) {
                await saveCacheToDb(`company_info_${dataObj.securityId}`, dataObj);
            }
            return res.json({
                success: true,
                securityId,
                updatedAt: new Date().toISOString(),
                data: internalRes.data
            });
        }

        res.status(404).json({ success: false, message: 'Company info not found' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
