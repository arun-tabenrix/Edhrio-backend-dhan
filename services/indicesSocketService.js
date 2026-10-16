'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { WebSocketServer, WebSocket } = require('ws');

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

    // 1. Broadcast to Native WebSocket clients
    if (wss && wss.clients) {
        wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
    }

    // 2. Broadcast to Socket.IO (/indices namespace and root indices_room)
    if (socketIoNamespace) {
        if (payload.type === 'UPDATE') {
            socketIoNamespace.emit('indices_update', payload.data);
        } else if (payload.type === 'SNAPSHOT') {
            socketIoNamespace.emit('indices_snapshot', payload.data);
        }
    }
    if (rootIo) {
        if (payload.type === 'UPDATE') {
            rootIo.to('indices_room').emit('indices_update', payload.data);
        } else if (payload.type === 'SNAPSHOT') {
            rootIo.to('indices_room').emit('indices_snapshot', payload.data);
        }
    }
}

//  * Handle incoming live tick from DhanHQ websocket

function handleIndexTick(tick) {
    if (!tick) return;

    const rawToken = String(tick.token || tick.securityId || "").trim();
    const rawSymbol = String(tick.symbol || "").trim().toUpperCase();

    const config = dhanTokenMap.get(rawToken) || tokenMap.get(rawToken) || nameMap.get(rawSymbol);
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

        // 2. Allow clients on the main connection to subscribe as well
        rootIo.on('connection', (socket) => {
            socket.on('subscribe_indices', () => {
                socket.join('indices_room');
                socket.emit('indices_snapshot', getAllIndices());
            });
            socket.on('get_indices', () => {
                socket.emit('indices_snapshot', getAllIndices());
            });
        });
    }

    // Pre-hydrate indices in background after 3 seconds
    setTimeout(() => {
        preHydrateIndices().catch(err => {
            console.error('[IndicesWS] Pre-hydration failed:', err.message);
        });
    }, 3000);

    console.log('[IndicesWS] Dedicated Indices WebSocket service initialized at ws://localhost:PORT/indices and io.of("/indices")');
}

module.exports = {
    initIndicesSocket,
    handleIndexTick,
    getAllIndices,
    INDICES_CONFIG
};
