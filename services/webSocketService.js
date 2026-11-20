const { DhanFeed, Quote } = require("dhanhq");
const store = require("./marketStore");
const EVENTS = require("../constants/socketEvents");
const alertService = require("./alertService");
const { handleIndicatorBroadcast, handleMasterWatchlistTickBroadcast } = require('./socket');
const { handleIndexTick } = require('./indicesSocketService');
const { getLiveChartCandle, parseExchangeTimeToMs, upsertLiveMinuteCandle } = require("./liveCandleUtils");
const {
    clearDhanWebSocketCooldown,
    describeWebSocketError,
    hydrateDhanWebSocketCooldown,
    installDhanWebSocketRejectionGuard,
    isDhanWebSocketRateLimitError,
    markDhanWebSocketRateLimited,
    resetDhanWebSocketState,
} = require("./dhanWebSocketGuard");
const { isDhanLiveTickAllowed, isExchangeOpenNow } = require("./marketCalendar");
const ENABLE_MARKET_DEBUG_LOGS = process.env.ENABLE_MARKET_DEBUG_LOGS === "true";
const MARKET_BROADCAST_THROTTLE_MS = Number(process.env.MARKET_BROADCAST_THROTTLE_MS || 1000);
const LIVE_TICK_STALE_MAX_MS = Number(process.env.LIVE_TICK_STALE_MAX_MS || 10000);
const LIVE_TICK_CHART_INTERVAL = String(process.env.LIVE_TICK_CHART_INTERVAL || "FIVE_MINUTE").toUpperCase();
const lastMarketBroadcastAt = new Map();
installDhanWebSocketRejectionGuard();

const IST_WEEKDAY_MAP = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6
};

function getIstClock(date = new Date()) {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        weekday: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
    }).formatToParts(date);

    const lookup = {};
    parts.forEach((part) => {
        if (part.type !== "literal") {
            lookup[part.type] = part.value;
        }
    });

    return {
        day: IST_WEEKDAY_MAP[lookup.weekday] ?? -1,
        currentMinute: Number(`${lookup.hour}${lookup.minute}`),
        dateStr: `${lookup.year}-${lookup.month}-${lookup.day}`
    };
}

function isNSEOpen() {
    return isExchangeOpenNow("NSE");
}

function isMCXOpen() {
    return isExchangeOpenNow("MCX");
}

function isAnyMarketOpen() {
    return isNSEOpen() || isMCXOpen();
}

function normalizeTickSymbol(symbol) {
    return String(symbol || "").trim().toUpperCase().replace(/-EQ$/, "");
}

function getTickRoomName(symbol) {
    return `tick_${normalizeTickSymbol(symbol)}`;
}

function getTickRoomSubscriberCount(ioInstance, symbol) {
    if (!ioInstance || !symbol) return 0;
    return ioInstance.sockets?.adapter?.rooms?.get(getTickRoomName(symbol))?.size || 0;
}

function emitToTickRoom(ioInstance, symbol, eventName, payload) {
    if (!ioInstance || !symbol) return 0;

    const subscriberCount = getTickRoomSubscriberCount(ioInstance, symbol);
    if (subscriberCount > 0) {
        ioInstance.to(getTickRoomName(symbol)).emit(eventName, payload);
    }
    return subscriberCount;
}

function hasSocketClients(ioInstance) {
    return (ioInstance?.engine?.clientsCount || 0) > 0;
}

function shouldEmitMarketBroadcast(key) {
    if (MARKET_BROADCAST_THROTTLE_MS <= 0) return true;

    const now = Date.now();
    const last = lastMarketBroadcastAt.get(key) || 0;
    if (now - last < MARKET_BROADCAST_THROTTLE_MS) return false;

    lastMarketBroadcastAt.set(key, now);
    return true;
}

function getLiveTickEmitKey(symbol, exchange) {
    return `${normalizeTickSymbol(symbol)}:${String(exchange || "NSE").toUpperCase()}`;
}

function getMonotonicLiveTickTimeMs(symbol, exchange, candidateMs) {
    if (!store.liveTickLastEmitMs) store.liveTickLastEmitMs = new Map();

    const key = getLiveTickEmitKey(symbol, exchange);
    const parsedCandidate = Number(candidateMs);
    const currentMs = Number.isFinite(parsedCandidate) && parsedCandidate > 0 ? parsedCandidate : Date.now();
    const lastMs = Number(store.liveTickLastEmitMs.get(key) || 0);
    const nextMs = lastMs > 0 && currentMs < lastMs ? lastMs : currentMs;
    store.liveTickLastEmitMs.set(key, nextMs);
    return nextMs;
}

function recordSubscribedTokens(tokens = [], mode = 2) {
    if (!store.subscribedTokens) store.subscribedTokens = new Set();
    if (!store.subscribedTokenModes) store.subscribedTokenModes = new Map();

    tokens.forEach((token) => {
        const tokenKey = String(token);
        store.subscribedTokens.add(tokenKey);
        store.subscribedTokenModes.set(
            tokenKey,
            Math.max(Number(store.subscribedTokenModes.get(tokenKey) || 0), mode)
        );
    });
}

function firstNonEmptyArray(...values) {
    for (const value of values) {
        if (Array.isArray(value) && value.length > 0) return value;
    }
    return [];
}

function normalizeBestFiveSide(items = []) {
    if (!Array.isArray(items)) return [];
    return items.map((item = {}) => ({
        ...item,
        price: Number.isFinite(Number(item.price))
            ? Number(item.price)
            : (Number.isFinite(Number(item.rate)) ? Number(item.rate) : item.price),
        quantity: item.quantity ?? item.qty ?? item.size ?? 0,
        orders: item.orders ?? item.noOfOrders ?? item.order_count ?? 0
    }));
}

function getBestFiveFromTick(tick = {}) {
    return {
        best_five_buy: normalizeBestFiveSide(firstNonEmptyArray(
            tick.best_five_buy,
            tick.bestFiveBuy,
            tick.best5Buy,
            tick.depth?.buy,
            tick.depth?.bids,
            tick.best_five?.buy
        )),
        best_five_sell: normalizeBestFiveSide(firstNonEmptyArray(
            tick.best_five_sell,
            tick.bestFiveSell,
            tick.best5Sell,
            tick.depth?.sell,
            tick.depth?.asks,
            tick.best_five?.sell
        ))
    };
}

function sanitizeRawTickForPayload(tick = {}) {
    const raw = { ...(tick || {}) };
    delete raw.best_five_buy;
    delete raw.best_five_sell;
    delete raw.bestFiveBuy;
    delete raw.bestFiveSell;
    delete raw.best5Buy;
    delete raw.best5Sell;
    return raw;
}

function compactNumber(value, fallback = null) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function buildCompactLiveRawPayload(tick = {}, fields = {}) {
    const fallbackLastPrice = compactNumber(
        tick.last_traded_price ?? tick.ltp ?? tick.close_price ?? tick.close,
        fields.close ?? null
    );

    return {
        datetime: fields.datetime || tick.exchange_timestamp || tick.exchangeTimestamp || tick.last_update_time || new Date().toISOString(),
        open: compactNumber(fields.open, fallbackLastPrice),
        high: compactNumber(fields.high, fallbackLastPrice),
        low: compactNumber(fields.low, fallbackLastPrice),
        close: compactNumber(fields.close, fallbackLastPrice),
        last_traded_price: compactNumber(fields.last_traded_price, fallbackLastPrice),
    };
}

function toIstReadable(ms) {
    return new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
}

function formatDhanTick(data) {
    if (!data) return null;

    const securityId = String(data.securityId || data.token || "");
    if (!securityId) return null;

    const { findIndexConfig, findDhanIndexConfig } = require("../constants/stockSymbols");
    const seg = data.exchangeSegment !== undefined ? Number(data.exchangeSegment) : null;
    const isExplicitIndex = seg === 0 || data.exchange === "IDX_I" || data.exchangeSegment === "IDX_I";

    const SEG_MAP = {
        0: "IDX_I",
        1: "NSE",
        2: "NFO",
        3: "NSE_CURR",
        4: "BSE",
        5: "MCX",
        7: "BSE_CURR",
        8: "BFO"
    };

    let exchange = (seg !== null && SEG_MAP[seg]) ? SEG_MAP[seg] : (store.tokenToExchange[securityId] || "NSE");
    let symbol = store.tokenToName[`${exchange}:${securityId}`] || store.tokenToName[securityId] || securityId;

    const indexConfig = isExplicitIndex
        ? (findDhanIndexConfig(securityId) || findIndexConfig(securityId, "IDX_I"))
        : (exchange === "IDX_I" ? (findDhanIndexConfig(securityId) || findIndexConfig(securityId, "IDX_I")) : null);

    if (indexConfig && (isExplicitIndex || exchange === "IDX_I")) {
        symbol = indexConfig.name;
        exchange = "IDX_I";
    }

    const ltp = Number(data.ltp ?? data.LTP ?? data.last_price ?? data.lastTradedPrice ?? data.lp ?? 0);
    const close = Number(data.closePrice ?? data.close ?? data.close_price ?? ltp);
    const open = Number(data.openPrice ?? data.open ?? data.open_price ?? ltp);
    const high = Number(data.highPrice ?? data.high ?? data.high_price ?? ltp);
    const low = Number(data.lowPrice ?? data.low ?? data.low_price ?? ltp);
    const volume = Number(data.volume ?? data.v ?? data.vol ?? data.day_volume ?? 0);
    const avgPrice = Number(data.atp ?? data.avgPrice ?? data.avg_price ?? ltp);

    // Hard physical sanity check:
    // Security ID 13 on Dhan is NIFTY 50 on IDX_I (~25k) and ABB on NSE (~7k).
    // Security ID 25 on Dhan is BANKNIFTY on IDX_I (~63k) and ADANIENT on NSE (~2.3k).
    let effectiveIndexConfig = indexConfig;
    if (!effectiveIndexConfig) {
        if (securityId === "13" && ltp > 12000) {
            effectiveIndexConfig = findDhanIndexConfig("13");
        } else if (securityId === "25" && ltp > 10000) {
            effectiveIndexConfig = findDhanIndexConfig("25");
        }
    }

    if (effectiveIndexConfig && (isExplicitIndex || exchange === "IDX_I" || ltp > 10000)) {
        symbol = effectiveIndexConfig.name;
        exchange = "IDX_I";
    }

    const formatted = {
        symbol: symbol,
        token: (effectiveIndexConfig && exchange === "IDX_I") ? effectiveIndexConfig.token : securityId,
        dhanToken: effectiveIndexConfig ? effectiveIndexConfig.dhanToken : undefined,
        exchange: exchange,
        last_traded_price: ltp.toFixed(2),
        open_price_day: open.toFixed(2),
        high_price_day: high.toFixed(2),
        low_price_day: low.toFixed(2),
        close_price: close.toFixed(2),
        avg_traded_price: avgPrice.toFixed(2),
        last_traded_quantity: Number(data.ltq || 0),
        last_trade_quantity: Number(data.ltq || 0),
        volume_trade_for_the_day: volume,
        v: volume,
        volume: volume,
        exchange_timestamp: new Date(data.ltt || Date.now()).getTime(),
        exchangeTimestamp: new Date(data.ltt || Date.now()).getTime(),
        readable_timestamp: new Date(data.ltt || Date.now()).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
        sentiment: ltp > close ? "bullish" : "bearish",
        fetchedAt: new Date().toISOString(),
        best_five_buy: [],
        best_five_sell: []
    };

    if (data.depthLevels && Array.isArray(data.depthLevels)) {
        formatted.best_five_buy = data.depthLevels.map(d => ({
            price: Number(d.bidPrice).toFixed(2),
            quantity: Number(d.bidQuantity),
            orders: Number(d.bidOrders)
        }));
        formatted.best_five_sell = data.depthLevels.map(d => ({
            price: Number(d.askPrice).toFixed(2),
            quantity: Number(d.askQuantity),
            orders: Number(d.askOrders)
        }));
    }

    upsertLiveMinuteCandle({
        token: formatted.token,
        symbol: formatted.symbol,
        exchange: formatted.exchange,
        ltp,
        totalVolume: volume,
        exchangeTime: formatted.exchange_timestamp,
        exchangeTimestamp: formatted.exchange_timestamp,
        readableTimestamp: formatted.readable_timestamp,
    });

    return formatted;
}

async function sendDhanSubscription(wsClient, symbolsList) {
    if (!wsClient || symbolsList.length === 0) return;

    const CHUNK_SIZE = 100;
    for (let i = 0; i < symbolsList.length; i += CHUNK_SIZE) {
        const batch = symbolsList.slice(i, i + CHUNK_SIZE);
        try {
            console.log(`[WebSocket] Subscribing to batch of ${batch.length} instruments on Dhan...`);
            await wsClient.subscribeSymbols(Quote, batch);

            const tokensOnly = batch.map(b => b[1]);
            recordSubscribedTokens(tokensOnly, 2);
        } catch (err) {
            console.error(`[WebSocket] Dhan subscription batch failed:`, err.message);
        }
        await new Promise(r => setTimeout(r, 200));
    }
}

async function subscribeNSE(wsClient) {
    if (!wsClient) return;
    console.log(`[WebSocket] Subscribing to NSE & BSE Equity, Market Indices, and NFO/BFO Near-Month Futures...`);
    if (!store.subscribedTokens) store.subscribedTokens = new Set();

    const symbolsToSubscribe = [];

    const nseTokens = store.stocks.filter(s => s.segment === "NSE").map(s => s.token);
    nseTokens.forEach(tok => {
        symbolsToSubscribe.push([1, String(tok)]);
    });

    // Market Indices (Segment 0 = IDX_I on Dhan, using dhanToken Security ID)
    const { INDICES } = require("../constants/stockSymbols");
    INDICES.forEach(idx => {
        const secId = String(idx.dhanToken || idx.token);
        symbolsToSubscribe.push([0, secId]);
    });

    const bseTokens = store.stocks.filter(s => s.segment === "BSE").map(s => s.token);
    bseTokens.forEach(tok => {
        symbolsToSubscribe.push([4, String(tok)]);
    });

    const nearMonthFutures = [];
    const stockNames = (store.stocks || []).map(s => s.name);

    stockNames.forEach(name => {
        const futures = (store.nfoMasterData || []).filter(f =>
            f.name === name && (f.instrumenttype === "FUTSTK" || f.instrumenttype === "FUTIDX")
        );
        if (futures.length > 0) {
            const bestFut = futures.sort((a, b) => new Date(a.expiry) - new Date(b.expiry))[0];
            nearMonthFutures.push(bestFut);
            store.tokenToName[bestFut.token] = bestFut.symbol;
        }
    });

    if (nearMonthFutures.length > 0) {
        nearMonthFutures.forEach(f => {
            const segment = f.exch_seg === "BFO" ? 8 : 2;
            symbolsToSubscribe.push([segment, String(f.token)]);
        });
    }

    await sendDhanSubscription(wsClient, symbolsToSubscribe);
}

function subscribeMCX(wsClient) {
    if (!wsClient) return;
    console.log(`[WebSocket] Subscribing to MCX Gold Futures...`);
    if (!store.subscribedTokens) store.subscribedTokens = new Set();

    const goldContracts = (store.mcxMasterData || []).filter(s =>
        (s.name === 'GOLD' || s.name === 'GOLDM' || s.name === 'GOLDPETAL' || s.name === 'GOLDGUINEA') &&
        s.instrumenttype === 'FUTCOM'
    );
    const nearestGold = {};
    for (const contract of goldContracts) {
        if (!nearestGold[contract.name]) nearestGold[contract.name] = contract;
        else if (new Date(contract.expiry) < new Date(nearestGold[contract.name].expiry)) nearestGold[contract.name] = contract;
    }
    const symbolsToSubscribe = [];
    Object.values(nearestGold).forEach(c => {
        if (!store.tokenToExchange[c.token]) {
            store.tokenToName[c.token] = c.name;
            store.tokenToExchange[c.token] = "MCX";
        }
        symbolsToSubscribe.push([5, String(c.token)]);
    });

    sendDhanSubscription(wsClient, symbolsToSubscribe);
}

async function startWebSocketConnection(loginData, io) {
    if (!loginData || !loginData.data) return;

    if (!isAnyMarketOpen()) {
        console.log(`[WebSocket] All markets are currently CLOSED. Connection deferred.`);
        return;
    }

    if (store.wsConnected && store.wsClient) return;
    if (store.wsConnectPromise) return store.wsConnectPromise;

    global.socketIoInstance = io;

    store.wsConnectPromise = (async () => {
        const clientId = process.env.DHAN_CLIENT_ID;
        const accessToken = process.env.DHAN_ACCESS_TOKEN || loginData.data.jwtToken;
        if (!clientId || !accessToken) {
            throw new Error("Dhan credentials (DHAN_CLIENT_ID/DHAN_ACCESS_TOKEN) are missing in environment variables.");
        }

        const wsClient = new DhanFeed(
            clientId,
            accessToken,
            [],
            Quote,
            async (feed) => {
                console.log("[WebSocket] connected to DhanHQ!");
                store.wsConnected = true;
                store.lastTickTime = Date.now();
                clearDhanWebSocketCooldown();

                store.subscriptions = { nse: false, mcx: false };
                store.subscribedTokens = new Set();
                store.subscribedTokenModes = new Map();

                if (isNSEOpen()) {
                    await subscribeNSE(feed);
                    store.subscriptions.nse = true;
                }
                if (isMCXOpen()) {
                    subscribeMCX(feed);
                    store.subscriptions.mcx = true;
                }
            },
            async (feed, tick) => {
                if (!tick) return;

                store.lastTickTime = Date.now();

                // Dispatch to On-Demand Option Subscription Manager
                try {
                    const optionSubManager = require('./optionSubscriptionManager');
                    optionSubManager.handleIncomingTick(tick);
                } catch (e) { }

                const formatted = formatDhanTick(tick);
                if (!formatted) return;

                if (!store.lastTickLogAt || Date.now() - store.lastTickLogAt >= 2000) {
                    store.lastTickLogAt = Date.now();
                    console.log(`[WebSocket Live Feed] ${formatted.symbol} (${formatted.exchange}) | LTP: ₹${formatted.last_traded_price} | Vol: ${formatted.volume}`);
                }

                const rawToken = tick.securityId ? String(tick.securityId).trim() : null;
                if (!global.__diag14Init) {
                    global.__diag14Init = true;
                    global.__diag14Tokens = new Set(['157', '212', '236', '275', '317', '305', '383', '422', '547', '342', '467', '220', '509', '312']);
                }
                if (rawToken && global.__diag14Tokens.has(rawToken)) {
                    console.log(`[DIAG-TokenArrival] TOKEN ${rawToken} ARRIVED! symbol="${formatted.symbol}" exchange="${formatted.exchange}" ltp=${formatted.last_traded_price}`);
                }

                const exchange = formatted.exchange;
                if ((exchange === "NSE" || exchange === "BSE" || exchange === "NFO" || exchange === "BFO") && !isNSEOpen()) {
                    return;
                }
                if (exchange === "MCX" && !isMCXOpen()) {
                    return;
                }

                alertService.checkAlerts(formatted);

                const key = `${formatted.symbol}:${formatted.exchange}`;
                store.latestMarketData[key] = formatted;
                store.latestMarketData[formatted.symbol] = formatted;
                try {
                    handleIndexTick(formatted);
                } catch (e) { }

                const { findIndexConfig } = require("../constants/stockSymbols");
                const isIndexTick = Boolean(findIndexConfig(formatted.symbol)) || formatted.exchange === "IDX_I";
                if (isIndexTick) {
                    return;
                }

                handleIndicatorBroadcast(formatted).catch((err) => {
                    if (ENABLE_MARKET_DEBUG_LOGS) {
                        console.warn(`[WS Tick] Indicator broadcast failed for ${formatted.symbol}:`, err.message);
                    }
                });
                try {
                    handleMasterWatchlistTickBroadcast(formatted);
                } catch (e) { }

                const shouldBroadcastMarketUpdate = hasSocketClients(io) && shouldEmitMarketBroadcast(key);

                if (shouldBroadcastMarketUpdate) {
                    const s = store.stocks.find(st => st.name === formatted.symbol && st.segment === formatted.exchange) ||
                        store.stocks.find(st => st.name === formatted.symbol);

                    if (s) {
                        const ltp = parseFloat(formatted.last_traded_price || 0);
                        const close = parseFloat(formatted.close_price || 0);
                        const rawChange = ltp - close;
                        const changeStr = close > 0 ? (rawChange > 0 ? "+" : "") + rawChange.toFixed(2) : "0.00";
                        const pChange = close > 0 ? ((rawChange / close) * 100).toFixed(2) : "0.00";

                        const stockUpdate = {
                            ...s,
                            ltp: formatted.last_traded_price || "0.00",
                            change: changeStr,
                            percent_change: pChange,
                            sentiment: formatted.sentiment || "neutral"
                        };

                        io.emit(EVENTS.STOCK_UPDATE, stockUpdate);
                    }
                }

                const cleanToken = formatted.token;
                const minuteCandle = store.liveCandles[cleanToken];
                const candle = getLiveChartCandle({
                    token: cleanToken,
                    symbol: formatted.symbol,
                    exchange: formatted.exchange,
                    interval: LIVE_TICK_CHART_INTERVAL,
                    latestMarketData: formatted,
                    fallbackCandle: minuteCandle,
                });
                if (candle) {
                    const ltpNum = parseFloat(formatted.last_traded_price || candle.close || 0);
                    let candleOpen = Number(candle.open);
                    let candleHigh = Number(candle.high);
                    let candleLow = Number(candle.low);
                    let candleClose = Number(candle.close);
                    if (ltpNum > 0 && formatted.exchange !== "IDX_I") {
                        if (Math.abs(candleOpen - ltpNum) / ltpNum > 0.4) candleOpen = ltpNum;
                        if (Math.abs(candleHigh - ltpNum) / ltpNum > 0.4) candleHigh = ltpNum;
                        if (Math.abs(candleLow - ltpNum) / ltpNum > 0.4) candleLow = ltpNum;
                        if (Math.abs(candleClose - ltpNum) / ltpNum > 0.4) candleClose = ltpNum;
                    }

                    const tickVolume = candle.volume > 0 ? candle.volume : Number(formatted.last_traded_quantity || 0);
                    const tickTimeMs = Date.now();
                    const payloadTickTimeMs = getMonotonicLiveTickTimeMs(formatted.symbol, formatted.exchange, tickTimeMs);
                    const tickTimeIso = new Date(payloadTickTimeMs).toISOString();
                    const compactRaw = buildCompactLiveRawPayload(formatted, {
                        datetime: tickTimeIso,
                        open: candleOpen,
                        high: candleHigh,
                        low: candleLow,
                        close: candleClose,
                        last_traded_price: formatted.last_traded_price || candleClose,
                    });
                    const tickPayload = {
                        token: cleanToken,
                        symbol: formatted.symbol,
                        symbolWithEq: formatted.symbol + "-EQ",
                        exchange: formatted.exchange,
                        receivedAt: new Date().toISOString(),
                        source: "dhan_ws",
                        data: {
                            time: Math.floor(payloadTickTimeMs / 1000),
                            tickTime: tickTimeIso,
                            readableTickTime: toIstReadable(payloadTickTimeMs),
                            open: candleOpen,
                            high: candleHigh,
                            low: candleLow,
                            close: candleClose,
                            interval: candle.interval || LIVE_TICK_CHART_INTERVAL,
                            last_traded_price: formatted.last_traded_price,
                            volume: tickVolume
                        },
                        raw: compactRaw
                    };

                    emitToTickRoom(io, formatted.symbol, EVENTS.LIVE_TICK, tickPayload);
                    emitToTickRoom(io, formatted.symbol, "liveticks", tickPayload);

                    const bestFive = getBestFiveFromTick(formatted);
                    const fullOverview = {
                        ...sanitizeRawTickForPayload(formatted),
                        ...bestFive,
                        open: candleOpen,
                        high: candleHigh,
                        low: candleLow,
                        close: candleClose,
                        interval: candle.interval || LIVE_TICK_CHART_INTERVAL,
                        volume: tickVolume,
                        datetime: tickTimeIso,
                        exchange_feed_time: formatted.readable_timestamp,
                        exchange_trade_time: formatted.readable_timestamp,
                        last_traded_price: formatted.last_traded_price || candleClose,
                    };

                    emitToTickRoom(io, formatted.symbol, EVENTS.STRATEGY_LIVE_TICK, {
                        symbol: formatted.symbol + (formatted.exchange === 'NSE' ? '-EQ' : ''),
                        raw: compactRaw,
                        overview: fullOverview,
                        source: "dhan_ws"
                    });
                }

                if (shouldBroadcastMarketUpdate) {
                    io.emit("marketUpdate", formatted);
                }
            },
            async (feed, code, reason) => {
                console.log(`[WebSocket] Dhan WebSocket Closed (code: ${code}, reason: ${reason || 'none'}). Resetting for reconnect...`);
                store.wsConnected = false;
                store.wsClient = null;
                resetDhanWebSocketState();
            }
        );

        store.wsClient = wsClient;
        await wsClient.connect();
    })();

    try {
        await store.wsConnectPromise;
    } finally {
        store.wsConnectPromise = null;
    }
}

async function manageWebSocket(loginData, io) {
    if (!loginData || !loginData.data) return;

    store.wsMonitorLoginData = loginData;
    store.wsMonitorIo = io;

    if (store.wsMonitorIntervalId) {
        console.log("[MarketMonitor] WebSocket monitor is already running. Reusing existing monitor.");
        return;
    }

    const monitor = async () => {
        hydrateDhanWebSocketCooldown();
        const open = isAnyMarketOpen();
        const hasClient = store.wsClient !== null && store.wsConnected === true;
        const now = Date.now();
        const isRateLimited = store.wsRateLimitedUntil > now;

        if (open && !hasClient && !store.wsConnectPromise && isRateLimited) {
            if (!store.wsLastCooldownLogAt || now - store.wsLastCooldownLogAt > 60000) {
                store.wsLastCooldownLogAt = now;
                const retryAfterSeconds = Math.ceil((store.wsRateLimitedUntil - now) / 1000);
                console.warn(`[MarketMonitor] Dhan websocket cooldown active. Reconnect paused for ~${retryAfterSeconds}s.`);
            }
        } else if (open && !hasClient && !store.wsConnectPromise) {
            console.log("[MarketMonitor] Market is OPEN. Reconnecting WebSocket...");
            try {
                await startWebSocketConnection(store.wsMonitorLoginData, store.wsMonitorIo);
            } catch (error) {
                if (store.wsRateLimitedUntil > Date.now()) {
                    const retryAfterSeconds = Math.ceil((store.wsRateLimitedUntil - Date.now()) / 1000);
                    console.warn(`[MarketMonitor] Reconnect paused by cooldown for ~${retryAfterSeconds}s.`);
                } else {
                    console.error("[MarketMonitor] Reconnect attempt failed:", error?.message || error);
                }
            }
        } else if (!open && hasClient) {
            console.log("[MarketMonitor] All Markets are CLOSED. Disconnecting WebSocket...");
            try {
                if (store.wsClient.close) store.wsClient.close();
                store.wsClient = null;
                store.wsConnected = false;
                store.wsConnectPromise = null;
                store.subscriptions = { nse: false, mcx: false };
                store.subscribedTokens = new Set();
                store.subscribedTokenModes = new Map();
            } catch (e) {
                console.log("[MarketMonitor] Disconnect Error:", e.message);
                store.wsClient = null;
                store.wsConnected = false;
                store.wsConnectPromise = null;
                store.subscriptions = { nse: false, mcx: false };
                store.subscribedTokens = new Set();
                store.subscribedTokenModes = new Map();
            }
        } else if (!open && !hasClient) {
            if (!store.wsLastClosedLogAt || now - store.wsLastClosedLogAt > 600000) {
                store.wsLastClosedLogAt = now;
                console.log("[MarketMonitor] Market is currently CLOSED (Weekend / Off-Hours). WebSocket connection is dormant.");
            }
        } else if (open && hasClient) {
            if (!store.subscriptions) {
                store.subscriptions = { nse: false, mcx: false };
            }

            const lastTick = store.lastTickTime || 0;
            const tickAgeMs = now - lastTick;
            const DEAD_CONNECTION_THRESHOLD_MS = 90000;

            if (lastTick > 0 && tickAgeMs > DEAD_CONNECTION_THRESHOLD_MS) {
                console.warn(`[MarketMonitor] No tick received for ${Math.round(tickAgeMs / 1000)}s. Dhan WebSocket appears DEAD. Forcing reconnect...`);
                try {
                    if (store.wsClient.close) store.wsClient.close();
                } catch (e) { }
                store.wsClient = null;
                store.wsConnected = false;
                store.wsConnectPromise = null;
                store.subscriptions = { nse: false, mcx: false };
                store.subscribedTokens = new Set();
                store.subscribedTokenModes = new Map();
                store.lastTickTime = 0;
                return;
            }

            if (isNSEOpen() && !store.subscriptions.nse) {
                console.log("[MarketMonitor] NSE Market has OPENED. Subscribing to NSE/BSE and Futures...");
                subscribeNSE(store.wsClient);
                store.subscriptions.nse = true;
            }
            if (isMCXOpen() && !store.subscriptions.mcx) {
                console.log("[MarketMonitor] MCX Market has OPENED. Subscribing to MCX...");
                subscribeMCX(store.wsClient);
                store.subscriptions.mcx = true;
            }
        }
    };

    store.wsMonitorIntervalId = setInterval(() => {
        monitor().catch((error) => {
            console.error("[MarketMonitor] Monitor loop failed:", error?.message || error);
        });
    }, 15000);

    try {
        await monitor();
    } catch (error) {
        console.error("[MarketMonitor] Initial websocket connect failed:", error?.message || error);
    }
}

module.exports = { startWebSocketConnection, manageWebSocket, isNSEOpen, isMCXOpen, isAnyMarketOpen, formatDhanTick };

setInterval(() => {
    if (!isAnyMarketOpen() || !global.socketIoInstance) return;

    const now = Date.now();
    const websocketFresh =
        store.wsConnected &&
        store.wsRateLimitedUntil <= now &&
        store.lastTickTime &&
        now - store.lastTickTime <= LIVE_TICK_STALE_MAX_MS;

    const tokens = Object.keys(store.liveCandles);
    for (const cleanToken of tokens) {
        const minuteCandle = store.liveCandles[cleanToken];
        const sym = store.tokenToName[cleanToken] || cleanToken;
        const exchange = store.tokenToExchange[cleanToken] || 'NSE';
        const tickRoomSubscriberCount = getTickRoomSubscriberCount(global.socketIoInstance, sym);

        if (tickRoomSubscriberCount <= 0) continue;

        const formatted = store.latestMarketData[`${sym}:${exchange}`];
        const candle = getLiveChartCandle({
            token: cleanToken,
            symbol: formatted?.symbol || sym,
            exchange: formatted?.exchange || exchange,
            interval: LIVE_TICK_CHART_INTERVAL,
            latestMarketData: formatted,
            fallbackCandle: minuteCandle,
        });
        if (!formatted || !candle) continue;
        if (!isDhanLiveTickAllowed(formatted.exchange_timestamp || candle.tickTime || candle.minute || Date.now(), exchange)) continue;

        const tickOpen = candle.open;
        const tickHigh = candle.high;
        const tickLow = candle.low;
        const tickClose = candle.close;
        const tickVolume = candle.volume > 0 ? candle.volume : (parseInt(formatted.volume_trade_for_the_day || formatted.vol_traded || formatted.v || formatted.vol || formatted.volume || formatted.total_traded_quantity) || 0);
        const emitTickMs = getMonotonicLiveTickTimeMs(formatted.symbol || sym, formatted.exchange || exchange, now);
        const emitTickIso = new Date(emitTickMs).toISOString();
        const emitTickReadable = toIstReadable(emitTickMs);
        const compactRaw = buildCompactLiveRawPayload(formatted, {
            datetime: emitTickIso,
            open: tickOpen,
            high: tickHigh,
            low: tickLow,
            close: tickClose,
            last_traded_price: formatted.last_traded_price || tickClose,
        });

        const { findIndexConfig } = require("../constants/stockSymbols");
        const indexConfig = findIndexConfig(sym) || findIndexConfig(formatted.symbol);
        const isIndex = Boolean(indexConfig) || exchange === 'IDX_I' || formatted.exchange === 'IDX_I';

        const lastPriceVal = parseFloat(formatted.last_traded_price || tickClose || 0);
        const closePriceVal = parseFloat(formatted.close_price || formatted.close || tickClose || lastPriceVal);
        const rawDiff = lastPriceVal - closePriceVal;
        const changeStr = closePriceVal > 0 ? (rawDiff > 0 ? "+" : "") + rawDiff.toFixed(2) : "0.00";
        const pChangeStr = closePriceVal > 0 ? ((rawDiff / closePriceVal) * 100).toFixed(2) + "%" : "0.00%";

        const tokenToUse = isIndex && indexConfig ? indexConfig.token : cleanToken;
        const dhanTokenToUse = isIndex && indexConfig ? indexConfig.dhanToken : undefined;
        const symbolToUse = isIndex && indexConfig ? indexConfig.name : (formatted.symbol || sym);
        const symbolWithEqToUse = isIndex ? symbolToUse : (symbolToUse + "-EQ");
        const exchangeToUse = isIndex ? "IDX_I" : formatted.exchange;

        const liveTicksPayload = {
            token: tokenToUse,
            ...(dhanTokenToUse ? { dhanToken: dhanTokenToUse } : {}),
            symbol: symbolToUse,
            symbolWithEq: symbolWithEqToUse,
            exchange: exchangeToUse,
            receivedAt: emitTickIso,
            data: {
                time: Math.floor(emitTickMs / 1000),
                tickTime: emitTickIso,
                readableTickTime: emitTickReadable,
                open: tickOpen,
                high: tickHigh,
                low: tickLow,
                close: tickClose,
                interval: candle.interval || LIVE_TICK_CHART_INTERVAL,
                last_traded_price: lastPriceVal,
                volume: isIndex ? 0 : tickVolume,
                change: changeStr,
                percent_change: pChangeStr,
                percentChange: pChangeStr
            },
            raw: {
                ...compactRaw,
                change: changeStr,
                percent_change: pChangeStr
            }
        };
        liveTicksPayload.source = websocketFresh ? "dhan_ws" : "dhan_cached";

        emitToTickRoom(global.socketIoInstance, sym, EVENTS.LIVE_TICK, liveTicksPayload);
        emitToTickRoom(global.socketIoInstance, sym, 'liveticks', liveTicksPayload);

        const bestFive = isIndex ? { best_five_buy: [], best_five_sell: [] } : getBestFiveFromTick(formatted);
        const fullOverview = {
            ...sanitizeRawTickForPayload(formatted),
            ...bestFive,
            symbolToken: tokenToUse,
            token: tokenToUse,
            ...(dhanTokenToUse ? { dhanToken: dhanTokenToUse } : {}),
            tradingSymbol: symbolToUse,
            symbol: symbolToUse,
            exchange: exchangeToUse,
            open: tickOpen,
            high: tickHigh,
            low: tickLow,
            close: tickClose,
            interval: candle.interval || LIVE_TICK_CHART_INTERVAL,
            volume: isIndex ? 0 : tickVolume,
            tradeVolume: isIndex ? 0 : tickVolume,
            datetime: emitTickIso,
            exchange_feed_time: formatted.exchange_timestamp || new Date().toISOString(),
            exchange_trade_time: formatted.exchange_timestamp || new Date().toISOString(),
            lower_circuit: isIndex ? 0 : (formatted.lower_circuit || 0),
            upper_circuit: isIndex ? 0 : (formatted.upper_circuit || 0),
            fiftytwo_week_low: formatted.fiftytwo_week_low || 0,
            fiftytwo_week_high: formatted.fiftytwo_week_high || 0,
            total_buy_quantity: isIndex ? 0 : (formatted.total_buy_quantity || 0),
            total_sell_quantity: isIndex ? 0 : (formatted.total_sell_quantity || 0),
            last_trade_quantity: isIndex ? 0 : (formatted.last_trade_quantity || formatted.last_traded_quantity || 0),
            open_interest: isIndex ? 0 : (formatted.open_interest || 0),
            net_change: parseFloat(changeStr || 0),
            change: changeStr,
            percent_change: pChangeStr,
            percentChange: pChangeStr,
            last_traded_price: lastPriceVal,
            day_high: formatted.high_price_day || tickHigh,
            day_low: formatted.low_price_day || tickLow,
            day_open: formatted.open_price_day || tickOpen,
            day_close: formatted.close_price || tickClose
        };

        emitToTickRoom(global.socketIoInstance, sym, EVENTS.STRATEGY_LIVE_TICK, {
            symbol: isIndex ? symbolToUse : (formatted.exchange === 'NSE' ? `${formatted.symbol}-EQ` : formatted.symbol),
            raw: liveTicksPayload.raw,
            overview: fullOverview,
            source: liveTicksPayload.source
        });

        handleIndicatorBroadcast({
            ...formatted,
            token: cleanToken,
            symbol: formatted.symbol || sym,
            exchange,
            close: tickClose,
            last_traded_price: formatted.last_traded_price || tickClose,
            volume: tickVolume,
            exchange_timestamp: emitTickIso,
            tickTime: emitTickIso,
            last_update_time: emitTickIso,
        }).catch((err) => {
            if (ENABLE_MARKET_DEBUG_LOGS) {
                console.warn(`[PER-SECOND] Indicator broadcast failed for ${sym}:`, err.message);
            }
        });

        if (ENABLE_MARKET_DEBUG_LOGS && Math.random() < 0.05) {
            console.log(`[PER-SECOND] Emitted liveticks for ${sym} to ${tickRoomSubscriberCount} subscriber(s) | Vol: ${tickVolume}`);
        }
    }
}, 1000);
