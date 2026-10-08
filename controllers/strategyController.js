const fs = require('fs');
const path = require('path');
const { runStrategy } = require('../strategy');

const axios = require('axios');
const { Op } = require('sequelize');
const marketStore = require('../services/marketStore');
const smartApi = require('../services/smartApi');
const { UserStrategy, User } = require('../models');

// Simple in-memory cache — 5 minute TTL
const cache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * GET /api/strategy/markers?symbol=BOSCHLTD&months=6&type=BUY|SELL|ALL
 *
 * Reads the CSV for the given symbol, runs the SSL Hybrid strategy,
 * and returns BUY/SELL markers as JSON.
 */
const getMarkers = async (req, res) => {
    try {
        const symbol = (req.query.symbol || 'BOSCHLTD').toUpperCase();
        const months = parseInt(req.query.months) || 6;
        const typeFilter = (req.query.type || 'ALL').toUpperCase();

        // ── Cache check ──────────────────────────────────────────────────
        const cacheKey = `${symbol}_${months}`;
        const cached = cache.get(cacheKey);
        if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
            // Cache hit — filter by type and return instantly
            let markers = cached.markers;
            if (typeFilter !== 'ALL') markers = markers.filter(m => m.type === typeFilter);
            return res.json({ ...cached.meta, cached: true, typeFilter, totalMarkers: markers.length, markers });
        }

        // ── Load CSV ─────────────────────────────────────────────────────
        // DB query replaces csvPath
        if (!fs.existsSync(csvPath)) {
            return res.status(404).json({ success: false, message: `CSV not found for symbol: ${symbol}` });
        }

        const csvLines = fs.readFileSync(csvPath, 'utf-8').trim().split('\n');
        if (csvLines.length < 2) {
            return res.status(400).json({ success: false, message: 'CSV is empty.' });
        }

        // Parse candles
        const allCandles = csvLines.slice(1).map(line => {
            const [datetime, open, high, low, close, volume] = line.split(',');
            return {
                datetime: datetime?.trim(),
                open: parseFloat(open),
                high: parseFloat(high),
                low: parseFloat(low),
                close: parseFloat(close),
                volume: parseFloat(volume) || 0
            };
        }).filter(c => !isNaN(c.close) && c.datetime);

        // Filter to requested months
        const cutoff = new Date();
        cutoff.setMonth(cutoff.getMonth() - months);
        const candles = allCandles.filter(c => new Date(c.datetime) >= cutoff);

        if (candles.length < 202) {
            return res.status(400).json({
                success: false,
                message: `Not enough candles (need ≥202, got ${candles.length}).`
            });
        }

        // ── Heavy computation — yield to event loop first ─────────────
        await new Promise(resolve => setImmediate(resolve));

        const result = runStrategy(candles);

        // Enrich markers with IST datetime + UTC Unix timestamp
        const allMarkers = result.markers.map(m => {
            const datetimeIST = candles[m.index]?.datetime || null;
            let datetimeUTC = null;
            if (datetimeIST) {
                datetimeUTC = Math.floor(
                    new Date(datetimeIST.replace(' ', 'T') + '+05:30').getTime() / 1000
                );
            }
            return {
                index: m.index,
                datetime: datetimeIST,
                datetimeUTC: datetimeUTC,
                type: m.type
            };
        });

        // ── Store in cache ────────────────────────────────────────────
        const meta = {
            success: true,
            symbol,
            interval: 'FIVE_MINUTE',
            months,
            totalCandles: candles.length,
            dataFrom: candles[0].datetime,
            dataTo: candles[candles.length - 1].datetime,
            buyCount: allMarkers.filter(m => m.type === 'BUY').length,
            sellCount: allMarkers.filter(m => m.type === 'SELL').length,
        };
        cache.set(cacheKey, { ts: Date.now(), markers: allMarkers, meta });

        // Apply type filter for response
        let markers = allMarkers;
        if (typeFilter !== 'ALL') markers = markers.filter(m => m.type === typeFilter);

        return res.json({ ...meta, cached: false, typeFilter, totalMarkers: markers.length, markers });

    } catch (err) {
        console.error('[Strategy] Error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
};

module.exports = { getMarkers };


// GET /api/strategy/internal-sync
const generateInternalBoslimCache = async (req, res) => {
    try {
        const interval = 'FIVE_MINUTE';
        const limit = 100;

        // Ensure we have stocks
        if (!marketStore.stocks || marketStore.stocks.length === 0) {
            return res ? res.status(400).json({ success: false, error: "No stocks found in marketStore." }) : null;
        }

        const payload = [];

        const toDateObj = new Date();
        const fromDateObj = new Date();
        fromDateObj.setDate(fromDateObj.getDate() - 40); // 40 days back

        const pad = (n) => String(n).padStart(2, '0');
        const formatAngel = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        const fromDateStr = formatAngel(fromDateObj);
        const toDateStr = formatAngel(toDateObj);

        console.log(`[CacheBuilder] Starting batch scan for ${marketStore.stocks.length} stocks...`);

        // Loop through all stocks
        for (const stock of marketStore.stocks) {
            const symbol = stock.name ? stock.name.toUpperCase() : null;
            const token = stock.token;

            if (!symbol || !token) continue;

            try {
                // 1. Fetch historical data
                const apiRes = await smartApi.getCandleData({
                    exchange: "NSE",
                    symboltoken: token,
                    interval: interval,
                    fromdate: fromDateStr,
                    todate: toDateStr
                });

                let angelData = [];
                if (apiRes && apiRes.status && apiRes.data) {
                    angelData = apiRes.data;
                }

                let boslim = [];
                if (angelData.length > 0) {
                    const formattedHistorical = angelData.map(c => {
                        return {
                            datetime: c[0].replace('T', ' ').substring(0, 19),
                            exchange_code: "NSE",
                            stock_code: symbol,
                            open: c[1],
                            high: c[2],
                            low: c[3],
                            close: c[4],
                            volume: c[5]
                        };
                    });

                    // Generate indicators using the dynamically fetched data
                    boslim = await generateBoslim(formattedHistorical);
                    if (boslim.length > limit) {
                        boslim = boslim.slice(-limit);
                    }
                }

                // Add this stock's historic data to the payload array
                payload.push({
                    symbol: symbol,
                    historic_data: boslim
                });

            } catch (err) {
                console.error(`[CacheBuilder] Failed for ${symbol}:`, err.message);
            }

            // Delay to avoid Angel One rate limits
            await new Promise(resolve => setTimeout(resolve, 400));
        }

        const fs = require('fs');
        const path = require('path');
        // DB query replaces dirPath
        if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });

        const cachePath = path.join(dirPath, 'latest_boslim_cache.json');
        fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2), 'utf8');

        console.log(`[CacheBuilder] Saved historic cache for ${payload.length} stocks to ${cachePath}`);
        if (res) return res.json({ success: true, count: payload.length, path: cachePath });
    } catch (error) {
        console.error('[CacheBuilder] Error:', error.message);
        if (res) return res.status(500).json({ success: false, error: error.message });
    }
};

const forwardToPredict = async (req, res) => {
    try {
        const targetUrl = req.query.url || process.env.PREDICT_URL;
        const fs = require('fs');
        const path = require('path');
        const axios = require('axios');
        const cachePath = path.join(__dirname, '..', 'data', 'latest_boslim_cache.json');

        if (!fs.existsSync(cachePath)) {
            return res.status(404).json({ success: false, error: "Cache file not found. Please wait for the daily cron job to finish." });
        }

        const cachedData = JSON.parse(fs.readFileSync(cachePath, 'utf8'));

        // Inject live tick instantly
        const payload = cachedData.map(item => {
            const symbol = item.symbol;
            let tick = (marketStore.latestMarketData && (marketStore.latestMarketData[symbol] || marketStore.latestMarketData[`${symbol}:NSE`]));

            let filterTick;
            if (tick && (tick.low || tick.low_price)) {
                filterTick = {
                    "low": tick.low || tick.low_price || 0,
                    "high": tick.high || tick.high_price || 0,
                    "open": tick.open || tick.open_price || 0,
                    "close": tick.close || tick.close_price || 0,
                    "datetime": tick.exchTradeTime || new Date().toISOString()
                };
            } else if (item.historic_data && item.historic_data.length > 0) {
                const lastCandle = item.historic_data[item.historic_data.length - 1];
                filterTick = {
                    "low": lastCandle.low || 0,
                    "high": lastCandle.high || 0,
                    "open": lastCandle.open || 0,
                    "close": lastCandle.close || 0,
                    "datetime": lastCandle.datetime || new Date().toISOString()
                };
            } else {
                filterTick = { "low": 0, "high": 0, "open": 0, "close": 0, "datetime": new Date().toISOString() };
            }

            return {
                symbol: item.symbol,
                historic_data: item.historic_data,
                tick: filterTick
            };
        });

        console.log(`[Predict] Forwarding INSTANT cache payload for ${payload.length} stocks to Python...`);

        const response = await axios.post(targetUrl, payload, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 300000
        });

        console.log("[Predict] Python API response received.");
        return res.json({ success: true, processed_count: payload.length, data: response?.data });
    } catch (error) {
        const pythonError = error.response ? error.response.data : error.message;
        console.error("Error from Python API:", pythonError);
        return res.status(error.response ? error.response.status : 500).json({ success: false, error: pythonError });
    }
};

module.exports.generateInternalBoslimCache = generateInternalBoslimCache;
module.exports.forwardToPredict = forwardToPredict;

// ==========================================
// User Strategies CRUD Controllers
// ==========================================

// POST /api/strategy/user-strategies
const createUserStrategy = async (req, res) => {
    try {
        const { userId, strategyName, strategyType, language, code, isActive, isDeployed } = req.body;
        const finalUserId = userId || (req.user && req.user.id);

        if (!finalUserId) {
            return res.status(400).json({ success: false, message: 'userId is required' });
        }
        if (!strategyName || typeof strategyName !== 'string' || !strategyName.trim()) {
            return res.status(400).json({ success: false, message: 'strategyName is required' });
        }

        const trimmedStrategyName = strategyName.trim();

        // Check if strategy with the same name already exists for this user (case-insensitive)
        const existingStrategy = await UserStrategy.findOne({
            where: {
                userId: String(finalUserId),
                strategyName: {
                    [Op.iLike]: trimmedStrategyName
                }
            }
        });

        if (existingStrategy) {
            return res.status(400).json({
                success: false,
                message: 'Strategy Name is already existing, Try with new name or different.'
            });
        }

        const newStrategy = await UserStrategy.create({
            userId: String(finalUserId),
            strategyName: trimmedStrategyName,
            strategyType: strategyType || null,
            language: language || null,
            code: code || null,
            isActive: isActive !== undefined ? Boolean(isActive) : false,
            isDeployed: isDeployed !== undefined ? Boolean(isDeployed) : false,
        });

        return res.status(201).json({
            success: true,
            message: 'User strategy created successfully',
            data: newStrategy
        });
    } catch (err) {
        console.error('[Strategy.createUserStrategy] Error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
};

// GET /api/strategy/user-strategies
// Supports fetching all strategies for a user (with pagination & strategyType filter) OR a particular strategy if id / strategyId is provided
const getUserStrategies = async (req, res) => {
    try {
        const { userId: queryUserId, id, strategyId, strategyType, limit, offset } = req.query;
        const finalUserId = queryUserId || (req.user && req.user.id);
        const targetStrategyId = id || strategyId || req.params.id;

        // 1. Fetch particular strategy for the user
        if (targetStrategyId) {
            const where = { id: targetStrategyId };
            if (finalUserId) {
                where.userId = String(finalUserId);
            }

            const strategy = await UserStrategy.findOne({
                where,
                include: [
                    {
                        model: User,
                        as: 'user',
                        attributes: ['id', 'firstName', 'lastName', 'email']
                    }
                ]
            });

            if (!strategy) {
                return res.status(404).json({ success: false, message: 'Strategy not found' });
            }

            return res.json({
                success: true,
                data: strategy
            });
        }

        // 2. Fetch all strategies for the specified user
        if (!finalUserId) {
            return res.status(400).json({ success: false, message: 'userId is required to fetch user strategies' });
        }

        const where = { userId: String(finalUserId) };
        if (strategyType) {
            where.strategyType = strategyType;
        }

        const parsedLimit = parseInt(limit, 10) || 100;
        const parsedOffset = parseInt(offset, 10) || 0;

        const { count, rows } = await UserStrategy.findAndCountAll({
            where,
            limit: parsedLimit,
            offset: parsedOffset,
            order: [['createdAt', 'DESC']],
            include: [
                {
                    model: User,
                    as: 'user',
                    attributes: ['id', 'firstName', 'lastName', 'email']
                }
            ]
        });

        return res.json({
            success: true,
            total: count,
            limit: parsedLimit,
            offset: parsedOffset,
            data: rows
        });
    } catch (err) {
        console.error('[Strategy.getUserStrategies] Error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
};

// GET /api/strategy/user-strategies/:id
const getUserStrategyById = async (req, res) => {
    try {
        const { id } = req.params;
        const { userId: queryUserId } = req.query;
        const finalUserId = queryUserId || (req.user && req.user.id);

        const where = { id };
        if (finalUserId) {
            where.userId = String(finalUserId);
        }

        const strategy = await UserStrategy.findOne({
            where,
            include: [
                {
                    model: User,
                    as: 'user',
                    attributes: ['id', 'firstName', 'lastName', 'email']
                }
            ]
        });

        if (!strategy) {
            return res.status(404).json({ success: false, message: 'Strategy not found' });
        }

        return res.json({
            success: true,
            data: strategy
        });
    } catch (err) {
        console.error('[Strategy.getUserStrategyById] Error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
};

// PUT /api/strategy/user-strategies/:id or PUT /api/strategy/user-strategies
const updateUserStrategy = async (req, res) => {
    try {
        const targetId = req.params.id || req.body.id || req.query.id;
        const finalUserId = req.body.userId || req.query.userId || (req.user && req.user.id);

        if (!targetId) {
            return res.status(400).json({ success: false, message: 'Strategy id is required' });
        }

        const where = { id: targetId };
        if (finalUserId) {
            where.userId = String(finalUserId);
        }

        const strategy = await UserStrategy.findOne({ where });
        if (!strategy) {
            return res.status(404).json({ success: false, message: 'Strategy not found' });
        }

        const { strategyName, strategyType, language, code, isActive, isDeployed } = req.body;

        if (strategyName !== undefined) strategy.strategyName = strategyName;
        if (strategyType !== undefined) strategy.strategyType = strategyType;
        if (language !== undefined) strategy.language = language;
        if (code !== undefined) strategy.code = code;
        if (isActive !== undefined) strategy.isActive = Boolean(isActive);
        if (isDeployed !== undefined) strategy.isDeployed = Boolean(isDeployed);

        await strategy.save();

        return res.json({
            success: true,
            message: 'User strategy updated successfully',
            data: strategy
        });
    } catch (err) {
        console.error('[Strategy.updateUserStrategy] Error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
};

// DELETE /api/strategy/user-strategies/:id or DELETE /api/strategy/user-strategies
const deleteUserStrategy = async (req, res) => {
    try {
        const targetId = req.params.id || req.query.id || req.body.id;
        const finalUserId = req.query.userId || req.body.userId || (req.user && req.user.id);

        if (!targetId) {
            return res.status(400).json({ success: false, message: 'Strategy id is required' });
        }

        const where = { id: targetId };
        if (finalUserId) {
            where.userId = String(finalUserId);
        }

        const strategy = await UserStrategy.findOne({ where });
        if (!strategy) {
            return res.status(404).json({ success: false, message: 'Strategy not found' });
        }

        await strategy.destroy();

        return res.json({
            success: true,
            message: 'User strategy deleted successfully'
        });
    } catch (err) {
        console.error('[Strategy.deleteUserStrategy] Error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
};

// GET /api/strategy/scanner-dashboard
const getScannerDashboard = async (req, res) => {
    try {
        const { StrategySignal } = require('../models');
        const { Op } = require('sequelize');
        const userId = req.user ? String(req.user.id) : "anonymous";
        const signals = await StrategySignal.findAll({
            where: {
                userId: userId,
                signalType: {
                    [Op.in]: ['BUY', 'SELL']
                }
            },
            order: [['timestamp', 'DESC']],
            raw: true
        });

        const enhancedSignals = signals.map(signal => {
            let unix_timestamp = null;
            let ist_timestamp = null;
            if (signal.timestamp) {
                const ts = new Date(signal.timestamp);
                unix_timestamp = Math.floor(ts.getTime() / 1000);
                const istDate = new Date(ts.getTime() + (330 * 60 * 1000));
                ist_timestamp = istDate.toISOString().replace('Z', '+05:30');
            }
            return {
                ...signal,
                unix_timestamp,
                ist_timestamp
            };
        });

        return res.json({
            success: true,
            data: enhancedSignals
        });
    } catch (err) {
        console.error('[Strategy.getScannerDashboard] Error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
};

module.exports.createUserStrategy = createUserStrategy;
module.exports.getUserStrategies = getUserStrategies;
module.exports.getUserStrategyById = getUserStrategyById;
module.exports.updateUserStrategy = updateUserStrategy;
module.exports.deleteUserStrategy = deleteUserStrategy;
module.exports.getScannerDashboard = getScannerDashboard;

// POST /api/strategy/run-scanner
const runDynamicScanner = async (req, res) => {
    try {
        const strategy_code = req.body.strategy_code;
        const use_historical_only = req.body.use_historical_only === 'true' || req.body.use_historical_only === true;
        const userId = req.user ? String(req.user.id) : "anonymous";

        if (!strategy_code) {
            return res.status(400).json({ success: false, message: "strategy_code is required in body" });
        }

        // --- Validate strategy_code content ---
        // Must contain at least one meaningful strategy keyword
        const validKeywords = ['plot_markers', 'markers.append', 'df[', 'df.loc', 'signal', 'plotshape', 'plot('];
        const hasValidCode = validKeywords.some(kw => strategy_code.includes(kw));
        if (!hasValidCode || strategy_code.trim().length < 20) {
            return res.status(400).json({
                success: false,
                message: `Invalid strategy_code. Your code must contain valid strategy logic (e.g., use plot_markers, df[], signal etc.). Received: "${strategy_code.substring(0, 50)}"`
            });
        }

        // 1. Dry run validation with python backend before starting background process
        try {
            const db = require('../models');
            const dryRunDocs = await db.sequelize.query(
                "SELECT * FROM historical_candles5m ORDER BY datetime DESC LIMIT 10",
                { type: db.sequelize.QueryTypes.SELECT }
            );
            const dryRunCandles = dryRunDocs.reverse().map(c => {
                let dt = new Date(c.datetime);
                let pad = n => String(n).padStart(2, '0');
                let localTimeStr = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:00`;
                return {
                    datetime: localTimeStr,
                    open: parseFloat(c.open),
                    high: parseFloat(c.high),
                    low: parseFloat(c.low),
                    close: parseFloat(c.close),
                    volume: parseInt(c.volume)
                };
            });


            const axios = require('axios');
            const dryRunPayload = {
                symbol: "DRY_RUN",
                interval: "FIVE_MINUTE",
                strategy_code: strategy_code,
                historical_data: dryRunCandles
            };

            // Hit BOTH servers simultaneously (Increased timeout from 5000 to 15000)
            const results = await Promise.allSettled([
                axios.post('http://65.1.111.114:8000/web_api/evaluate-strategy', dryRunPayload, { timeout: 15000 }),
                axios.post('http://127.0.0.1:8000/api/evaluate-strategy', dryRunPayload, { timeout: 15000 })
            ]);

            // If both failed, throw the error from the live server
            if (results[0].status === 'rejected' && results[1].status === 'rejected') {
                throw results[0].reason;
            }
        } catch (error) {
            const pythonError = error.response ? error.response.data : error.message;
            let errorMessage = pythonError;
            if (pythonError && pythonError.detail) errorMessage = pythonError.detail;
            else if (typeof pythonError === 'object') errorMessage = JSON.stringify(pythonError);

            const statusCode = error.response ? error.response.status : 500;
            return res.status(statusCode).json({ success: false, error: errorMessage });
        }

        // Return immediately to frontend so UI doesn't block
        res.json({ success: true, message: "Scanner started in background" });

        console.log(`[Dynamic Scanner] Background scan initiated by API (User: ${userId})`);

        // Dynamically require services
        const { login } = require('../services/authService');
        const { fetchTop200Stocks } = require('../services/stockService');
        const { getScannerSymbols } = require('../services/scannerService');
        const { StrategySignal } = require('../models');
        const io = require('../services/socket').getIO();
        const EVENTS = require('../constants/socketEvents');

        // Helper: format date
        const formatAngelDate = (d) => {
            const pad = (n) => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        };

        // 1. Authenticate
        const loginData = await login();
        if (!loginData || !loginData.status) {
            console.error('[Dynamic Scanner] Angel One login failed.');
            return;
        }

        let totalSignalsGenerated = 0;

        setTimeout(async () => {
            try {
                // Clear ONLY today's old signals for this user, keep history of previous days
                const { StrategySignal } = require('../models');
                const { Op } = require('sequelize');
                const today = new Date();
                today.setHours(0, 0, 0, 0);

                await StrategySignal.destroy({
                    where: {
                        userId: userId,
                        timestamp: {
                            [Op.gte]: today
                        }
                    }
                });
                console.log(`[Dynamic Scanner] Cleared TODAY'S previous signals for User: ${userId}`);

                // 2. Fetch Master list from DB historical_candles5m
                const db = require('../models');
                const symbolDocs = await db.sequelize.query(
                    "SELECT DISTINCT symbol FROM historical_candles5m",
                    { type: db.sequelize.QueryTypes.SELECT }
                );
                let symbols = symbolDocs.map(d => d.symbol);
                console.log(`[Dynamic Scanner] Scanning ${symbols.length} symbols...`);

                // Initialize CSV File
                const fs = require('fs');
                const path = require('path');
                const csvPath = path.join(__dirname, '..', 'signal', 'latest_scanner_results.csv');
                try {
                    const dir = path.dirname(csvPath);
                    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                    fs.writeFileSync(csvPath, "Symbol,Date,EntryTime,ExitTime,SignalType,TradeType,Open,High,Low,Close,Volume\n");
                    console.log(`[Dynamic Scanner] Re-initialized CSV file.`);
                } catch (e) {
                    console.error('Error initializing CSV:', e.message);
                }

                const marketStore = require('../services/marketStore');
                const smartApi = require('../services/smartApi');

                let processedCount = 0;
                const totalCount = symbols.length;
                const chunk_size = 3;

                for (let i = 0; i < symbols.length; i += chunk_size) {
                    const chunk = symbols.slice(i, i + chunk_size);
                    await Promise.all(chunk.map(async (symbol, idx) => {
                        try {
                            // Skipping Angel API calls as per user request to use DB only
                            processedCount++;
                            if (io) {
                                io.to(userId).emit(EVENTS.SCANNER_PROGRESS, {
                                    processed: processedCount,
                                    total: totalCount,
                                    current_stock: symbol
                                });
                            }
                            console.log(`  - Processing ${symbol}...`);
                            const token = marketStore.symbolToTokenMaster[symbol] || marketStore.symbolToTokenMaster[`${symbol}:NSE`];
                            if (!token) return;

                            const db = require('../models');
                            const historicalDataDocs = await db.sequelize.query(
                                "SELECT * FROM historical_candles5m WHERE symbol = :symbol AND timestamp >= '2024-10-01 00:00:00' ORDER BY timestamp ASC",
                                {
                                    replacements: { symbol: symbol },
                                    type: db.sequelize.QueryTypes.SELECT
                                }
                            );

                            let historicalData = historicalDataDocs.map(d => {
                                let dt = new Date(d.datetime);
                                let pad = n => String(n).padStart(2, '0');
                                let localTimeStr = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:00`;

                                return {
                                    datetime: localTimeStr,
                                    open: typeof d.open === 'number' ? d.open : parseFloat(d.open),
                                    high: typeof d.high === 'number' ? d.high : parseFloat(d.high),
                                    low: typeof d.low === 'number' ? d.low : parseFloat(d.low),
                                    close: typeof d.close === 'number' ? d.close : parseFloat(d.close),
                                    volume: typeof d.volume === 'number' ? d.volume : parseInt(d.volume, 10)
                                };
                            });

                            const payload = {
                                symbol: symbol,
                                interval: "FIVE_MINUTE",
                                strategy: "CUSTOM",
                                params: {},
                                strategy_code: strategy_code,
                                historical_data: historicalData
                            };

                            if (historicalData.length === 0) {
                                console.log(`[Dynamic Scanner] Skipping ${symbol} as historical data is empty.`);
                                return;
                            }

                            // Stagger Python server requests to prevent overwhelming the server with concurrent heavy calculations
                            await new Promise(r => setTimeout(r, idx * 500));

                            // Hit BOTH servers simultaneously (Increased timeout to 60 seconds for large data)
                            const results = await Promise.allSettled([
                                axios.post('http://65.1.111.114:8000/web_api/evaluate-strategy', payload, { timeout: 60000 }),
                                axios.post('http://127.0.0.1:8000/api/evaluate-strategy', payload, { timeout: 60000 })
                            ]);

                            let pythonRes = null;

                            // Prefer the result from the Live server, otherwise use Local server
                            if (results[0].status === 'fulfilled') {
                                pythonRes = results[0].value;
                            } else if (results[1].status === 'fulfilled') {
                                console.log(`[Dynamic Scanner] Live server failed for ${symbol}, using Local server result.`);
                                pythonRes = results[1].value;
                            } else {
                                const err1 = results[0].reason ? (results[0].reason.response ? JSON.stringify(results[0].reason.response.data) : results[0].reason.message) : 'Unknown Error 1';
                                const err2 = results[1].reason ? (results[1].reason.response ? JSON.stringify(results[1].reason.response.data) : results[1].reason.message) : 'Unknown Error 2';
                                console.error(`[Dynamic Scanner] BOTH servers failed for ${symbol}. Server 1: ${err1}, Server 2: ${err2}. Skipping.`);
                                return;
                            }

                            const resultData = pythonRes.data;
                            console.log(`[Dynamic Scanner] Python returned ${Array.isArray(resultData) ? resultData.length : 'non-array'} signals for ${symbol}`);
                            if (Array.isArray(resultData) && resultData.length > 0) {
                                const signals = resultData.filter(d => {
                                    const sigType = String(d.type || d.Type || d.text || d.Text || d.signal || d.Signal || '').toUpperCase();
                                    return sigType === 'BUY' || sigType === 'SELL';
                                });
                                if (signals?.length > 0) {
                                    totalSignalsGenerated++;
                                    // Send all signals to frontend (limit removed as requested)
                                    const recentSignals = signals;

                                    // Emit ALL recent signals to frontend
                                    for (const sig of recentSignals) {
                                        const sigType = sig.type || sig.text || sig.signal;
                                        let cTimeStr = sig.datetime || sig.time;
                                        if (!cTimeStr && sig.index !== undefined && historicalData[sig.index]) {
                                            cTimeStr = historicalData[sig.index].datetime;
                                        }
                                        let sigTs = new Date();
                                        if (cTimeStr && typeof cTimeStr === 'string') {
                                            sigTs = new Date(cTimeStr.replace(' ', 'T') + "+05:30");
                                        }
                                        const sigData = {
                                            symbol: symbol,
                                            userId: userId,
                                            signalType: sigType,
                                            indicatorValues: sig,
                                            timestamp: sigTs
                                        };
                                        if (io) {
                                            io.to(userId).emit(EVENTS.NEW_SCANNER_SIGNAL, sigData);
                                        }
                                    }

                                    // Save distinct 9:15 Trades (Entry + Exit) to DB and CSV
                                    const fs = require('fs');
                                    const path = require('path');
                                    const csvPath = path.join(__dirname, '..', 'signal', 'latest_scanner_results.csv');

                                    const processed915Times = new Set();

                                    for (let i = 0; i < signals.length; i++) {
                                        const sig = signals[i];
                                        const sigType = String(sig.type || sig.text || sig.signal || '').toUpperCase();

                                        let cTimeStr = sig.datetime || sig.time;
                                        if (!cTimeStr && sig.index !== undefined && historicalData[sig.index]) {
                                            cTimeStr = historicalData[sig.index].datetime;
                                        }

                                        // Process all Entry (BUY) signals, regardless of time
                                        if (sigType === 'BUY' && cTimeStr) {
                                            if (processed915Times.has(cTimeStr)) continue; // Prevent duplicates!
                                            processed915Times.add(cTimeStr);

                                            const tradeType = String(sig.text || sig.tradeType || 'CALL').toUpperCase(); // Python should send text: CALL or PUT
                                            let exitSig = null;

                                            // Look ahead for the corresponding SELL signal
                                            for (let j = i + 1; j < signals.length; j++) {
                                                const nextSig = signals[j];
                                                const nextSigType = String(nextSig.type || nextSig.text || nextSig.signal || '').toUpperCase();
                                                if (nextSigType === 'SELL') {
                                                    exitSig = nextSig;
                                                    break;
                                                }
                                            }

                                            let exitTimeStr = '';
                                            if (exitSig) {
                                                exitTimeStr = exitSig.datetime || exitSig.time;
                                                if (!exitTimeStr && exitSig.index !== undefined && historicalData[exitSig.index]) {
                                                    exitTimeStr = historicalData[exitSig.index].datetime;
                                                }
                                            }

                                            // Database Storage (Store distinct trades by timestamp)
                                            let signalTimestamp = new Date(cTimeStr.replace(' ', 'T') + "+05:30");
                                            const dbSignalData = {
                                                symbol: symbol,
                                                userId: userId,
                                                signalType: sigType, // 'BUY'
                                                indicatorValues: { ...sig, exitTime: exitTimeStr, tradeType: tradeType },
                                                timestamp: signalTimestamp
                                            };

                                            let existingSignal = await StrategySignal.findOne({
                                                where: {
                                                    symbol: symbol,
                                                    userId: userId,
                                                    timestamp: signalTimestamp // Ensures we don't overwrite other days' trades
                                                }
                                            });

                                            if (existingSignal) {
                                                await existingSignal.update(dbSignalData);
                                            } else {
                                                await StrategySignal.create(dbSignalData);
                                            }
                                            console.log(`    => Stored Trade for ${symbol}: ${tradeType} Entry at ${cTimeStr}, Exit at ${exitTimeStr}`);

                                            // CSV Logging
                                            const dateOnly = cTimeStr.split(' ')[0] || '';
                                            const timeOnly = cTimeStr.split(' ')[1] || '09:15:00';
                                            const exitTimeOnly = exitTimeStr ? exitTimeStr.split(' ')[1] || exitTimeStr : '';

                                            let candle915 = null;
                                            if (sig.index !== undefined && historicalData[sig.index]) {
                                                candle915 = historicalData[sig.index];
                                            } else {
                                                candle915 = historicalData.find(c => c.datetime.replace(' ', 'T') === cTimeStr.replace(' ', 'T')) || {};
                                            }

                                            const row = `${symbol},${dateOnly},${timeOnly},${exitTimeOnly},${sigType},${tradeType},${candle915.open || ''},${candle915.high || ''},${candle915.low || ''},${candle915.close || ''},${candle915.volume || ''}\n`;
                                            try {
                                                fs.appendFileSync(csvPath, row);
                                            } catch (e) {
                                                console.error('Error writing to CSV:', e.message);
                                            }
                                        }
                                    }
                                } else {
                                    // console.log(`    => No BUY/SELL signals generated for ${symbol}`);
                                }
                            }
                        } catch (err) {
                            const pythonError = err.response ? err.response.data : err.message;
                            const errString = typeof pythonError === 'object' ? JSON.stringify(pythonError) : String(pythonError);
                            console.error(`[Dynamic Scanner] Error processing ${symbol}:`, errString);
                            if (io) {
                                io.to(userId).emit(EVENTS.SCANNER_ERROR, {
                                    symbol: symbol,
                                    error: errString
                                });
                            }
                        }
                    }));
                }
                console.log(`[Dynamic Scanner] Scan cycle complete for user ${userId}. Total signals: ${totalSignalsGenerated}`);

                if (io) {
                    const finalMessage = totalSignalsGenerated > 0
                        ? `Scan Complete. Generated ${totalSignalsGenerated} signals.`
                        : "Scan Complete. No BUY/SELL signals generated.";
                    io.to(userId).emit(EVENTS.SCANNER_COMPLETE, { success: true, message: finalMessage });
                }

                // Notify Python console that scan is complete
                try {
                    await axios.post('http://127.0.0.1:8000/api/scan-complete');
                } catch (e) {
                    // Ignore error if python is down
                }
            } catch (err) {
                console.error('[Dynamic Scanner] Background scan failed:', err.message);
            }
        }); // End of setTimeout

    } catch (err) {
        console.error('[Strategy.runDynamicScanner] Fatal Error:', err.message);
        try {
            const io = require('../services/socket').getIO();
            const EVENTS = require('../constants/socketEvents');
            const userId = req.user ? String(req.user.id) : "anonymous";
            if (io) {
                io.to(userId).emit(EVENTS.SCANNER_ERROR, { symbol: "GLOBAL", error: "Fatal error: " + err.message });
            }
        } catch (e) { }
    }
};

module.exports.runDynamicScanner = runDynamicScanner;
