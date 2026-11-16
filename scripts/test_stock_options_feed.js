/**
 * test_stock_options_feed.js
 * 
 * Senior-grade diagnostic & live streaming tool for DhanHQ Stock Options.
 * Exclusively designed for equity stock options from your tracked watchlist (USER_SYMBOLS),
 * strictly excluding market indices (NIFTY, BANKNIFTY, etc.).
 *
 * Features:
 * - Validates stock against user watchlist (constants/stockSymbols.js) and excludes indices.
 * - Resolves NSE Equity Scrip Code, nearest active expiry, and live Spot LTP.
 * - Identifies ATM strike (or ATM +/- N strikes) and extracts CE & PE security tokens.
 * - Connects to DhanHQ WebSocket (wss://api-feed.dhan.co) in Quote Mode (17).
 * - Real-time stream parsing for Quote Packets (LTP, Vol, ATP, OHLC, Demand/Supply) and OI Packets.
 * - Beautiful, human-readable live tick logs + optional --raw inspection flag.
 *
 * Usage:
 *   node scripts/test_stock_options_feed.js --symbol=RELIANCE
 *   node scripts/test_stock_options_feed.js --symbols=RELIANCE,TCS,INFY
 *   node scripts/test_stock_options_feed.js --symbol=HDFCBANK --strikes=3
 *   node scripts/test_stock_options_feed.js --symbol=RELIANCE --duration=10
 *   node scripts/test_stock_options_feed.js --symbol=RELIANCE --raw
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { DhanFeed, Quote } = require('dhanhq');
const { USER_SYMBOLS, MANUAL_MAP, isIndexSymbol } = require('../constants/stockSymbols');

const DHAN_BASE_URL = process.env.DHAN_API_BASE_URL || 'https://api.dhan.co/v2';
const CLIENT_ID = process.env.DHAN_CLIENT_ID;
const ACCESS_TOKEN = process.env.DHAN_ACCESS_TOKEN;

if (!CLIENT_ID || !ACCESS_TOKEN) {
    console.error('[Configuration Error] DHAN_CLIENT_ID or DHAN_ACCESS_TOKEN missing in .env!');
    process.exit(1);
}

const headers = {
    'access-token': ACCESS_TOKEN,
    'client-id': CLIENT_ID,
    'Content-Type': 'application/json'
};

// In-memory token metadata dictionary for fast lookups inside WS onMessage
const tokenMetaMap = new Map();

/**
 * Load local scrip cache to quickly resolve equity tokens and expiries
 */
function loadScripCache() {
    const cachePath = path.join(__dirname, '../data/scrip_master_cache.json');
    if (!fs.existsSync(cachePath)) {
        throw new Error(`Scrip master cache not found at: ${cachePath}. Please ensure data/scrip_master_cache.json exists.`);
    }
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
}

/**
 * Resolves a stock symbol into its NSE Equity scrip token.
 * Strictly verifies it is a tracked stock and NOT an index.
 */
function resolveStockTarget(symbolInput, scrips) {
    const rawSym = String(symbolInput || '').toUpperCase().trim();
    if (!rawSym) return null;

    // Strict Guard: Ensure this is NOT an index
    if (isIndexSymbol(rawSym) || ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX'].includes(rawSym)) {
        throw new Error(`Symbol '${rawSym}' is a MARKET INDEX! This tool is configured strictly for STOCK options only.`);
    }

    // Resolve trading symbol via alias map
    const tradingSym = MANUAL_MAP[rawSym] || rawSym;

    // Verify symbol exists in user watchlist
    const inWatchlist = USER_SYMBOLS.some(s => s.toUpperCase() === rawSym || (MANUAL_MAP[s] && MANUAL_MAP[s].toUpperCase() === tradingSym));
    if (!inWatchlist) {
        console.warn(`[Watchlist Notice] Symbol '${rawSym}' is not in your explicit USER_SYMBOLS watchlist, but proceeding with F&O check...`);
    }

    // Lookup NSE Equity token
    const eqScrip = scrips.find(s =>
        s.exch_seg === 'NSE' &&
        s.segment === 'E' &&
        (s.symbol === tradingSym || s.symbol === `${tradingSym}-EQ` || s.name === tradingSym)
    );

    if (!eqScrip) {
        throw new Error(`Could not locate NSE Equity token for stock '${tradingSym}' in scrip master cache.`);
    }

    return {
        userSymbol: rawSym,
        symbol: tradingSym,
        equityToken: Number(eqScrip.token),
        segment: 'NSE_EQ',
        name: eqScrip.name || tradingSym
    };
}

/**
 * Resolves nearest active expiry date for the stock.
 */
async function resolveStockExpiry(target, scrips) {
    const today = new Date().toISOString().split('T')[0];

    // Priority 1: Check local cache for stock options
    const options = scrips.filter(s =>
        s.exch_seg === 'NSE' &&
        s.segment === 'D' &&
        s.instrumenttype === 'OPTSTK' &&
        s.symbol && s.symbol.startsWith(target.symbol + '-') &&
        s.expiry
    );

    const validExpiries = [...new Set(options.map(o => o.expiry.split(' ')[0]))]
        .filter(exp => exp >= today)
        .sort();

    if (validExpiries.length > 0) {
        return validExpiries[0];
    }

    // Priority 2: Fallback to Dhan /optionchain/expirylist
    console.log(`[Expiry] Local cache empty for ${target.symbol}. Querying Dhan REST API...`);
    const res = await axios.post(`${DHAN_BASE_URL}/optionchain/expirylist`, {
        UnderlyingScrip: target.equityToken,
        UnderlyingSeg: 'NSE_EQ'
    }, { headers, timeout: 10000 });

    const list = res.data?.data || [];
    if (!Array.isArray(list) || list.length === 0) {
        throw new Error(`No active derivative expiries found for stock '${target.symbol}'.`);
    }
    return list[0];
}

/**
 * Fetches option chain snapshot to find current Spot LTP, determine ATM strike(s),
 * and extract exact CE and PE security tokens.
 */
async function resolveOptionTokens(target, expiry, strikeRangeCount = 1) {
    console.log(`[Snapshot] Querying live option chain for ${target.symbol} (Expiry: ${expiry})...`);
    const res = await axios.post(`${DHAN_BASE_URL}/optionchain`, {
        UnderlyingScrip: target.equityToken,
        UnderlyingSeg: 'NSE_EQ',
        Expiry: expiry
    }, { headers, timeout: 15000 });

    const { last_price, oc } = res.data.data;
    if (!oc || Object.keys(oc).length === 0) {
        throw new Error(`Option chain data empty for ${target.symbol} (${expiry}).`);
    }

    const strikes = Object.keys(oc).map(Number).sort((a, b) => a - b);
    const spotPrice = Number(last_price);

    // Find ATM strike index
    let closestIdx = 0;
    let minDiff = Infinity;
    strikes.forEach((strike, idx) => {
        const diff = Math.abs(strike - spotPrice);
        if (diff < minDiff) {
            minDiff = diff;
            closestIdx = idx;
        }
    });

    const halfRange = Math.floor(strikeRangeCount / 2);
    const startIdx = Math.max(0, closestIdx - halfRange);
    const endIdx = Math.min(strikes.length - 1, closestIdx + halfRange);
    const selectedStrikes = strikes.slice(startIdx, endIdx + 1);

    const resolvedInstruments = [];

    selectedStrikes.forEach(strike => {
        const key = strike.toFixed(6);
        const altKey = String(strike);
        const item = oc[key] || oc[altKey] || {};

        const isAtm = (strike === strikes[closestIdx]);

        if (item.ce && item.ce.security_id) {
            const token = String(item.ce.security_id);
            resolvedInstruments.push({
                segment: 2, // NSE_FNO
                token,
                symbol: target.symbol,
                expiry,
                strike,
                type: 'CE',
                isAtm,
                initialLtp: item.ce.last_price,
                prevClose: item.ce.previous_close_price,
                initialOi: item.ce.oi,
                iv: item.ce.implied_volatility,
                greeks: item.ce.greeks
            });
        }

        if (item.pe && item.pe.security_id) {
            const token = String(item.pe.security_id);
            resolvedInstruments.push({
                segment: 2, // NSE_FNO
                token,
                symbol: target.symbol,
                expiry,
                strike,
                type: 'PE',
                isAtm,
                initialLtp: item.pe.last_price,
                prevClose: item.pe.previous_close_price,
                initialOi: item.pe.oi,
                iv: item.pe.implied_volatility,
                greeks: item.pe.greeks
            });
        }
    });

    return {
        spotPrice,
        atmStrike: strikes[closestIdx],
        totalAvailableStrikes: strikes.length,
        instruments: resolvedInstruments
    };
}

/**
 * Format large numbers for human readability (e.g. 1.25M, 450K)
 */
function formatNumber(num) {
    if (!num || isNaN(num)) return '0';
    const n = Number(num);
    if (n >= 1e7) return (n / 1e7).toFixed(2) + ' Cr';
    if (n >= 1e5) return (n / 1e5).toFixed(2) + ' L';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + ' K';
    return n.toLocaleString('en-IN');
}

/**
 * Main WebSocket Live Feed Listener
 */
async function startLiveStockOptionsFeed(instruments, durationMs = 0, showRaw = false) {
    console.log(`\n================================================================================`);
    console.log(`[WEBSOCKET LIVE FEED] Initializing DhanFeed for Stock Options`);
    console.log(`- Endpoint         : wss://api-feed.dhan.co`);
    console.log(`- Feed Mode        : Quote (17) [Subscribes to LTP, Vol, ATP, OHLC, Market Depth & OI]`);
    console.log(`- Subscribed Tokens: ${instruments.length} option contracts`);
    console.log(`- Auto-Terminates  : ${durationMs > 0 ? `${durationMs / 1000} seconds` : 'Continuous (Press Ctrl+C to exit)'}`);
    console.log(`================================================================================\n`);

    // Populate token metadata dictionary
    instruments.forEach(inst => {
        tokenMetaMap.set(String(inst.token), {
            ...inst,
            latestLtp: inst.initialLtp || 0,
            latestOi: inst.initialOi || 0,
            latestVol: 0,
            tickCount: 0
        });
    });

    const feedSymbols = instruments.map(i => [i.segment, String(i.token)]);

    let totalQuotePackets = 0;
    let totalOiPackets = 0;
    const startTime = Date.now();

    const feed = new DhanFeed(
        CLIENT_ID,
        ACCESS_TOKEN,
        [],
        Quote,
        async (ws) => {
            const elapsed = Date.now() - startTime;
            console.log(`✓ [WS Handshake] Authenticated & connected in ${elapsed} ms.`);
            console.log(`✓ [WS Subscribe] Dispatching subscription for ${instruments.length} stock option contracts...`);
            await ws.subscribeSymbols(Quote, feedSymbols);
            console.log(`✓ [WS Ready] Live stream listening. Incoming tick events will stream below:\n`);
            console.log(`TIME     | CONTRACT             | LTP    | SESSION OHLC (Day O/H/L/C)          | LIVE 1M CANDLE (O/H/L/C/V)            | OI (Lakhs) | TICK INTEGRITY & DROP CHECK`);
            console.log(`---------+----------------------+--------+-------------------------------------+---------------------------------------+------------+-----------------------------`);
        },
        async (ws, tick) => {
            if (!tick) return;

            const tokenStr = String(tick.securityId || '');
            const meta = tokenMetaMap.get(tokenStr);
            const timeStr = new Date().toLocaleTimeString('en-IN', { hour12: false });

            if (showRaw) {
                console.log(`[RAW ${tick.type}] Token: ${tokenStr}:`, tick);
                return;
            }

            if (tick.type === 'Quote Packet') {
                totalQuotePackets++;
                const ltp = Number(tick.ltp || 0);
                const prevClose = meta?.prevClose || tick.closePrice || ltp;
                const change = ltp - prevClose;
                const changePct = prevClose > 0 ? (change / prevClose) * 100 : 0;
                const changeSign = change >= 0 ? '+' : '';

                // --- 1. Session Day OHLC (Sent directly by Dhan inside the packet) ---
                const sessionOpen = tick.openPrice ? Number(tick.openPrice).toFixed(2) : '-';
                const sessionHigh = tick.highPrice ? Number(tick.highPrice).toFixed(2) : '-';
                const sessionLow = tick.lowPrice ? Number(tick.lowPrice).toFixed(2) : '-';
                const sessionPrevClose = tick.closePrice ? Number(tick.closePrice).toFixed(2) : '-';
                const sessionOhlcStr = `O:${sessionOpen} H:${sessionHigh} L:${sessionLow} C:${sessionPrevClose}`;

                // --- 2. Live In-Flight 1-Minute Candle Rollup (Real-Time Dynamic Aggregator) ---
                const currentMinuteBucket = Math.floor(Date.now() / 60000) * 60000;
                if (!meta.currentCandle || meta.currentCandle.minute !== currentMinuteBucket) {
                    meta.currentCandle = {
                        minute: currentMinuteBucket,
                        open: ltp,
                        high: ltp,
                        low: ltp,
                        close: ltp,
                        startVolume: tick.volume || 0,
                        volume: 0
                    };
                } else {
                    meta.currentCandle.high = Math.max(meta.currentCandle.high, ltp);
                    meta.currentCandle.low = Math.min(meta.currentCandle.low, ltp);
                    meta.currentCandle.close = ltp;
                    meta.currentCandle.volume = Math.max(0, (tick.volume || 0) - meta.currentCandle.startVolume);
                }
                const c = meta.currentCandle;
                const liveCandleStr = `O:${c.open.toFixed(2)} H:${c.high.toFixed(2)} L:${c.low.toFixed(2)} C:${c.close.toFixed(2)} V:${formatNumber(c.volume)}`;

                // --- 3. Tick Integrity & Dropage / Conflation Analysis ---
                let dropageStatus = '✓ Clean Tick (1:1)';
                if (meta.latestVol > 0 && tick.volume > meta.latestVol) {
                    const deltaVol = tick.volume - meta.latestVol;
                    const ltq = tick.ltq || 0;
                    if (deltaVol > ltq) {
                        const skippedVolume = deltaVol - ltq;
                        dropageStatus = `⚡ Conflated (+${skippedVolume} vol merged in 1s)`;
                    }
                }

                if (meta) {
                    meta.latestLtp = ltp;
                    meta.latestVol = tick.volume || meta.latestVol;
                    meta.tickCount++;
                }

                const tag = meta
                    ? `${meta.symbol} ${meta.strike} ${meta.type}`
                    : `Token #${tokenStr}`;

                const ltpFormatted = `₹${ltp.toFixed(2)}`;
                const oiFormatted = `${(Number(meta?.latestOi || 0) / 1e5).toFixed(2)} L`;

                console.log(
                    `${timeStr} | ${tag.padEnd(20)} | ${ltpFormatted.padEnd(6)} | ${sessionOhlcStr.padEnd(35)} | ${liveCandleStr.padEnd(37)} | ${oiFormatted.padEnd(10)} | ${dropageStatus}`
                );
            } else if (tick.type === 'OI Data Packet') {
                totalOiPackets++;
                const oi = Number(tick.openInterest || 0);
                if (meta) {
                    meta.latestOi = oi;
                }
                const tag = meta
                    ? `${meta.symbol} ${meta.strike} ${meta.type}`
                    : `Token #${tokenStr}`;
                console.log(
                    `${timeStr} | [OI UPDATE] ${tag.padEnd(21)} | Open Interest: ${formatNumber(oi)} (Raw: ${oi.toLocaleString('en-IN')})`
                );
            }
        },
        async (ws, code, reason) => {
            console.log(`\n[WS Closed] Connection closed by server. Code: ${code}, Reason: ${reason}`);
        }
    );

    feed.connect();

    // Graceful exit handler
    const gracefulExit = async () => {
        console.log(`\n\n--- [SHUTDOWN] Closing WebSocket Session ---`);
        console.log(`Total Quote Packets Received: ${totalQuotePackets}`);
        console.log(`Total OI Packets Received   : ${totalOiPackets}`);
        console.log(`Total Duration              : ${((Date.now() - startTime) / 1000).toFixed(1)} seconds`);
        try {
            await feed.close();
        } catch (e) { }
        process.exit(0);
    };

    process.on('SIGINT', gracefulExit);
    process.on('SIGTERM', gracefulExit);

    if (durationMs > 0) {
        setTimeout(gracefulExit, durationMs);
    }
}

/**
 * Main Runner Function
 */
async function main() {
    try {
        const args = process.argv.slice(2);
        const symbolArg = args.find(a => a.startsWith('--symbol='));
        const symbolsArg = args.find(a => a.startsWith('--symbols='));
        const strikesArg = args.find(a => a.startsWith('--strikes='));
        const durationArg = args.find(a => a.startsWith('--duration='));
        const showRaw = args.includes('--raw');

        // Extract requested symbols
        let targetSymbols = [];
        if (symbolsArg) {
            targetSymbols = symbolsArg.split('=')[1].split(',').map(s => s.trim());
        } else if (symbolArg) {
            targetSymbols = [symbolArg.split('=')[1].trim()];
        } else {
            // Default: pick premier liquid stocks from user's watchlist
            targetSymbols = ['RELIANCE', 'TCS'];
            console.log(`[Notice] No --symbol provided. Defaulting to tracked stocks: ${targetSymbols.join(', ')}`);
            console.log(`         (Tip: Specify custom stock via 'node scripts/test_stock_options_feed.js --symbol=HDFCBANK')\n`);
        }

        const strikeCount = strikesArg ? parseInt(strikesArg.split('=')[1], 10) : 1;
        const durationSeconds = durationArg ? parseInt(durationArg.split('=')[1], 10) : 0;
        const durationMs = durationSeconds * 1000;

        console.log(`================================================================================`);
        console.log(`[STOCK OPTIONS LIVE FEED TESTER]`);
        console.log(`Target Stocks    : ${targetSymbols.join(', ')} (Indices Excluded)`);
        console.log(`Strikes Per Stock: ${strikeCount} (ATM ${strikeCount > 1 ? `± ${Math.floor(strikeCount / 2)}` : 'only'})`);
        console.log(`================================================================================`);

        const scrips = loadScripCache();
        const allInstrumentsToSubscribe = [];

        for (const rawSym of targetSymbols) {
            const target = resolveStockTarget(rawSym, scrips);
            console.log(`\nResolving Target Stock: ${target.symbol} (Equity Scrip: ${target.equityToken})`);

            const expiry = await resolveStockExpiry(target, scrips);
            console.log(`Active Expiry       : ${expiry}`);

            const chainDetails = await resolveOptionTokens(target, expiry, strikeCount);
            console.log(`Spot Price (LTP)    : ₹${chainDetails.spotPrice}`);
            console.log(`Resolved ATM Strike : ₹${chainDetails.atmStrike}`);
            console.log(`Options To Stream   :`);

            chainDetails.instruments.forEach(inst => {
                const atmTag = inst.isAtm ? ' [ATM]' : '';
                console.log(`* ${inst.symbol} ${inst.strike} ${inst.type}${atmTag} -> SecurityId (Token): ${inst.token} (LTP: ₹${inst.initialLtp}, OI: ${inst.initialOi.toLocaleString('en-IN')})`);
                allInstrumentsToSubscribe.push(inst);
            });
        }

        if (allInstrumentsToSubscribe.length === 0) {
            throw new Error('No valid option instruments could be resolved.');
        }

        // Connect and start streaming
        await startLiveStockOptionsFeed(allInstrumentsToSubscribe, durationMs, showRaw);

    } catch (err) {
        console.error(`\n [Fatal Error]: ${err.message}`);
        process.exit(1);
    }
}

main();

