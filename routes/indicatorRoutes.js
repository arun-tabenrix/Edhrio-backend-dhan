const express = require('express');
const router = express.Router();

const { calculateSSLHybrid } = require('../Indicators/ssl-hybrid');
const { calculateIndicatorDetailsResponse } = require('../services/socket');
const { logSmaRibbonIndicatorResponse } = require('../services/smaRibbonResponseLogger');
const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');

const SMA_RIBBON_NUMERIC_FIELDS = [
    'adaptiveLookback',
    'adaptivePercentile',
    'compressionThreshold',
    'minimumTightBars',
    'sma1Length',
    'sma2Length',
    'sma3Length',
    'sma4Length',
    'tightDistancePercent',
];

const SMA_RIBBON_BOOLEAN_FIELDS = [
    'requirePriceInsideRibbon',
    'useAdaptiveThreshold',
];

function coerceBoolean(value) {
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === '1') return true;
    if (value === 0 || value === '0') return false;

    const normalized = String(value || '').trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
    return Boolean(value);
}

function buildSmaRibbonApiPayload(req) {
    const payload = {
        ...(req.query || {}),
        ...(req.body || {}),
        type: 'SMA_RIBBON_DISTANCE',
        indicator: 'SMA_RIBBON_DISTANCE',
    };

    SMA_RIBBON_NUMERIC_FIELDS.forEach((field) => {
        if (payload[field] === undefined || payload[field] === null || payload[field] === '') return;

        const numeric = Number(payload[field]);
        if (Number.isFinite(numeric)) {
            payload[field] = numeric;
        }
    });

    SMA_RIBBON_BOOLEAN_FIELDS.forEach((field) => {
        if (payload[field] === undefined || payload[field] === null || payload[field] === '') return;
        payload[field] = coerceBoolean(payload[field]);
    });

    return payload;
}

async function handleSmaRibbonPriceDistanceOscillator(req, res) {
    const payload = buildSmaRibbonApiPayload(req);

    if (!payload.symbol) {
        return res.status(400).json({
            success: false,
            message: 'Symbol is required',
            error: 'Symbol is required',
            type: 'SMA_RIBBON_DISTANCE',
            data: [],
        });
    }

    try {
        console.log('[SMA Ribbon API] Request received', {
            method: req.method,
            path: req.originalUrl,
            requestId: payload.requestId || null,
            instance_id: payload.instance_id || null,
            symbol: payload.symbol || null,
            interval: payload.interval || null,
            exchange: payload.exchange || null,
            fromDate: payload.fromDate || payload.fromdate || null,
            toDate: payload.toDate || payload.todate || null,
            type: payload.type,
        });

        const responsePayload = await calculateIndicatorDetailsResponse(payload);
        res.json(responsePayload);

        setImmediate(() => {
            console.log('[SMA Ribbon API] Response sent', {
                requestId: responsePayload.requestId || null,
                symbol: responsePayload.symbol || null,
                interval: responsePayload.interval || null,
                rowCount: Array.isArray(responsePayload.data) ? responsePayload.data.length : 0,
                firstRowKeyCount: Object.keys(responsePayload.data?.[0] || {}).length,
                lastRowKeyCount: Object.keys(responsePayload.data?.[responsePayload.data.length - 1] || {}).length,
            });

            logSmaRibbonIndicatorResponse(responsePayload, {
                event: `REST ${req.method} /api/indicator/sma-ribbon-price-distance-oscillator`,
                requestId: responsePayload.requestId || payload.requestId || null,
                symbol: responsePayload.symbol || payload.symbol || null,
                interval: responsePayload.interval || payload.interval || null,
                type: responsePayload.type || payload.type,
                emittedAt: new Date().toISOString(),
                loggedAfterEmit: true,
            });
        });
    } catch (err) {
        console.error('[SMA Ribbon API] Error:', err.message);
        res.status(500).json({
            success: false,
            message: err.message,
            error: err.message,
            data: [],
            requestId: payload.requestId || null,
            type: 'SMA_RIBBON_DISTANCE',
            symbol: payload.symbol || null,
            interval: payload.interval || null,
            exchange: payload.exchange || null,
        });
    }
}

router.get('/sma-ribbon-price-distance-oscillator', handleSmaRibbonPriceDistanceOscillator);
router.post('/sma-ribbon-price-distance-oscillator', handleSmaRibbonPriceDistanceOscillator);
router.get('/sma-ribbon-distance', handleSmaRibbonPriceDistanceOscillator);
router.post('/sma-ribbon-distance', handleSmaRibbonPriceDistanceOscillator);

// GET /api/indicator/details
// Generic endpoint for all indicators (RSI, EMA, etc.)
async function handleGenericIndicatorDetails(req, res) {
    try {
        const payload = { ...req.query, ...req.body };
        if (!payload.symbol || !payload.type) {
            return res.status(400).json({ success: false, message: 'Symbol and type are required' });
        }
        
        console.log('[Indicator API] Generic request received', {
            symbol: payload.symbol,
            type: payload.type,
            interval: payload.interval
        });

        const responsePayload = await calculateIndicatorDetailsResponse(payload);
        res.json(responsePayload);
    } catch (err) {
        console.error('[Indicator API] Error:', err.message);
        res.status(500).json({ success: false, message: err.message, error: err.message });
    }
}

router.get('/details', handleGenericIndicatorDetails);
router.post('/details', handleGenericIndicatorDetails);

// POST /api/indicator/ssl-hybrid
// Calculates SSL Hybrid indicator on provided candles
router.post('/ssl-hybrid', async (req, res) => {
    try {
        const { candles, options } = req.body;

        if (!candles || !Array.isArray(candles)) {
            return res.status(400).json({ success: false, error: "Candles array is required" });
        }

        const result = await calculateSSLHybrid(candles, options);
        res.json(result);
    } catch (err) {
        console.error("[IndicatorRoute] SSL Hybrid Error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /api/indicator/historical-boslim
router.get('/historical-boslim', async (req, res) => {
    try {
        const { sequelize } = require('../models');
        const [rows] = await sequelize.query("SELECT DISTINCT symbol FROM historical_candles5m ORDER BY symbol ASC;");
        const symbols = rows.map(r => r.symbol);
        return res.json({ success: true, count: symbols.length, symbols });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
