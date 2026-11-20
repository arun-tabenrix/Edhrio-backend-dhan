'use strict';

/**
 * optionSubscriptionManager.js
 * 
 * Production-grade On-Demand Dynamic Subscription Manager for Options Live Ticks.
 * Implements:
 * - Single persistent upstream Dhan WebSocket multiplexing across multiple frontend clients
 * - Reference Counting (watches per securityId)
 * - 30-Second Debounced Idle Teardown (grace period to avoid rapid unsubscribe/resubscribe flapping)
 * - Instant L1 Cache Delivery on Join (0ms initial render)
 * - Automatic Garbage Collection on Socket Disconnect
 */

const { Quote } = require('dhanhq');
const store = require('./marketStore');
const EVENTS = require('../constants/socketEvents');
const scripMasterService = require('./scripMasterService');
const { isIndexSymbol } = require('../constants/stockSymbols');

// Tuning Constants
const IDLE_TEARDOWN_GRACE_MS = Number(process.env.OPTION_IDLE_TEARDOWN_GRACE_MS || 30000); // 30s grace period
const EXCHANGE_SEGMENT_MAP = {
    'IDX_I': 0,
    'NSE_EQ': 1,
    'NSE_FNO': 2,
    'NSE_CURRENCY': 3,
    'BSE_EQ': 4,
    'MCX_COMM': 5,
    'BSE_CURRENCY': 7,
    'BSE_FNO': 8
};

// In-Memory Hot State
const subscribersBySecurity = new Map(); // securityId -> Set<socketId>
const securityBySocket = new Map();      // socketId -> Set<securityId>
const idleTeardownTimers = new Map();    // securityId -> Timeout
const latestTickCache = new Map();       // securityId -> Merged Tick Object
const tokenMetadata = new Map();         // securityId -> { symbol, exchangeSegment, strike, type }

// Smart ATM Auto-Resolution State
const equityWatchers = new Map();        // secIdStr (e.g. "11536" or "TCS") -> { stock, equityToken, spotPrice, atmStrike, expiry, call, put }
const optionToEquityKeys = new Map();    // optionToken (e.g. "129792") -> Set<secIdStr>

// Smart Option Chain Subscriptions State (+5 and -5 strikes streaming)
const activeChainSubscriptions = new Map(); // socketId -> Map<symbol, { symbol, expiry, range, tokens: Set<string>, chain: Array, chainFastMap: Map, spotPrice, atmStrike, isMarketOpen }>
const tokenToChainWatchers = new Map();     // token -> Set<"socketId::symbol">
const chainEmitTimers = new Map();          // socketId -> Timeout (250ms throttle per socket)

function scheduleChainEmit(socketId, sub) {
    if (chainEmitTimers.has(socketId)) return;

    const timer = setTimeout(() => {
        chainEmitTimers.delete(socketId);
        const io = global.socketIoInstance;
        if (!io) return;

        io.to(socketId).emit(EVENTS.OPTION_CHAIN_UPDATE, {
            success: true,
            symbol: sub.symbol,
            spotPrice: sub.spotPrice,
            underlyingLtp: sub.spotPrice,
            atmStrike: sub.atmStrike,
            expiry: sub.expiry,
            isMarketOpen: true,
            range: sub.range,
            count: sub.chain.length,
            chain: sub.chain
        });
    }, 250);

    chainEmitTimers.set(socketId, timer);
}

/**
 * Fallback snapshot generator pulling last known price from daily_options DB
 */
async function getFallbackSnapshot(contract) {
    if (!contract) return null;
    const secId = String(contract.token);
    try {
        const { DailyOptions } = require('../models');
        if (DailyOptions) {
            const dbOption = await DailyOptions.findOne({
                where: { security_id: secId },
                order: [['timestamp', 'DESC']]
            });
            if (dbOption) {
                return {
                    securityId: secId,
                    symbol: contract.symbol,
                    exchangeSegment: 2,
                    ltp: parseFloat(dbOption.ltp || 0),
                    volume: Number(dbOption.volume || 0),
                    openInterest: Number(dbOption.oi || 0),
                    openPrice: parseFloat(dbOption.open || 0),
                    highPrice: parseFloat(dbOption.high || 0),
                    lowPrice: parseFloat(dbOption.low || 0),
                    closePrice: parseFloat(dbOption.close || 0),
                    atp: parseFloat(dbOption.avg_price || 0),
                    netChange: parseFloat(dbOption.net_change || 0),
                    percentageChange: parseFloat(dbOption.percent_change || 0),
                    lastTradedTime: dbOption.timestamp ? new Date(dbOption.timestamp).toISOString() : new Date().toISOString()
                };
            }
        }
    } catch (_) { }

    return {
        securityId: secId,
        symbol: contract.symbol,
        exchangeSegment: 2,
        ltp: 0,
        volume: 0,
        openInterest: 0,
        openPrice: 0,
        highPrice: 0,
        lowPrice: 0,
        closePrice: 0,
        atp: 0,
        netChange: 0,
        percentageChange: 0,
        lastTradedTime: new Date().toISOString()
    };
}

// Database micro-batch persistence for live options (table: daily_options)
const dirtyTokensToPersist = new Set();
let dbPersistTimer = null;
const DB_PERSIST_INTERVAL_MS = Number(process.env.OPTION_DB_PERSIST_INTERVAL_MS || 2000); // 2s flush interval

function parseOptionSymbolDetails(symbolStr) {
    const s = String(symbolStr || '').trim();
    const parts = s.split(/[- ]+/);
    let optionType = 'CE';
    if (s.endsWith('PE') || s.endsWith('PUT') || s.includes('-PE') || s.includes(' PE')) optionType = 'PE';
    let strike = 0;
    for (const p of parts) {
        if (/^\d+(\.\d+)?$/.test(p)) {
            strike = parseFloat(p);
            break;
        }
    }
    const symbol = parts[0] || s;
    return { symbol, strike, optionType };
}

function markTokenDirtyForDb(secIdStr) {
    dirtyTokensToPersist.add(secIdStr);
    if (!dbPersistTimer) {
        dbPersistTimer = setTimeout(flushLiveOptionsToDb, DB_PERSIST_INTERVAL_MS);
    }
}

async function flushLiveOptionsToDb() {
    dbPersistTimer = null;
    if (dirtyTokensToPersist.size === 0) return;

    const tokensToFlush = Array.from(dirtyTokensToPersist);
    dirtyTokensToPersist.clear();

    try {
        const { DailyOptions } = require('../models');
        if (!DailyOptions) return;

        const now = new Date();
        const records = [];

        for (const secId of tokensToFlush) {
            const tick = latestTickCache.get(secId);
            if (!tick) continue;

            const meta = tokenMetadata.get(secId) || scripMasterService.getContractByToken(secId) || {};
            const parsed = parseOptionSymbolDetails(meta.symbol || tick.symbol);
            const underlying = meta.underlying || parsed.symbol || tick.symbol;

            // Strict Filter: Only persist options belonging to the 206 tracked stocks, NEVER indices
            if (!scripMasterService.isAllowedStock(underlying)) {
                continue;
            }

            const spotData = store.latestMarketData[`${underlying}:NSE`] || store.latestMarketData[underlying] || {};
            const resolvedSpot = tick.spotPrice || parseFloat(spotData.last_traded_price || spotData.ltp || 0);

            records.push({
                symbol: underlying,
                exchange: 'NSE_FNO',
                timestamp: now,
                expiry: meta.expiry || now.toISOString().split('T')[0],
                strike: meta.strike || parsed.strike || 0,
                option_type: meta.optionType || parsed.optionType || 'CE',
                security_id: secId,
                spot_price: resolvedSpot,
                ltp: tick.ltp || 0,
                close: tick.closePrice || 0,
                net_change: tick.netChange || 0,
                percent_change: tick.percentageChange || 0,
                avg_price: tick.atp || 0,
                volume: tick.volume || 0,
                oi: tick.openInterest || 0,
                top_bid_price: tick.bestBidPrice || 0,
                top_bid_qty: tick.totalBuyQuantity || 0,
                top_ask_price: tick.bestAskPrice || 0,
                top_ask_qty: tick.totalSellQuantity || 0,
                created_at: now
            });
        }

        if (records.length > 0) {
            const { sequelize } = require('../models');
            const chunkSize = 200;
            for (let i = 0; i < records.length; i += chunkSize) {
                const chunk = records.slice(i, i + chunkSize);
                const valuePlaceholders = [];
                const replacements = {};

                chunk.forEach((r, idx) => {
                    const p = `r${idx}_`;
                    valuePlaceholders.push(`(
                        :${p}symbol, :${p}exchange, :${p}timestamp, :${p}expiry,
                        :${p}strike, :${p}option_type, :${p}security_id, :${p}spot_price,
                        :${p}ltp, :${p}close, :${p}net_change, :${p}percent_change,
                        :${p}avg_price, :${p}volume, :${p}oi, :${p}top_bid_price,
                        :${p}top_bid_qty, :${p}top_ask_price, :${p}top_ask_qty, NOW()
                    )`);

                    replacements[`${p}symbol`] = r.symbol;
                    replacements[`${p}exchange`] = r.exchange;
                    replacements[`${p}timestamp`] = r.timestamp;
                    replacements[`${p}expiry`] = r.expiry;
                    replacements[`${p}strike`] = r.strike;
                    replacements[`${p}option_type`] = r.option_type;
                    replacements[`${p}security_id`] = r.security_id;
                    replacements[`${p}spot_price`] = r.spot_price;
                    replacements[`${p}ltp`] = r.ltp;
                    replacements[`${p}close`] = r.close;
                    replacements[`${p}net_change`] = r.net_change;
                    replacements[`${p}percent_change`] = r.percent_change;
                    replacements[`${p}avg_price`] = r.avg_price;
                    replacements[`${p}volume`] = r.volume;
                    replacements[`${p}oi`] = r.oi;
                    replacements[`${p}top_bid_price`] = r.top_bid_price;
                    replacements[`${p}top_bid_qty`] = r.top_bid_qty;
                    replacements[`${p}top_ask_price`] = r.top_ask_price;
                    replacements[`${p}top_ask_qty`] = r.top_ask_qty;
                });

                const sql = `
                    INSERT INTO daily_options (
                        symbol, exchange, timestamp, expiry, strike, option_type, security_id, spot_price,
                        ltp, close, net_change, percent_change, avg_price, volume, oi, top_bid_price,
                        top_bid_qty, top_ask_price, top_ask_qty, created_at
                    ) VALUES ${valuePlaceholders.join(', ')}
                    ON CONFLICT (security_id) DO UPDATE SET
                        ltp = EXCLUDED.ltp,
                        close = EXCLUDED.close,
                        net_change = EXCLUDED.net_change,
                        percent_change = EXCLUDED.percent_change,
                        avg_price = EXCLUDED.avg_price,
                        volume = EXCLUDED.volume,
                        oi = EXCLUDED.oi,
                        top_bid_price = EXCLUDED.top_bid_price,
                        top_bid_qty = EXCLUDED.top_bid_qty,
                        top_ask_price = EXCLUDED.top_ask_price,
                        top_ask_qty = EXCLUDED.top_ask_qty,
                        spot_price = EXCLUDED.spot_price,
                        timestamp = EXCLUDED.timestamp;
                `;
                await sequelize.query(sql, { replacements });
            }
        }
    } catch (err) {
        console.error('[OptionSubManager] Error persisting live options to daily_options:', err.message);
    }
}

function getOptionTickRoomName(securityId) {
    return `option_tick_${String(securityId).trim()}`;
}

function resolveSegmentNumber(seg) {
    if (typeof seg === 'number') return seg;
    const str = String(seg || 'NSE_FNO').toUpperCase().trim();
    return EXCHANGE_SEGMENT_MAP[str] !== undefined ? EXCHANGE_SEGMENT_MAP[str] : 2;
}

/**
 * Subscribes a security token to the upstream Dhan WebSocket client
 */
async function subscribeToDhan(securityId, exchangeSegment = 2) {
    const segNum = resolveSegmentNumber(exchangeSegment);
    const secIdStr = String(securityId).trim();

    if (!store.wsClient) {
        console.warn(`[OptionSubManager] Warning: Upstream Dhan WebSocket (store.wsClient) not connected yet. Subscription for ${secIdStr} queued.`);
        return false;
    }

    try {
        console.log(`[OptionSubManager] [Upstream SUBSCRIBE] Subscribing Dhan to token ${secIdStr} (Segment: ${segNum})...`);
        await store.wsClient.subscribeSymbols(Quote, [[segNum, secIdStr]]);

        if (!store.subscribedTokens) store.subscribedTokens = new Set();
        store.subscribedTokens.add(secIdStr);
        return true;
    } catch (err) {
        console.error(`[OptionSubManager] Upstream Dhan subscription failed for ${secIdStr}:`, err.message);
        return false;
    }
}

/**
 * Unsubscribes a security token from the upstream Dhan WebSocket client
 */
async function unsubscribeFromDhan(securityId, exchangeSegment = 2) {
    const segNum = resolveSegmentNumber(exchangeSegment);
    const secIdStr = String(securityId).trim();

    if (!store.wsClient) return false;

    try {
        console.log(`[OptionSubManager] [Upstream UNSUBSCRIBE] No clients watching token ${secIdStr}. Unsubscribing from Dhan...`);
        await store.wsClient.unsubscribe(Quote, [[segNum, secIdStr]]);

        if (store.subscribedTokens) {
            store.subscribedTokens.delete(secIdStr);
        }
        return true;
    } catch (err) {
        console.error(`[OptionSubManager] Upstream Dhan unsubscription failed for ${secIdStr}:`, err.message);
        return false;
    }
}

/**
 * Handles Smart Auto-Resolution when an Equity Stock Token (e.g. 11536) or Stock Symbol (e.g. TCS) is subscribed
 */
async function handleSmartAtmSubscription(stockInfo, equityKey, socketId, extraMeta = {}) {
    const sym = stockInfo.symbol;
    const atmData = await scripMasterService.resolveAtmContracts(sym, extraMeta.spotPrice, extraMeta.expiry);

    if (!atmData || (!atmData.call && !atmData.put)) {
        return { error: `No active option contracts available for stock '${sym}'.` };
    }

    let wasPendingTeardown = false;
    if (idleTeardownTimers.has(equityKey)) {
        clearTimeout(idleTeardownTimers.get(equityKey));
        idleTeardownTimers.delete(equityKey);
        wasPendingTeardown = true;
        console.log(`[OptionSubManager] ↺ Cancelled idle teardown timer for equity ATM key ${equityKey} (Active watcher joined)`);
    }

    // Update Security -> Sockets Set
    if (!subscribersBySecurity.has(equityKey)) {
        subscribersBySecurity.set(equityKey, new Set());
    }
    const watchers = subscribersBySecurity.get(equityKey);
    watchers.add(socketId);

    // Update Socket -> Securities Set
    if (!securityBySocket.has(socketId)) {
        securityBySocket.set(socketId, new Set());
    }
    securityBySocket.get(socketId).add(equityKey);

    // Save active ATM mapping
    equityWatchers.set(equityKey, atmData);

    // Register & Subscribe Call token
    if (atmData.call) {
        const ceTok = String(atmData.call.token);
        if (!optionToEquityKeys.has(ceTok)) optionToEquityKeys.set(ceTok, new Set());
        optionToEquityKeys.get(ceTok).add(equityKey);

        tokenMetadata.set(ceTok, {
            symbol: atmData.call.symbol,
            underlying: sym,
            strike: atmData.call.strike,
            optionType: 'CE',
            expiry: atmData.call.expiry,
            fullExpiry: atmData.call.fullExpiry,
            name: atmData.call.name,
            exchangeSegment: 2,
            registeredAt: Date.now()
        });
        await subscribeToDhan(ceTok, 2);
    }

    // Register & Subscribe Put token
    if (atmData.put) {
        const peTok = String(atmData.put.token);
        if (!optionToEquityKeys.has(peTok)) optionToEquityKeys.set(peTok, new Set());
        optionToEquityKeys.get(peTok).add(equityKey);

        tokenMetadata.set(peTok, {
            symbol: atmData.put.symbol,
            underlying: sym,
            strike: atmData.put.strike,
            optionType: 'PE',
            expiry: atmData.put.expiry,
            fullExpiry: atmData.put.fullExpiry,
            name: atmData.put.name,
            exchangeSegment: 2,
            registeredAt: Date.now()
        });
        await subscribeToDhan(peTok, 2);
    }

    console.log(`[OptionSubManager] ✓ Client [${socketId}] subscribed to ATM Options for [${sym}] (Key: ${equityKey}, ATM Strike: ₹${atmData.atmStrike}). Total watchers: ${watchers.size}`);

    // Fetch initial snapshots for Call and Put
    const callSnap = atmData.call ? (latestTickCache.get(String(atmData.call.token)) || await getFallbackSnapshot(atmData.call)) : null;
    const putSnap = atmData.put ? (latestTickCache.get(String(atmData.put.token)) || await getFallbackSnapshot(atmData.put)) : null;

    return {
        mode: 'ATM_PAIR',
        stock: sym,
        equitySecurityId: stockInfo.equityToken || equityKey,
        expiry: atmData.expiry,
        spotPrice: atmData.spotPrice,
        atmStrike: atmData.atmStrike,
        call: callSnap,
        put: putSnap
    };
}

/**
 * Registers a frontend client (socket) for on-demand option tick streaming.
 */
async function addSubscriber(securityId, socketId, exchangeSegment = 'NSE_FNO', symbol = null, extraMeta = {}) {
    if (!securityId || !socketId) return null;

    const secIdStr = String(securityId).trim();
    const segNum = resolveSegmentNumber(exchangeSegment);

    // 1. Check if secIdStr is an exact option contract token
    const cachedContract = scripMasterService.getContractByToken(secIdStr);

    // 2. If NOT an option contract, check if secIdStr or symbol is an Equity Stock Token (e.g. 11536) or Stock Symbol (e.g. TCS)
    const stockInfo = !cachedContract ? (
        scripMasterService.resolveStockFromTokenOrSymbol(secIdStr) ||
        (symbol ? scripMasterService.resolveStockFromTokenOrSymbol(symbol) : null)
    ) : null;

    if (!cachedContract && stockInfo) {
        return await handleSmartAtmSubscription(stockInfo, secIdStr, socketId, extraMeta);
    }

    // 3. Normal single option contract flow
    const parsedFallback = parseOptionSymbolDetails(symbol || secIdStr);
    const underlying = cachedContract ? cachedContract.underlying : (extraMeta.underlying || parsedFallback.symbol);

    // Strict Filter: Reject market indices and non-tracked stocks
    if (!scripMasterService.isAllowedStock(underlying)) {
        console.warn(`[OptionSubManager] Rejected subscription for token ${secIdStr} (${underlying}): Not an allowed 206 stock or is an index.`);
        return { error: `Symbol '${underlying}' is not in the allowed 206 stocks or is an index. Options are supported strictly for the 206 stocks.` };
    }

    let wasPendingTeardown = false;

    // Cancel any pending idle teardown timer (Client reconnected/joined during grace period)
    if (idleTeardownTimers.has(secIdStr)) {
        clearTimeout(idleTeardownTimers.get(secIdStr));
        idleTeardownTimers.delete(secIdStr);
        wasPendingTeardown = true;
        console.log(`[OptionSubManager] ↺ Cancelled idle teardown timer for token ${secIdStr} (Active watcher joined, Dhan subscription preserved)`);
    }

    // Update Security -> Sockets Set
    if (!subscribersBySecurity.has(secIdStr)) {
        subscribersBySecurity.set(secIdStr, new Set());
    }
    const watchers = subscribersBySecurity.get(secIdStr);
    const shouldSubscribeUpstream = (watchers.size === 0 && !wasPendingTeardown);
    watchers.add(socketId);

    // Update Socket -> Securities Set
    if (!securityBySocket.has(socketId)) {
        securityBySocket.set(socketId, new Set());
    }
    securityBySocket.get(socketId).add(secIdStr);

    // Store Metadata using scrip_master_cache.json values
    if (cachedContract) {
        tokenMetadata.set(secIdStr, {
            symbol: cachedContract.symbol,
            underlying: cachedContract.underlying,
            strike: cachedContract.strike,
            optionType: cachedContract.optionType,
            expiry: cachedContract.expiry,
            fullExpiry: cachedContract.fullExpiry,
            name: cachedContract.name,
            exchangeSegment: segNum,
            registeredAt: Date.now()
        });
    } else if (symbol || !tokenMetadata.has(secIdStr)) {
        tokenMetadata.set(secIdStr, {
            symbol: symbol || secIdStr,
            underlying: extraMeta.underlying || parsedFallback.symbol,
            strike: extraMeta.strike || parsedFallback.strike,
            optionType: extraMeta.optionType || parsedFallback.optionType,
            expiry: extraMeta.expiry || null,
            fullExpiry: extraMeta.fullExpiry || null,
            name: extraMeta.name || symbol || secIdStr,
            exchangeSegment: segNum,
            registeredAt: Date.now()
        });
    }

    console.log(`[OptionSubManager] ✓ Client [${socketId}] subscribed to option token [${secIdStr}]. Total watchers: ${watchers.size}`);

    // If first watcher and not already pending teardown, trigger dynamic upstream subscription to Dhan
    if (shouldSubscribeUpstream) {
        await subscribeToDhan(secIdStr, segNum);
    }

    // Return current L1 snapshot from cache or DB fallback
    return latestTickCache.get(secIdStr) || await getFallbackSnapshot(cachedContract || parsedFallback);
}

/**
 * Removes a frontend client (socket) from an option token.
 * Triggers debounced teardown if no watchers remain.
 */
function removeSubscriber(securityId, socketId) {
    if (!securityId || !socketId) return;

    const secIdStr = String(securityId).trim();

    if (subscribersBySecurity.has(secIdStr)) {
        const watchers = subscribersBySecurity.get(secIdStr);
        watchers.delete(socketId);
        console.log(`[OptionSubManager] Client [${socketId}] unsubscribed from token [${secIdStr}]. Remaining watchers: ${watchers.size}`);

        if (watchers.size === 0) {
            // Initiate debounced teardown grace period
            console.log(`[OptionSubManager] 0 watchers for token [${secIdStr}]. Starting ${IDLE_TEARDOWN_GRACE_MS / 1000}s grace period before Dhan unsubscribe...`);

            const timer = setTimeout(async () => {
                idleTeardownTimers.delete(secIdStr);
                const currentWatchers = subscribersBySecurity.get(secIdStr);
                if (!currentWatchers || currentWatchers.size === 0) {
                    subscribersBySecurity.delete(secIdStr);

                    // Check if it was an ATM equity subscription
                    if (equityWatchers.has(secIdStr)) {
                        const eqData = equityWatchers.get(secIdStr);
                        equityWatchers.delete(secIdStr);

                        if (eqData.call) {
                            const cTok = String(eqData.call.token);
                            optionToEquityKeys.get(cTok)?.delete(secIdStr);
                            if (!subscribersBySecurity.get(cTok)?.size && !optionToEquityKeys.get(cTok)?.size) {
                                await unsubscribeFromDhan(cTok, 2);
                                tokenMetadata.delete(cTok);
                            }
                        }
                        if (eqData.put) {
                            const pTok = String(eqData.put.token);
                            optionToEquityKeys.get(pTok)?.delete(secIdStr);
                            if (!subscribersBySecurity.get(pTok)?.size && !optionToEquityKeys.get(pTok)?.size) {
                                await unsubscribeFromDhan(pTok, 2);
                                tokenMetadata.delete(pTok);
                            }
                        }
                    } else {
                        // Regular option contract
                        const meta = tokenMetadata.get(secIdStr);
                        const segNum = meta ? meta.exchangeSegment : 2;
                        await unsubscribeFromDhan(secIdStr, segNum);
                        tokenMetadata.delete(secIdStr);
                    }
                }
            }, IDLE_TEARDOWN_GRACE_MS);

            idleTeardownTimers.set(secIdStr, timer);
        }
    }

    if (securityBySocket.has(socketId)) {
        const securities = securityBySocket.get(socketId);
        securities.delete(secIdStr);
        if (securities.size === 0) {
            securityBySocket.delete(socketId);
        }
    }
}

/**
 * Handles ungraceful socket disconnection (browser closed, tab closed, network drop)
 */
function handleClientDisconnect(socketId) {
    // 1. Clean up active option chain subscriptions
    try {
        unsubscribeOptionChain(socketId);
    } catch (_) { }

    // 2. Clear pending chain emit timers
    if (chainEmitTimers.has(socketId)) {
        clearTimeout(chainEmitTimers.get(socketId));
        chainEmitTimers.delete(socketId);
    }

    if (!securityBySocket.has(socketId)) return;

    const securities = new Set(securityBySocket.get(socketId));
    console.log(`[OptionSubManager] Disconnecting socket [${socketId}]. Cleaning up ${securities.size} watched option tokens...`);

    securities.forEach((secIdStr) => {
        removeSubscriber(secIdStr, socketId);
    });

    securityBySocket.delete(socketId);
}

/**
 * Ingests incoming Dhan WebSocket ticks (Quote Packet or OI Data Packet)
 * Merges state, caches in L1 memory, and broadcasts to the option room.
 */
function handleIncomingTick(tick) {
    if (!tick) return;

    const secIdStr = String(tick.securityId || '');
    if (!secIdStr) return;

    // Check if this token is actively subscribed directly OR via an equity ATM watcher OR an active Option Chain
    const watchers = subscribersBySecurity.get(secIdStr);
    const linkedEquityKeys = optionToEquityKeys.get(secIdStr);
    const hasDirectWatchers = watchers && watchers.size > 0;
    const hasEquityWatchers = linkedEquityKeys && linkedEquityKeys.size > 0;
    const hasChainWatchers = tokenToChainWatchers.has(secIdStr) && tokenToChainWatchers.get(secIdStr).size > 0;

    if (!hasDirectWatchers && !hasEquityWatchers && !hasChainWatchers) return;

    const existing = latestTickCache.get(secIdStr) || {
        securityId: secIdStr,
        symbol: tokenMetadata.get(secIdStr)?.symbol || secIdStr,
        exchangeSegment: tick.exchangeSegment || 2,
        ltp: 0,
        volume: 0,
        openInterest: 0,
        openPrice: 0,
        highPrice: 0,
        lowPrice: 0,
        closePrice: 0,
        atp: 0,
        totalBuyQuantity: 0,
        totalSellQuantity: 0,
        lastTradedTime: new Date().toISOString()
    };

    if (tick.type === 'Quote Packet') {
        const ltp = Number(tick.ltp || 0);
        existing.ltp = ltp;
        existing.lastTradedQuantity = Number(tick.ltq || 0);
        existing.lastTradedTime = tick.ltt ? new Date(tick.ltt).toISOString() : new Date().toISOString();
        existing.atp = Number(tick.atp || 0);
        existing.volume = Number(tick.volume || 0);
        existing.totalSellQuantity = Number(tick.totalSellQuantity || 0);
        existing.totalBuyQuantity = Number(tick.totalBuyQuantity || 0);
        existing.openPrice = Number(tick.openPrice || 0);
        existing.closePrice = Number(tick.closePrice || 0);
        existing.highPrice = Number(tick.highPrice || 0);
        existing.lowPrice = Number(tick.lowPrice || 0);

        const close = existing.closePrice || ltp;
        const change = ltp - close;
        existing.netChange = Number(change.toFixed(2));
        existing.percentageChange = close > 0 ? Number(((change / close) * 100).toFixed(2)) : 0;
    } else if (tick.type === 'OI Data Packet') {
        existing.openInterest = Number(tick.openInterest || 0);
    }

    existing.updatedAt = new Date().toISOString();
    latestTickCache.set(secIdStr, existing);

    // Queue for micro-batch persistence to daily_options table
    markTokenDirtyForDb(secIdStr);

    // Broadcast directly to the on-demand room for this option
    const io = global.socketIoInstance;
    if (io) {
        // 1. Direct contract room broadcast
        if (hasDirectWatchers) {
            const roomName = getOptionTickRoomName(secIdStr);
            io.to(roomName).emit(EVENTS.OPTION_TICK_UPDATE, existing);
        }

        // 2. Linked equity rooms broadcast (e.g. option_tick_11536)
        if (hasEquityWatchers) {
            const meta = tokenMetadata.get(secIdStr) || {};
            for (const eqKey of linkedEquityKeys) {
                const eqRoom = getOptionTickRoomName(eqKey);
                const enrichedTick = {
                    ...existing,
                    stock: meta.underlying,
                    equitySecurityId: eqKey,
                    optionType: meta.optionType,
                    strike: meta.strike,
                    expiry: meta.expiry
                };
                io.to(eqRoom).emit(EVENTS.OPTION_TICK_UPDATE, enrichedTick);
            }
        }

        // 3. Option Chain live streaming broadcast
        if (hasChainWatchers) {
            const chainWatchers = tokenToChainWatchers.get(secIdStr);
            const meta = tokenMetadata.get(secIdStr) || scripMasterService.getContractByToken(secIdStr) || {};
            const metaStrike = meta.strike;
            const metaType = meta.optionType;

            for (const watcherKey of chainWatchers) {
                const [wSocketId, wSymbol] = watcherKey.split('::');
                const sub = activeChainSubscriptions.get(wSocketId)?.get(wSymbol);
                if (!sub || !sub.chainFastMap) continue;

                const row = sub.chainFastMap.get(metaStrike);
                if (row) {
                    const side = metaType === 'PE' ? 'put' : 'call';
                    const altSide = metaType === 'PE' ? 'pe' : 'ce';
                    if (row[side]) {
                        const ltp = existing.ltp;
                        const close = existing.closePrice || ltp;
                        row[side].ltp = ltp;
                        row[side].close = close;
                        row[side].change = existing.netChange;
                        row[side].pChange = existing.percentageChange;
                        row[side].volume = existing.volume;
                        row[side].oi = existing.openInterest;
                        row[side].bidPrice = existing.bestBidPrice || 0;
                        row[side].askPrice = existing.bestAskPrice || 0;
                        row[side].bidQty = existing.totalBuyQuantity || 0;
                        row[side].askQty = existing.totalSellQuantity || 0;
                        row[side].lastTradedTime = existing.lastTradedTime;

                        if (row[altSide]) {
                            Object.assign(row[altSide], row[side]);
                        }
                    }

                    scheduleChainEmit(wSocketId, sub);
                }
            }
        }
    }
}

/**
 * Returns current snapshot of an option from L1 cache
 */
function getLatestOptionTick(securityId) {
    const secIdStr = String(securityId).trim();
    if (latestTickCache.has(secIdStr)) {
        return latestTickCache.get(secIdStr);
    }
    if (equityWatchers.has(secIdStr)) {
        const eqData = equityWatchers.get(secIdStr);
        const ceTok = eqData.call ? String(eqData.call.token) : null;
        const peTok = eqData.put ? String(eqData.put.token) : null;
        return {
            mode: 'ATM_PAIR',
            stock: eqData.stock,
            equitySecurityId: eqData.equityToken || secIdStr,
            expiry: eqData.expiry,
            spotPrice: eqData.spotPrice,
            atmStrike: eqData.atmStrike,
            call: ceTok ? latestTickCache.get(ceTok) : null,
            put: peTok ? latestTickCache.get(peTok) : null
        };
    }
    return null;
}

/**
 * Diagnostic status for health checks
 */
function getSubscriptionDiagnostics() {
    return {
        activeTokensWatched: subscribersBySecurity.size,
        idleTimersRunning: idleTeardownTimers.size,
        cachedTokens: latestTickCache.size,
        subscribers: Array.from(subscribersBySecurity.entries()).map(([secId, set]) => ({
            securityId: secId,
            symbol: tokenMetadata.get(secId)?.symbol || secId,
            watchersCount: set.size
        }))
    };
}

/**
 * Resolves option chain snapshot and manages on-demand real-time subscription.
 * - Handles both market open hours (live Dhan WS streaming) and off-hours (closing snapshot from DB).
 * - Slices chain to +range and -range around ATM strike (default range = 5 -> 11 strikes total).
 */
async function getOptionChainSnapshotAndSubscribe(symbol, expiry = null, range = 5, socketId = null) {
    if (!symbol) {
        return {
            success: false,
            isDerivative: false,
            code: 'SYMBOL_REQUIRED',
            error: 'Symbol is required'
        };
    }

    const uSym = String(symbol).toUpperCase().trim();
    const underlyingStock = scripMasterService.resolveUnderlying(uSym);
    if (!underlyingStock) {
        const isIdx = isIndexSymbol(uSym);
        return {
            success: false,
            isDerivative: false,
            code: isIdx ? 'INDEX_NOT_SUPPORTED' : 'NOT_A_DERIVATIVE',
            symbol: uSym,
            error: isIdx
                ? `Symbol '${uSym}' is an index. Stock option chain is only supported for equity F&O stocks.`
                : `This is not a derivative stock. F&O options are not available for '${uSym}' (Cash Equity only).`
        };
    }

    // 1. Resolve Active Expiries
    const allExpiries = scripMasterService.getExpiriesForStock(underlyingStock);
    if (!allExpiries || allExpiries.length === 0) {
        return {
            success: false,
            isDerivative: false,
            code: 'NOT_A_DERIVATIVE',
            symbol: underlyingStock,
            error: `This is not a derivative stock. F&O options are not traded for ${underlyingStock} (Cash Equity only).`
        };
    }

    // 2. Select Target Expiry
    let selectedExpiry = allExpiries[0];
    if (expiry) {
        const cleanStr = (s) => String(s || '').toUpperCase().replace(/[- ]/g, '');
        const targetClean = cleanStr(expiry);
        const directMatch = allExpiries.find(e => cleanStr(e) === targetClean);
        if (directMatch) {
            selectedExpiry = directMatch;
        } else {
            const parsedTime = new Date(expiry).setHours(0, 0, 0, 0);
            if (!isNaN(parsedTime)) {
                const dateMatch = allExpiries.find(e => new Date(e).setHours(0, 0, 0, 0) === parsedTime);
                if (dateMatch) selectedExpiry = dateMatch;
            }
        }
    }

    // 3. Get Option Contracts for Expiry
    const contracts = scripMasterService.getContractsForStock(underlyingStock, selectedExpiry);
    if (!contracts || contracts.length === 0) {
        return {
            success: false,
            isDerivative: false,
            code: 'NO_CONTRACTS',
            symbol: underlyingStock,
            error: `No option contracts found for stock '${underlyingStock}' at expiry '${selectedExpiry}'.`
        };
    }

    // 4. Resolve Underlying Spot Price
    let spotPrice = 0;
    try {
        const spotData = store.latestMarketData[`${underlyingStock}:NSE`] ||
            store.latestMarketData[`${underlyingStock}:BSE`] ||
            store.latestMarketData[underlyingStock] || {};
        spotPrice = parseFloat(spotData.last_traded_price || spotData.ltp || spotData.close || 0);
    } catch (_) { }

    // Fallback Spot Price: Check Candle table for latest equity closing price
    if (spotPrice <= 0) {
        try {
            const { Candle } = require('../models');
            if (Candle) {
                const lastCandle = await Candle.findOne({
                    where: { symbol: underlyingStock },
                    order: [['timestamp', 'DESC']]
                });
                if (lastCandle && parseFloat(lastCandle.close) > 0) {
                    spotPrice = parseFloat(lastCandle.close);
                }
            }
        } catch (_) { }
    }

    // Fallback Spot Price: Check DailyOptions DB (valid equity spot price only)
    if (spotPrice <= 0) {
        try {
            const { DailyOptions } = require('../models');
            if (DailyOptions) {
                const lastRow = await DailyOptions.findOne({
                    where: { symbol: underlyingStock },
                    order: [['timestamp', 'DESC']]
                });
                if (lastRow && parseFloat(lastRow.spot_price) > 100) {
                    spotPrice = parseFloat(lastRow.spot_price);
                }
            }
        } catch (_) { }
    }

    // Fallback Spot Price: Median strike
    const uniqueStrikes = [...new Set(contracts.map(c => c.strike))].sort((a, b) => a - b);
    if (spotPrice <= 0 && uniqueStrikes.length > 0) {
        const midIdx = Math.floor(uniqueStrikes.length / 2);
        spotPrice = uniqueStrikes[midIdx];
    }

    // 5. Group Contracts by Strike
    const strikeMap = new Map();
    contracts.forEach(c => {
        const strike = parseFloat(c.strike);
        if (!strikeMap.has(strike)) {
            strikeMap.set(strike, { strike, call: null, put: null });
        }
        const row = strikeMap.get(strike);
        if (c.optionType === 'CE') row.call = c;
        else if (c.optionType === 'PE') row.put = c;
    });

    const sortedStrikes = Array.from(strikeMap.values()).sort((a, b) => a.strike - b.strike);

    // 6. Find ATM Strike (closest strike to spotPrice)
    let atmIndex = 0;
    let minDiff = Infinity;
    sortedStrikes.forEach((item, idx) => {
        const diff = Math.abs(item.strike - spotPrice);
        if (diff < minDiff) {
            minDiff = diff;
            atmIndex = idx;
        }
    });
    const atmStrike = sortedStrikes[atmIndex]?.strike || spotPrice;

    // 7. Slice Strikes based on range (default 5: 5 below ATM, ATM, 5 above ATM = 11 strikes)
    let slicedStrikes = sortedStrikes;
    const rangeNum = range !== null && range !== undefined && range !== 'all' ? Math.max(1, parseInt(range, 10) || 5) : null;
    if (rangeNum !== null) {
        const start = Math.max(0, atmIndex - rangeNum);
        const end = Math.min(sortedStrikes.length, atmIndex + rangeNum + 1);
        slicedStrikes = sortedStrikes.slice(start, end);
    }

    // 8. Collect Contract Tokens in Sliced Chain
    const targetTokens = [];
    slicedStrikes.forEach(s => {
        if (s.call?.token) targetTokens.push(String(s.call.token));
        if (s.put?.token) targetTokens.push(String(s.put.token));
    });

    // 9. Hydrate from L1 Cache and DailyOptions DB
    const liveMarketMap = {};

    // 9a. L1 Memory Cache
    targetTokens.forEach(tok => {
        const cached = latestTickCache.get(tok);
        if (cached) {
            liveMarketMap[tok] = cached;
        }
    });

    // 9b. DB Fallback for any tokens missing in L1 cache (Off-Hours Snapshot)
    const missingTokens = targetTokens.filter(t => !liveMarketMap[t]);
    if (missingTokens.length > 0) {
        try {
            const { DailyOptions } = require('../models');
            if (DailyOptions) {
                const dbFallbacks = await DailyOptions.findAll({
                    where: {
                        security_id: missingTokens
                    },
                    order: [['timestamp', 'DESC']]
                });
                dbFallbacks.forEach(row => {
                    const secId = String(row.security_id || '');
                    if (secId && !liveMarketMap[secId]) {
                        liveMarketMap[secId] = {
                            securityId: secId,
                            symbol: row.symbol,
                            exchangeSegment: 2,
                            ltp: parseFloat(row.ltp || 0),
                            closePrice: parseFloat(row.close || 0),
                            netChange: parseFloat(row.net_change || 0),
                            percentageChange: parseFloat(row.percent_change || 0),
                            atp: parseFloat(row.avg_price || 0),
                            volume: Number(row.volume || 0),
                            openInterest: Number(row.oi || 0),
                            bestBidPrice: parseFloat(row.top_bid_price || 0),
                            totalBuyQuantity: Number(row.top_bid_qty || 0),
                            bestAskPrice: parseFloat(row.top_ask_price || 0),
                            totalSellQuantity: Number(row.top_ask_qty || 0),
                            lastTradedTime: row.timestamp ? new Date(row.timestamp).toISOString() : new Date().toISOString()
                        };
                    }
                });
            }
        } catch (dbErr) {
            console.error('[OptionSubManager] DB Fallback query error:', dbErr.message);
        }
    }

    // Format individual contract node
    function formatOptionData(contract) {
        if (!contract) return null;
        const secId = String(contract.token);
        const live = liveMarketMap[secId] || {};
        const ltp = parseFloat(live.ltp || 0);
        const close = parseFloat(live.closePrice || live.close || 0);
        const netChange = live.netChange !== undefined ? parseFloat(live.netChange) : (ltp - close);
        const pChange = live.percentageChange !== undefined ? parseFloat(live.percentageChange) : (close > 0 ? ((ltp - close) / close) * 100 : 0);

        return {
            symbol: contract.symbol,
            token: secId,
            securityId: secId,
            strike: contract.strike,
            optionType: contract.optionType,
            expiry: contract.expiry,
            ltp: Number(ltp.toFixed(2)),
            close: Number(close.toFixed(2)),
            change: Number(netChange.toFixed(2)),
            pChange: Number(pChange.toFixed(2)),
            oi: Number(live.openInterest || live.oi || 0),
            volume: Number(live.volume || 0),
            atp: Number(live.atp || live.avg_price || 0),
            bidPrice: Number(live.bestBidPrice || live.top_bid_price || 0),
            bidQty: Number(live.totalBuyQuantity || live.top_bid_qty || 0),
            askPrice: Number(live.bestAskPrice || live.top_ask_price || 0),
            askQty: Number(live.totalSellQuantity || live.top_ask_qty || 0),
            lastTradedTime: live.lastTradedTime || live.updatedAt || new Date().toISOString()
        };
    }

    const finalChain = slicedStrikes.map(s => {
        const callData = formatOptionData(s.call);
        const putData = formatOptionData(s.put);
        return {
            strike: s.strike,
            isATM: s.strike === atmStrike,
            call: callData,
            put: putData,
            ce: callData,
            pe: putData
        };
    });

    // 10. Check Market Hours
    const { isExchangeOpenNow } = require('./marketCalendar');
    const isMarketOpen = isExchangeOpenNow('NSE');

    // 11. Dynamic Subscription Management for Sockets
    if (socketId) {
        // If market is open, register each contract token to Dhan WebSocket upstream
        if (isMarketOpen) {
            for (const s of slicedStrikes) {
                if (s.call) {
                    await addSubscriber(s.call.token, socketId, 2, s.call.symbol, {
                        underlying: underlyingStock,
                        strike: s.strike,
                        optionType: 'CE',
                        expiry: selectedExpiry
                    });
                }
                if (s.put) {
                    await addSubscriber(s.put.token, socketId, 2, s.put.symbol, {
                        underlying: underlyingStock,
                        strike: s.strike,
                        optionType: 'PE',
                        expiry: selectedExpiry
                    });
                }
            }
        }

        // Store active chain state for live broadcast
        if (!activeChainSubscriptions.has(socketId)) {
            activeChainSubscriptions.set(socketId, new Map());
        }
        const clientChains = activeChainSubscriptions.get(socketId);
        const tokenSet = new Set(targetTokens);

        // Quick O(1) map of strikes for incoming ticks
        const chainFastMap = new Map();
        finalChain.forEach(row => chainFastMap.set(row.strike, row));

        clientChains.set(underlyingStock, {
            symbol: underlyingStock,
            expiry: selectedExpiry,
            range: rangeNum,
            atmStrike,
            spotPrice,
            tokens: tokenSet,
            chain: finalChain,
            chainFastMap,
            isMarketOpen
        });

        // Map token -> watchers
        targetTokens.forEach(tok => {
            if (!tokenToChainWatchers.has(tok)) {
                tokenToChainWatchers.set(tok, new Set());
            }
            tokenToChainWatchers.get(tok).add(`${socketId}::${underlyingStock}`);
        });

        console.log(`[OptionSubManager] ✓ Client [${socketId}] subscribed to Option Chain for [${underlyingStock}] (${selectedExpiry}, Strikes: ${finalChain.length}, MarketOpen: ${isMarketOpen})`);
    }

    return {
        success: true,
        symbol: underlyingStock,
        spotPrice,
        underlyingLtp: spotPrice,
        atmStrike,
        expiry: selectedExpiry,
        allExpiries,
        isMarketOpen,
        range: rangeNum,
        count: finalChain.length,
        chain: finalChain
    };
}

/**
 * Unsubscribes a client from option chain streaming.
 */
function unsubscribeOptionChain(socketId, symbol = null) {
    if (!socketId || !activeChainSubscriptions.has(socketId)) return;

    const clientChains = activeChainSubscriptions.get(socketId);
    const symbolsToClean = symbol ? [String(symbol).toUpperCase().trim()] : Array.from(clientChains.keys());

    symbolsToClean.forEach(sym => {
        if (!clientChains.has(sym)) return;
        const chainSub = clientChains.get(sym);
        clientChains.delete(sym);

        // Remove tokens from reference counting
        if (chainSub.tokens) {
            chainSub.tokens.forEach(tok => {
                removeSubscriber(tok, socketId);
                const watchers = tokenToChainWatchers.get(tok);
                if (watchers) {
                    watchers.delete(`${socketId}::${sym}`);
                    if (watchers.size === 0) {
                        tokenToChainWatchers.delete(tok);
                    }
                }
            });
        }

        console.log(`[OptionSubManager] Client [${socketId}] unsubscribed from Option Chain for [${sym}].`);
    });

    if (clientChains.size === 0) {
        activeChainSubscriptions.delete(socketId);
    }
}

module.exports = {
    addSubscriber,
    removeSubscriber,
    handleClientDisconnect,
    handleIncomingTick,
    getLatestOptionTick,
    getOptionTickRoomName,
    getSubscriptionDiagnostics,
    subscribeToDhan,
    unsubscribeFromDhan,
    getOptionChainSnapshotAndSubscribe,
    unsubscribeOptionChain
};
