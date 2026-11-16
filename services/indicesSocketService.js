'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { WebSocketServer, WebSocket } = require('ws');
const EVENTS = require('../constants/socketEvents');

const CACHE_FILE = path.join(__dirname, '../data/indices_cache.json');

//  10 Target Indices mapped with AMXIDX Scrip Token and DhanHQ Security ID

const INDICES_CONFIG = [
    { token: "99926000", symbol: "Nifty 50", name: "NIFTY", dhanToken: "13" },
    { token: "99926008", symbol: "Nifty IT", name: "NIFTY IT", dhanToken: "29" },
    { token: "99926009", symbol: "Nifty Bank", name: "BANKNIFTY", dhanToken: "25" },
    { token: "99926021", symbol: "Nifty FMCG", name: "NIFTY FMCG", dhanToken: "28" },
    { token: "99926023", symbol: "Nifty Pharma", name: "NIFTY PHARMA", dhanToken: "32" },
    { token: "99926025", symbol: "Nifty PSU Bank", name: "NIFTY PSU BANK", dhanToken: "33" },
    { token: "99926029", symbol: "Nifty Auto", name: "NIFTY AUTO", dhanToken: "14" },
    { token: "99926030", symbol: "Nifty Metal", name: "NIFTY METAL", dhanToken: "31" },
    { token: "99926035", symbol: "Nifty Commodities", name: "NIFTY COMMODITIES", dhanToken: "39" },
    { token: "99926037", symbol: "Nifty Fin Service", name: "FINNIFTY", dhanToken: "27" }
];

// O(1) Lookup Maps
const dhanTokenMap = new Map();
const tokenMap = new Map();
const nameMap = new Map();

INDICES_CONFIG.forEach(item => {
    dhanTokenMap.set(String(item.dhanToken), item);
    tokenMap.set(String(item.token), item);
    nameMap.set(item.name.toUpperCase(), item);
    nameMap.set(item.symbol.toUpperCase(), item);
});

// In-Memory state for the 10 indices
const indicesState = new Map();

function formatChange(ltp, close) {
    const ltpNum = parseFloat(ltp);
    const closeNum = parseFloat(close);
    if (!isNaN(ltpNum) && !isNaN(closeNum) && closeNum > 0) {
        const diff = ltpNum - closeNum;
        return {
            change: (diff > 0 ? "+" : "") + diff.toFixed(2),
            percentChange: ((diff / closeNum) * 100).toFixed(2) + "%"
        };
    }
    return { change: "0.00", percentChange: "0.00%" };
}

// Initialize state with non-null structure
INDICES_CONFIG.forEach(cfg => {
    indicesState.set(cfg.token, {
        token: cfg.token,
        symbol: cfg.symbol,
        name: cfg.name,
        dhanToken: cfg.dhanToken,
        ltp: null,
        close: null,
        open: null,
        high: null,
        low: null,
        change: null,
        percentChange: null,
        updatedAt: null
    });
});

// Load cached snapshot if exists
try {
    if (fs.existsSync(CACHE_FILE)) {
        const cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
        if (Array.isArray(cached)) {
            cached.forEach(c => {
                if (c && c.token && indicesState.has(c.token)) {
                    indicesState.set(c.token, { ...indicesState.get(c.token), ...c });
                    try {
                        const marketStore = require('./marketStore');
                        const ltpVal = c.ltp ? Number(c.ltp).toFixed(2) : "0.00";
                        const closeVal = c.close ? Number(c.close).toFixed(2) : ltpVal;
                        marketStore.latestMarketData[`${c.name}:IDX_I`] = {
                            symbol: c.name,
                            token: c.token,
                            dhanToken: c.dhanToken,
                            exchange: 'IDX_I',
                            last_traded_price: ltpVal,
                            close_price: closeVal,
                            open_price_day: c.open ? Number(c.open).toFixed(2) : ltpVal,
                            high_price_day: c.high ? Number(c.high).toFixed(2) : ltpVal,
                            low_price_day: c.low ? Number(c.low).toFixed(2) : ltpVal,
                            change: c.change || "0.00",
                            percent_change: c.percentChange || "0.00%",
                            last_update_time: c.updatedAt || new Date().toISOString(),
                            status: 'cached',
                            sentiment: parseFloat(c.change || 0) > 0 ? "bullish" : "bearish"
                        };
                        marketStore.latestMarketData[c.name] = marketStore.latestMarketData[`${c.name}:IDX_I`];
                    } catch (_) {}
                }
            });
            console.log(`[IndicesWS] Loaded ${cached.length} cached index quotes from disk.`);
        }
    }
} catch (e) {
    console.warn('[IndicesWS] Failed to read indices disk cache:', e.message);
}

function persistCache() {
    try {
        const dir = path.dirname(CACHE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(CACHE_FILE, JSON.stringify(getAllIndices(), null, 2));
    } catch (e) {
        console.warn('[IndicesWS] Could not persist indices cache:', e.message);
    }
}

function getAllIndices() {
    return INDICES_CONFIG.map(cfg => indicesState.get(cfg.token));
}

let wss = null;
let socketIoNamespace = null;
let rootIo = null;

//  * Broadcast an update or snapshot to all connected clients

function broadcast(payload) {
    const message = JSON.stringify(payload);

    // 1. Broadcast to Native WebSocket clients (fallback)
    if (wss && wss.clients) {
        wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    }

    // 2. Broadcast globally on main Socket.IO instance (Port 4000) exactly like stocks
    if (rootIo) {
        if (payload.type === 'UPDATE') {
            // Emits 'indexUpdate' globally to all connected clients on main socket (mirrors 'stockUpdate')
            rootIo.emit(EVENTS.INDEX_UPDATE, payload.data);
            rootIo.emit('indices_update', payload.data); // alias

            // Also emit to tick_<SYMBOL> room if frontend requested live ticks for this index
            const rawSym = payload.data?.name || payload.data?.symbol;
            if (rawSym) {
                const cleanSym = String(rawSym).toUpperCase().replace(/-EQ$/, "").trim();
                const roomName = `tick_${cleanSym}`;
                const now = new Date();
                const tickTimeIso = payload.timestamp || payload.data?.updatedAt || now.toISOString();
                const tickTimeMs = new Date(tickTimeIso).getTime();
                const readableTickTime = new Date(tickTimeMs).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
                const ltpNum = parseFloat(payload.data?.ltp || 0);
                const openNum = parseFloat(payload.data?.open || ltpNum);
                const highNum = parseFloat(payload.data?.high || ltpNum);
                const lowNum = parseFloat(payload.data?.low || ltpNum);
                const closeNum = parseFloat(payload.data?.close || ltpNum);
                const changeStr = payload.data?.change || "0.00";
                const pChangeStr = payload.data?.percentChange || "0.00%";

                const indexTickPayload = {
                    token: payload.data.token,
                    dhanToken: payload.data.dhanToken,
                    symbol: cleanSym,
                    symbolWithEq: cleanSym,
                    exchange: "IDX_I",
                    receivedAt: now.toISOString(),
                    data: {
                        time: Math.floor(tickTimeMs / 1000),
                        tickTime: tickTimeIso,
                        readableTickTime: readableTickTime,
                        open: openNum,
                        high: highNum,
                        low: lowNum,
                        close: closeNum,
                        interval: "FIVE_MINUTE",
                        last_traded_price: ltpNum,
                        volume: 0,
                        change: changeStr,
                        percent_change: pChangeStr,
                        percentChange: pChangeStr
                    },
                    raw: {
                        datetime: tickTimeIso,
                        open: openNum,
                        high: highNum,
                        low: lowNum,
                        close: closeNum,
                        last_traded_price: ltpNum,
                        change: changeStr,
                        percent_change: pChangeStr
                    }
                };

                rootIo.to(roomName).emit(EVENTS.LIVE_TICK, indexTickPayload);
                rootIo.to(roomName).emit("liveticks", indexTickPayload);

                rootIo.to(roomName).emit(EVENTS.STRATEGY_LIVE_TICK, {
                    symbol: cleanSym,
                    raw: indexTickPayload.raw,
                    overview: {
                        symbolToken: payload.data.token,
                        token: payload.data.token,
                        dhanToken: payload.data.dhanToken,
                        tradingSymbol: cleanSym,
                        symbol: cleanSym,
                        exchange: "IDX_I",
                        ltp: ltpNum,
                        last_traded_price: ltpNum,
                        close: closeNum,
                        close_price: closeNum.toFixed(2),
                        open: openNum,
                        open_price_day: openNum.toFixed(2),
                        high: highNum,
                        high_price_day: highNum.toFixed(2),
                        low: lowNum,
                        low_price_day: lowNum.toFixed(2),
                        volume: 0,
                        tradeVolume: 0,
                        change: changeStr,
                        net_change: parseFloat(changeStr || 0),
                        percent_change: pChangeStr,
                        percentChange: pChangeStr,
                        depth: { buy: [], sell: [] },
                        best_five_buy: [],
                        best_five_sell: [],
                        interval: "FIVE_MINUTE",
                        datetime: tickTimeIso,
                        exchange_timestamp: tickTimeIso,
                        last_update_time: tickTimeIso,
                        readable_timestamp: readableTickTime,
                        status: "live",
                        day_high: highNum,
                        day_low: lowNum,
                        day_open: openNum,
                        day_close: closeNum
                    }
                });
            }

            rootIo.to('indices_room').emit('indices_update', payload.data);
        } else if (payload.type === 'SNAPSHOT') {
            // Emits 'indices' globally to all connected clients on main socket (mirrors 'stocks')
            rootIo.emit(EVENTS.INDICES_LIST, payload.data);
            rootIo.emit('indices_snapshot', payload.data); // alias
            rootIo.to('indices_room').emit('indices_snapshot', payload.data);
        }
    }

    // 3. Dedicated /indices namespace support
    if (socketIoNamespace) {
        if (payload.type === 'UPDATE') {
            socketIoNamespace.emit('indices_update', payload.data);
            socketIoNamespace.emit(EVENTS.INDEX_UPDATE, payload.data);
        } else if (payload.type === 'SNAPSHOT') {
            socketIoNamespace.emit('indices_snapshot', payload.data);
            socketIoNamespace.emit(EVENTS.INDICES_LIST, payload.data);
        }
    }
}

//  * Handle incoming live tick from DhanHQ websocket

function handleIndexTick(tick) {
    if (!tick) return;

    const rawToken = String(tick.token || tick.securityId || "").trim();
    const rawSymbol = String(tick.symbol || "").trim().toUpperCase();
    const exchange = String(tick.exchange || tick.exchangeSegment || "").trim().toUpperCase();

    // Prevent equity ticks (like ABB) from colliding with Dhan index token IDs (like 13 for NIFTY)
    if ((exchange === 'NSE' || exchange === 'BSE' || exchange === 'MCX') && !nameMap.has(rawSymbol)) {
        return;
    }

    const config = nameMap.get(rawSymbol) || 
                   (exchange === 'IDX_I' || exchange === '0' || !exchange ? dhanTokenMap.get(rawToken) : null) || 
                   tokenMap.get(rawToken);
    if (!config) return;

    const current = indicesState.get(config.token);
    const ltp = parseFloat(tick.last_traded_price || tick.ltp || current.ltp || 0);
    const close = parseFloat(tick.close_price || tick.close || current.close || ltp);
    const open = parseFloat(tick.open_price_day || tick.open || current.open || ltp);
    const high = parseFloat(tick.high_price_day || tick.high || current.high || ltp);
    const low = parseFloat(tick.low_price_day || tick.low || current.low || ltp);
    const { change, percentChange } = formatChange(ltp, close);

    const updated = {
        token: config.token,
        symbol: config.symbol,
        name: config.name,
        dhanToken: config.dhanToken,
        ltp,
        close,
        open,
        high,
        low,
        change,
        percentChange,
        updatedAt: new Date().toISOString()
    };

    indicesState.set(config.token, updated);

    // Broadcast live tick update
    broadcast({
        type: 'UPDATE',
        timestamp: updated.updatedAt,
        data: updated
    });
}

/**
 * Pre-hydrate closing and recent prices for all 10 indices using Dhan API
 * Throttled to 350ms between requests to respect Dhan rate limits.
 */
async function preHydrateIndices() {
    const accessToken = process.env.DHAN_ACCESS_TOKEN;
    const clientId = process.env.DHAN_CLIENT_ID;
    if (!accessToken || !clientId) return;

    const now = new Date();
    const toDate = now.toISOString().split('T')[0];
    const pastDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const fromDate = pastDate.toISOString().split('T')[0];

    console.log('[IndicesWS] Pre-hydrating 10 live indices from DhanHQ charts API...');

    for (const cfg of INDICES_CONFIG) {
        try {
            const res = await axios.post('https://api.dhan.co/v2/charts/historical', {
                securityId: String(cfg.dhanToken),
                exchangeSegment: 'IDX_I',
                instrument: 'INDEX',
                fromDate,
                toDate
            }, {
                headers: {
                    'access-token': accessToken,
                    'client-id': clientId,
                    'Content-Type': 'application/json'
                },
                timeout: 8000
            });

            if (res.data && Array.isArray(res.data.close) && res.data.close.length > 0) {
                const closes = res.data.close;
                const opens = res.data.open || [];
                const highs = res.data.high || [];
                const lows = res.data.low || [];

                const lastIdx = closes.length - 1;
                const prevIdx = lastIdx > 0 ? lastIdx - 1 : lastIdx;

                const ltp = closes[lastIdx];
                const close = closes[prevIdx] || ltp;
                const open = opens[lastIdx] || ltp;
                const high = highs[lastIdx] || ltp;
                const low = lows[lastIdx] || ltp;
                const { change, percentChange } = formatChange(ltp, close);

                const item = {
                    token: cfg.token,
                    symbol: cfg.symbol,
                    name: cfg.name,
                    dhanToken: cfg.dhanToken,
                    ltp,
                    close,
                    open,
                    high,
                    low,
                    change,
                    percentChange,
                    updatedAt: new Date().toISOString()
                };

                indicesState.set(cfg.token, item);

                try {
                    const marketStore = require('./marketStore');
                    marketStore.latestMarketData[`${cfg.name}:IDX_I`] = {
                        symbol: cfg.name,
                        token: cfg.token,
                        dhanToken: cfg.dhanToken,
                        exchange: 'IDX_I',
                        last_traded_price: Number(ltp).toFixed(2),
                        close_price: Number(close).toFixed(2),
                        open_price_day: Number(open).toFixed(2),
                        high_price_day: Number(high).toFixed(2),
                        low_price_day: Number(low).toFixed(2),
                        change: change,
                        percent_change: percentChange,
                        last_update_time: new Date().toISOString(),
                        status: 'live',
                        sentiment: ltp > close ? "bullish" : "bearish"
                    };
                    marketStore.latestMarketData[cfg.name] = marketStore.latestMarketData[`${cfg.name}:IDX_I`];
                } catch (storeErr) {}
            }
        } catch (e) {
            console.warn(`[IndicesWS] Pre-hydration note for ${cfg.name}:`, e.response?.data?.errorMessage || e.message);
        }

        // Throttle to avoid Dhan rate limits
        await new Promise(r => setTimeout(r, 350));
    }

    persistCache();
    console.log('[IndicesWS] All 10 indices pre-hydrated and ready for live websocket broadcast.');

    // Broadcast fresh snapshot to any already-connected clients
    broadcast({
        type: 'SNAPSHOT',
        timestamp: new Date().toISOString(),
        data: getAllIndices()
    });
}

/**
 * Initialize the dedicated Indices WebSocket server
 * Completely isolated: does NOT touch any other socket.
 */
function initIndicesSocket(httpServer, io) {
    wss = new WebSocketServer({ noServer: true });

    // Handle WebSocket upgrade specifically for /indices paths
    httpServer.on('upgrade', (request, socket, head) => {
        try {
            const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
            if (url.pathname === '/indices' || url.pathname === '/api/indices' || url.pathname === '/ws/indices') {
                wss.handleUpgrade(request, socket, head, (ws) => {
                    wss.emit('connection', ws, request);
                });
            }
        } catch (e) {
            // Let other listeners continue
        }
    });

    wss.on('connection', (ws, req) => {
        const clientIp = req.socket.remoteAddress;
        console.log(`[IndicesWS] 🔌 Client connected from ${clientIp}`);

        // Send full snapshot immediately upon connection
        ws.send(JSON.stringify({
            type: 'SNAPSHOT',
            timestamp: new Date().toISOString(),
            data: getAllIndices()
        }));

        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(raw.toString());
                if (msg.action === 'ping') {
                    ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
                } else if (msg.action === 'get_indices' || msg.action === 'snapshot') {
                    ws.send(JSON.stringify({
                        type: 'SNAPSHOT',
                        timestamp: new Date().toISOString(),
                        data: getAllIndices()
                    }));
                }
            } catch (err) {
                // Ignore malformed text
            }
        });

        ws.on('close', () => {
            console.log(`[IndicesWS] Client disconnected (${clientIp})`);
        });

        ws.on('error', (err) => {
            console.warn(`[IndicesWS] Client socket error:`, err.message);
        });
    });

    // Also register Socket.IO support (both dedicated namespace and root connection)
    if (io) {
        rootIo = io;

        // 1. Dedicated /indices namespace
        socketIoNamespace = io.of('/indices');
        socketIoNamespace.on('connection', (socket) => {
            console.log(`[IndicesWS] 🔌 Socket.IO client connected to /indices (${socket.id})`);
            socket.emit('indices_snapshot', getAllIndices());

            socket.on('get_indices', () => {
                socket.emit('indices_snapshot', getAllIndices());
            });

            socket.on('ping', () => socket.emit('pong'));
        });

        // 2. Allow clients on the main connection to receive and request indices anytime
        rootIo.on('connection', (socket) => {
            // Push initial indices snapshot on connect (mirrors 'stocks')
            socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            socket.emit('indices_snapshot', getAllIndices());

            socket.on(EVENTS.GET_ALL_INDICES, () => {
                socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            });
            socket.on('getAllIndices', () => {
                socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            });
            socket.on('get_indices', () => {
                socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            });
            socket.on('subscribe_indices', () => {
                socket.join('indices_room');
                socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            });
        });
    }

    // Pre-hydrate indices in background after 3 seconds
    setTimeout(() => {
        preHydrateIndices().catch(err => {
            console.error('[IndicesWS] Pre-hydration failed:', err.message);
        });
    }, 3000);

    console.log('[IndicesLiveSocket] Live Indices unified on main Socket.IO server (Port 4000). Events: "indices", "indexUpdate", "getIndices"');
}

// Continuous 1-second live tick pulse: ensures subscribed index rooms (tick_<SYMBOL>) receive a live tick every second
setInterval(() => {
    if (!rootIo) return;

    for (const cfg of INDICES_CONFIG) {
        const roomName = `tick_${cfg.name}`;
        const subscriberCount = rootIo.sockets?.adapter?.rooms?.get(roomName)?.size || 0;
        if (subscriberCount <= 0) continue;

        const state = indicesState.get(cfg.token);
        if (!state || !state.ltp) continue;

        const now = new Date();
        const tickTimeIso = now.toISOString();
        const tickTimeMs = now.getTime();
        const readableTickTime = now.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
        const ltpNum = parseFloat(state.ltp || 0);
        const openNum = parseFloat(state.open || ltpNum);
        const highNum = parseFloat(state.high || ltpNum);
        const lowNum = parseFloat(state.low || ltpNum);
        const closeNum = parseFloat(state.close || ltpNum);
        const changeStr = state.change || "0.00";
        const pChangeStr = state.percentChange || "0.00%";

        const indexTickPayload = {
            token: state.token,
            dhanToken: state.dhanToken,
            symbol: cfg.name,
            symbolWithEq: cfg.name,
            exchange: "IDX_I",
            receivedAt: tickTimeIso,
            data: {
                time: Math.floor(tickTimeMs / 1000),
                tickTime: tickTimeIso,
                readableTickTime: readableTickTime,
                open: openNum,
                high: highNum,
                low: lowNum,
                close: closeNum,
                interval: "FIVE_MINUTE",
                last_traded_price: ltpNum,
                volume: 0,
                change: changeStr,
                percent_change: pChangeStr,
                percentChange: pChangeStr
            },
            raw: {
                datetime: tickTimeIso,
                open: openNum,
                high: highNum,
                low: lowNum,
                close: closeNum,
                last_traded_price: ltpNum,
                change: changeStr,
                percent_change: pChangeStr
            }
        };

        rootIo.to(roomName).emit(EVENTS.LIVE_TICK, indexTickPayload);
        rootIo.to(roomName).emit("liveticks", indexTickPayload);

        rootIo.to(roomName).emit(EVENTS.STRATEGY_LIVE_TICK, {
            symbol: cfg.name,
            raw: indexTickPayload.raw,
            overview: {
                symbolToken: state.token,
                token: state.token,
                dhanToken: state.dhanToken,
                tradingSymbol: cfg.name,
                symbol: cfg.name,
                exchange: "IDX_I",
                ltp: ltpNum,
                last_traded_price: ltpNum,
                close: closeNum,
                close_price: closeNum.toFixed(2),
                open: openNum,
                open_price_day: openNum.toFixed(2),
                high: highNum,
                high_price_day: highNum.toFixed(2),
                low: lowNum,
                low_price_day: lowNum.toFixed(2),
                volume: 0,
                tradeVolume: 0,
                change: changeStr,
                net_change: parseFloat(changeStr || 0),
                percent_change: pChangeStr,
                percentChange: pChangeStr,
                depth: { buy: [], sell: [] },
                best_five_buy: [],
                best_five_sell: [],
                interval: "FIVE_MINUTE",
                datetime: tickTimeIso,
                exchange_timestamp: tickTimeIso,
                last_update_time: tickTimeIso,
                readable_timestamp: readableTickTime,
                status: "live",
                lower_circuit: 0,
                upper_circuit: 0,
                fiftytwo_week_low: 0,
                fiftytwo_week_high: 0,
                total_buy_quantity: 0,
                total_sell_quantity: 0,
                last_trade_quantity: 0,
                open_interest: 0,
                day_high: highNum,
                day_low: lowNum,
                day_open: openNum,
                day_close: closeNum
            }
        });
    }
}, 1000);

function setRootIo(io) {
    rootIo = io;
}

module.exports = {
    initIndicesSocket,
    setRootIo,
    handleIndexTick,
    getAllIndices,
    INDICES_CONFIG
};
