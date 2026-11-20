'use strict';

/**
 * scripMasterService.js
 * 
 * Centralized Scrip Master Service powered by `data/scrip_master_cache.json`.
 * Features:
 * - Dynamically loads tracked stocks from `services/prediction_engine/symbols.js` (NOT hardcoded)
 * - Strictly rejects market indices (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, SENSEX, BANKEX)
 * - In-memory O(1) indexed lookups for:
 *   - Security token -> Contract metadata (symbol, underlying, strike, optionType, expiry)
 *   - Stock symbol -> Active expiry dates (expiry >= today)
 *   - Stock symbol + Expiry -> Available option strikes & contracts (CE / PE)
 * - Zero network overhead (0ms resolution)
 */

const fs = require('fs');
const path = require('path');
const { isIndexSymbol, MANUAL_MAP } = require('../constants/stockSymbols');

// Cache structures
let isInitialized = false;
let allowedStocksList = [];
let allowedStocksSet = new Set();
const equityTokenToStockMap = new Map();
const stockToEquityTokenMap = new Map();
const contractsByToken = new Map();
const contractsByStock = new Map();
const expiriesByStock = new Map();

/**
 * Dynamically loads tracked stock symbols from prediction_engine/symbols.js.
 * This guarantees the 206 stocks are NOT hardcoded in this service.
 */
function loadTrackedStocks() {
    try {
        const symbolsMap = require('./prediction_engine/symbols');
        allowedStocksList = Object.keys(symbolsMap);
        allowedStocksSet = new Set(allowedStocksList.map(s => s.toUpperCase()));
        equityTokenToStockMap.clear();
        stockToEquityTokenMap.clear();

        for (const [sym, tok] of Object.entries(symbolsMap)) {
            const uSym = sym.toUpperCase();
            const tokStr = String(tok).trim();
            equityTokenToStockMap.set(tokStr, uSym);
            stockToEquityTokenMap.set(uSym, tokStr);
        }
        console.log(`[ScripMaster] Dynamically loaded ${allowedStocksList.length} tracked stocks from prediction_engine/symbols.js.`);
    } catch (err) {
        console.error('[ScripMaster] Failed to load symbols from prediction_engine/symbols.js:', err.message);
        allowedStocksList = [];
        allowedStocksSet = new Set();
    }
}

/**
 * Initializes and indexes data/scrip_master_cache.json
 */
function initScripMaster() {
    if (isInitialized) return;

    loadTrackedStocks();

    const cachePath = path.join(__dirname, '../data/scrip_master_cache.json');
    if (!fs.existsSync(cachePath)) {
        console.warn(`[ScripMaster] Warning: ${cachePath} not found. Contract resolution will be limited.`);
        isInitialized = true;
        return;
    }

    try {
        console.time('[ScripMaster] Indexed scrip_master_cache');
        const raw = fs.readFileSync(cachePath, 'utf8');
        const scrips = JSON.parse(raw);

        const todayDate = new Date().toISOString().split('T')[0];

        for (const s of scrips) {
            // Strictly stock options on NSE
            if (s.exch_seg !== 'NSE' || s.instrumenttype !== 'OPTSTK') continue;

            const parts = String(s.symbol || '').split('-');
            if (parts.length < 3) continue;

            const underlying = parts[0].toUpperCase();

            // Strict Filter: Only index contracts belonging to the dynamically loaded 206 stocks
            if (!allowedStocksSet.has(underlying)) continue;

            // Reject any index accidentally labeled
            if (isIndexSymbol(underlying) || ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX'].includes(underlying)) {
                continue;
            }

            const optionType = parts[parts.length - 1].toUpperCase(); // CE or PE
            const strike = parseFloat(parts[parts.length - 2]);
            const expiryDate = s.expiry ? s.expiry.split(' ')[0] : null;

            const contract = {
                token: String(s.token),
                symbol: s.symbol,
                underlying,
                strike: isNaN(strike) ? 0 : strike,
                optionType: optionType === 'PE' ? 'PE' : 'CE',
                expiry: expiryDate,
                fullExpiry: s.expiry,
                name: s.name,
                exch_seg: s.exch_seg,
                segment: s.segment || 'D'
            };

            // Index by token (security_id)
            contractsByToken.set(contract.token, contract);

            // Index by underlying stock symbol
            if (!contractsByStock.has(underlying)) {
                contractsByStock.set(underlying, []);
            }
            contractsByStock.get(underlying).push(contract);
        }

        // Calculate active sorted expiries per stock (expiry >= today)
        for (const [underlying, contracts] of contractsByStock.entries()) {
            const futureExpiries = [...new Set(
                contracts
                    .map(c => c.expiry)
                    .filter(exp => exp && exp >= todayDate)
            )].sort();
            expiriesByStock.set(underlying, futureExpiries);
        }

        console.timeEnd('[ScripMaster] Indexed scrip_master_cache');
        console.log(`[ScripMaster] Ready. Indexed ${contractsByToken.size} stock option contracts across ${contractsByStock.size} tracked stocks.`);
        isInitialized = true;
    } catch (err) {
        console.error('[ScripMaster] Error initializing scrip master cache:', err.message);
        isInitialized = true;
    }
}

// Auto-initialize on module load
initScripMaster();

/**
 * Returns the dynamically loaded tracked 206 stock symbols.
 */
function getTrackedStocks() {
    if (!isInitialized) initScripMaster();
    return allowedStocksList;
}

/**
 * Resolves any user symbol / alias to official NSE stock symbol.
 * Returns null if the symbol is an index or not in the 206 stocks.
 */
function resolveUnderlying(symbol) {
    if (!symbol) return null;
    let clean = String(symbol).toUpperCase().replace(/-EQ$/, '').trim();

    // Strict index rejection
    if (isIndexSymbol(clean) || ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX'].includes(clean)) {
        return null;
    }

    // Resolve via alias map if applicable (e.g. RELIND -> RELIANCE)
    if (MANUAL_MAP && MANUAL_MAP[clean]) {
        clean = MANUAL_MAP[clean].toUpperCase();
    }

    // Must be in tracked 206 stocks
    if (allowedStocksSet.has(clean)) {
        return clean;
    }

    return null;
}

/**
 * Returns true if the symbol is one of the allowed 206 stocks and NOT an index.
 */
function isAllowedStock(symbol) {
    return Boolean(resolveUnderlying(symbol));
}

/**
 * Returns contract metadata for a given Dhan security token (security_id).
 */
function getContractByToken(token) {
    if (!isInitialized) initScripMaster();
    return contractsByToken.get(String(token).trim()) || null;
}

/**
 * Returns all active future expiry dates (sorted ascending) for a tracked stock.
 */
function getExpiriesForStock(symbol) {
    if (!isInitialized) initScripMaster();
    const underlying = resolveUnderlying(symbol);
    if (!underlying) return [];
    return expiriesByStock.get(underlying) || [];
}

/**
 * Returns the nearest active expiry date for a tracked stock.
 */
function getNearestExpiry(symbol) {
    const expiries = getExpiriesForStock(symbol);
    return expiries.length > 0 ? expiries[0] : null;
}

/**
 * Returns all option contracts for a tracked stock, optionally filtered by expiry date.
 */
function getContractsForStock(symbol, expiryDate = null) {
    if (!isInitialized) initScripMaster();
    const underlying = resolveUnderlying(symbol);
    if (!underlying) return [];

    const contracts = contractsByStock.get(underlying) || [];
    if (!expiryDate) return contracts;

    const cleanDate = String(expiryDate).split(' ')[0].trim();
    return contracts.filter(c => c.expiry === cleanDate);
}

/**
 * Enriches token metadata using scrip_master_cache.json with graceful fallback.
 */
function enrichTokenMetadata(token, fallbackMeta = {}) {
    const cached = getContractByToken(token);
    if (cached) {
        return {
            token: cached.token,
            symbol: cached.symbol,
            underlying: cached.underlying,
            strike: cached.strike,
            optionType: cached.optionType,
            expiry: cached.expiry,
            fullExpiry: cached.fullExpiry,
            name: cached.name,
            exch_seg: cached.exch_seg,
            segment: cached.segment
        };
    }

    // Fallback if not found in cache
    return {
        token: String(token),
        symbol: fallbackMeta.symbol || String(token),
        underlying: fallbackMeta.underlying || fallbackMeta.symbol || String(token),
        strike: fallbackMeta.strike || 0,
        optionType: fallbackMeta.optionType || 'CE',
        expiry: fallbackMeta.expiry || null,
        fullExpiry: fallbackMeta.fullExpiry || null,
        name: fallbackMeta.name || fallbackMeta.symbol || String(token),
        exch_seg: 'NSE',
        segment: 'D'
    };
}

/**
 * Resolves stock symbol and its equity token from an equity token or symbol string.
 */
function resolveStockFromTokenOrSymbol(identifier) {
    if (!identifier) return null;
    if (!isInitialized) initScripMaster();

    let clean = String(identifier).toUpperCase().replace(/-EQ$/, '').trim();

    // 1. Direct symbol match
    if (allowedStocksSet.has(clean)) {
        return {
            symbol: clean,
            equityToken: stockToEquityTokenMap.get(clean) || null
        };
    }

    // 2. Alias resolution via MANUAL_MAP
    if (MANUAL_MAP && MANUAL_MAP[clean]) {
        const canonical = MANUAL_MAP[clean].toUpperCase();
        if (allowedStocksSet.has(canonical)) {
            return {
                symbol: canonical,
                equityToken: stockToEquityTokenMap.get(canonical) || null
            };
        }
    }

    // 3. Equity token match
    if (equityTokenToStockMap.has(clean)) {
        const sym = equityTokenToStockMap.get(clean);
        return {
            symbol: sym,
            equityToken: clean
        };
    }

    return null;
}

/**
 * Resolves the ATM Call and Put option contracts for a given stock or equity token.
 */
async function resolveAtmContracts(stockOrToken, customSpot = null, targetExpiry = null) {
    if (!isInitialized) initScripMaster();

    const stockInfo = resolveStockFromTokenOrSymbol(stockOrToken);
    if (!stockInfo) return null;

    const sym = stockInfo.symbol;
    const expiry = targetExpiry || getNearestExpiry(sym);
    if (!expiry) return null;

    const contracts = getContractsForStock(sym, expiry);
    if (!contracts || contracts.length === 0) return null;

    // 1. Resolve Spot Price
    let spotPrice = parseFloat(customSpot || 0);
    if (spotPrice <= 0) {
        // Try live store
        try {
            const store = require('./marketStore');
            const data = store.latestMarketData[`${sym}:NSE`] || store.latestMarketData[`${sym}:BSE`] || store.latestMarketData[sym] || {};
            spotPrice = parseFloat(data.last_traded_price || data.ltp || data.close || 0);
        } catch (_) {}
    }

    // Fallback: Check Candle table for latest equity closing price
    if (spotPrice <= 0) {
        try {
            const { Candle } = require('../models');
            if (Candle) {
                const lastCandle = await Candle.findOne({
                    where: { symbol: sym },
                    order: [['timestamp', 'DESC']]
                });
                if (lastCandle && parseFloat(lastCandle.close) > 0) {
                    spotPrice = parseFloat(lastCandle.close);
                }
            }
        } catch (_) {}
    }

    // Fallback: Check DailyOptions DB (valid equity spot price only)
    if (spotPrice <= 0) {
        try {
            const { DailyOptions } = require('../models');
            if (DailyOptions) {
                const lastRow = await DailyOptions.findOne({
                    where: { symbol: sym },
                    order: [['timestamp', 'DESC']]
                });
                if (lastRow && parseFloat(lastRow.spot_price) > 100) {
                    spotPrice = parseFloat(lastRow.spot_price);
                }
            }
        } catch (_) {}
    }

    // Final Fallback: Median strike of contracts
    const uniqueStrikes = [...new Set(contracts.map(c => c.strike))].sort((a, b) => a - b);
    if (spotPrice <= 0 && uniqueStrikes.length > 0) {
        const midIdx = Math.floor(uniqueStrikes.length / 2);
        spotPrice = uniqueStrikes[midIdx];
    }

    // 2. Find ATM Strike (closest strike to spotPrice)
    const atmStrike = uniqueStrikes.reduce((prev, curr) =>
        Math.abs(curr - spotPrice) < Math.abs(prev - spotPrice) ? curr : prev
    );

    const callContract = contracts.find(c => c.strike === atmStrike && c.optionType === 'CE') || null;
    const putContract = contracts.find(c => c.strike === atmStrike && c.optionType === 'PE') || null;

    return {
        stock: sym,
        equityToken: stockInfo.equityToken,
        spotPrice,
        atmStrike,
        expiry,
        call: callContract,
        put: putContract
    };
}

module.exports = {
    initScripMaster,
    getTrackedStocks,
    resolveUnderlying,
    isAllowedStock,
    getContractByToken,
    getExpiriesForStock,
    getNearestExpiry,
    getContractsForStock,
    enrichTokenMetadata,
    resolveStockFromTokenOrSymbol,
    resolveAtmContracts
};

