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
// Reads all files in historical_csv, calculates BOSLIM in Python, and returns the data
router.get('/historical-boslim', async (req, res) => {
    try {
        const historicalDir = path.join(__dirname, '../historical_csv');
        if (!fs.existsSync(historicalDir)) {
            return res.status(404).json({ success: false, message: "historical_csv directory not found" });
        }

        console.log(`[Historical Boslim] Spawning Python to process directory: ${historicalDir}`);

        const { spawn } = require('child_process');
        const pyScriptPath = path.join(__dirname, '../../klypto-python-strategy/boslim_indicators.py');
        const pythonProcess = spawn('python', [pyScriptPath, '--dir', historicalDir]);

        res.setHeader('Content-Type', 'application/json');
        res.write('{"success":true,"data":');

        let errorData = '';

        pythonProcess.stdout.on('data', (data) => {
            res.write(data);
        });

        pythonProcess.stderr.on('data', (data) => {
            errorData += data.toString();
        });

        pythonProcess.on('error', (err) => {
            console.error("[IndicatorRoute] Python spawn error:", err);
            if (!res.headersSent) {
                res.status(500).json({ success: false, error: "Failed to start python script" });
            } else {
                res.end(`],"error":"Failed to start python script"}`);
            }
        });

        pythonProcess.on('close', (code) => {
            if (code !== 0) {
                console.error("[IndicatorRoute] Python script exited with code", code);
                console.error(errorData);
                res.end(`],"error":"Python script failed: ${errorData.replace(/"/g, "'").replace(/\n/g, ' ')}"}`);
            } else {
                res.write(`,"totalRowsProcessed":"Done"}`);
                res.end();
                console.log(`[Historical Boslim] Streaming complete.`);
            }
        });

    } catch (err) {
        console.error("[IndicatorRoute] Historical Boslim Error:", err);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: err.message });
        } else {
            res.end(`],"error":"${err.message}"}`);
        }
    }
});

module.exports = router;
