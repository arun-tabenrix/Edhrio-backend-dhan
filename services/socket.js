const { Server } = require("socket.io");
const fs = require('fs');
const path = require('path');
const EVENTS = require('../constants/socketEvents');
const { formatDate, getCandlesWithCache } = require('./dbService');
const { prepareCandlesWithIndicators, withDateTime } = require('../helper');
const smartApi = require('./smartApi');
const store = require('./marketStore');
const { getAggregatedLiveCandle, getLiveChartCandle, upsertLiveMinuteCandle } = require('./liveCandleUtils');
const { isDerivativeContractSymbol } = require('./symbolClassifier');
const { isDhanLiveTickAllowed } = require('./marketCalendar');
const { logSmaRibbonIndicatorResponse } = require('./smaRibbonResponseLogger');
const { raw } = require("body-parser");

let io;
const socketAlerts = new Map();
const liveSymbolPollers = new Map();
const socketToLiveSymbols = new Map();
const LIVE_SYMBOL_POLL_INTERVAL_MS = Number(process.env.ACTIVE_SYMBOL_POLL_INTERVAL_MS || 1500);
const ACTIVE_SYMBOL_REST_MIN_INTERVAL_MS = Number(process.env.ACTIVE_SYMBOL_REST_MIN_INTERVAL_MS || 2500);
const ACTIVE_SYMBOL_REST_RETRY_BASE_MS = Number(process.env.ACTIVE_SYMBOL_REST_RETRY_BASE_MS || 5000);
const ACTIVE_SYMBOL_REST_RETRY_MAX_MS = Number(process.env.ACTIVE_SYMBOL_REST_RETRY_MAX_MS || 30000);
const ACTIVE_SYMBOL_REST_RATE_LIMIT_COOLDOWN_MS = Number(process.env.ACTIVE_SYMBOL_REST_RATE_LIMIT_COOLDOWN_MS || 120000);
const ACTIVE_SYMBOL_REST_RATE_LIMIT_MAX_COOLDOWN_MS = Number(process.env.ACTIVE_SYMBOL_REST_RATE_LIMIT_MAX_COOLDOWN_MS || 600000);
const LIVE_DEPTH_REST_MIN_INTERVAL_MS = Number(process.env.LIVE_DEPTH_REST_MIN_INTERVAL_MS || 30000);
const LIVE_DEPTH_WAIT_TIMEOUT_MS = Number(process.env.LIVE_DEPTH_WAIT_TIMEOUT_MS || 1200);
const ACTIVE_SYMBOL_WS_HEALTHY_MS = Number(process.env.ACTIVE_SYMBOL_WS_HEALTHY_MS || 10000);
const MASTER_WATCHLIST_ROOM = "master_watchlist";
const MASTER_WATCHLIST_BROADCAST_INTERVAL_MS = Number(process.env.MASTER_WATCHLIST_BROADCAST_INTERVAL_MS || 1000);
const LIVE_CMF_THROTTLE_MS = Number(process.env.LIVE_CMF_THROTTLE_MS || 950);
const LIVE_INDICATOR_PUSH_THROTTLE_MS = Number(process.env.LIVE_INDICATOR_PUSH_THROTTLE_MS || 950);
const LIVE_INDICATOR_PERIODIC_POLL_MS = Number(process.env.LIVE_INDICATOR_PERIODIC_POLL_MS || 1000);
const LIVE_INDICATOR_WAIT_FOR_TICK_MS = Number(process.env.LIVE_INDICATOR_WAIT_FOR_TICK_MS || 1200);
const LIVE_INDICATOR_WAIT_POLL_MS = Number(process.env.LIVE_INDICATOR_WAIT_POLL_MS || 100);
const INDICATOR_CANDLE_CACHE_TTL_MS = Number(process.env.INDICATOR_CANDLE_CACHE_TTL_MS || 30000);
const PREDICTION_REPLAY_DONE_RESULTS_ON_CONNECT = process.env.PREDICTION_REPLAY_DONE_RESULTS_ON_CONNECT === "true";
const LIVE_TICK_CHART_INTERVAL = String(process.env.LIVE_TICK_CHART_INTERVAL || "FIVE_MINUTE").toUpperCase();
const LIVE_TICK_HISTORICAL_HYDRATE_TTL_MS = Number(process.env.LIVE_TICK_HISTORICAL_HYDRATE_TTL_MS || 60000);
const LIVE_TICK_HISTORICAL_HYDRATE_WAIT_MS = Number(process.env.LIVE_TICK_HISTORICAL_HYDRATE_WAIT_MS || 750);
let masterWatchlistBroadcastTimer = null;
let masterWatchlistBroadcastInFlight = false;
let masterWatchlistBroadcastPending = false;
let masterWatchlistLastBroadcastAt = 0;
const liveTickHistoricalHydration = new Map();

function normalizeTickSymbol(symbol) {
    return String(symbol || "").trim().toUpperCase().replace(/-EQ$/, "");
}

function getTickRoomName(cleanSymbol) {
    return `tick_${normalizeTickSymbol(cleanSymbol)}`;
}

function getRoomSubscriberCount(roomName) {
    return io?.sockets?.adapter?.rooms?.get(roomName)?.size || 0;
}

function emitToTickRoom(cleanSymbol, eventName, payload) {
    if (!io || !cleanSymbol) return 0;

    const roomName = getTickRoomName(cleanSymbol);
    const subscriberCount = getRoomSubscriberCount(roomName);
    if (subscriberCount > 0) {
        io.to(roomName).emit(eventName, payload);
    }
    return subscriberCount;
}

function getMasterWatchlistSubscriberCount() {
    return io?.sockets?.adapter?.rooms?.get(MASTER_WATCHLIST_ROOM)?.size || 0;
}

async function emitMasterWatchlistSnapshot(reason = "live_tick") {
    if (!io || getMasterWatchlistSubscriberCount() === 0) return;

    const { generateMasterWatchlistData } = require('../controllers/stockController');
    const data = await generateMasterWatchlistData({
        forceRefresh: true,
        skipTrendingSubscription: true,
    });

    io.to(MASTER_WATCHLIST_ROOM).emit(EVENTS.MASTER_WATCHLIST_RESPONSE, {
        success: true,
        data,
        isLive: true,
        reason,
        timestamp: new Date().toISOString(),
    });
}

async function flushMasterWatchlistBroadcast() {
    masterWatchlistBroadcastTimer = null;

    if (!masterWatchlistBroadcastPending || getMasterWatchlistSubscriberCount() === 0) {
        masterWatchlistBroadcastPending = false;
        return;
    }

    masterWatchlistBroadcastPending = false;
    masterWatchlistBroadcastInFlight = true;
    try {
        await emitMasterWatchlistSnapshot();
        masterWatchlistLastBroadcastAt = Date.now();
    } catch (err) {
        console.error("[MasterWatchlist] Live broadcast error:", err.message);
    } finally {
        masterWatchlistBroadcastInFlight = false;
        if (masterWatchlistBroadcastPending) {
            scheduleMasterWatchlistBroadcast();
        }
    }
}

function scheduleMasterWatchlistBroadcast() {
    if (!io || getMasterWatchlistSubscriberCount() === 0) return;

    masterWatchlistBroadcastPending = true;
    if (masterWatchlistBroadcastTimer || masterWatchlistBroadcastInFlight) return;

    const elapsed = Date.now() - masterWatchlistLastBroadcastAt;
    const delay = Math.max(0, MASTER_WATCHLIST_BROADCAST_INTERVAL_MS - elapsed);
    masterWatchlistBroadcastTimer = setTimeout(flushMasterWatchlistBroadcast, delay);
}

function handleMasterWatchlistTickBroadcast() {
    scheduleMasterWatchlistBroadcast();
}

// ============================================================
// SERVER-SIDE CANDLE CACHE
// Purpose: When frontend switches to a new stock and fires
// 5-6 indicator requests simultaneously, the first request
// fetches candles from DB (slow), and ALL subsequent requests
// reuse the in-memory result (instant). TTL: 30 seconds.
// ============================================================
const _candleCache = new Map();
function _getCachedCandles(key) {
    const entry = _candleCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        _candleCache.delete(key);
        return null;
    }
    return entry.promise;
}
function _setCachedCandles(key, promise) {
    _candleCache.set(key, { promise, expiresAt: Date.now() + 30000 });
    return promise;
}
// ============================================================

function normalizeSocketRequestPayload(payload = {}) {
    return { ...(payload || {}), ...((payload && payload.body) || {}) };
}

function stableStringify(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;

    return `{${Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
        .join(",")}}`;
}

function getSocketRequestSignature(payload = {}, options = {}) {
    const normalized = normalizeSocketRequestPayload(payload);
    const signature = {
        symbol: String(normalized.symbol || "").toUpperCase(),
        exchange: String(normalized.exchange || "").toUpperCase(),
        interval: String(normalized.interval || "").toUpperCase(),
        fromDate: normalized.fromDate || normalized.fromdate || null,
        toDate: normalized.toDate || normalized.todate || null,
        requestId: normalized.requestId || normalized.id || null,
    };

    if (options.includeBatch) {
        signature.batchRequestId = normalized.batchRequestId || null;
        const batchRequests = Array.isArray(normalized.requests)
            ? normalized.requests
            : Array.isArray(normalized.indicators)
                ? normalized.indicators
                : [];
        signature.requests = batchRequests
            .map((request) => {
                const requestClone = normalizeBatchIndicatorRequest(request) || { ...(request || {}) };
                delete requestClone.requestId;
                delete requestClone.id;
                return requestClone;
            })
            .filter((request) => request && (request.type || request.indicator));
    }

    return stableStringify(signature);
}

function beginLatestSocketRequest(socket, channel, signature) {
    socket.data.latestRequestSeqByChannel = socket.data.latestRequestSeqByChannel || {};
    socket.data.latestRequestByChannel = socket.data.latestRequestByChannel || new Map();
    socket.data.inFlightRequestByChannel = socket.data.inFlightRequestByChannel || new Map();

    const inFlightKey = `${channel}:${signature}`;
    const existing = socket.data.inFlightRequestByChannel.get(inFlightKey);
    if (existing) {
        existing.duplicateCount = (existing.duplicateCount || 0) + 1;
        socket.data.latestRequestByChannel.set(channel, existing.token);
        return { token: existing.token, duplicate: true };
    }

    const seq = (socket.data.latestRequestSeqByChannel[channel] || 0) + 1;
    socket.data.latestRequestSeqByChannel[channel] = seq;
    const token = { channel, seq, signature, inFlightKey };
    socket.data.latestRequestByChannel.set(channel, token);
    return { token, duplicate: false };
}

function trackSocketRequest(socket, token, promise) {
    socket.data.inFlightRequestByChannel = socket.data.inFlightRequestByChannel || new Map();
    socket.data.inFlightRequestByChannel.set(token.inFlightKey, {
        token,
        promise,
        duplicateCount: 0,
    });

    promise.finally(() => {
        const current = socket.data.inFlightRequestByChannel?.get(token.inFlightKey);
        if (current?.token === token) {
            socket.data.inFlightRequestByChannel.delete(token.inFlightKey);
        }
    }).catch(() => { });
}

function isLatestSocketRequest(socket, token) {
    return Boolean(socket?.connected && socket.data.latestRequestByChannel?.get(token.channel) === token);
}

function logSuppressedSocketResponse(eventName, token, payload = {}) {
    const symbol = payload.symbol || payload?.body?.symbol || "UNKNOWN";
    console.log(
        `[Socket] Suppressed stale ${eventName} for ${symbol}. ` +
        `channel=${token.channel}, seq=${token.seq}.`
    );
}

function normalizeIndicatorInterval(interval) {
    const intervalMap = {
        "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "one_minute": "ONE_MINUTE",
        "3": "THREE_MINUTE", "3m": "THREE_MINUTE", "three_minute": "THREE_MINUTE",
        "5": "FIVE_MINUTE", "5m": "FIVE_MINUTE", "five_minute": "FIVE_MINUTE",
        "10": "TEN_MINUTE", "10m": "TEN_MINUTE", "ten_minute": "TEN_MINUTE",
        "15": "FIFTEEN_MINUTE", "15m": "FIFTEEN_MINUTE", "fifteen_minute": "FIFTEEN_MINUTE",
        "30": "THIRTY_MINUTE", "30m": "THIRTY_MINUTE", "thirty_minute": "THIRTY_MINUTE",
        "60": "ONE_HOUR", "1h": "ONE_HOUR", "one_hour": "ONE_HOUR",
        "day": "ONE_DAY", "1d": "ONE_DAY", "d": "ONE_DAY", "one_day": "ONE_DAY"
    };
    return intervalMap[String(interval || "").toLowerCase()] || interval || "ONE_MINUTE";
}

function extractIndicatorType(value) {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value === "string") return value;
    if (typeof value !== "object") return null;

    return getIndicatorTypeFromPayload(value);
}

function getIndicatorTypeFromPayload(payload = {}) {
    if (!payload || typeof payload !== "object") return null;

    const candidates = [
        payload.type,
        payload.indicator,
        payload.indicatorType,
        payload.indicator_type,
        payload.indicatorName,
        payload.indicator_name,
        payload.indicatorSlug,
        payload.indicator_slug,
        payload.slug,
        payload.name,
        payload.label,
    ];

    for (const candidate of candidates) {
        const type = extractIndicatorType(candidate);
        if (type) return type;
    }

    const nestedPayloads = [
        payload.config,
        payload.indicatorConfig,
        payload.indicator_config,
        payload.params,
        payload.settings,
        payload.options,
        payload.meta,
    ];

    for (const nestedPayload of nestedPayloads) {
        const type = extractIndicatorType(nestedPayload);
        if (type) return type;
    }

    return null;
}

function hydrateLiveTickHistoricalCandles({ symbol, token, exchange = "NSE", interval = LIVE_TICK_CHART_INTERVAL } = {}) {
    const cleanSymbol = normalizeTickSymbol(symbol);
    const cleanToken = String(token || "").replace(/\"/g, "").trim();
    if (!cleanSymbol || !cleanToken) return;

    const finalExchange = String(exchange || "NSE").toUpperCase();
    const finalInterval = normalizeIndicatorInterval(interval || LIVE_TICK_CHART_INTERVAL);
    const cacheKey = `${cleanSymbol}|${cleanToken}|${finalExchange}|${finalInterval}`;
    const existing = liveTickHistoricalHydration.get(cacheKey);
    const nowMs = Date.now();
    if (existing && existing.expiresAt > nowMs) return existing.promise || Promise.resolve();

    const promise = Promise.resolve().then(async () => {
        const now = new Date();
        const fromDate = formatDate(now, finalExchange === "MCX" ? "09:00" : "09:15");
        // BEFORE
        // const toDate = formatDate(now, finalExchange === "MCX" ? "23:55" : "15:30");
        // AFTER
        const toDate = formatDate(now, finalExchange === "MCX" ? "23:55" : "15:15");
        await getCandlesWithCache(cleanSymbol, cleanToken, finalExchange, finalInterval, fromDate, toDate, null, false);
        liveTickHistoricalHydration.set(cacheKey, {
            expiresAt: Date.now() + LIVE_TICK_HISTORICAL_HYDRATE_TTL_MS,
            inFlight: false,
        });
    }).catch((err) => {
        liveTickHistoricalHydration.set(cacheKey, {
            expiresAt: Date.now() + Math.min(15000, LIVE_TICK_HISTORICAL_HYDRATE_TTL_MS),
            inFlight: false,
            error: err.message,
        });
        if (process.env.ENABLE_MARKET_DEBUG_LOGS === "true") {
            console.warn(`[LiveTickHydrate] Could not hydrate ${cleanSymbol} ${finalInterval}:`, err.message);
        }
    });

    liveTickHistoricalHydration.set(cacheKey, {
        expiresAt: nowMs + LIVE_TICK_HISTORICAL_HYDRATE_TTL_MS,
        inFlight: true,
        promise,
    });
    return promise;
}

function normalizeIndicatorPayload(payload = {}) {
    const normalized = { ...(payload || {}), ...((payload && payload.body) || {}) };
    const type = getIndicatorTypeFromPayload(normalized);

    return type ? { ...normalized, type } : normalized;
}

function normalizeBatchIndicatorRequest(request = {}) {
    const normalized = typeof request === "string"
        ? { type: request }
        : normalizeIndicatorPayload(request || {});
    const type = getIndicatorTypeFromPayload(normalized);

    if (!type) return null;

    return {
        ...normalized,
        type,
    };
}

function getBatchIndicatorRequests(payload = {}) {
    const normalized = normalizeIndicatorPayload(payload);
    const batchRequests = Array.isArray(normalized.requests)
        ? normalized.requests
        : Array.isArray(normalized.indicators)
            ? normalized.indicators
            : [];

    return batchRequests
        .map((request) => normalizeBatchIndicatorRequest(request))
        .filter((request) => request?.type);
}

function buildBatchIndicatorResultMaps(results = []) {
    const resultIndexByType = {};
    const resultAliases = {};

    results.forEach((result, index) => {
        if (!result) return;

        const keys = [
            result.type,
            result.indicator,
            result.indicatorName,
        ].filter(Boolean);

        if (isSmaRibbonDistanceType(result.type) || isSmaRibbonDistanceType(result.indicator)) {
            keys.push(
                "SMA_RIBBON_DISTANCE",
                "sma_ribbon_distance",
                "SmaRibbonPriceDistanceOscillator",
                "SmaRibbonPriceDistanceOscillator.js",
                "smaRibbonPriceDistanceOscillator",
                "sma_ribbon_price_distance_oscillator",
            );
        }

        for (const key of keys) {
            const lowerKey = String(key).toLowerCase();
            resultIndexByType[key] = index;
            resultIndexByType[lowerKey] = index;
            resultAliases[key] = result.type || result.indicator || key;
            resultAliases[lowerKey] = result.type || result.indicator || key;
        }
    });

    return { resultIndexByType, resultAliases };
}

function formatIstDatePart(date) {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(date);
}

function getIndicatorDatePart(value) {
    if (!value) return null;

    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? formatIstDatePart(value) : null;
    }

    if (typeof value === "number" && Number.isFinite(value)) {
        const ms = value < 100000000000 ? value * 1000 : value;
        return formatIstDatePart(new Date(ms));
    }

    const text = String(value).trim();
    if (!text) return null;

    if (/^\d{10,13}$/.test(text)) {
        const numericValue = Number(text);
        const ms = text.length === 10 ? numericValue * 1000 : numericValue;
        return Number.isFinite(ms) ? formatIstDatePart(new Date(ms)) : null;
    }

    const marketDateMatch = text.match(/^(\d{4}-\d{2}-\d{2})/);
    if (marketDateMatch) return marketDateMatch[1];

    const parsedMs = new Date(text).getTime();
    return Number.isFinite(parsedMs) ? formatIstDatePart(new Date(parsedMs)) : null;
}

function normalizeEpochMilliseconds(value) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return null;

    let ms = numericValue;
    if (Math.abs(ms) < 100000000000) {
        ms *= 1000;
    }

    while (Math.abs(ms) > 9999999999999) {
        ms /= 1000;
    }

    return Number.isFinite(ms) ? ms : null;
}

function normalizeIndicatorSessionBoundary(value, fallbackTime, finalInterval) {
    if (!value) return null;

    const datePart = getIndicatorDatePart(value);
    if (!datePart) return String(value).trim();

    if (finalInterval === "ONE_DAY" || !fallbackTime) {
        return datePart;
    }

    return `${datePart} ${fallbackTime}`;
}

function parseIndicatorTimeMs(value) {
    if (!value) return null;

    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : null;
    }

    if (typeof value === "number" && Number.isFinite(value)) {
        return normalizeEpochMilliseconds(value);
    }

    const text = String(value).trim();
    if (!text) return null;

    if (/^\d+$/.test(text)) {
        return normalizeEpochMilliseconds(text);
    }

    const parsedMs = new Date(text).getTime();
    return Number.isFinite(parsedMs) ? parsedMs : null;
}

function buildIndicatorConfigSignature(payload = {}) {
    const clone = { ...payload };
    delete clone.requestId;
    delete clone.batchRequestId;
    delete clone.id;
    delete clone.symbol;
    delete clone.interval;
    delete clone.fromDate;
    delete clone.toDate;
    delete clone.fromdate;
    delete clone.todate;
    delete clone.exchange;
    delete clone.type;
    delete clone.body;
    delete clone.candles;
    delete clone.data;
    delete clone.rows;
    return JSON.stringify(clone);
}

function getNestedLengthConfig(request = {}) {
    return request?.length && typeof request.length === "object" ? request.length : {};
}

function getFirstConfigValue(request = {}, fields = [], fallback) {
    const lengthConfig = getNestedLengthConfig(request);
    for (const field of fields) {
        if (request[field] !== undefined && request[field] !== null && request[field] !== "") return request[field];
        if (lengthConfig[field] !== undefined && lengthConfig[field] !== null && lengthConfig[field] !== "") return lengthConfig[field];
    }
    return fallback;
}

function getPositiveIntegerConfig(request = {}, fields = [], fallback) {
    const numeric = Math.floor(Number(getFirstConfigValue(request, fields, fallback)));
    return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function getBooleanConfig(request = {}, fields = [], fallback = false) {
    const value = getFirstConfigValue(request, fields, fallback);
    return value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}

function getIntervalMinutesForWarmup(finalInterval) {
    const normalized = String(finalInterval || "").toUpperCase();
    const lookup = {
        ONE_MINUTE: 1,
        THREE_MINUTE: 3,
        FIVE_MINUTE: 5,
        TEN_MINUTE: 10,
        FIFTEEN_MINUTE: 15,
        THIRTY_MINUTE: 30,
    };
    return lookup[normalized] || null;
}

function getSmaRibbonDistanceWarmupDays(finalInterval, requests = []) {
    if (finalInterval === "ONE_DAY") return 420;
    if (finalInterval === "ONE_HOUR") return 120;

    const intervalMinutes = getIntervalMinutesForWarmup(finalInterval);
    if (!intervalMinutes) return 60;

    const barsPerDay = Math.max(1, Math.floor(375 / intervalMinutes));
    const relevantRequests = requests.length ? requests : [{}];
    let requiredBars = 0;

    for (const request of relevantRequests) {
        const smaLengths = [
            getPositiveIntegerConfig(request, ["sma1Length", "sma1_length", "sma1"], 20),
            getPositiveIntegerConfig(request, ["sma2Length", "sma2_length", "sma2"], 50),
            getPositiveIntegerConfig(request, ["sma3Length", "sma3_length", "sma3"], 100),
            getPositiveIntegerConfig(request, ["sma4Length", "sma4_length", "sma4"], 200),
        ];
        const maxSmaLength = Math.max(...smaLengths);
        const minimumTightBars = getPositiveIntegerConfig(
            request,
            ["minimumTightBars", "minimum_tight_bars", "minTightBars", "min_tight_bars"],
            20
        );
        const useAdaptiveThreshold = getBooleanConfig(
            request,
            ["useAdaptiveThreshold", "use_adaptive_threshold"],
            false
        );
        const adaptiveLookback = useAdaptiveThreshold
            ? getPositiveIntegerConfig(request, ["adaptiveLookback", "adaptive_lookback"], 500)
            : 0;

        requiredBars = Math.max(requiredBars, maxSmaLength + minimumTightBars + adaptiveLookback + 50);
    }

    return Math.max(3, Math.min(30, Math.ceil(requiredBars / barsPerDay) + 2));
}

function getIndicatorWarmupDays(finalInterval, type, configPayload = {}, indicatorRequests = []) {
    const requests = Array.isArray(indicatorRequests) && indicatorRequests.length
        ? indicatorRequests
        : [configPayload];
    const hasSmaRibbonDistance = requests.some((request) => {
        const normalizedRequest = normalizeBatchIndicatorRequest(request);
        const requestType = normalizedRequest?.type || type;
        return isSmaRibbonDistanceType(requestType);
    });

    if (hasSmaRibbonDistance || isSmaRibbonDistanceType(type)) {
        return getSmaRibbonDistanceWarmupDays(finalInterval, requests);
    }

    if (String(finalInterval || "").includes("MINUTE")) return 3;
    if (finalInterval === "ONE_DAY") return 100;
    return 15;
}

function resolveIndicatorTokenAndExtraInfo(uSym, fallbackExchange) {
    const cleanSym = uSym.endsWith('-EQ') ? uSym.slice(0, -3) : uSym;
    const topStocksMap = {
        "TCS": "11536", "RELIANCE": "2885", "HDFCBANK": "1333", "ICICIBANK": "4963", "INFY": "1594",
        "SBIN": "3045", "BHARTIARTL": "10604", "HINDUNILVR": "1330", "ITC": "1660", "AXISBANK": "5900",
        "KOTAKBANK": "1922", "LT": "11483", "BAJFINANCE": "317", "MARUTI": "10999", "SUNPHARMA": "3351",
        "TITAN": "3506", "ADANIENT": "25", "ADANIPORTS": "15083", "TATAMOTORS": "3456", "TATASTEEL": "3499",
    };
    let finalToken = topStocksMap[uSym] || topStocksMap[cleanSym] || store.symbolToTokenMaster[uSym] || store.symbolToTokenMaster[cleanSym] || store.symbolToTokenMaster[`${cleanSym}:NSE`];
    let extraInfo = null;

    if (uSym === "GOLD") finalToken = "234454";
    if (uSym === "SILVER") finalToken = "234455";

    if (!finalToken) {
        const noSpaceSym = uSym.replace(/\s+/g, '');
        const shortYearSym = noSpaceSym.replace(/20([2-3][0-9])/, '$1');
        const nfoMatch = (store.nfoMasterData || []).find((s) => {
            const tokenSymbol = s.symbol.toUpperCase();
            const tradingSymbol = s.tradingSymbol?.toUpperCase();
            return tokenSymbol === uSym || tokenSymbol === noSpaceSym || tokenSymbol === shortYearSym ||
                tradingSymbol === uSym || tradingSymbol === noSpaceSym || tradingSymbol === shortYearSym;
        });
        if (nfoMatch) {
            finalToken = nfoMatch.token;
            if (nfoMatch.symbol.endsWith("CE") || nfoMatch.symbol.endsWith("PE")) {
                extraInfo = {
                    underlying: nfoMatch.name,
                    strike: parseFloat(nfoMatch.strike) / 100,
                    expiry: nfoMatch.expiry,
                    optionType: nfoMatch.symbol.endsWith("CE") ? "CE" : "PE"
                };
            }
        }
    }

    if (!finalToken) {
        throw new Error(`Token not found for ${uSym}`);
    }

    const explicitExchange = String(fallbackExchange || "").toUpperCase();
    const trueExchange = ["NSE", "NFO", "BSE", "BFO", "MCX"].includes(explicitExchange)
        ? explicitExchange
        : (store.tokenToExchange[finalToken] || fallbackExchange);
    return { finalToken, trueExchange, extraInfo };
}

function resolveIndicatorContext(payload = {}, options = {}) {
    const mergedPayload = normalizeIndicatorPayload(payload);
    const symbol = mergedPayload.symbol;
    const type = mergedPayload.type || mergedPayload.indicator || "RSI";
    const requestId = mergedPayload.requestId || null;

    if (!symbol) {
        throw new Error("Symbol missing");
    }

    const interval = mergedPayload.interval || "1m";
    const finalInterval = normalizeIndicatorInterval(interval);
    const uSym = String(symbol).toUpperCase();
    const isCommodity = uSym === "GOLD" || uSym === "SILVER";

    let finalExchange = (mergedPayload.exchange || (isCommodity ? "MCX" : "NSE")).toUpperCase();
    if (finalExchange === "NSE" && isDerivativeContractSymbol(uSym)) {
        finalExchange = "NFO";
    }

    const sessionOpenTime = isCommodity ? "09:00" : "09:15";
    // BEFORE
    // const sessionCloseTime = isCommodity ? "23:55" : "15:30";
    // AFTER
    const sessionCloseTime = isCommodity ? "23:55" : "15:15";

    let requestedFromDate = normalizeIndicatorSessionBoundary(
        mergedPayload.fromDate || mergedPayload.fromdate || null,
        sessionOpenTime,
        finalInterval
    );
    let requestedToDate = normalizeIndicatorSessionBoundary(
        mergedPayload.toDate || mergedPayload.todate || null,
        sessionCloseTime,
        finalInterval
    );

    if (!requestedToDate) {
        requestedToDate = formatDate(new Date(), sessionCloseTime, finalInterval);
    }

    const requestedFromMs = parseIndicatorTimeMs(requestedFromDate);
    const baseDateForWarmup = Number.isFinite(requestedFromMs) ? new Date(requestedFromMs) : new Date();
    const warmupDate = new Date(baseDateForWarmup);
    const warmupDays = getIndicatorWarmupDays(finalInterval, type, mergedPayload, options.indicatorRequests);
    warmupDate.setDate(warmupDate.getDate() - warmupDays);
    const dynamicFrom = formatDate(warmupDate, sessionOpenTime, finalInterval);

    const { finalToken, trueExchange, extraInfo } = resolveIndicatorTokenAndExtraInfo(uSym, finalExchange);

    return {
        requestId,
        symbol: uSym,
        type,
        finalInterval,
        exchange: trueExchange,
        token: finalToken,
        extraInfo: mergedPayload.extraInfo || extraInfo || null,
        requestedFromDate,
        requestedToDate,
        dynamicFrom,
        warmupDays,
        configPayload: mergedPayload,
    };
}

async function getIndicatorCandlesForContext(context) {
    const { fetchManualHistoricalData } = require('./historicalService');
    const skipInlineRepair = isSmaRibbonDistanceType(context.type);
    const candleCacheKey = `${context.symbol}_${context.finalInterval}_${context.dynamicFrom}_${context.requestedToDate}_${context.exchange}_${skipInlineRepair ? "skipInlineRepair" : "normal"}`;

    let resultPromise = _getCachedCandles(candleCacheKey);
    if (!resultPromise) {
        resultPromise = fetchManualHistoricalData({
            symbol: context.symbol,
            interval: context.finalInterval,
            fromDate: context.dynamicFrom,
            toDate: context.requestedToDate,
            exchange: context.exchange,
            forceApi: false,
            skipInlineRepair,
        });
        _setCachedCandles(candleCacheKey, resultPromise);
        console.log(`[CandleCache] MISS — fetching from DB/API for ${candleCacheKey}`);
    } else {
        console.log(`[CandleCache] HIT — reusing cached candles for ${candleCacheKey}`);
    }

    const result = await resultPromise;
    if (result?.success === false || result?.error) {
        throw new Error(result.error || result.message || `Unable to fetch candles for ${context.symbol}`);
    }

    const candles = result?.data || [];
    if (!Array.isArray(candles)) {
        throw new Error(`Invalid candle response for ${context.symbol}`);
    }

    return {
        candles,
        candleCacheKey,
    };
}

async function computeIndicatorResponseFromCandles(context, candles, requestPayload = {}) {
    const start = Date.now();
    const normalizedPayload = normalizeIndicatorPayload(requestPayload);
    const type = normalizedPayload.type || normalizedPayload.indicator || context.type || "RSI";
    const requestId = normalizedPayload.requestId || context.requestId || null;
    const nestedConfig = normalizedPayload.config && typeof normalizedPayload.config === "object"
        ? normalizedPayload.config
        : {};
    const responseId =
        normalizedPayload.id ||
        normalizedPayload.instance_id ||
        normalizedPayload.instanceId ||
        normalizedPayload.indicatorId ||
        normalizedPayload.indicator_id ||
        null;
    const configPayload = { ...nestedConfig, ...context.configPayload, ...normalizedPayload, type };
    delete configPayload.candles;
    delete configPayload.data;
    delete configPayload.rows;
    const resultCacheKey = `${context.symbol}_${context.finalInterval}_${context.dynamicFrom}_${context.requestedToDate}_${context.exchange}_${type}_${buildIndicatorConfigSignature(configPayload)}`;

    if (!Array.isArray(candles) || candles.length === 0) {
        throw new Error(`No candles found for ${context.symbol} (${context.finalInterval})`);
    }

    let finalResults = [];
    const cachedResult = _getCachedCandles(resultCacheKey + '_result');
    if (cachedResult) {
        finalResults = await cachedResult;
        if (!Array.isArray(finalResults)) finalResults = [];
        console.log(`[IndicatorCache] HIT — reusing computed ${type} result`);
    } else {
        const resultPromise = prepareCandlesWithIndicators(type, candles, { json: (d) => d, send: (d) => d }, configPayload)
            .then((r) => {
                if (!r) return [];
                if (r.error) {
                    throw new Error(r.error);
                }
                if (!Array.isArray(r)) {
                    throw new Error(`Invalid ${type} indicator result`);
                }
                return withDateTime(r) || [];
            });
        _setCachedCandles(resultCacheKey + '_result', resultPromise);
        try {
            finalResults = await resultPromise;
        } catch (err) {
            _candleCache.delete(resultCacheKey + '_result');
            throw err;
        }
        if (!Array.isArray(finalResults)) finalResults = [];
    }

    if (finalResults.length === 0) {
        throw new Error(`${type} indicator returned no rows for ${context.symbol}. Candles available: ${candles.length}`);
    }

    let filteredResults = finalResults;
    if (context.requestedFromDate && finalResults.length > 0) {
        const startTs = parseIndicatorTimeMs(context.requestedFromDate);
        if (Number.isFinite(startTs)) {
            filteredResults = finalResults.filter((row) => {
                const dtMs = parseIndicatorTimeMs(row.time ?? row.timestamp ?? row.datetime);
                return Number.isFinite(dtMs) && dtMs >= startTs;
            });
        }
    }
    if ((!filteredResults || filteredResults.length === 0) && finalResults.length > 0) {
        filteredResults = finalResults.slice(-300);
    }

    const optimizedResults = filteredResults.map((row) => {
        const obj = buildIndicatorResponseRow(type, row, configPayload);
        delete obj.symbol;
        delete obj.token;
        delete obj.exchange;
        delete obj.interval;
        delete obj.createdAt;
        delete obj.updatedAt;
        return obj;
    });

    if (optimizedResults.length === 0) {
        throw new Error(`${type} indicator has no rows in requested range ${context.requestedFromDate || "start"} to ${context.requestedToDate || "end"}. Raw indicator rows: ${finalResults.length}`);
    }

    console.log(`[Socket] ${type} calc with warmup: ${Date.now() - start}ms | Candles: ${candles.length} | Returned: ${optimizedResults.length} | RequestId: ${requestId || "n/a"}`);

    const response = {
        success: true,
        message: `fetched by ${type}`,
        data: optimizedResults,
        requestId,
        type,
        symbol: context.symbol,
        interval: context.finalInterval,
        exchange: context.exchange,
        id: responseId,
        instance_id: normalizedPayload.instance_id || normalizedPayload.instanceId || responseId,
        indicatorId: normalizedPayload.indicatorId || normalizedPayload.indicator_id || responseId,
        indicatorName: normalizedPayload.indicatorName || normalizedPayload.indicator_name || normalizedPayload.label || null,
        slug: normalizedPayload.slug || normalizedPayload.indicatorSlug || normalizedPayload.indicator_slug || null,
        event: EVENTS.INDICATOR_DETAILS_RESPONSE,
        requestEvent: EVENTS.GET_INDICATOR_DETAILS,
    };

    if (isSmaRibbonDistanceType(type)) {
        Object.assign(response, {
            indicator: "SMA_RIBBON_DISTANCE",
            indicatorName: "SMA Ribbon Price Distance Oscillator",
            slug: response.slug || "sma_ribbon_distance",
            primaryValueKey: "compressionScore",
            valueKeys: [
                "compressionScore",
                "smaRibbonDistance",
                "sma_ribbon_distance",
                "SmaRibbonPriceDistanceOscillator",
                "smaRibbonPriceDistanceOscillator",
                "sma_ribbon_price_distance_oscillator",
                "value"
            ],
            smaKeys: ["sma1", "sma2", "sma3", "sma4", "highestSMA", "lowestSMA", "ribbonCenter"],
            distanceKeys: [
                "distance12",
                "distance13",
                "distance14",
                "distance23",
                "distance24",
                "distance34",
                "averagePairDistance",
                "maximumRibbonDistance",
                "effectiveDistanceThreshold",
                "distanceRatio",
                "priceDistanceFromRibbonCenter"
            ],
            signalKeys: [
                "priceInsideRibbon",
                "rawTightRibbon",
                "tightBarCount",
                "confirmedTightRibbon",
                "newTightRibbon",
                "ribbonExpanding",
                "expansionFromTightRibbon",
                "compressionReleased",
                "bullishRelease",
                "bearishRelease"
            ],
        });

        return buildSmaRibbonDistanceDetailsResponse(response);
    }

    return response;
}

async function calculateIndicatorDetailsResponse(payload = {}) {
    const normalizedPayload = normalizeIndicatorPayload(payload);
    const context = resolveIndicatorContext(normalizedPayload);
    const { candles } = await getIndicatorCandlesForContext(context);
    return computeIndicatorResponseFromCandles(context, candles, normalizedPayload);
}

function buildIndicatorErrorPayload(payload = {}, err) {
    const normalizedPayload = normalizeIndicatorPayload(payload);
    const responseId =
        normalizedPayload.id ||
        normalizedPayload.instance_id ||
        normalizedPayload.instanceId ||
        normalizedPayload.indicatorId ||
        normalizedPayload.indicator_id ||
        null;
    return {
        success: false,
        message: err.message,
        error: err.message,
        data: [],
        requestId: normalizedPayload.requestId || null,
        type: normalizedPayload.type || normalizedPayload.indicator || null,
        symbol: normalizedPayload.symbol || null,
        interval: normalizedPayload.interval || null,
        exchange: normalizedPayload.exchange || null,
        id: responseId,
        instance_id: normalizedPayload.instance_id || normalizedPayload.instanceId || responseId,
        indicatorId: normalizedPayload.indicatorId || normalizedPayload.indicator_id || responseId,
        indicatorName: normalizedPayload.indicatorName || normalizedPayload.indicator_name || normalizedPayload.label || null,
        slug: normalizedPayload.slug || normalizedPayload.indicatorSlug || normalizedPayload.indicator_slug || null,
        event: EVENTS.INDICATOR_DETAILS_RESPONSE,
        requestEvent: EVENTS.GET_INDICATOR_DETAILS,
    };
}

const SMA_RIBBON_DEBUG_KEYS = [
    "compressionScore",
    "smaRibbonDistance",
    "SmaRibbonPriceDistanceOscillator",
    "sma1",
    "sma2",
    "sma3",
    "sma4",
    "highestSMA",
    "lowestSMA",
    "ribbonCenter",
    "averagePairDistance",
    "maximumRibbonDistance",
    "bullishRelease",
    "bearishRelease",
    "value",
];

function debugSmaRibbonFrontendResponse(response = {}, meta = {}) {
    const type = response?.type || response?.indicator || meta.type;
    if (!isSmaRibbonDistanceType(type)) return;

    const rows = Array.isArray(response.data) ? response.data : [];
    const firstRow = rows[0] || {};
    const lastRow = rows[rows.length - 1] || {};
    const lastRowKeys = Object.keys(lastRow);
    const missingFromLastRow = SMA_RIBBON_DEBUG_KEYS.filter((key) => !(key in lastRow));

    console.log("[SMA Ribbon Debug] indicatorDetailsResponse emitted to frontend", {
        success: response.success,
        symbol: response.symbol || meta.symbol || null,
        interval: response.interval || meta.interval || null,
        type,
        requestId: response.requestId || meta.requestId || null,
        rowCount: rows.length,
        topLevelKeys: Object.keys(response),
        firstRowKeyCount: Object.keys(firstRow).length,
        lastRowKeyCount: lastRowKeys.length,
        missingFromLastRow,
    });

    if (rows.length > 0) {
        console.log("[SMA Ribbon Debug] indicatorDetailsResponse last row keys", lastRowKeys);
        console.dir({
            label: "[SMA Ribbon Debug] indicatorDetailsResponse row sample sent to frontend",
            requestId: response.requestId || meta.requestId || null,
            symbol: response.symbol || meta.symbol || null,
            interval: response.interval || meta.interval || null,
            type,
            firstRow,
            lastRow,
        }, { depth: null, colors: false, maxArrayLength: null });
    }
}

function isIchimokuType(type) {
    return String(type || "").toUpperCase().includes("ICHIMOKU");
}

function isFiniteIndicatorValue(value) {
    if (value === null || value === undefined || value === "") return false;
    const numeric = Number(value);
    return Number.isFinite(numeric);
}

const INDICATOR_FIELD_ALIASES = {
    bbUpper: ["bbUpper", "bbUpperBand", "upperBand", "obvBBUpper"],
    bbLower: ["bbLower", "bbLowerBand", "lowerBand", "obvBBLower"],
    bbMiddle: ["bbMiddle", "bbMiddleBand", "middleBand", "basis", "obvBBMiddle"],
    smoothingMA: ["smoothingMA", "smoothingMa", "smoothing", "obvSmoothing"],
    psar: ["psar", "sar", "parabolic"],
    sar: ["sar", "psar", "parabolic"],
    ft: ["ft", "fish", "fisher"],
    fish: ["fish", "ft", "fisher"]
};

function getIndicatorField(row = {}, fieldName) {
    if (!row || !fieldName) return undefined;
    const directValue = row[fieldName];
    const hasDirectValue = directValue !== undefined;
    if (hasDirectValue && directValue !== null) return directValue;

    const wanted = fieldName.toLowerCase();
    const key = Object.keys(row).find((candidate) => candidate.toLowerCase() === wanted);
    const caseValue = key ? row[key] : undefined;
    if (caseValue !== undefined && caseValue !== null) return caseValue;

    const aliases = INDICATOR_FIELD_ALIASES[fieldName] || [];
    for (const alias of aliases) {
        if (row[alias] !== undefined && row[alias] !== null) return row[alias];
        const aliasLower = alias.toLowerCase();
        const aliasKey = Object.keys(row).find((candidate) => candidate.toLowerCase() === aliasLower);
        if (aliasKey && row[aliasKey] !== null) return row[aliasKey];

        const prefixedAliasKey = Object.keys(row).find((candidate) => candidate.toLowerCase().startsWith(aliasLower));
        if (prefixedAliasKey && row[prefixedAliasKey] !== null) return row[prefixedAliasKey];
    }

    if (hasDirectValue) return directValue;
    if (key) return caseValue;
    return undefined;
}

function getIchimokuField(row = {}, fieldName) {
    const direct = getIndicatorField(row, fieldName);
    if (direct !== undefined) return direct;

    const prefix = `${fieldName}Ichimoku`.toLowerCase();
    const key = Object.keys(row || {}).find((candidate) => candidate.toLowerCase().startsWith(prefix));
    return key ? row[key] : undefined;
}

function appendIchimokuFields(target, source = {}) {
    if (!target || !source) return target;

    const fields = [
        "conversionLine",
        "baseLine",
        "leadLine1",
        "leadLine2",
        "kumoCloudUpper",
        "kumoCloudLower",
        "cloudBottom",
        "cloudTop",
        "laggingSpan"
    ];
    fields.forEach((field) => {
        const value = getIchimokuField(source, field);
        if (value !== undefined) {
            target[field] = value == null ? null : parseFloat(value);
        }
    });

    if (target.kumoCloudUpper == null && target.cloudTop != null) {
        target.kumoCloudUpper = target.cloudTop;
    }
    if (target.kumoCloudLower == null && target.cloudBottom != null) {
        target.kumoCloudLower = target.cloudBottom;
    }
    if (target.cloudTop == null && target.kumoCloudUpper != null) {
        target.cloudTop = target.kumoCloudUpper;
    }
    if (target.cloudBottom == null && target.kumoCloudLower != null) {
        target.cloudBottom = target.kumoCloudLower;
    }

    if (target.cloudBottom == null || target.cloudTop == null) {
        const leadLine1 = Number(target.leadLine1);
        const leadLine2 = Number(target.leadLine2);
        if (Number.isFinite(leadLine1) && Number.isFinite(leadLine2)) {
            target.cloudBottom = Math.min(leadLine1, leadLine2);
            target.cloudTop = Math.max(leadLine1, leadLine2);
            target.kumoCloudLower = target.cloudBottom;
            target.kumoCloudUpper = target.cloudTop;
        }
    }

    return target;
}

function getIchimokuScalar(row = {}) {
    const preferredFields = ["baseLine", "conversionLine", "leadLine1", "leadLine2", "kumoCloudUpper", "kumoCloudLower", "cloudTop", "cloudBottom", "laggingSpan"];
    for (const field of preferredFields) {
        const value = getIchimokuField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasIchimokuValue(row = {}) {
    return getIchimokuScalar(row) !== null;
}

function isBody915DNAType(type) {
    return String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "").includes("BODY915DNA");
}

function getBody915DNAScalar(row = {}) {
    const preferredFields = ["body915dna", "directionalBodyBoxes", "bodyBoxes", "body915", "expansionScore"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasBody915DNAValue(row = {}) {
    return getBody915DNAScalar(row) !== null;
}

function appendBody915DNAFields(target, source = {}, options = {}) {
    if (!target || !source) return target;
    const includeIs915 = options.includeIs915 !== false;

    const fields = [
        "body915dna",
        "is915",
        "body915",
        "directionalBodyBoxes",
        "bodyBoxes",
        "avgBoxes",
        "maxBoxes",
        "minBoxes",
        "bodyPercentile",
        "expansionScore",
        "zScore",
        "healthy915",
        "bull915",
        "bear915",
        "monsterBody",
        "strongBody",
        "normalBody",
        "smallBody",
        "status"
    ];

    fields.forEach((field) => {
        if (field === "is915" && !includeIs915) return;
        const value = getIndicatorField(source, field);
        if (value === undefined) return;

        const numeric = Number(value);
        if (value === null) {
            target[field] = null;
        } else if (typeof value === "boolean" || typeof value === "string") {
            target[field] = value;
        } else if (Number.isFinite(numeric)) {
            target[field] = numeric;
        } else {
            target[field] = value;
        }
    });

    return target;
}

function isMACDType(type) {
    return String(type || "").toUpperCase().includes("MACD");
}

function appendMACDFields(target, source = {}) {
    if (!target || !source) return target;

    ["signal", "hist", "histColor"].forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined || value === null) return;

        const numeric = Number(value);
        target[field] = Number.isFinite(numeric) && field !== "histColor" ? numeric : value;
    });

    return target;
}

function hasMACDFields(row = {}) {
    const signal = Number(getIndicatorField(row, "signal"));
    const hist = Number(getIndicatorField(row, "hist"));
    return Number.isFinite(signal) && Number.isFinite(hist);
}

function isPVOType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "PVO" || normalized === "PERCENTAGEVOLUMEOSCILLATOR";
}

function getPVOScalar(row = {}) {
    const preferredFields = ["pvo", "value", "signal", "hist"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasPVOFields(row = {}) {
    const pvo = Number(getIndicatorField(row, "pvo") ?? getIndicatorField(row, "value"));
    const signal = Number(getIndicatorField(row, "signal"));
    const hist = Number(getIndicatorField(row, "hist"));
    return Number.isFinite(pvo) && Number.isFinite(signal) && Number.isFinite(hist);
}

function appendPVOFields(target, source = {}) {
    if (!target || !source) return target;

    ["pvo", "value", "signal", "hist"].forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined || value === null) return;

        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
            target[field] = numeric;
        }
    });

    if (target.value == null && target.pvo != null) {
        target.value = target.pvo;
    }
    if (target.pvo == null && target.value != null) {
        target.pvo = target.value;
    }

    return target;
}

function isCMFType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "CMF" || normalized === "CHAIKINMONEYFLOW";
}

function getCMFScalar(row = {}) {
    const preferredFields = ["cmf", "value"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasCMFValue(row = {}) {
    return getCMFScalar(row) !== null;
}

function appendCMFFields(target, source = {}) {
    if (!target || !source) return target;

    ["cmf", "value"].forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined || value === null) return;

        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
            target[field] = numeric;
        }
    });

    if (target.value == null && target.cmf != null) {
        target.value = target.cmf;
    }
    if (target.cmf == null && target.value != null) {
        target.cmf = target.value;
    }

    return target;
}

function normalizeIndicatorType(type) {
    return String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function isVolumeIndicatorType(type) {
    const normalized = normalizeIndicatorType(type);
    return normalized === "VOL" || normalized === "VOLUME" || normalized === "VOLUMEMA" || normalized === "VOLUMEMOVINGAVERAGE";
}

function isFisherTransformType(type) {
    const normalized = normalizeIndicatorType(type);
    return normalized === "FT" || normalized === "FISHER" || normalized === "FISHERTRANSFORM";
}

function isAroonIndicatorType(type) {
    const normalized = normalizeIndicatorType(type);
    return normalized === "AROON" || normalized === "AROONINDICATOR";
}

function isNVIType(type) {
    return normalizeIndicatorType(type) === "NVI";
}

function isPVIType(type) {
    return normalizeIndicatorType(type) === "PVI";
}

function isPSARType(type) {
    const normalized = normalizeIndicatorType(type);
    return normalized === "PSAR" || normalized === "SAR" || normalized === "PARABOLICSAR";
}

function isUltimateOscillatorType(type) {
    const normalized = normalizeIndicatorType(type);
    return normalized === "UO" || normalized === "ULTIMATE" || normalized === "ULTIMATEOSCILLATOR";
}

function isSmaRibbonDistanceType(type) {
    const normalized = normalizeIndicatorType(type);
    return normalized === "SMARIBBONDISTANCE" ||
        normalized === "RIBBONDISTANCE" ||
        normalized === "RIBBONDISTANCEOSCILLATOR" ||
        normalized === "SMARIBBONDISTANCEOSCILLATOR" ||
        normalized === "SMARIBBONPRICEDISTANCEOSCILLATOR" ||
        normalized === "SMARIBBONPRICEDISTANCEOSCILLATORJS";
}

function appendIndicatorFields(target, source = {}, fields = []) {
    if (!target || !source) return target;

    fields.forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined) return;

        const numeric = Number(value);
        if (value === null) {
            target[field] = null;
        } else if (typeof value === "boolean" || typeof value === "string") {
            target[field] = value;
        } else if (Number.isFinite(numeric)) {
            target[field] = numeric;
        } else {
            target[field] = value;
        }
    });

    return target;
}

function firstFiniteIndicatorNumber(row = {}, fields = []) {
    for (const field of fields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function getVolumeIndicatorScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["volume", "vol", "value"]);
}

function appendVolumeIndicatorFields(target, source = {}) {
    appendIndicatorFields(target, source, ["volume", "volumeMA", "rising", "falling", "crossAboveMA", "crossBelowMA", "color"]);
    const volume = firstFiniteIndicatorNumber(target, ["volume", "vol"]);
    if (volume !== null && target.vol == null) {
        target.vol = volume;
    }
    return target;
}

function getFisherTransformScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["fish", "ft", "value"]);
}

function appendFisherTransformFields(target, source = {}) {
    appendIndicatorFields(target, source, ["fish", "trigger", "value"]);
    const fish = firstFiniteIndicatorNumber(target, ["fish", "ft"]);
    if (fish !== null) {
        target.ft = fish;
    }
    return target;
}

function getAroonIndicatorScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["aroon", "value", "aroonUp", "up"]);
}

function appendAroonIndicatorFields(target, source = {}) {
    appendIndicatorFields(target, source, ["aroonUp", "aroonDown", "up", "down", "value"]);
    const value = firstFiniteIndicatorNumber(target, ["value", "aroonUp", "up"]);
    if (value !== null) {
        target.aroon = value;
        if (target.value == null) target.value = value;
    }
    return target;
}

function getNVIIndicatorScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["nvi", "value"]);
}

function appendNVIIndicatorFields(target, source = {}) {
    appendIndicatorFields(target, source, ["nvi", "nviEma", "value"]);
    if (target.value == null && target.nvi != null) target.value = target.nvi;
    if (target.nvi == null && target.value != null) target.nvi = target.value;
    return target;
}

function getPVIIndicatorScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["pvi", "value"]);
}

function appendPVIIndicatorFields(target, source = {}) {
    appendIndicatorFields(target, source, ["pvi", "pviEma", "value"]);
    if (target.value == null && target.pvi != null) target.value = target.pvi;
    if (target.pvi == null && target.value != null) target.pvi = target.value;
    return target;
}

function getPSARScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["psar", "sar", "parabolic", "value"]);
}

function appendPSARFields(target, source = {}) {
    appendIndicatorFields(target, source, ["psar", "sar", "parabolic", "value"]);
    const sar = getPSARScalar(target);
    if (sar !== null) {
        target.psar = sar;
        target.sar = sar;
        if (target.value == null) target.value = sar;
    }
    return target;
}

function getUltimateOscillatorScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["uo", "ultimate", "value"]);
}

function appendUltimateOscillatorFields(target, source = {}) {
    appendIndicatorFields(target, source, ["uo", "ultimate", "value"]);
    const value = getUltimateOscillatorScalar(target);
    if (value !== null) {
        target.uo = value;
        target.ultimate = value;
    }
    return target;
}

function getSmaRibbonDistanceScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, [
        "compressionScore",
        "smaRibbonDistance",
        "sma_ribbon_distance",
        "ribbonDistance",
        "ribbon_distance",
        "ribbonCompressionScore",
        "value"
    ]);
}

const SMA_RIBBON_NULL_DEFAULT_FIELDS = [
    "compressionScore",
    "smaRibbonDistance",
    "sma_ribbon_distance",
    "ribbonDistance",
    "ribbon_distance",
    "ribbonCompressionScore",
    "SmaRibbonPriceDistanceOscillator",
    "smaRibbonPriceDistanceOscillator",
    "sma_ribbon_price_distance_oscillator",
    "value",
    "sma1",
    "sma2",
    "sma3",
    "sma4",
    "highestSMA",
    "lowestSMA",
    "ribbonCenter",
    "referencePrice",
    "distance12",
    "distance13",
    "distance14",
    "distance23",
    "distance24",
    "distance34",
    "averagePairDistance",
    "maximumRibbonDistance",
    "historicalTightThreshold",
    "effectiveDistanceThreshold",
    "distanceRatio",
    "priceDistanceFromRibbonCenter",
];

const SMA_RIBBON_BOOLEAN_DEFAULT_FIELDS = [
    "priceInsideRibbon",
    "rawTightRibbon",
    "confirmedTightRibbon",
    "newTightRibbon",
    "ribbonExpanding",
    "expansionFromTightRibbon",
    "compressionReleased",
    "bullishRelease",
    "bearishRelease",
];

function appendSmaRibbonDistanceFields(target, source = {}) {
    appendIndicatorFields(target, source, [
        "open",
        "high",
        "low",
        "close",
        "volume",
        "smaRibbonDistance",
        "sma_ribbon_distance",
        "ribbonDistance",
        "ribbon_distance",
        "compressionScore",
        "ribbonCompressionScore",
        "compressionColor",
        "sma1",
        "sma2",
        "sma3",
        "sma4",
        "highestSMA",
        "lowestSMA",
        "ribbonCenter",
        "referencePrice",
        "distance12",
        "distance13",
        "distance14",
        "distance23",
        "distance24",
        "distance34",
        "averagePairDistance",
        "maximumRibbonDistance",
        "historicalTightThreshold",
        "effectiveDistanceThreshold",
        "distanceRatio",
        "priceInsideRibbon",
        "rawTightRibbon",
        "tightBarCount",
        "consecutiveTightBars",
        "confirmedTightRibbon",
        "newTightRibbon",
        "ribbonExpanding",
        "expansionFromTightRibbon",
        "compressionReleased",
        "bullishRelease",
        "bearishRelease",
        "priceDistanceFromRibbonCenter",
        "tightDistancePercent",
        "compressionThreshold",
        "minimumTightBars",
        "value"
    ]);

    const compressionScore = getSmaRibbonDistanceScalar(target);
    for (const field of SMA_RIBBON_NULL_DEFAULT_FIELDS) {
        if (target[field] === undefined) target[field] = null;
    }
    for (const field of SMA_RIBBON_BOOLEAN_DEFAULT_FIELDS) {
        if (target[field] === undefined || target[field] === null) target[field] = false;
    }
    if (target.tightBarCount === undefined || target.tightBarCount === null) target.tightBarCount = 0;
    target.consecutiveTightBars = target.tightBarCount || 0;

    if (compressionScore !== null) {
        target.smaRibbonDistance = compressionScore;
        target.sma_ribbon_distance = compressionScore;
        target.ribbonDistance = compressionScore;
        target.ribbon_distance = compressionScore;
        target.ribbonCompressionScore = compressionScore;
        target.SmaRibbonPriceDistanceOscillator = compressionScore;
        target.smaRibbonPriceDistanceOscillator = compressionScore;
        target.sma_ribbon_price_distance_oscillator = compressionScore;
        target.value = compressionScore;
    }

    target.compressionThreshold = target.compressionThreshold ?? getIndicatorField(source, "compressionThreshold") ?? 80;
    target.tightDistancePercent = target.tightDistancePercent ?? getIndicatorField(source, "tightDistancePercent") ?? 0.5;
    target.minimumTightBars = target.minimumTightBars ?? getIndicatorField(source, "minimumTightBars") ?? 20;
    target.compressionColor = target.compressionColor ?? "gray";
    target.last_traded_price = target.last_traded_price ?? target.close ?? null;
    target.status = target.status ?? true;
    target.isLive = target.isLive ?? false;
    target.source = target.source ?? "database";
    target.receivedAt = target.receivedAt ?? new Date().toISOString();

    const timeFields = buildLiveIndicatorTimeFields(target);
    target.time = target.time ?? timeFields.time;
    target.tickTime = target.tickTime ?? timeFields.tickTime;
    target.isoDate = target.isoDate ?? timeFields.isoDate;
    target.readableTickTime = target.readableTickTime ?? timeFields.readableTickTime;
    target.datetime = target.datetime ?? timeFields.datetime;

    return target;
}

function getExtendedIndicatorScalar(type, row = {}) {
    if (isVolumeIndicatorType(type)) return getVolumeIndicatorScalar(row);
    if (isFisherTransformType(type)) return getFisherTransformScalar(row);
    if (isAroonIndicatorType(type)) return getAroonIndicatorScalar(row);
    if (isNVIType(type)) return getNVIIndicatorScalar(row);
    if (isPVIType(type)) return getPVIIndicatorScalar(row);
    if (isPSARType(type)) return getPSARScalar(row);
    if (isUltimateOscillatorType(type)) return getUltimateOscillatorScalar(row);
    if (isSmaRibbonDistanceType(type)) return getSmaRibbonDistanceScalar(row);
    return null;
}

function getLiveIndicatorScalar(type, row = {}, config = {}) {
    const extended = getExtendedIndicatorScalar(type, row);
    if (extended !== null) return extended;

    if (isBollingerBandsType(type)) return getBollingerBandsScalar(row);
    if (isKeltnerChannelsType(type)) return getKeltnerChannelsScalar(row);
    if (isDonchianChannelsType(type)) return getDonchianChannelsScalar(row);
    if (isPVOType(type)) return getPVOScalar(row);
    if (isCMFType(type)) return getCMFScalar(row);
    if (isBody915DNAType(type)) return getBody915DNAScalar(row);
    if (isVolatilityMomentumType(type)) return getVolatilityMomentumScalar(row);
    if (isSuperSmootherType(type)) return getSuperSmootherScalar(row);
    if (isHealthyBoxType(type)) return getHealthyBoxScalar(row);
    if (isHMA60BoxDistanceType(type)) return getHMA60BoxDistanceScalar(row);
    if (isSSLHybridType(type)) return getSSLHybridScalar(row);
    if (isIchimokuType(type)) return getIchimokuScalar(row);

    const indKey = String(type || "").toLowerCase();
    return firstFiniteIndicatorNumber(row, [indKey, type, "value"]);
}

function toIndicatorPayloadValue(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}

function formatIndicatorLogValue(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric.toFixed(2) : "null";
}

function hasExtendedIndicatorValue(type, row = {}) {
    return getExtendedIndicatorScalar(type, row) !== null;
}

function getPositiveNumber(...values) {
    for (const value of values) {
        const numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
    return null;
}

function hasFiniteNumericIndicatorField(row = {}, fieldName) {
    const value = getIndicatorField(row, fieldName);
    if (value === undefined || value === null || value === "" || typeof value === "boolean") return false;
    return Number.isFinite(Number(value));
}

function hasIndicatorResultValue(type, row = {}, config = {}) {
    if (!row) return false;

    const indKey = String(type || "").toLowerCase();
    const rawType = String(type || "");

    return (
        (isBollingerBandsType(type) && hasBollingerBandsFields(row)) ||
        (isKeltnerChannelsType(type) && hasKeltnerChannelsFields(row)) ||
        (isDonchianChannelsType(type) && hasDonchianChannelsFields(row)) ||
        (isMACDType(type) && hasMACDFields(row)) ||
        (isPVOType(type) && hasPVOFields(row)) ||
        (isCMFType(type) && hasCMFValue(row)) ||
        hasExtendedIndicatorValue(type, row) ||
        hasConfiguredMovingAverageValue(row, config) ||
        (isBody915DNAType(type) && hasBody915DNAValue(row)) ||
        (isIchimokuType(type) && hasIchimokuValue(row)) ||
        (isVolatilityMomentumType(type) && hasVolatilityMomentumValue(row)) ||
        (isSuperSmootherType(type) && hasSuperSmootherValue(row)) ||
        (isHealthyBoxType(type) && hasHealthyBoxValue(row)) ||
        (isHMA60BoxDistanceType(type) && hasHMA60BoxDistanceValue(row)) ||
        (isSSLHybridType(type) && hasSSLHybridValue(row)) ||
        hasFiniteNumericIndicatorField(row, indKey) ||
        hasFiniteNumericIndicatorField(row, rawType) ||
        hasFiniteNumericIndicatorField(row, "value") ||
        (rawType.toUpperCase() === "MA_RIBBON" && row.ma1 !== undefined && row.ma1 !== null)
    );
}

function selectIndicatorResultRow(type, results = [], config = {}, preferLatest = false) {
    if (!Array.isArray(results) || results.length === 0) return {};

    const latest = results[results.length - 1];
    if (isBody915DNAType(type)) {
        return latest;
    }
    if (preferLatest && hasIndicatorResultValue(type, latest, config)) {
        return latest;
    }

    return [...results].reverse().find((row) => hasIndicatorResultValue(type, row, config)) || latest;
}

function buildLiveIndicatorTickFromStore({ symbol, token, exchange }) {
    const cleanToken = String(token || "").replace(/\"/g, "").trim();
    const uSym = String(symbol || "").toUpperCase();
    const finalExchange = String(exchange || "NSE").toUpperCase();
    const live = (cleanToken && store.liveCandles[cleanToken]) || store.liveCandles[uSym] || null;
    const raw =
        store.latestMarketData?.[`${uSym}:${finalExchange}`] ||
        store.latestMarketData?.[uSym] ||
        null;

    if (!live && !raw) {
        return { live: null, raw: null, tick: null, isAngelLive: false };
    }

    const price = getPositiveNumber(raw?.last_traded_price, raw?.ltp, raw?.close, live?.close);
    if (price === null) {
        return { live, raw, tick: null, isAngelLive: false };
    }

    const liveTime =
        raw?.exchange_timestamp ||
        raw?.exchangeTimestamp ||
        raw?.last_update_time ||
        raw?.tickTime ||
        live?.tickTime ||
        live?.minute ||
        Date.now();

    const tick = {
        ...(raw || {}),
        token: cleanToken,
        symbol: uSym,
        exchange: finalExchange,
        open: getPositiveNumber(live?.open, raw?.open, raw?.open_price_day, price) ?? price,
        high: getPositiveNumber(live?.high, raw?.high, raw?.high_price_day, price) ?? price,
        low: getPositiveNumber(live?.low, raw?.low, raw?.low_price_day, price) ?? price,
        close: price,
        ltp: price,
        last_traded_price: price,
        volume: Number(live?.volume || raw?.volume || raw?.tradeVolume || raw?.vol_traded || raw?.total_traded_quantity || raw?.volume_trade_for_the_day || 0),
        exchange_timestamp: liveTime,
        exchangeTimestamp: raw?.exchangeTimestamp || liveTime,
        tickTime: liveTime,
        last_update_time: raw?.last_update_time || liveTime,
    };

    return {
        live,
        raw,
        tick,
        isAngelLive: isDhanLiveTickAllowed(liveTime, finalExchange),
    };
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLiveIndicatorTick(params, timeoutMs = LIVE_INDICATOR_WAIT_FOR_TICK_MS) {
    let state = buildLiveIndicatorTickFromStore(params);
    if (state.tick && state.isAngelLive) return state;

    if (!isDhanLiveTickAllowed(Date.now(), params.exchange || "NSE") || timeoutMs <= 0) {
        return state;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await delay(LIVE_INDICATOR_WAIT_POLL_MS);
        state = buildLiveIndicatorTickFromStore(params);
        if (state.tick && state.isAngelLive) return state;
    }

    return state;
}

function appendExtendedIndicatorFields(type, target, source = {}) {
    if (isVolumeIndicatorType(type)) return appendVolumeIndicatorFields(target, source);
    if (isFisherTransformType(type)) return appendFisherTransformFields(target, source);
    if (isAroonIndicatorType(type)) return appendAroonIndicatorFields(target, source);
    if (isNVIType(type)) return appendNVIIndicatorFields(target, source);
    if (isPVIType(type)) return appendPVIIndicatorFields(target, source);
    if (isPSARType(type)) return appendPSARFields(target, source);
    if (isUltimateOscillatorType(type)) return appendUltimateOscillatorFields(target, source);
    if (isSmaRibbonDistanceType(type)) return appendSmaRibbonDistanceFields(target, source);
    return target;
}

function shouldPreserveIndicatorValueField(type) {
    return isVWAPType(type) ||
        isFisherTransformType(type) ||
        isAroonIndicatorType(type) ||
        isNVIType(type) ||
        isPVIType(type) ||
        isPSARType(type) ||
        isUltimateOscillatorType(type) ||
        isSmaRibbonDistanceType(type);
}

function isVWAPType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "VWAP";
}

function appendVWAPFields(target, source = {}) {
    if (!target || !source) return target;

    const vwapValue = getIndicatorField(source, "vwap") ?? getIndicatorField(source, "value");
    const numericVWAP = Number(vwapValue);
    if (Number.isFinite(numericVWAP)) {
        target.vwap = numericVWAP;
        target.value = numericVWAP;
    }

    const bands = getIndicatorField(source, "bands");
    if (bands && typeof bands === "object") {
        const normalizedBands = {};
        ["band1", "band2", "band3"].forEach((bandKey) => {
            const band = bands[bandKey];
            if (!band || typeof band !== "object") return;

            const upper = Number(band.upper);
            const lower = Number(band.lower);
            if (Number.isFinite(upper) && Number.isFinite(lower)) {
                normalizedBands[bandKey] = { upper, lower };
            }
        });

        if (Object.keys(normalizedBands).length > 0) {
            target.bands = normalizedBands;
        }
    }

    return target;
}

function isBollingerBandsType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "BB" || normalized === "BOLLINGERBANDS";
}

function getBollingerBandsScalar(row = {}) {
    const preferredFields = ["basis", "percentB", "bandwidth", "upper", "lower"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasBollingerBandsFields(row = {}) {
    const basis = Number(getIndicatorField(row, "basis"));
    const upper = Number(getIndicatorField(row, "upper"));
    const lower = Number(getIndicatorField(row, "lower"));
    return Number.isFinite(basis) && Number.isFinite(upper) && Number.isFinite(lower);
}

function appendBollingerBandsFields(target, source = {}) {
    if (!target || !source) return target;

    ["basis", "upper", "lower", "bandwidth", "percentB"].forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined || value === null) return;

        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
            target[field] = numeric;
        }
    });

    return target;
}

function isKeltnerChannelsType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "KC" || normalized === "KELTNER" || normalized === "KELTNERCHANNEL" || normalized === "KELTNERCHANNELS";
}

function getKeltnerChannelsScalar(row = {}) {
    const preferredFields = ["keltener", "keltner", "middle", "upper", "lower"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasKeltnerChannelsFields(row = {}) {
    const middle = Number(getIndicatorField(row, "middle") ?? getIndicatorField(row, "keltener") ?? getIndicatorField(row, "keltner"));
    const upper = Number(getIndicatorField(row, "upper"));
    const lower = Number(getIndicatorField(row, "lower"));
    return Number.isFinite(middle) && Number.isFinite(upper) && Number.isFinite(lower);
}

function appendKeltnerChannelsFields(target, source = {}) {
    if (!target || !source) return target;

    ["keltener", "keltner", "middle", "upper", "lower"].forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined || value === null) return;

        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
            target[field] = numeric;
        }
    });

    if (target.keltener == null && target.middle != null) {
        target.keltener = target.middle;
    }
    if (target.keltner == null && target.keltener != null) {
        target.keltner = target.keltener;
    }
    if (target.middle == null && target.keltener != null) {
        target.middle = target.keltener;
    }

    return target;
}

function isDonchianChannelsType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "DC" || normalized === "DONCHIAN" || normalized === "DONCHIANCHANNEL" || normalized === "DONCHIANCHANNELS";
}

function getDonchianChannelsScalar(row = {}) {
    const preferredFields = ["donchian", "basis", "upper", "lower"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasDonchianChannelsFields(row = {}) {
    const basis = Number(getIndicatorField(row, "basis") ?? getIndicatorField(row, "donchian"));
    const upper = Number(getIndicatorField(row, "upper"));
    const lower = Number(getIndicatorField(row, "lower"));
    return Number.isFinite(basis) && Number.isFinite(upper) && Number.isFinite(lower);
}

function appendDonchianChannelsFields(target, source = {}) {
    if (!target || !source) return target;

    ["donchian", "basis", "upper", "lower"].forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined || value === null) return;

        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
            target[field] = numeric;
        }
    });

    if (target.donchian == null && target.basis != null) {
        target.donchian = target.basis;
    }
    if (target.basis == null && target.donchian != null) {
        target.basis = target.donchian;
    }

    return target;
}

function isVolatilityMomentumType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "VOLATILITYMOMENTUMPRO" || normalized === "VOLATILITYMOMENTUM";
}

function getVolatilityMomentumScalar(row = {}) {
    const preferredFields = ["volMomentumScore", "angle", "atr", "atrPower", "volPower"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasVolatilityMomentumValue(row = {}) {
    return getVolatilityMomentumScalar(row) !== null;
}

function appendVolatilityMomentumFields(target, source = {}) {
    if (!target || !source) return target;

    const fields = [
        "atr",
        "volAvg",
        "orHigh",
        "orLow",
        "angle",
        "volMomentumScore",
        "sharpUp",
        "sharpDown",
        "extremeUp",
        "extremeDown",
        "highMoveProbability",
        "upperChannel",
        "lowerChannel",
        "is915",
        "atrPower",
        "volPower",
        "openingRangeHigh",
        "openingRangeLow"
    ];

    fields.forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined) return;

        const numeric = Number(value);
        if (value === null) {
            target[field] = null;
        } else if (typeof value === "boolean") {
            target[field] = value;
        } else if (Number.isFinite(numeric)) {
            target[field] = numeric;
        } else {
            target[field] = value;
        }
    });

    return target;
}

function isSuperSmootherType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "SUPERSMOOTHER" || normalized === "SUPERSMOOTHERMAOSCILLATOR";
}

function getSuperSmootherScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, [
        "oscillator",
        "superSmootherOscillator",
        "supersmoother",
        "histogram",
        "signalLine",
        "smoothedPrice",
        "fastMA",
        "slowMA"
    ]);
}

function hasSuperSmootherValue(row = {}) {
    return getSuperSmootherScalar(row) !== null;
}

function appendSuperSmootherFields(target, source = {}) {
    if (!target || !source) return target;

    const fields = [
        "open",
        "high",
        "low",
        "close",
        "volume",
        "supersmoother",
        "smoothedPrice",
        "fastMA",
        "slowMA",
        "oscillator",
        "superSmootherOscillator",
        "oscillatorNormalized",
        "signalLine",
        "histogram",
        "atr",
        "minSignalThreshold",
        "bullishSignal",
        "bearishSignal",
        "strongBullishSignal",
        "strongBearishSignal",
        "oscillatorMomentum",
        "signalMomentum",
        "oscillatorColor",
        "histogramColor",
        "signalColor",
        "candleColor"
    ];

    fields.forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined) return;

        const numeric = Number(value);
        if (value === null) {
            target[field] = null;
        } else if (typeof value === "boolean" || typeof value === "string") {
            target[field] = value;
        } else if (Number.isFinite(numeric)) {
            target[field] = numeric;
        } else {
            target[field] = value;
        }
    });

    const oscillatorValue = firstFiniteIndicatorNumber(source, ["oscillator", "superSmootherOscillator"]);
    if (oscillatorValue !== null) {
        target.supersmoother = oscillatorValue;
    }

    return target;
}

function isSSLHybridType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "SSLHYBRID";
}

function getSSLHybridScalar(row = {}) {
    return firstFiniteIndicatorNumber(row, ["baseline", "ssl1", "ssl2", "sslExit"]);
}

function hasSSLHybridValue(row = {}) {
    return getSSLHybridScalar(row) !== null;
}

function appendSSLHybridFields(target, source = {}) {
    return appendIndicatorFields(target, source, [
        "ssl1",
        "ssl2",
        "sslExit",
        "baseline",
        "upperChannel",
        "lowerChannel",
        "atrUpper",
        "atrLower",
        "buySignal",
        "sellSignal",
        "baseCrossLong",
        "baseCrossShort",
        "candlesizeViolation",
        "atr",
        "atrPercentile",
        "riskLevel",
        "entryDistance"
    ]);
}

function isHealthyBoxType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized === "HEALTHYBOX" || normalized === "HEALTHYCANDLEBOX";
}

function getHealthyBoxScalar(row = {}) {
    const preferredFields = ["directionalScore", "healthScore", "bodyBoxes", "body"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasHealthyBoxValue(row = {}) {
    return getHealthyBoxScalar(row) !== null;
}

function appendHealthyBoxFields(target, source = {}) {
    if (!target || !source) return target;

    const fields = [
        "open",
        "high",
        "low",
        "close",
        "volume",
        "boxSize",
        "body",
        "upperWick",
        "lowerWick",
        "totalWick",
        "candleRange",
        "bodyBoxes",
        "upperWickBoxes",
        "lowerWickBoxes",
        "totalWickBoxes",
        "wickBodyRatio",
        "upperRatio",
        "lowerRatio",
        "bodyPercent",
        "healthyBody",
        "wickOk",
        "upperOk",
        "lowerOk",
        "healthy",
        "bull",
        "bear",
        "bodyScore",
        "wickScore",
        "bodyPctScore",
        "healthScore",
        "directionalScore"
    ];

    fields.forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined) return;

        const numeric = Number(value);
        if (value === null) {
            target[field] = null;
        } else if (typeof value === "boolean" || typeof value === "string") {
            target[field] = value;
        } else if (Number.isFinite(numeric)) {
            target[field] = numeric;
        } else {
            target[field] = value;
        }
    });

    return target;
}

function isHMA60BoxDistanceType(type) {
    const normalized = String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return normalized.includes("HMA60BOXDISTANCE") || normalized === "HMA60BOX";
}

function getHMA60BoxDistanceScalar(row = {}) {
    const preferredFields = ["closeToHmaBoxes", "highToHmaBoxes", "lowToHmaBoxes", "hma60"];
    for (const field of preferredFields) {
        const value = getIndicatorField(row, field);
        if (isFiniteIndicatorValue(value)) return Number(value);
    }
    return null;
}

function hasHMA60BoxDistanceValue(row = {}) {
    return getHMA60BoxDistanceScalar(row) !== null;
}

function appendHMA60BoxDistanceFields(target, source = {}) {
    if (!target || !source) return target;

    const fields = [
        "open",
        "high",
        "low",
        "close",
        "volume",
        "hma60",
        "atrValue",
        "boxSize",
        "highToHmaBoxes",
        "lowToHmaBoxes",
        "closeToHmaBoxes",
        "upperZone",
        "lowerZone",
        "upperExtreme",
        "lowerExtreme",
        "bgColor"
    ];

    fields.forEach((field) => {
        const value = getIndicatorField(source, field);
        if (value === undefined) return;

        const numeric = Number(value);
        if (value === null) {
            target[field] = null;
        } else if (typeof value === "boolean" || typeof value === "string") {
            target[field] = value;
        } else if (Number.isFinite(numeric)) {
            target[field] = numeric;
        } else {
            target[field] = value;
        }
    });

    if (target.bgColor == null) {
        target.bgColor = "rgba(0, 0, 0, 0)";
    }

    return target;
}

function normalizeMovingAverageType(value) {
    const raw = String(value || "None").trim();
    const compact = raw.toLowerCase().replace(/\s+/g, "");

    if (!compact || compact === "none") return "None";
    if (
        compact === "sma+bollingerbands" ||
        compact === "sma+bollingerband" ||
        compact === "sma+bollinger" ||
        compact === "sma+bb" ||
        compact === "smabb"
    ) return "SMA + Bollinger Bands";
    if (compact === "sma") return "SMA";
    if (compact === "ema") return "EMA";
    if (compact === "smma" || compact === "rma" || compact === "smma(rma)") return "SMMA (RMA)";
    if (compact === "wma") return "WMA";
    if (compact === "vwma") return "VWMA";

    return raw;
}

function getConfiguredMovingAverageType(config = {}) {
    const lengthConfig = typeof config.length === "object" && config.length !== null ? config.length : {};
    return normalizeMovingAverageType(
        config.maType ??
        config.matype ??
        config.ma_type ??
        lengthConfig.maType ??
        lengthConfig.matype ??
        lengthConfig.ma_type ??
        "None"
    );
}

function buildLiveIndicatorTimeFields(row = {}) {
    const timeMs =
        parseIndicatorTimeMs(row.time ?? row.timestamp ?? row.datetime) ??
        parseIndicatorTimeMs(row.tickTime) ??
        Date.now();
    const normalizedMs = Number.isFinite(timeMs) ? timeMs : Date.now();
    const normalizedDate = new Date(normalizedMs);

    return {
        time: Math.floor(normalizedMs / 1000),
        tickTime: normalizedMs,
        isoDate: formatIstDatePart(normalizedDate),
        readableTickTime: normalizedDate.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
        datetime: normalizedDate.toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric'
        })
    };
}

function stripLiveIndicatorMovingAverageFields(target = {}) {
    [
        "smoothingMA",
        "smoothingMa",
        "smoothing",
        "bbMiddle",
        "bbmiddle",
        "bbUpper",
        "bbupper",
        "bbLower",
        "bblower",
        "bbUpperBand",
        "bbLowerBand",
        "upperBand",
        "lowerBand"
    ].forEach((field) => {
        delete target[field];
    });
    return target;
}

function appendLiveIndicatorMovingAverageFields(target, source = {}, config = {}) {
    if (!target || !source) return target;

    stripLiveIndicatorMovingAverageFields(target);

    const maType = getConfiguredMovingAverageType(config);
    const hasSmoothing = getIndicatorField(source, "smoothingMA") !== undefined;

    if (maType === "None" && !hasSmoothing) return target;

    const smoothingRaw = getIndicatorField(source, "smoothingMA");
    const smoothingVal = (smoothingRaw !== null && smoothingRaw !== undefined && Number.isFinite(Number(smoothingRaw))) ? Number(smoothingRaw) : null;
    target.smoothingMa = smoothingVal;
    target.smoothingMA = smoothingVal;

    const bbUpperRaw = getIndicatorField(source, "bbUpper");
    const bbLowerRaw = getIndicatorField(source, "bbLower");

    if (maType === "SMA + Bollinger Bands" || (bbUpperRaw !== undefined && bbLowerRaw !== undefined)) {
        const bbUpperVal = (bbUpperRaw !== null && bbUpperRaw !== undefined && Number.isFinite(Number(bbUpperRaw))) ? Number(bbUpperRaw) : null;
        const bbLowerVal = (bbLowerRaw !== null && bbLowerRaw !== undefined && Number.isFinite(Number(bbLowerRaw))) ? Number(bbLowerRaw) : null;
        target.bbupper = bbUpperVal;
        target.bbUpper = bbUpperVal;
        target.bbUpperBand = bbUpperVal;
        target.bblower = bbLowerVal;
        target.bbLower = bbLowerVal;
        target.bbLowerBand = bbLowerVal;
    }

    return target;
}

function appendMovingAverageFields(target, source = {}, config = {}) {
    if (!target || !source) return target;

    const maType = getConfiguredMovingAverageType(config);
    const allowSmoothing = maType !== "None";
    const allowBands = maType === "SMA + Bollinger Bands";

    const fieldAllowed = {
        smoothingMA: allowSmoothing,
        bbMiddle: allowBands,
        bbUpper: allowBands,
        bbLower: allowBands
    };

    ["smoothingMA", "bbMiddle", "bbUpper", "bbLower"].forEach((field) => {
        const value = getIndicatorField(source, field);
        const numeric = Number(value);
        if (fieldAllowed[field] && Number.isFinite(numeric)) {
            target[field] = numeric;
        } else {
            delete target[field];
        }
    });

    return target;
}

function hasConfiguredMovingAverageValue(row = {}, config = {}) {
    const maType = getConfiguredMovingAverageType(config);
    if (maType === "None") return false;

    const smoothingMA = Number(getIndicatorField(row, "smoothingMA"));
    if (!Number.isFinite(smoothingMA)) return false;

    if (maType !== "SMA + Bollinger Bands") return true;

    const bbUpper = Number(getIndicatorField(row, "bbUpper"));
    const bbLower = Number(getIndicatorField(row, "bbLower"));
    return Number.isFinite(bbUpper) && Number.isFinite(bbLower);
}

function sanitizeMovingAverageFields(row = {}, config = {}) {
    const obj = { ...row };
    return appendMovingAverageFields(obj, row, config);
}

function buildIndicatorResponseRow(type, row = {}, configPayload = {}) {
    const obj = sanitizeMovingAverageFields(row, configPayload);

    if (isSmaRibbonDistanceType(type)) {
        Object.assign(obj, row);
    }

    appendExtendedIndicatorFields(type, obj, row);
    if (isSmaRibbonDistanceType(type)) {
        obj.indicator = "SMA_RIBBON_DISTANCE";
        obj.indicatorName = "SMA Ribbon Price Distance Oscillator";
        obj.primaryValueKey = "compressionScore";
    }

    return obj;
}

function buildLiveStyleIndicatorDetailsRow(type, row = {}, configPayload = {}) {
    const indKey = String(type || "").toLowerCase();
    const latest = row || {};
    const val = getLiveIndicatorScalar(type, latest, configPayload);
    const timeFields = buildLiveIndicatorTimeFields(latest);

    const responseData = {
        ...latest,
        ...timeFields,
        receivedAt: latest.receivedAt || new Date().toISOString(),
        [indKey]: toIndicatorPayloadValue(val),
        last_traded_price: parseFloat(
            getPositiveNumber(
                latest.last_traded_price,
                latest.close
            ) || 0
        ),
        isLive: latest.isLive === true,
        source: latest.source || "database",
        status: latest.status ?? true
    };

    appendLiveIndicatorMovingAverageFields(responseData, latest, configPayload);
    appendExtendedIndicatorFields(type, responseData, latest);

    if (isVWAPType(type)) {
        appendVWAPFields(responseData, latest);
    }

    if (isBody915DNAType(type)) {
        appendBody915DNAFields(responseData, latest);
    }

    if (isMACDType(type)) {
        appendMACDFields(responseData, latest);
    }

    if (isPVOType(type)) {
        appendPVOFields(responseData, latest);
    }

    if (isCMFType(type)) {
        appendCMFFields(responseData, latest);
    }

    if (isBollingerBandsType(type)) {
        appendBollingerBandsFields(responseData, latest);
    }

    if (isKeltnerChannelsType(type)) {
        appendKeltnerChannelsFields(responseData, latest);
    }

    if (isDonchianChannelsType(type)) {
        appendDonchianChannelsFields(responseData, latest);
    }

    if (isIchimokuType(type)) {
        appendIchimokuFields(responseData, latest);
    }

    if (isVolatilityMomentumType(type)) {
        appendVolatilityMomentumFields(responseData, latest);
    }

    if (isSuperSmootherType(type)) {
        appendSuperSmootherFields(responseData, latest);
    }

    if (isHealthyBoxType(type)) {
        appendHealthyBoxFields(responseData, latest);
    }

    if (isHMA60BoxDistanceType(type)) {
        appendHMA60BoxDistanceFields(responseData, latest);
    }

    if (isSSLHybridType(type)) {
        appendSSLHybridFields(responseData, latest);
    }

    return responseData;
}

function buildLiveStyleIndicatorDetailsResponse(response = {}, type, configPayload = {}) {
    const data = Array.isArray(response.data)
        ? response.data.map((row) => buildLiveStyleIndicatorDetailsRow(type, row, configPayload))
        : [];

    return {
        ...response,
        isLive: false,
        source: response.source || "database",
        status: response.status ?? true,
        data,
    };
}

function buildSmaRibbonDistanceDetailsRow(row = {}) {
    const target = {
        time: row.time,
        value: getSmaRibbonDistanceScalar(row)
    };

    appendSmaRibbonDistanceFields(target, row);

    // Maintain alias for backwards compatibility if needed by frontend
    target.consecutiveTightBars = target.tightBarCount || 0;

    return target;
}

function buildSmaRibbonDistanceDetailsResponse(response = {}) {
    return {
        ...response,
        isLive: false,
        source: response.source || "database",
        status: response.status ?? true,
        data: Array.isArray(response.data)
            ? response.data.map(buildSmaRibbonDistanceDetailsRow)
            : [],
    };
}

function getLiveIndicatorStreamKey(symbol, type, interval, requestId = null) {
    return [
        normalizeTickSymbol(symbol),
        String(type || "").toUpperCase(),
        String(interval || "ONE_MINUTE").toUpperCase(),
        requestId ? String(requestId) : ""
    ].filter(Boolean).join("|");
}

function bumpLiveIndicatorRequestVersion(socket, streamKey) {
    socket.data.liveIndicatorRequestVersions = socket.data.liveIndicatorRequestVersions || new Map();
    const nextVersion = Number(socket.data.liveIndicatorRequestVersions.get(streamKey) || 0) + 1;
    socket.data.liveIndicatorRequestVersions.set(streamKey, nextVersion);
    return nextVersion;
}

function isLatestLiveIndicatorRequest(socket, streamKey, version) {
    return Number(socket.data.liveIndicatorRequestVersions?.get(streamKey) || 0) === version;
}

const indicatorConfigCache = new Map();

function saveIndicatorConfig(socketId, payload = {}) {
    if (!payload || typeof payload !== "object") return;
    const normalized = normalizeIndicatorPayload(payload);
    const targetId = normalized.id || normalized.requestId || normalized.instance_id || normalized.instanceId || normalized.indicatorId || null;
    const symbol = String(normalized.symbol || "").toUpperCase();
    const type = String(normalized.type || normalized.indicator || "").toUpperCase();
    const intervalMap = {
        "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "one_minute": "ONE_MINUTE",
        "3": "THREE_MINUTE", "3m": "THREE_MINUTE", "three_minute": "THREE_MINUTE",
        "5": "FIVE_MINUTE", "5m": "FIVE_MINUTE", "five_minute": "FIVE_MINUTE",
        "10": "TEN_MINUTE", "10m": "TEN_MINUTE", "ten_minute": "TEN_MINUTE",
        "15": "FIFTEEN_MINUTE", "15m": "FIFTEEN_MINUTE", "fifteen_minute": "FIFTEEN_MINUTE",
        "30": "THIRTY_MINUTE", "30m": "THIRTY_MINUTE", "thirty_minute": "THIRTY_MINUTE",
        "60": "ONE_HOUR", "1h": "ONE_HOUR", "one_hour": "ONE_HOUR",
        "day": "ONE_DAY", "1d": "ONE_DAY", "d": "ONE_DAY", "one_day": "ONE_DAY"
    };
    const finalInterval = intervalMap[String(normalized.interval || "").toLowerCase()] || normalized.interval || "ONE_MINUTE";

    const configToStore = { ...normalized, ...(normalized.body || {}) };
    delete configToStore.candles;
    delete configToStore.data;
    delete configToStore.rows;

    if (indicatorConfigCache.size > 2000) {
        const firstKey = indicatorConfigCache.keys().next().value;
        indicatorConfigCache.delete(firstKey);
    }

    if (targetId) {
        if (socketId) indicatorConfigCache.set(`${socketId}::${targetId}`, configToStore);
        indicatorConfigCache.set(`id::${targetId}`, configToStore);
    }
    if (symbol && type) {
        if (socketId) {
            indicatorConfigCache.set(`${socketId}::${symbol}::${type}::${finalInterval}`, configToStore);
            indicatorConfigCache.set(`${socketId}::${symbol}::${type}`, configToStore);
        }
        indicatorConfigCache.set(`global::${symbol}::${type}::${finalInterval}`, configToStore);
        indicatorConfigCache.set(`global::${symbol}::${type}`, configToStore);
    }
}

function getSavedIndicatorConfig(socketId, targetId, symbol, type, interval) {
    const sym = String(symbol || "").toUpperCase();
    const t = String(type || "").toUpperCase();
    const intv = String(interval || "").toUpperCase();

    if (socketId && targetId && indicatorConfigCache.has(`${socketId}::${targetId}`)) {
        return indicatorConfigCache.get(`${socketId}::${targetId}`);
    }
    if (targetId && indicatorConfigCache.has(`id::${targetId}`)) {
        return indicatorConfigCache.get(`id::${targetId}`);
    }
    if (socketId && sym && t && intv && indicatorConfigCache.has(`${socketId}::${sym}::${t}::${intv}`)) {
        return indicatorConfigCache.get(`${socketId}::${sym}::${t}::${intv}`);
    }
    if (sym && t && intv && indicatorConfigCache.has(`global::${sym}::${t}::${intv}`)) {
        return indicatorConfigCache.get(`global::${sym}::${t}::${intv}`);
    }
    if (sym && t && indicatorConfigCache.has(`global::${sym}::${t}`)) {
        return indicatorConfigCache.get(`global::${sym}::${t}`);
    }
    return {};
}

function clearMatchingLiveIndicatorSubscriptions(socketId, symbol, type, interval, requestId = null) {
    const socketSubs = store.indicatorSubscriptions.get(socketId);
    if (!socketSubs) return 0;

    const normalizedSymbol = normalizeTickSymbol(symbol);
    const normalizedType = String(type || "").toUpperCase();
    const normalizedInterval = String(interval || "ONE_MINUTE").toUpperCase();
    let removedCount = 0;

    for (const [key, sub] of socketSubs.entries()) {
        const subSymbol = normalizeTickSymbol(sub.symbol);
        const subType = String(sub.type || "").toUpperCase();
        const subInterval = String(sub.interval || "ONE_MINUTE").toUpperCase();

        if (subSymbol === normalizedSymbol && subType === normalizedType && subInterval === normalizedInterval) {
            if (requestId) {
                const subId = sub.id || sub.requestId || sub.instance_id || sub.instanceId || sub.indicatorId;
                if (subId === requestId || key.endsWith(`_${requestId}`) || key.includes(requestId)) {
                    socketSubs.delete(key);
                    removedCount += 1;
                }
            } else if (!sub.id && !sub.requestId && !sub.instance_id && !sub.instanceId && !sub.indicatorId) {
                socketSubs.delete(key);
                removedCount += 1;
            }
        }
    }

    if (removedCount > 0 && socketSubs.size === 0) {
        store.indicatorSubscriptions.delete(socketId);
    }
    return removedCount;
}

function parseExchangeTimeToMs(rawValue) {
    if (!rawValue) return Date.now();

    const numericValue = Number(rawValue);
    if (Number.isFinite(numericValue) && numericValue > 0) {
        return numericValue > 10000000000 ? numericValue : numericValue * 1000;
    }

    const match = String(rawValue).match(/^(\d{2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
    if (match) {
        const [, dd, mon, yyyy, hh, mm, ss] = match;
        const monthLookup = {
            JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
            JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
        };
        const monthIndex = monthLookup[mon.toUpperCase()];
        if (monthIndex !== undefined) {
            return Date.UTC(
                Number(yyyy),
                monthIndex,
                Number(dd),
                Number(hh),
                Number(mm),
                Number(ss)
            ) - (5.5 * 60 * 60 * 1000);
        }
    }

    let parseStr = String(rawValue);
    if (!parseStr.includes("T") && !parseStr.includes("Z") && !parseStr.includes("+")) {
        parseStr = `${parseStr} +05:30`;
    }

    const parsedNative = new Date(parseStr).getTime();
    if (Number.isFinite(parsedNative)) return parsedNative;

    return Date.now();
}

function getIndicatorIntervalMs(interval) {
    const intervalMinutesMap = {
        "ONE_MINUTE": 1,
        "THREE_MINUTE": 3,
        "FIVE_MINUTE": 5,
        "TEN_MINUTE": 10,
        "FIFTEEN_MINUTE": 15,
        "THIRTY_MINUTE": 30,
        "ONE_HOUR": 60,
        "ONE_DAY": 1440
    };
    return (intervalMinutesMap[interval] || 1) * 60 * 1000;
}

function getCandleTimeMs(candle = {}) {
    const rawTime = candle.timestamp ?? candle.time ?? candle.tickTime ?? candle.datetime;
    if (rawTime === undefined || rawTime === null) return null;

    const numeric = Number(rawTime);
    if (Number.isFinite(numeric) && numeric > 0) {
        return numeric > 10000000000 ? numeric : numeric * 1000;
    }

    const parsed = new Date(rawTime).getTime();
    return Number.isFinite(parsed) ? parsed : null;
}

function getPositiveFiniteNumber(...values) {
    for (const value of values) {
        const numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
    return null;
}

function isSaneLiveOhlcValue(value, ltp) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return false;
    if (!Number.isFinite(ltp) || ltp <= 0) return true;
    return numeric >= ltp * 0.2 && numeric <= ltp * 5;
}

function mergeCurrentTickIntoIndicatorCandles(candles = [], tick = {}, sub = {}) {
    if (!Array.isArray(candles) || candles.length === 0) return candles;

    const intervalMs = getIndicatorIntervalMs(sub.interval);
    const tickMs = parseExchangeTimeToMs(
        tick.exchange_timestamp ||
        tick.exchangeTimestamp ||
        tick.tickTime ||
        tick.last_update_time ||
        Date.now()
    );
    const bucketStartMs = Math.floor(tickMs / intervalMs) * intervalMs;
    const tokenKey = String(sub.token || tick.token || "").replace(/\"/g, "").trim();
    const symbolKey = String(sub.symbol || tick.symbol || "").toUpperCase();
    const exchangeKey = String(sub.exchange || tick.exchange || "NSE").toUpperCase();
    const latestMarketData =
        store.latestMarketData?.[`${symbolKey}:${exchangeKey}`] ||
        store.latestMarketData?.[symbolKey] ||
        null;
    const aggregatedLive = tokenKey
        ? getAggregatedLiveCandle({
            token: tokenKey,
            symbol: symbolKey,
            exchange: exchangeKey,
            interval: sub.interval,
            latestMarketData,
        })
        : null;
    const live = aggregatedLive || (tokenKey ? store.liveCandles[tokenKey] : null);

    const ltp = getPositiveFiniteNumber(
        tick.last_traded_price,
        tick.ltp,
        tick.close,
        latestMarketData?.last_traded_price,
        latestMarketData?.ltp,
        live?.close
    );
    if (!Number.isFinite(ltp) || ltp <= 0) return candles;

    const output = candles.map((candle) => ({ ...candle }));
    const lastIndex = output.length - 1;
    const last = output[lastIndex];
    const lastMs = getCandleTimeMs(last) || 0;
    const lastBucketMs = Math.floor(lastMs / intervalMs) * intervalMs;

    const liveOpen = Number(live?.open);
    const liveHigh = Number(live?.high);
    const liveLow = Number(live?.low);
    const liveVolume = Number(live?.volume);
    const tickVolume = Number(
        tick.volume ||
        tick.tradeVolume ||
        tick.trade_volume ||
        tick.total_traded_quantity ||
        tick.last_traded_quantity ||
        tick.last_trade_quantity ||
        0
    );

    const updateCandle = (target) => {
        const previousOpen = Number(target.open);
        const previousHigh = Number(target.high);
        const previousLow = Number(target.low);
        const previousVolume = Number(target.volume);

        target.timestamp = new Date(bucketStartMs);
        target.time = Math.floor(bucketStartMs / 1000);
        target.open = isSaneLiveOhlcValue(liveOpen, ltp)
            ? liveOpen
            : (isSaneLiveOhlcValue(previousOpen, ltp) ? previousOpen : ltp);
        target.high = Math.max(
            isSaneLiveOhlcValue(previousHigh, ltp) ? previousHigh : ltp,
            isSaneLiveOhlcValue(liveHigh, ltp) ? liveHigh : ltp,
            ltp
        );
        target.low = Math.min(
            isSaneLiveOhlcValue(previousLow, ltp) ? previousLow : ltp,
            isSaneLiveOhlcValue(liveLow, ltp) ? liveLow : ltp,
            ltp
        );
        target.close = ltp;
        target.volume = Math.max(
            Number.isFinite(previousVolume) ? previousVolume : 0,
            Number.isFinite(liveVolume) ? liveVolume : 0,
            Number.isFinite(tickVolume) ? tickVolume : 0
        );
        return target;
    };

    if (lastBucketMs === bucketStartMs) {
        output[lastIndex] = updateCandle(last);
    } else if (bucketStartMs > lastBucketMs) {
        output.push(updateCandle({
            symbol: sub.symbol,
            token: sub.token,
            exchange: sub.exchange,
            interval: sub.interval,
            open: isSaneLiveOhlcValue(liveOpen, ltp) ? liveOpen : getPositiveFiniteNumber(last.close, ltp),
            high: isSaneLiveOhlcValue(liveHigh, ltp) ? Math.max(liveHigh, ltp) : ltp,
            low: isSaneLiveOhlcValue(liveLow, ltp) ? Math.min(liveLow, ltp) : ltp,
            close: ltp,
            volume: 0
        }));
    }

    return output;
}

function toIstReadable(ms) {
    return new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
}

function buildRawTickFromApi(cleanSymbol, token, exchange, apiTick) {
    const ltp = parseFloat(apiTick?.ltp || apiTick?.last_traded_price || 0);
    const openPrice = parseFloat(apiTick?.open_price || apiTick?.open || 0) || ltp;
    const highPrice = parseFloat(apiTick?.high_price || apiTick?.high || 0) || ltp;
    const lowPrice = parseFloat(apiTick?.low_price || apiTick?.low || 0) || ltp;
    const closePrice = parseFloat(apiTick?.close_price || apiTick?.close || 0) || ltp;
    const exchangeMs = parseExchangeTimeToMs(
        apiTick?.exchTradeTime || apiTick?.exchange_timestamp || apiTick?.last_update_time
    );

    return {
        ...apiTick,
        token,
        symbol: cleanSymbol,
        exchange,
        last_traded_price: ltp.toFixed(2),
        close_price: closePrice.toFixed(2),
        open_price_day: openPrice.toFixed(2),
        high_price_day: highPrice.toFixed(2),
        low_price_day: lowPrice.toFixed(2),
        open: openPrice,
        high: highPrice,
        low: lowPrice,
        close: closePrice,
        volume: parseInt(apiTick?.tradeVolume || apiTick?.trade_volume || apiTick?.volume || 0, 10) || 0,
        percent_change: Number(apiTick?.percentChange || apiTick?.percent_change || apiTick?.pChange || 0).toFixed(2),
        exchange_timestamp: new Date(exchangeMs).toISOString(),
        last_update_time: new Date(exchangeMs).toISOString(),
        readable_timestamp: toIstReadable(exchangeMs),
        best_five_buy: (apiTick?.depth && apiTick.depth.buy) ? apiTick.depth.buy : (apiTick?.best5Buy || apiTick?.best_five_buy || []),
        best_five_sell: (apiTick?.depth && apiTick.depth.sell) ? apiTick.depth.sell : (apiTick?.best5Sell || apiTick?.best_five_sell || []),
        status: "live"
    };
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

function getBestFiveFromTick(rawTick = {}) {
    return {
        best_five_buy: normalizeBestFiveSide(firstNonEmptyArray(
            rawTick.best_five_buy,
            rawTick.bestFiveBuy,
            rawTick.best5Buy,
            rawTick.depth?.buy,
            rawTick.depth?.bids,
            rawTick.best_five?.buy
        )),
        best_five_sell: normalizeBestFiveSide(firstNonEmptyArray(
            rawTick.best_five_sell,
            rawTick.bestFiveSell,
            rawTick.best5Sell,
            rawTick.depth?.sell,
            rawTick.depth?.asks,
            rawTick.best_five?.sell
        ))
    };
}

function hasBestFiveDepth(rawTick = {}) {
    const bestFive = getBestFiveFromTick(rawTick);
    return bestFive.best_five_buy.length > 0 || bestFive.best_five_sell.length > 0;
}

function shouldAttemptLiveDepthFetch(cacheKey, now = Date.now()) {
    if (!store.liveDepthFetchLastAt) store.liveDepthFetchLastAt = new Map();
    const lastFetchAt = Number(store.liveDepthFetchLastAt.get(cacheKey) || 0);
    if (lastFetchAt && now - lastFetchAt < LIVE_DEPTH_REST_MIN_INTERVAL_MS) return false;
    store.liveDepthFetchLastAt.set(cacheKey, now);
    return true;
}

function getCachedMarketTick(cleanSymbol, exchange) {
    if (!store.latestMarketData || !cleanSymbol) return null;
    return (
        store.latestMarketData[`${cleanSymbol}:${exchange}`] ||
        store.latestMarketData[`${cleanSymbol}:NSE`] ||
        store.latestMarketData[cleanSymbol] ||
        null
    );
}

async function waitForBestFiveDepth(cleanSymbol, exchange, currentRawTick, timeoutMs = LIVE_DEPTH_WAIT_TIMEOUT_MS) {
    if (hasBestFiveDepth(currentRawTick) || timeoutMs <= 0) return currentRawTick;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const cachedTick = getCachedMarketTick(cleanSymbol, exchange);
        if (hasBestFiveDepth(cachedTick)) return cachedTick;
        await delay(100);
    }

    return currentRawTick;
}

async function ensureLiveTickFullSubscription(cleanSymbol, token, exchange) {
    if (!token || !store.wsClient) return false;

    const currentSubscribedMode = getSubscribedTokenMode(token);
    if (currentSubscribedMode >= 3) {
        console.log(`[Socket] ${cleanSymbol} (${token}) already subscribed. Skipping duplicate.`);
        return false;
    }

    const exchangeTypeMap = { "NSE": 1, "NFO": 2, "BSE": 4, "BFO": 8, "MCX": 5 };
    let segment = exchangeTypeMap[exchange] || 1;
    if (exchange === "NSE" && store.indices && store.indices.some(idx => idx.token === token)) {
        segment = 0; // IDX
    }

    try {
        console.log(`[Socket] Dynamically subscribing to ${cleanSymbol} (${token}) on Dhan WebSocket...`);
        const { Quote } = require('dhanhq');
        await store.wsClient.subscribeSymbols(Quote, [[segment, String(token)]]);

        recordSubscribedTokenMode(token, 3);
        console.log(`[Socket] Subscription successful: ${cleanSymbol} (${token}) in FULL mode!`);
        return currentSubscribedMode === 0;
    } catch (err) {
        console.error(`[Socket] Dynamic subscription failed for ${cleanSymbol}:`, err.message);
        return false;
    }
}

function sanitizeRawTickForPayload(rawTick = {}) {
    const raw = { ...(rawTick || {}) };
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

function buildCompactLiveRawPayload(rawTick = {}, fields = {}) {
    const fallbackLastPrice = compactNumber(
        rawTick.ltp ?? rawTick.last_traded_price ?? rawTick.close_price ?? rawTick.close,
        fields.close ?? null
    );

    return {
        datetime: fields.datetime || rawTick.exchange_timestamp || rawTick.exchTradeTime || rawTick.last_update_time || new Date().toISOString(),
        open: compactNumber(fields.open, fallbackLastPrice),
        high: compactNumber(fields.high, fallbackLastPrice),
        low: compactNumber(fields.low, fallbackLastPrice),
        close: compactNumber(fields.close, fallbackLastPrice),
        last_traded_price: compactNumber(fields.last_traded_price, fallbackLastPrice),
    };
}

function getSubscribedTokenMode(token) {
    const tokenKey = String(token || "");
    if (!tokenKey) return 0;

    const explicitMode = Number(store.subscribedTokenModes?.get(tokenKey) || 0);
    if (explicitMode > 0) return explicitMode;

    if (store.subscribedTokens?.has(tokenKey) || store.subscribedTokens?.has(token)) {
        return 2;
    }
    return 0;
}

function recordSubscribedTokenMode(token, mode) {
    const tokenKey = String(token || "");
    if (!tokenKey) return;
    if (!store.subscribedTokens) store.subscribedTokens = new Set();
    if (!store.subscribedTokenModes) store.subscribedTokenModes = new Map();

    store.subscribedTokens.add(tokenKey);
    store.subscribedTokenModes.set(
        tokenKey,
        Math.max(Number(store.subscribedTokenModes.get(tokenKey) || 0), mode)
    );
}

function removeSubscribedTokenMode(token) {
    const tokenKey = String(token || "");
    if (!tokenKey) return;
    store.subscribedTokens?.delete(tokenKey);
    store.subscribedTokens?.delete(token);
    store.subscribedTokenModes?.delete(tokenKey);
}

function upsertLiveCandleFromRawTick(rawTick) {
    const token = String(rawTick?.token || "");
    if (!token) return null;

    const ltp = parseFloat(rawTick?.ltp || rawTick?.last_traded_price || rawTick?.close || 0);
    if (!Number.isFinite(ltp) || ltp <= 0) return null;

    const totalVolume = parseInt(
        rawTick?.tradeVolume || rawTick?.trade_volume || rawTick?.volume || rawTick?.total_traded_quantity || 0,
        10
    ) || 0;
    return upsertLiveMinuteCandle({
        token,
        symbol: rawTick?.symbol || rawTick?.tradingSymbol,
        exchange: rawTick?.exchange,
        ltp,
        totalVolume,
        exchangeTime: rawTick?.exchange_timestamp || rawTick?.exchTradeTime || rawTick?.last_update_time,
        exchangeTimestamp: rawTick.exchange_timestamp,
        readableTimestamp: rawTick.readable_timestamp,
    });
}

function emitLivePayloads(cleanSymbol, token, exchange, rawTick, interval = LIVE_TICK_CHART_INTERVAL) {
    if (!io) return;

    const minuteCandle = upsertLiveCandleFromRawTick(rawTick) || store.liveCandles[String(token)] || {};
    const chartInterval = normalizeIndicatorInterval(interval || LIVE_TICK_CHART_INTERVAL);
    const candle = getLiveChartCandle({
        token: String(token),
        symbol: cleanSymbol,
        exchange,
        interval: chartInterval,
        latestMarketData: rawTick,
        fallbackCandle: minuteCandle,
    }) || minuteCandle || {};
    const fallbackPrice = parseFloat(rawTick?.ltp || rawTick?.last_traded_price || rawTick?.close || 0);
    const openPrice = Number(candle.open || rawTick?.open || rawTick?.open_price_day || fallbackPrice);
    const highPrice = Number(candle.high || rawTick?.high || rawTick?.high_price_day || fallbackPrice);
    const lowPrice = Number(candle.low || rawTick?.low || rawTick?.low_price_day || fallbackPrice);
    const closePrice = Number(candle.close || rawTick?.close || rawTick?.close_price || fallbackPrice);
    const exchangeMs = parseExchangeTimeToMs(
        rawTick?.exchange_timestamp || rawTick?.exchTradeTime || rawTick?.last_update_time
    );
    if (!isDhanLiveTickAllowed(exchangeMs, exchange)) return;

    const tickVolume = Number(candle.volume || rawTick?.volume || rawTick?.tradeVolume || 0);
    const bestFive = getBestFiveFromTick(rawTick);
    const overviewRaw = sanitizeRawTickForPayload(rawTick);
    const tickDatetime = rawTick.exchange_timestamp || rawTick.exchTradeTime || rawTick.last_update_time || new Date(exchangeMs).toISOString();
    const payloadRaw = buildCompactLiveRawPayload(rawTick, {
        datetime: tickDatetime,
        open: openPrice,
        high: highPrice,
        low: lowPrice,
        close: closePrice,
        last_traded_price: Number.isFinite(fallbackPrice) ? fallbackPrice : closePrice,
    });

    const stock = store.stocks.find((item) => item.name === cleanSymbol && item.segment === exchange)
        || store.stocks.find((item) => item.name === cleanSymbol);
    if (stock) {
        const lastPrice = parseFloat(rawTick?.last_traded_price || fallbackPrice || 0);
        const closeRef = parseFloat(rawTick?.close_price || rawTick?.close || 0);
        const rawChange = lastPrice - closeRef;
        const stockUpdate = {
            ...stock,
            ltp: Number.isFinite(lastPrice) ? lastPrice.toFixed(2) : "0.00",
            change: closeRef > 0 ? `${rawChange > 0 ? "+" : ""}${rawChange.toFixed(2)}` : "0.00",
            percent_change: closeRef > 0 ? ((rawChange / closeRef) * 100).toFixed(2) : "0.00",
            sentiment: lastPrice > closeRef ? "bullish" : lastPrice < closeRef ? "bearish" : "neutral"
        };
        io.emit(EVENTS.STOCK_UPDATE, stockUpdate);
    }

    const { findIndexConfig, isIndexSymbol } = require("../constants/stockSymbols");
    const isIdx = exchange === "IDX_I" || isIndexSymbol(cleanSymbol);

    const liveTickPayload = {
        token: String(token),
        symbol: cleanSymbol,
        symbolWithEq: isIdx ? cleanSymbol : (exchange === "NSE" ? `${cleanSymbol}-EQ` : cleanSymbol),
        exchange,
        receivedAt: new Date().toISOString(),
        data: {
            time: Math.floor(exchangeMs / 1000),
            tickTime: rawTick.exchange_timestamp || new Date(exchangeMs).toISOString(),
            readableTickTime: rawTick.readable_timestamp || toIstReadable(exchangeMs),
            open: openPrice,
            high: highPrice,
            low: lowPrice,
            close: closePrice,
            interval: candle.interval || chartInterval,
            last_traded_price: Number.isFinite(fallbackPrice) ? fallbackPrice : closePrice,
            volume: isIdx ? 0 : tickVolume
        },
        raw: payloadRaw
    };

    const overview = {
        ...overviewRaw,
        ...bestFive,
        open: openPrice,
        high: highPrice,
        low: lowPrice,
        close: closePrice,
        interval: candle.interval || chartInterval,
        volume: tickVolume,
        datetime: tickDatetime,
        exchange_feed_time: rawTick.exchFeedTime || rawTick.exchange_timestamp || tickDatetime,
        exchange_trade_time: rawTick.exchTradeTime || rawTick.exchange_timestamp || tickDatetime,
        last_traded_price: Number.isFinite(fallbackPrice) ? fallbackPrice : closePrice,
        lower_circuit: rawTick.lowerCircuit || rawTick.lower_circuit || 0,
        upper_circuit: rawTick.upperCircuit || rawTick.upper_circuit || 0,
        fiftytwo_week_low: rawTick["52WeekLow"] || rawTick.fiftytwo_week_low || 0,
        fiftytwo_week_high: rawTick["52WeekHigh"] || rawTick.fiftytwo_week_high || 0,
        total_buy_quantity: rawTick.totBuyQuan || rawTick.total_buy_quantity || 0,
        total_sell_quantity: rawTick.totSellQuan || rawTick.total_sell_quantity || 0,
        last_trade_quantity: rawTick.lastTradeQty || rawTick.last_trade_quantity || 0,
        open_interest: rawTick.opnInterest || rawTick.open_interest || 0,
        net_change: rawTick.netChange || rawTick.net_change || 0,
        percent_change: rawTick.percentChange || rawTick.percent_change || 0,
        day_high: Number(rawTick.high || rawTick.high_price_day || highPrice),
        day_low: Number(rawTick.low || rawTick.low_price_day || lowPrice),
        day_open: Number(rawTick.open || rawTick.open_price_day || openPrice),
        day_close: Number(rawTick.close || rawTick.close_price || closePrice),
    };

    const strategyPayload = {
        symbol: isIdx ? cleanSymbol : (exchange === "NSE" ? `${cleanSymbol}-EQ` : cleanSymbol),
        raw: payloadRaw,
        overview
    };

    emitToTickRoom(cleanSymbol, EVENTS.LIVE_TICK, liveTickPayload);
    emitToTickRoom(cleanSymbol, "liveticks", liveTickPayload);
    emitToTickRoom(cleanSymbol, EVENTS.STRATEGY_LIVE_TICK, strategyPayload);
}

function isDhanRestRateLimitError(error) {
    const text = `${error?.message || error?.response?.data?.message || error?.response?.data || error || ""}`.toLowerCase();
    return (
        error?.response?.status === 429 ||
        text.includes("429") ||
        text.includes("rate limit") ||
        text.includes("rate-limit") ||
        text.includes("too many requests") ||
        text.includes("access rate")
    );
}

function markActiveTickRestRateLimited(context = "active live tick REST fallback") {
    store.activeTickRestFailureCount = (store.activeTickRestFailureCount || 0) + 1;
    const cooldownMs = Math.min(
        ACTIVE_SYMBOL_REST_RATE_LIMIT_COOLDOWN_MS * Math.max(1, 2 ** (store.activeTickRestFailureCount - 1)),
        ACTIVE_SYMBOL_REST_RATE_LIMIT_MAX_COOLDOWN_MS
    );
    store.activeTickRestRateLimitedUntil = Date.now() + cooldownMs;
    console.warn(`[LivePoll] DhanHQ REST rate-limited ${context}. Cooling active fallback for ${Math.ceil(cooldownMs / 1000)}s.`);
}

function shouldSkipActiveRestPoll(cleanSymbol, entry, now = Date.now()) {
    if (!entry) return true;

    if (store.activeTickRestRateLimitedUntil > now) {
        if (!store.activeTickRestLastCooldownLogAt || now - store.activeTickRestLastCooldownLogAt > 60000) {
            store.activeTickRestLastCooldownLogAt = now;
            const retryAfterSeconds = Math.ceil((store.activeTickRestRateLimitedUntil - now) / 1000);
            console.warn(`[LivePoll] Active REST fallback paused for ~${retryAfterSeconds}s due DhanHQ rate limit.`);
        }
        return true;
    }

    if (entry.errorBackoffUntil && entry.errorBackoffUntil > now) return true;
    if (entry.lastRestPollAt && now - entry.lastRestPollAt < ACTIVE_SYMBOL_REST_MIN_INTERVAL_MS) return true;

    const raw =
        store.latestMarketData?.[`${cleanSymbol}:${entry.exchange}`] ||
        store.latestMarketData?.[cleanSymbol] ||
        null;
    const rawMs = raw ? parseExchangeTimeToMs(raw.exchange_timestamp || raw.exchangeTimestamp || raw.last_update_time || raw.tickTime) : 0;
    const websocketHealthyForSymbol =
        store.wsConnected &&
        store.lastTickTime &&
        now - store.lastTickTime <= ACTIVE_SYMBOL_WS_HEALTHY_MS &&
        rawMs &&
        now - rawMs <= ACTIVE_SYMBOL_WS_HEALTHY_MS;

    return Boolean(websocketHealthyForSymbol);
}

async function pollActiveSymbol(cleanSymbol) {
    const entry = liveSymbolPollers.get(cleanSymbol);
    if (!entry || entry.inFlight) return;
    const { isIndexSymbol: checkIsIndex } = require("../constants/stockSymbols");
    if (entry.exchange === "IDX_I" || checkIsIndex(cleanSymbol)) return;
    if (!isDhanLiveTickAllowed(Date.now(), entry.exchange)) return;
    const now = Date.now();
    if (shouldSkipActiveRestPoll(cleanSymbol, entry, now)) return;

    entry.inFlight = true;
    entry.lastRestPollAt = now;
    try {
        const resp = await smartApi.marketData({
            mode: 'FULL',
            exchangeTokens: { [entry.exchange]: [entry.token] }
        });
        const apiTick = resp?.data?.fetched?.[0];
        if (!apiTick) return;

        const rawTick = buildRawTickFromApi(cleanSymbol, entry.token, entry.exchange, apiTick);
        const livePrice = Number(rawTick.last_traded_price || rawTick.ltp || rawTick.close || 0);
        if (!Number.isFinite(livePrice) || livePrice <= 0) return;

        const signature = `${rawTick.last_traded_price}|${rawTick.exchange_timestamp}`;
        if (signature === entry.lastSignature) return;

        entry.lastSignature = signature;
        entry.failureCount = 0;
        entry.errorBackoffUntil = 0;
        store.activeTickRestFailureCount = 0;
        store.latestMarketData[`${cleanSymbol}:${entry.exchange}`] = rawTick;
        handleMasterWatchlistTickBroadcast(rawTick);
        emitLivePayloads(cleanSymbol, entry.token, entry.exchange, rawTick, entry.interval || LIVE_TICK_CHART_INTERVAL);
        handleIndicatorBroadcast(rawTick).catch((err) => {
            if (process.env.ENABLE_MARKET_DEBUG_LOGS === "true") {
                console.warn(`[LivePoll] Indicator fallback failed for ${cleanSymbol}:`, err.message);
            }
        });
    } catch (error) {
        if (isDhanRestRateLimitError(error)) {
            markActiveTickRestRateLimited(`${cleanSymbol} (${entry.exchange})`);
        } else {
            entry.failureCount = (entry.failureCount || 0) + 1;
            const backoffMs = Math.min(
                ACTIVE_SYMBOL_REST_RETRY_BASE_MS * entry.failureCount,
                ACTIVE_SYMBOL_REST_RETRY_MAX_MS
            );
            entry.errorBackoffUntil = Date.now() + backoffMs;
            console.warn(`[LivePoll] ${cleanSymbol} poll failed. Retrying after ${Math.ceil(backoffMs / 1000)}s:`, error.message);
        }
    } finally {
        entry.inFlight = false;
    }
}

function unregisterSocketLiveSymbol(socketId, cleanSymbol) {
    const socketSymbols = socketToLiveSymbols.get(socketId);
    const normalizedSymbol = normalizeTickSymbol(cleanSymbol);
    if (socketSymbols) {
        socketSymbols.delete(normalizedSymbol);
        if (socketSymbols.size === 0) {
            socketToLiveSymbols.delete(socketId);
        }
    }

    const poller = liveSymbolPollers.get(normalizedSymbol);
    if (!poller) return;

    poller.socketIds.delete(socketId);
    // console.log(`[Socket Sub] Socket ${socketId} unsubscribed from ${cleanSymbol}. Remaining watchers: ${poller.socketIds.size}`);

    if (poller.socketIds.size === 0) {
        // console.log(`[Socket Sub] LAST subscriber left for ${cleanSymbol}. Cleaning up tracking.`);
        clearInterval(poller.intervalId);
        liveSymbolPollers.delete(normalizedSymbol);

        // Clean up only subscriptions opened by this live-tick watcher.
        if (poller.wsSubscribedForLiveTick && store.wsClient && store.subscribedTokens && store.subscribedTokens.has(poller.token)) {
            const exchangeTypeMap = { "NSE": 1, "NFO": 2, "BSE": 4, "BFO": 8, "MCX": 5 };
            let segment = exchangeTypeMap[poller.exchange] || 1;
            if (poller.exchange === "NSE" && store.indices && store.indices.some(idx => idx.token === poller.token)) {
                segment = 0; // IDX
            }

            (async () => {
                try {
                    console.log(`[Socket] Dynamically unsubscribing from ${cleanSymbol} (${poller.token}) on Dhan WebSocket...`);
                    const { Quote } = require('dhanhq');
                    await store.wsClient.unsubscribe(Quote, [[segment, String(poller.token)]]);
                    removeSubscribedTokenMode(poller.token);
                    console.log(`[Socket] Unsubscribed WebSocket for ${cleanSymbol} (${poller.token}) as no users are watching.`);
                } catch (err) {
                    console.error(`[Socket] Dynamic unsubscription failed for ${cleanSymbol}:`, err.message);
                }
            })();
        }
    }
}

function registerSocketLiveSymbol(socketId, cleanSymbol, token, exchange, options = {}) {
    const normalizedSymbol = normalizeTickSymbol(cleanSymbol);
    const interval = normalizeIndicatorInterval(options.interval || LIVE_TICK_CHART_INTERVAL);
    const previousSymbols = socketToLiveSymbols.get(socketId);
    if (previousSymbols) {
        for (const previousSymbol of previousSymbols) {
            if (previousSymbol !== normalizedSymbol) {
                unregisterSocketLiveSymbol(socketId, previousSymbol);
            }
        }
    }

    let socketSymbols = socketToLiveSymbols.get(socketId);
    if (!socketSymbols) {
        socketSymbols = new Set();
        socketToLiveSymbols.set(socketId, socketSymbols);
    }
    socketSymbols.add(normalizedSymbol);

    let poller = liveSymbolPollers.get(normalizedSymbol);
    const isNew = !poller;
    if (isNew) {
        // console.log(`[Socket Sub] FIRST subscriber for ${cleanSymbol}. Initiating WebSocket subscription.`);
        poller = {
            token: String(token),
            exchange,
            interval,
            socketIds: new Set(),
            inFlight: false,
            lastSignature: null,
            wsSubscribedForLiveTick: Boolean(options.wsSubscribedForLiveTick),
            intervalId: setInterval(() => {
                pollActiveSymbol(normalizedSymbol);
            }, LIVE_SYMBOL_POLL_INTERVAL_MS)
        };
        liveSymbolPollers.set(normalizedSymbol, poller);
    } else {
        // console.log(`[Socket Sub] Symbol ${cleanSymbol} already tracked. Sharing live feed with Socket ${socketId}.`);
    }

    poller.token = String(token);
    poller.exchange = exchange;
    poller.interval = interval;
    poller.wsSubscribedForLiveTick = poller.wsSubscribedForLiveTick || Boolean(options.wsSubscribedForLiveTick);
    poller.socketIds.add(socketId);
    hydrateLiveTickHistoricalCandles({
        symbol: normalizedSymbol,
        token,
        exchange,
        interval,
    });
    // console.log(`[Socket Sub] Socket ${socketId} registered for ${cleanSymbol}. Total active watchers: ${poller.socketIds.size}`);

    pollActiveSymbol(normalizedSymbol);
}

/**
 * Main Socket Connection Handler
 */
const connectSocket = (server) => {
    io = new Server(server, {
        cors: { origin: "*" },
        maxHttpBufferSize: 1e7, // 10MB for large historical data
        pingTimeout: 60000,     // 60 seconds ping timeout to prevent disconnects on slow connections
        pingInterval: 25000     // 25 seconds ping interval
    });
    global.socketIoInstance = io;

    io.engine.on("connection_error", (err) => {
        // Skip common harmless logs caused by tab reloads or client navigations during handshake upgrades
        if (err.code === 3 || err.message === "transport close" || String(err.message).toLowerCase().includes("closed before")) {
            return;
        }
        console.warn(
            `[Socket] Engine connection error: code=${err.code || "n/a"} message=${err.message || "n/a"} transport=${err.context?.transport || "n/a"}`
        );
    });

    io.on("connection", (socket) => {
        // Extract userId from frontend query or auth to join private room
        const userId = socket.handshake.query.userId || (socket.handshake.auth && socket.handshake.auth.userId) || "anonymous";
        socket.join(String(userId));
        console.log(
            `[Socket] Client connected: ${socket.id} (User ID: ${userId}, transport=${socket.conn.transport.name}, origin=${socket.handshake.headers.origin || "n/a"})`
        );

        socketAlerts.set(socket.id, { threshold: null, interval: '5m' });

        // --- 1. INITIAL DATA EVENTS ---
        const getFormattedStocks = () => {
            return store.stocks.map(s => {
                const key = `${s.name}:${s.segment}`;
                const liveData = store.latestMarketData[key] || {};
                const ltp = parseFloat(liveData.last_traded_price || 0);
                const close = parseFloat(liveData.close_price || 0);
                const rawChange = ltp - close;
                const changeStr = close > 0 ? (rawChange > 0 ? "+" : "") + rawChange.toFixed(2) : "0.00";
                const pChange = close > 0 ? ((rawChange / close) * 100).toFixed(2) : "0.00";
                return {
                    ...s,
                    ltp: liveData.last_traded_price || "0.00",
                    change: changeStr,
                    percent_change: pChange,
                    sentiment: liveData.sentiment || "neutral"
                };
            });
        };

        socket.emit("msg", "this is klypto trading view");
        socket.emit("marketSnapshot", Object.values(require('./marketStore').latestMarketData));
        socket.emit(EVENTS.STOCKS_LIST, getFormattedStocks());
        try {
            const { getAllIndices } = require('./indicesSocketService');
            socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            socket.emit('indices_snapshot', getAllIndices());
        } catch (e) {
            console.warn('[Socket] Could not emit indices snapshot on connection:', e.message);
        }
        try {
            const {
                readReplayablePredictionStatus,
                readReplayablePredictionResults
            } = require('./prediction_engine/send_predictions');
            const latestPredictionStatus = readReplayablePredictionStatus();
            if (latestPredictionStatus) {
                const replayPayload = {
                    ...latestPredictionStatus,
                    replay: true,
                    is_replay: true,
                    should_reset_ui: false
                };
                socket.emit(EVENTS.AI_PREDICTION_STATUS, replayPayload);
                console.log(
                    `[Socket] Replayed ${EVENTS.AI_PREDICTION_STATUS} to ${socket.id}: phase=${replayPayload.phase || "unknown"}, status=${replayPayload.status || "unknown"}, run_key=${replayPayload.run_key || replayPayload.run_date || "n/a"}`
                );
            } else {
                console.log(`[Socket] No active/replayable ${EVENTS.AI_PREDICTION_STATUS} status for ${socket.id}.`);
            }

            const latestPredictionResults = readReplayablePredictionResults();
            const replayResults = Array.isArray(latestPredictionResults?.results)
                ? latestPredictionResults.results
                : [];
            const replayResultsStatus = String(latestPredictionResults?.status || latestPredictionStatus?.status || "").toLowerCase();
            const shouldReplayPredictionResults =
                replayResults.length > 0 &&
                (replayResultsStatus === "running" || PREDICTION_REPLAY_DONE_RESULTS_ON_CONNECT);

            if (shouldReplayPredictionResults) {
                replayResults.forEach((result) => {
                    socket.emit(EVENTS.AI_PREDICTION_RESULT, {
                        ...result,
                        replay: true,
                        is_replay: true
                    });
                });
                console.log(
                    `[Socket] Replayed ${replayResults.length} ${EVENTS.AI_PREDICTION_RESULT} event(s) to ${socket.id}: date=${latestPredictionResults.date || "unknown"}, status=${latestPredictionResults.status || "unknown"}`
                );
            } else if (replayResults.length > 0) {
                console.log(
                    `[Socket] Skipped completed ${EVENTS.AI_PREDICTION_RESULT} replay for ${socket.id}: ` +
                    `status=${latestPredictionResults.status || "unknown"}, results=${replayResults.length}.`
                );
            }
        } catch (err) {
            console.warn("[Socket] Could not replay latest AI prediction state:", err.message);
        }

        socket.on(EVENTS.GET_ALL_STOCKS, () => {
            socket.emit(EVENTS.STOCKS_LIST, getFormattedStocks());
        });

        socket.on(EVENTS.GET_ALL_INDICES, () => {
            try {
                const { getAllIndices } = require('./indicesSocketService');
                socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            } catch (e) {
                console.warn('[Socket] Could not emit indices on GET_ALL_INDICES:', e.message);
            }
        });

        socket.on('getAllIndices', () => {
            try {
                const { getAllIndices } = require('./indicesSocketService');
                socket.emit(EVENTS.INDICES_LIST, getAllIndices());
            } catch (e) {
                console.warn('[Socket] Could not emit indices on getAllIndices:', e.message);
            }
        });

        socket.on('get_indices', () => {
            try {
                const { getAllIndices } = require('./indicesSocketService');
                socket.emit(EVENTS.INDICES_LIST, getAllIndices());
                socket.emit('indices_snapshot', getAllIndices());
            } catch (e) {
                console.warn('[Socket] Could not emit indices on get_indices:', e.message);
            }
        });

        socket.on(EVENTS.GET_LIVE_TICK, async (payload) => {
            try {
                const requestPayload = normalizeSocketRequestPayload(payload);
                const symbol = requestPayload?.symbol?.toUpperCase();
                const requestedExchange = String(requestPayload?.exchange || "").toUpperCase();
                const liveChartInterval = normalizeIndicatorInterval(requestPayload?.interval || LIVE_TICK_CHART_INTERVAL);
                console.log(`[Socket] GET_LIVE_TICK requested for symbol: ${symbol}`);
                if (!symbol) return;

                let cleanSymbol = normalizeTickSymbol(symbol);

                // Leave previous tick rooms to only subscribe to the newly selected symbol
                for (const room of socket.rooms) {
                    if (room.startsWith("tick_")) {
                        socket.leave(room);
                    }
                }

                // Check if requested symbol is an INDEX
                const { findIndexConfig: findIndexCfg } = require("../constants/stockSymbols");
                const indexMatch = findIndexCfg(cleanSymbol);
                if (indexMatch) {
                    const roomName = `tick_${indexMatch.name}`;
                    socket.join(roomName);

                    const { getAllIndices } = require('./indicesSocketService');
                    const allIndices = getAllIndices();
                    const indexState = allIndices.find(i => i.token === indexMatch.token || i.name === indexMatch.name) || {};

                    const now = new Date();
                    const ltpNum = parseFloat(indexState.ltp || 0);
                    const openNum = parseFloat(indexState.open || ltpNum);
                    const highNum = parseFloat(indexState.high || ltpNum);
                    const lowNum = parseFloat(indexState.low || ltpNum);
                    const closeNum = parseFloat(indexState.close || ltpNum);
                    const changeStr = indexState.change || (ltpNum > 0 && closeNum > 0 ? ((ltpNum - closeNum) > 0 ? "+" : "") + (ltpNum - closeNum).toFixed(2) : "0.00");
                    const diff = ltpNum - closeNum;
                    const pChangeStr = indexState.percentChange || (closeNum > 0 ? ((diff / closeNum) * 100).toFixed(2) + "%" : "0.00%");

                    const tickTimeIso = indexState.updatedAt || now.toISOString();
                    const tickTimeMs = new Date(tickTimeIso).getTime();
                    const readableTickTime = new Date(tickTimeMs).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });

                    const liveTickPayload = {
                        token: indexMatch.token,
                        dhanToken: indexMatch.dhanToken,
                        symbol: indexMatch.name,
                        symbolWithEq: indexMatch.name,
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
                            interval: liveChartInterval || "FIVE_MINUTE",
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

                    const fullOverview = {
                        symbolToken: indexMatch.token,
                        token: indexMatch.token,
                        dhanToken: indexMatch.dhanToken,
                        tradingSymbol: indexMatch.name,
                        symbol: indexMatch.name,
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
                        interval: liveChartInterval || "FIVE_MINUTE",
                        datetime: tickTimeIso,
                        exchange_feed_time: tickTimeIso,
                        exchange_trade_time: tickTimeIso,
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
                    };

                    socket.emit(EVENTS.LIVE_TICK, liveTickPayload);
                    socket.emit("liveticks", liveTickPayload);
                    socket.emit(EVENTS.STRATEGY_LIVE_TICK, {
                        symbol: indexMatch.name,
                        raw: liveTickPayload.raw,
                        overview: fullOverview
                    });
                    console.log(`[Socket] Emitted uniform instant index tick for ${indexMatch.name} (LTP: ${ltpNum})`);
                    return;
                }

                const exchangeTokenKey = requestedExchange && requestedExchange !== "NSE"
                    ? `${cleanSymbol}_${requestedExchange}`
                    : null;
                let token = store.symbolToTokenMaster && (
                    (exchangeTokenKey && store.symbolToTokenMaster[exchangeTokenKey]) ||
                    store.symbolToTokenMaster[cleanSymbol] ||
                    store.symbolToTokenMaster[`${cleanSymbol}:NSE`]
                );
                console.log(`[Socket] Resolved token for ${cleanSymbol}: ${token}`);
                let actualExchange = token ? (store.tokenToExchange[token] || requestedExchange || 'NSE') : (requestedExchange || 'NSE');
                if (!token) {
                    const compactSymbol = cleanSymbol.replace(/\s+/g, "");
                    const derivativeMatch = (store.nfoMasterData || []).find((instrument) => {
                        const instrumentSymbol = String(instrument.symbol || "").toUpperCase();
                        const compactInstrumentSymbol = instrumentSymbol.replace(/\s+/g, "");
                        const exchangeMatches = !requestedExchange || instrument.exch_seg === requestedExchange;
                        return exchangeMatches && (
                            instrumentSymbol === cleanSymbol ||
                            compactInstrumentSymbol === compactSymbol
                        );
                    });
                    if (derivativeMatch) {
                        token = derivativeMatch.token;
                        actualExchange = derivativeMatch.exch_seg || requestedExchange || "NFO";
                        store.symbolToTokenMaster[cleanSymbol] = token;
                        store.tokenToName[token] = derivativeMatch.symbol || cleanSymbol;
                        store.tokenToExchange[token] = actualExchange;
                        cleanSymbol = normalizeTickSymbol(store.tokenToName[token]);
                        console.log(`[Socket] Resolved derivative token for ${cleanSymbol}: ${token} (${actualExchange})`);
                    }
                }
                if (token) {
                    store.tokenToName[token] = store.tokenToName[token] || cleanSymbol;
                    store.tokenToExchange[token] = store.tokenToExchange[token] || actualExchange;
                }
                socket.join(getTickRoomName(cleanSymbol));
                const wsSubscribedForLiveTick = ensureLiveTickFullSubscription(cleanSymbol, token, actualExchange);

                // 1. FAST EMIT FROM CACHE IMMEDIATELY (Only if market is open, else force API fetch to get latest snapshot)
                const { isAnyMarketOpen } = require('./webSocketService');
                const marketOpen = isAnyMarketOpen();

                let rawTick = null;
                if (marketOpen) {
                    rawTick = getCachedMarketTick(cleanSymbol, actualExchange);
                }

                // If not in cache (or market is closed), we MUST fetch it from DhanHQ API so frontend gets at least the last known price!
                if (!rawTick && token && store.activeTickRestRateLimitedUntil <= Date.now()) {
                    try {
                        const exchange = actualExchange;
                        const resp = await smartApi.marketData({ mode: 'FULL', exchangeTokens: { [exchange]: [token] } });
                        if (resp && resp.data && resp.data.fetched && resp.data.fetched.length > 0) {
                            let apiTick = resp.data.fetched[0];

                            const ltp = parseFloat(apiTick.ltp || apiTick.last_traded_price || 0);
                            const openPrice = parseFloat(apiTick.open_price || apiTick.open || 0) || ltp;
                            const highPrice = parseFloat(apiTick.high_price || apiTick.high || 0) || ltp;
                            const lowPrice = parseFloat(apiTick.low_price || apiTick.low || 0) || ltp;
                            const closePrice = parseFloat(apiTick.close_price || apiTick.close || 0) || ltp;

                            // Map API format to exactly match WebSocket format
                            rawTick = {
                                ...apiTick,
                                last_traded_price: ltp,
                                exchange_timestamp: apiTick.exchTradeTime || apiTick.exchange_timestamp || new Date().toISOString(),
                                last_update_time: apiTick.exchTradeTime || apiTick.last_update_time || new Date().toISOString(),
                                open: openPrice,
                                high: highPrice,
                                low: lowPrice,
                                close: closePrice,
                                volume: apiTick.trade_volume || apiTick.volume || 0,
                                percent_change: apiTick.percent_change || apiTick.pChange || 0,
                                best_five_buy: (apiTick.depth && apiTick.depth.buy) ? apiTick.depth.buy : (apiTick.best5Buy || apiTick.best_five_buy || []),
                                best_five_sell: (apiTick.depth && apiTick.depth.sell) ? apiTick.depth.sell : (apiTick.best5Sell || apiTick.best_five_sell || []),
                                token: token,
                                symbol: symbol,
                                exchange: exchange
                            };
                            console.log(`[Socket] Fetched rawTick from API for ${symbol} (Market Open: ${marketOpen})`);
                        }
                    } catch (e) {
                        if (isDhanRestRateLimitError(e)) {
                            markActiveTickRestRateLimited(`GET_LIVE_TICK ${symbol}`);
                        }
                        console.warn(`[Socket] GET_LIVE_TICK DhanHQ fetch failed for ${symbol}:`, e.message);
                    }
                } else if (!rawTick && token) {
                    const retryAfterSeconds = Math.ceil((store.activeTickRestRateLimitedUntil - Date.now()) / 1000);
                    console.warn(`[Socket] GET_LIVE_TICK REST fallback paused for ${symbol}; retry after ~${retryAfterSeconds}s.`);
                }

                if (
                    rawTick &&
                    token &&
                    !hasBestFiveDepth(rawTick) &&
                    store.activeTickRestRateLimitedUntil <= Date.now() &&
                    shouldAttemptLiveDepthFetch(`${cleanSymbol}:${actualExchange}`)
                ) {
                    try {
                        const exchange = actualExchange;
                        const resp = await smartApi.marketData({ mode: 'FULL', exchangeTokens: { [exchange]: [token] } });
                        const apiTick = resp?.data?.fetched?.[0];
                        if (apiTick) {
                            const apiRawTick = buildRawTickFromApi(cleanSymbol, token, exchange, apiTick);
                            rawTick = {
                                ...rawTick,
                                ...apiRawTick,
                                best_five_buy: apiRawTick.best_five_buy,
                                best_five_sell: apiRawTick.best_five_sell
                            };
                            store.latestMarketData[`${cleanSymbol}:${exchange}`] = rawTick;
                            store.activeTickRestFailureCount = 0;
                            console.log(`[Socket] Enriched ${symbol} live tick with FULL depth from DhanHQ REST.`);
                        }
                    } catch (e) {
                        if (isDhanRestRateLimitError(e)) {
                            markActiveTickRestRateLimited(`GET_LIVE_TICK depth ${symbol}`);
                        }
                        console.warn(`[Socket] GET_LIVE_TICK depth enrichment failed for ${symbol}:`, e.message);
                    }
                }

                if (rawTick && token && !hasBestFiveDepth(rawTick)) {
                    rawTick = await waitForBestFiveDepth(cleanSymbol, actualExchange, rawTick);
                }

                // Check if symbol is an Index from in-memory state
                if ((!rawTick || parseFloat(rawTick.last_traded_price || 0) === 0) && cleanSymbol) {
                    try {
                        const { getAllIndices } = require('./indicesSocketService');
                        const indexMatch = getAllIndices().find(i =>
                            i.name === cleanSymbol ||
                            i.symbol.toUpperCase() === cleanSymbol ||
                            i.name.replace(/\s+/g, '') === cleanSymbol.replace(/\s+/g, '')
                        );
                        if (indexMatch && indexMatch.ltp) {
                            rawTick = {
                                last_traded_price: indexMatch.ltp,
                                open: indexMatch.open || indexMatch.ltp,
                                high: indexMatch.high || indexMatch.ltp,
                                low: indexMatch.low || indexMatch.ltp,
                                close: indexMatch.close || indexMatch.ltp,
                                volume: 0,
                                percent_change: parseFloat(indexMatch.percentChange || 0),
                                change: indexMatch.change,
                                exchange_timestamp: indexMatch.updatedAt || new Date().toISOString(),
                                exchange: 'IDX_I',
                                best_five_buy: [],
                                best_five_sell: [],
                                token: indexMatch.token,
                                symbol: indexMatch.name
                            };
                        }
                    } catch (idxErr) { }
                }

                // If not in cache and not an index, use database historical candle as fallback
                const isIndexSym = cleanSymbol.includes("NIFTY") || cleanSymbol.includes("SENSEX") || cleanSymbol.includes("BANKEX") || cleanSymbol.includes("FINNIFTY");
                if ((!rawTick || parseFloat(rawTick.last_traded_price || 0) === 0) && cleanSymbol && !isIndexSym) {
                    try {
                        const { Candle } = require('../models');
                        const lastCandle = await Candle.findOne({
                            where: { symbol: cleanSymbol },
                            order: [['timestamp', 'DESC']]
                        });
                        if (lastCandle) {
                            console.log(`[Socket] Found DB fallback candle for ${cleanSymbol}: ltp=${lastCandle.close}`);
                            const ltp = parseFloat(lastCandle.close || 0);
                            rawTick = {
                                last_traded_price: ltp,
                                open: parseFloat(lastCandle.open || ltp),
                                high: parseFloat(lastCandle.high || ltp),
                                low: parseFloat(lastCandle.low || ltp),
                                close: parseFloat(lastCandle.close || ltp),
                                volume: parseFloat(lastCandle.volume || 0),
                                percent_change: 0,
                                exchange_timestamp: lastCandle.timestamp ? new Date(lastCandle.timestamp).toISOString() : new Date().toISOString(),
                                exchange: store.tokenToExchange[token] || 'NSE',
                                best_five_buy: [],
                                best_five_sell: [],
                                token: token,
                                symbol: symbol
                            };
                        }
                    } catch (dbErr) {
                        console.error(`[Socket] DB fallback candle fetch error for ${cleanSymbol}:`, dbErr.message);
                    }
                }

                if (!rawTick) {
                    const fallbackExchange = store.tokenToExchange[token] || 'NSE';
                    rawTick = {
                        last_traded_price: 0,
                        open: 0, high: 0, low: 0, close: 0,
                        exchange_timestamp: new Date().toISOString(),
                        exchange: fallbackExchange,
                        best_five_buy: [],
                        best_five_sell: []
                    };
                }

                // Save to cache so webSocketService can preserve depth across Mode 2 ticks
                if (rawTick.exchange && cleanSymbol) {
                    store.latestMarketData[`${cleanSymbol}:${rawTick.exchange}`] = rawTick;
                    handleMasterWatchlistTickBroadcast(rawTick);
                }

                if (token) {
                    await Promise.race([
                        hydrateLiveTickHistoricalCandles({
                            symbol: cleanSymbol,
                            token,
                            exchange: rawTick.exchange || actualExchange,
                            interval: liveChartInterval,
                        }),
                        new Promise((resolve) => setTimeout(resolve, LIVE_TICK_HISTORICAL_HYDRATE_WAIT_MS)),
                    ]);
                }

                if (token) {
                    upsertLiveCandleFromRawTick({
                        ...rawTick,
                        token,
                        exchange: rawTick.exchange || actualExchange,
                    });
                }
                const minuteCandle = store.liveCandles[token] || {};
                const candle = getLiveChartCandle({
                    token,
                    symbol: cleanSymbol,
                    exchange: rawTick.exchange || actualExchange,
                    interval: liveChartInterval,
                    latestMarketData: rawTick,
                    fallbackCandle: minuteCandle,
                }) || minuteCandle || {};
                const fallbackPrice = parseFloat(rawTick.last_traded_price || rawTick.close_price || rawTick.close || 0);

                const openPriceRaw = candle.open || rawTick.open || rawTick.open_price || fallbackPrice;
                const highPriceRaw = candle.high || rawTick.high || rawTick.high_price || fallbackPrice;
                const lowPriceRaw = candle.low || rawTick.low || rawTick.low_price || fallbackPrice;
                const closePriceRaw = candle.close || rawTick.close || rawTick.close_price || fallbackPrice;

                let openPriceVal = parseFloat(openPriceRaw || 0) || fallbackPrice;
                let highPriceVal = parseFloat(highPriceRaw || 0) || fallbackPrice;
                let lowPriceVal = parseFloat(lowPriceRaw || 0) || fallbackPrice;
                let closePriceVal = parseFloat(closePriceRaw || 0) || fallbackPrice;

                if (fallbackPrice > 0 && liveTickExchange !== "IDX_I") {
                    if (Math.abs(openPriceVal - fallbackPrice) / fallbackPrice > 0.4) openPriceVal = fallbackPrice;
                    if (Math.abs(highPriceVal - fallbackPrice) / fallbackPrice > 0.4) highPriceVal = Math.max(fallbackPrice, parseFloat(rawTick.high || rawTick.high_price_day || fallbackPrice));
                    if (Math.abs(lowPriceVal - fallbackPrice) / fallbackPrice > 0.4) lowPriceVal = Math.min(fallbackPrice, parseFloat(rawTick.low || rawTick.low_price_day || fallbackPrice));
                    if (Math.abs(closePriceVal - fallbackPrice) / fallbackPrice > 0.4) closePriceVal = fallbackPrice;
                }

                const filterTick = {
                    "open": openPriceVal,
                    "high": highPriceVal,
                    "low": lowPriceVal,
                    "close": closePriceVal,
                    "interval": candle.interval || liveChartInterval,
                    "volume": candle.volume || rawTick.volume || rawTick.trade_volume || 0,
                    "datetime": rawTick.exchange_timestamp || rawTick.exchTradeTime || rawTick.last_update_time || new Date().toISOString()
                };

                const bestFive = getBestFiveFromTick(rawTick);
                const overviewRaw = sanitizeRawTickForPayload(rawTick);
                const fullOverview = {
                    ...overviewRaw,
                    ...bestFive,
                    ...filterTick,
                    exchange_feed_time: rawTick.exchFeedTime || rawTick.exchange_timestamp || new Date().toISOString(),
                    exchange_trade_time: rawTick.exchTradeTime || rawTick.exchange_timestamp || new Date().toISOString(),
                    lower_circuit: rawTick.lowerCircuit || rawTick.lower_circuit || 0,
                    upper_circuit: rawTick.upperCircuit || rawTick.upper_circuit || 0,
                    fiftytwo_week_low: rawTick['52WeekLow'] || rawTick.fiftytwo_week_low || 0,
                    fiftytwo_week_high: rawTick['52WeekHigh'] || rawTick.fiftytwo_week_high || 0,
                    total_buy_quantity: rawTick.totBuyQuan || rawTick.total_buy_quantity || 0,
                    total_sell_quantity: rawTick.totSellQuan || rawTick.total_sell_quantity || 0,
                    best_five_buy: bestFive.best_five_buy,
                    best_five_sell: bestFive.best_five_sell,
                    last_trade_quantity: rawTick.lastTradeQty || rawTick.last_trade_quantity || 0,
                    volume: rawTick.tradeVolume || rawTick.vol_traded || rawTick.volume || rawTick.total_traded_quantity || 0,
                    open_interest: rawTick.opnInterest || rawTick.open_interest || 0,
                    net_change: rawTick.netChange || rawTick.net_change || 0,
                    percent_change: rawTick.percentChange || rawTick.percent_change || 0,
                    last_traded_price: parseFloat(rawTick.ltp || rawTick.last_traded_price || 0) || fallbackPrice,
                    day_high: parseFloat(rawTick.high || rawTick.high_price_day || rawTick.high_price || 0) || fallbackPrice,
                    day_low: parseFloat(rawTick.low || rawTick.low_price_day || rawTick.low_price || 0) || fallbackPrice,
                    day_open: parseFloat(rawTick.open || rawTick.open_price_day || rawTick.open_price || 0) || fallbackPrice,
                    day_close: parseFloat(rawTick.close || rawTick.close_price || 0) || fallbackPrice
                };

                const rawInstantTickTimeMs = (() => {
                    const rawValue = rawTick.exchange_timestamp || rawTick.exchTradeTime || rawTick.last_update_time;
                    const parsed = Number(rawValue);
                    if (Number.isFinite(parsed) && parsed > 0) {
                        return parsed > 10000000000 ? parsed : parsed * 1000;
                    }
                    if (rawValue) {
                        const dt = new Date(rawValue).getTime();
                        if (Number.isFinite(dt)) return dt;
                    }
                    return candle.minute || Date.now();
                })();

                const liveTickExchange = rawTick.exchange || store.tokenToExchange[token] || actualExchange || "NSE";
                const instantEmitMs = Date.now();
                const instantTickTimeMs = (
                    Number.isFinite(rawInstantTickTimeMs) &&
                    instantEmitMs - rawInstantTickTimeMs <= ACTIVE_SYMBOL_WS_HEALTHY_MS
                ) ? rawInstantTickTimeMs : instantEmitMs;
                const instantTickIso = new Date(instantTickTimeMs).toISOString();
                const instantTickReadable = new Date(instantTickTimeMs).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
                filterTick.datetime = instantTickIso;
                fullOverview.datetime = instantTickIso;
                const payloadRaw = buildCompactLiveRawPayload(rawTick, {
                    datetime: instantTickIso,
                    open: openPriceVal,
                    high: highPriceVal,
                    low: lowPriceVal,
                    close: closePriceVal,
                    last_traded_price: fullOverview.last_traded_price,
                });

                if (isDhanLiveTickAllowed(instantTickTimeMs, liveTickExchange)) {
                    socket.emit(EVENTS.STRATEGY_LIVE_TICK, {
                        symbol: symbol,
                        raw: payloadRaw,
                        overview: fullOverview
                    });

                    socket.emit(EVENTS.LIVE_TICK, {
                        token: token,
                        symbol: symbol,
                        symbolWithEq: (liveTickExchange === "IDX_I" || require('../constants/stockSymbols').isIndexSymbol(symbol)) ? cleanSymbol : (symbol.endsWith("-EQ") ? symbol : `${symbol}-EQ`),
                        exchange: liveTickExchange,
                        receivedAt: new Date().toISOString(),
                        data: {
                            time: Math.floor(instantTickTimeMs / 1000),
                            tickTime: instantTickIso,
                            readableTickTime: instantTickReadable,
                            open: openPriceVal,
                            high: highPriceVal,
                            low: lowPriceVal,
                            close: closePriceVal,
                            interval: candle.interval || liveChartInterval,
                            last_traded_price: fullOverview.last_traded_price,
                            volume: filterTick.volume || 0
                        },
                        raw: payloadRaw
                    });
                    console.log(`[Socket] Emitted INSTANT tick for ${symbol} with full overview.`);
                } else {
                    console.log(`[Socket] Skipped INSTANT live tick for ${symbol}: outside DhanHQ live tick window.`);
                }

                if (token) {
                    registerSocketLiveSymbol(socket.id, cleanSymbol, token, actualExchange, {
                        wsSubscribedForLiveTick,
                        interval: liveChartInterval,
                    });
                }
            } catch (err) {
                console.error("[Socket] GET_LIVE_TICK Error:", err.message);
            }
        });

        socket.on(EVENTS.GET_MASTER_WATCHLIST, async () => {
            try {
                socket.join(MASTER_WATCHLIST_ROOM);
                const { generateMasterWatchlistData } = require('../controllers/stockController');
                const data = await generateMasterWatchlistData({ forceRefresh: true });
                socket.emit(EVENTS.MASTER_WATCHLIST_RESPONSE, {
                    success: true,
                    data,
                    isLive: false,
                    timestamp: new Date().toISOString(),
                });
            } catch (err) {
                console.error("[Socket Master Watchlist] Error:", err.message);
                socket.emit(EVENTS.MASTER_WATCHLIST_RESPONSE, { success: false, error: err.message });
            }
        });

        if (process.env.ENABLE_TEST_ALERTS === "true") {
            setTimeout(() => {
                console.log(`[TestAlert] Emitting mock alert for TCS to ${socket.id}`);
                socket.emit(EVENTS.ALERT_TRIGGERED, {
                    symbol: 'TCS',
                    rsi: '71.20',
                    ltp: '3850.40',
                    type: 'CROSS_ABOVE',
                    timestamp: new Date().toISOString(),
                    isTest: true
                });
            }, 5000);
        }

        // --- 2. HISTORICAL DATA EVENTS ---
        socket.on(EVENTS.GET_HISTORICAL_DATA, async (payload) => {
            const requestPayload = normalizeSocketRequestPayload(payload);
            const signature = getSocketRequestSignature(requestPayload);
            const request = beginLatestSocketRequest(socket, EVENTS.GET_HISTORICAL_DATA, signature);
            if (request.duplicate) {
                console.log(`[Socket Historical] Coalescing duplicate request for ${requestPayload.symbol || "UNKNOWN"}`);
                return;
            }

            const operation = (async () => {
                try {
                    const { fetchManualHistoricalData } = require('./historicalService');
                    const result = await fetchManualHistoricalData(requestPayload);
                    if (!isLatestSocketRequest(socket, request.token)) {
                        logSuppressedSocketResponse(EVENTS.HISTORICAL_DATA_RESPONSE, request.token, requestPayload);
                        return;
                    }

                    const responsePayload = {
                        ...result,
                        requestId: requestPayload.requestId || requestPayload.id || result?.requestId || null,
                        symbol: result?.symbol || requestPayload.symbol || null,
                        interval: result?.interval || requestPayload.interval || null,
                    };
                    console.log(`[Socket] Emitting HISTORICAL_DATA_RESPONSE for ${requestPayload.symbol}: ${result.data?.length || 0} candles. Last: ${result.data?.length > 0 ? new Date(result.data[result.data.length - 1].time * 1000).toLocaleString() : 'N/A'}`);
                    socket.emit(EVENTS.HISTORICAL_DATA_RESPONSE, responsePayload);
                } catch (err) {
                    if (!isLatestSocketRequest(socket, request.token)) {
                        logSuppressedSocketResponse(EVENTS.HISTORICAL_DATA_ERROR, request.token, requestPayload);
                        return;
                    }
                    console.error("[Socket Historical] Error:", err.message);
                    socket.emit(EVENTS.HISTORICAL_DATA_ERROR, {
                        success: false,
                        error: err.message,
                        requestId: requestPayload.requestId || requestPayload.id || null,
                        symbol: requestPayload.symbol || null,
                        interval: requestPayload.interval || null,
                    });
                }
            })();
            trackSocketRequest(socket, request.token, operation);
            await operation;
        });

        // --- 3. TECHNICAL INDICATORS EVENTS ---
        socket.on(EVENTS.GET_SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR, async (payload = {}, ack) => {
            const requestPayload = {
                ...normalizeIndicatorPayload(payload),
                type: "SMA_RIBBON_DISTANCE",
                indicator: "SMA_RIBBON_DISTANCE",
                slug: "sma_ribbon_distance",
            };
            const startedAt = Date.now();
            const requestId = requestPayload.requestId || requestPayload.id || null;

            if (typeof ack === "function") {
                ack({
                    accepted: true,
                    success: true,
                    requestId,
                    symbol: requestPayload.symbol || null,
                    type: "SMA_RIBBON_DISTANCE",
                    responseEvent: EVENTS.INDICATOR_DETAILS_RESPONSE,
                    dedicatedResponseEvent: EVENTS.SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_RESPONSE,
                });
            }

            try {
                console.log("[SMA Ribbon Dedicated] Request accepted", {
                    symbol: requestPayload.symbol || null,
                    interval: requestPayload.interval || null,
                    fromDate: requestPayload.fromDate || requestPayload.fromdate || null,
                    toDate: requestPayload.toDate || requestPayload.todate || null,
                    requestId,
                });
                const context = resolveIndicatorContext(requestPayload);
                const { candles } = await getIndicatorCandlesForContext(context);
                console.log("[SMA Ribbon Dedicated] Candles ready", {
                    symbol: context.symbol,
                    interval: context.finalInterval,
                    candleCount: candles.length,
                    warmupDays: context.warmupDays,
                    elapsedMs: Date.now() - startedAt,
                    requestId,
                });
                const response = await computeIndicatorResponseFromCandles(context, candles, requestPayload);
                const responsePayload = {
                    ...response,
                    event: EVENTS.SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_RESPONSE,
                    requestEvent: EVENTS.GET_SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR,
                };
                socket.emit(EVENTS.INDICATOR_DETAILS_RESPONSE, responsePayload);
                debugSmaRibbonFrontendResponse(responsePayload, {
                    event: EVENTS.INDICATOR_DETAILS_RESPONSE,
                    requestId: responsePayload.requestId || null,
                    symbol: responsePayload.symbol || null,
                    interval: responsePayload.interval || null,
                    type: responsePayload.type || responsePayload.indicator || null,
                });
                logSmaRibbonIndicatorResponse(responsePayload, {
                    event: EVENTS.INDICATOR_DETAILS_RESPONSE,
                    requestId: responsePayload.requestId || null,
                    symbol: responsePayload.symbol || null,
                    interval: responsePayload.interval || null,
                    type: responsePayload.type || responsePayload.indicator || null,
                    emittedAt: new Date().toISOString(),
                    loggedAfterEmit: true,
                });
                socket.emit(EVENTS.SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_RESPONSE, responsePayload);
                console.log("[SMA Ribbon Dedicated] Response emitted", {
                    symbol: responsePayload.symbol || null,
                    interval: responsePayload.interval || null,
                    rowCount: Array.isArray(responsePayload.data) ? responsePayload.data.length : 0,
                    elapsedMs: Date.now() - startedAt,
                    requestId,
                });
            } catch (err) {
                console.error("[Socket SMA Ribbon Distance] Error:", err.message);
                const errorPayload = {
                    ...buildIndicatorErrorPayload(requestPayload, err),
                    indicator: "SMA_RIBBON_DISTANCE",
                    indicatorName: "SMA Ribbon Price Distance Oscillator",
                    event: EVENTS.SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_RESPONSE,
                    requestEvent: EVENTS.GET_SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR,
                };
                socket.emit(EVENTS.INDICATOR_DETAILS_RESPONSE, errorPayload);
                socket.emit(EVENTS.INDICATOR_DETAILS_ERROR, errorPayload);
                logSmaRibbonIndicatorResponse(errorPayload, {
                    event: EVENTS.INDICATOR_DETAILS_RESPONSE,
                    requestId: errorPayload.requestId || null,
                    symbol: errorPayload.symbol || null,
                    interval: errorPayload.interval || null,
                    type: errorPayload.type || null,
                    emittedAt: new Date().toISOString(),
                    loggedAfterEmit: true,
                });
                socket.emit(EVENTS.SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_RESPONSE, errorPayload);
                socket.emit(EVENTS.SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_ERROR, errorPayload);
            }
        });

        socket.on(EVENTS.GET_INDICATOR_DETAILS, async (payload = {}) => {
            saveIndicatorConfig(socket.id, payload);
            let indicatorPayload = payload;
            try {
                const normalizedPayload = normalizeIndicatorPayload(payload);
                const isSmaRibbonRequest = isSmaRibbonDistanceType(
                    normalizedPayload?.type ||
                    normalizedPayload?.indicator ||
                    normalizedPayload?.slug ||
                    normalizedPayload?.indicatorType ||
                    normalizedPayload?.indicator_type
                );
                indicatorPayload = isSmaRibbonRequest ? normalizedPayload : payload;

                if (isSmaRibbonRequest) {
                    console.log("[SMA Ribbon Debug] getIndicatorDetails request received", {
                        event: EVENTS.GET_INDICATOR_DETAILS,
                        socketId: socket.id || null,
                        connected: Boolean(socket.connected),
                        requestId: normalizedPayload.requestId || null,
                        instance_id: normalizedPayload.instance_id || null,
                        symbol: normalizedPayload.symbol || null,
                        interval: normalizedPayload.interval || null,
                        exchange: normalizedPayload.exchange || null,
                        fromDate: normalizedPayload.fromDate || normalizedPayload.fromdate || null,
                        toDate: normalizedPayload.toDate || normalizedPayload.todate || null,
                        type: normalizedPayload.type || null,
                        payloadKeys: Object.keys(normalizedPayload || {}),
                    });
                }

                const context = resolveIndicatorContext(indicatorPayload);
                const { candles } = await getIndicatorCandlesForContext(context);
                const response = await computeIndicatorResponseFromCandles(context, candles, indicatorPayload);

                socket.emit(EVENTS.INDICATOR_DETAILS_RESPONSE, response);
                if (isSmaRibbonDistanceType(response?.type || response?.indicator)) {
                    debugSmaRibbonFrontendResponse(response, {
                        event: EVENTS.INDICATOR_DETAILS_RESPONSE,
                        requestId: response.requestId || null,
                        symbol: response.symbol || null,
                        interval: response.interval || null,
                        type: response.type || response.indicator || null,
                    });
                    logSmaRibbonIndicatorResponse(response, {
                        event: EVENTS.INDICATOR_DETAILS_RESPONSE,
                        requestId: response.requestId || null,
                        symbol: response.symbol || null,
                        interval: response.interval || null,
                        type: response.type || response.indicator || null,
                        emittedAt: new Date().toISOString(),
                        loggedAfterEmit: true,
                    });
                }
            } catch (err) {
                console.error("[Socket Indicator] Error:", err.message);
                const errorPayload = buildIndicatorErrorPayload(indicatorPayload, err);
                socket.emit(EVENTS.INDICATOR_DETAILS_RESPONSE, errorPayload);
                socket.emit(EVENTS.INDICATOR_DETAILS_ERROR, errorPayload);
                if (isSmaRibbonDistanceType(errorPayload?.type || errorPayload?.indicator)) {
                    console.log("[SMA Ribbon Debug] indicatorDetailsResponse error emitted to frontend", {
                        symbol: errorPayload.symbol || null,
                        interval: errorPayload.interval || null,
                        type: errorPayload.type || null,
                        error: errorPayload.error || errorPayload.message || null,
                    });
                    logSmaRibbonIndicatorResponse(errorPayload, {
                        event: EVENTS.INDICATOR_DETAILS_RESPONSE,
                        requestId: errorPayload.requestId || null,
                        symbol: errorPayload.symbol || null,
                        interval: errorPayload.interval || null,
                        type: errorPayload.type || null,
                        emittedAt: new Date().toISOString(),
                        loggedAfterEmit: true,
                    });
                }
            }
        });

        socket.on(EVENTS.GET_INDICATOR_DETAILS_BATCH, async (payload = {}) => {
            const batchStart = Date.now();
            const signature = getSocketRequestSignature(payload, { includeBatch: true });
            const request = beginLatestSocketRequest(socket, EVENTS.GET_INDICATOR_DETAILS_BATCH, signature);
            if (request.duplicate) {
                console.log(`[Socket Indicator Batch] Coalescing duplicate request for ${payload?.symbol || "UNKNOWN"}`);
                return;
            }

            const operation = (async () => {
                try {
                    const normalizedPayload = normalizeIndicatorPayload(payload);
                    const batchRequestId = normalizedPayload.batchRequestId || null;
                    const requests = getBatchIndicatorRequests(normalizedPayload);
                    requests.forEach((req) => {
                        saveIndicatorConfig(socket.id, {
                            ...normalizedPayload,
                            ...req,
                            symbol: normalizedPayload.symbol,
                            interval: normalizedPayload.interval,
                            exchange: normalizedPayload.exchange
                        });
                    });

                    if (!normalizedPayload.symbol) {
                        throw new Error("Symbol missing");
                    }
                    if (!requests.length) {
                        throw new Error("Indicator batch is empty");
                    }

                    const context = resolveIndicatorContext(normalizedPayload, { indicatorRequests: requests });
                    const { candles } = await getIndicatorCandlesForContext(context);
                    const results = await Promise.all(
                        requests.map(async (request) => {
                            try {
                                return await computeIndicatorResponseFromCandles(context, candles, request);
                            } catch (err) {
                                console.warn(`[Socket Indicator Batch] Sub-request failed for type ${request?.type}:`, err.message);
                                return { success: false, error: err.message, type: request?.type || null };
                            }
                        })
                    );
                    const { resultIndexByType, resultAliases } = buildBatchIndicatorResultMaps(results);

                    if (!isLatestSocketRequest(socket, request.token)) {
                        logSuppressedSocketResponse(EVENTS.INDICATOR_DETAILS_BATCH_RESPONSE, request.token, payload);
                        return;
                    }
                    socket.emit(EVENTS.INDICATOR_DETAILS_BATCH_RESPONSE, {
                        success: true,
                        batchRequestId,
                        symbol: context.symbol,
                        interval: context.finalInterval,
                        requestedTypes: requests.map((request) => request.type),
                        results,
                        resultIndexByType,
                        resultAliases,
                    });
                    console.log(
                        `[Socket] Indicator batch calc: ${Date.now() - batchStart}ms | Symbol: ${context.symbol} | Indicators: ${results.length} | Candles: ${candles.length}`
                    );
                } catch (err) {
                    if (!isLatestSocketRequest(socket, request.token)) {
                        logSuppressedSocketResponse(EVENTS.INDICATOR_DETAILS_BATCH_ERROR, request.token, payload);
                        return;
                    }
                    console.error("[Socket Indicator Batch] Error:", err.message);
                    socket.emit(EVENTS.INDICATOR_DETAILS_BATCH_ERROR, {
                        success: false,
                        error: err.message,
                        batchRequestId: payload?.batchRequestId || null,
                        symbol: payload?.symbol || null,
                    });
                }
            })();
            trackSocketRequest(socket, request.token, operation);
            await operation;
        });


        //THIS IS USED FOR LIVE EXACT CURRENT DATE INDICATGOR PLOTTING
        socket.on(EVENTS.GET_LIVE_INDICATOR, async (payload) => {
            const incomingPayload = normalizeIndicatorPayload(payload);
            const targetId = incomingPayload.id || incomingPayload.requestId || incomingPayload.instance_id || incomingPayload.instanceId || incomingPayload.indicatorId || null;
            const savedConfig = getSavedIndicatorConfig(socket.id, targetId, incomingPayload.symbol, incomingPayload.type, incomingPayload.interval);
            const requestPayload = { ...savedConfig, ...incomingPayload, ...(incomingPayload.body || {}) };
            const effectiveRequestId = targetId || requestPayload.requestId || requestPayload.id || requestPayload.instance_id || requestPayload.instanceId || requestPayload.indicatorId || null;
            console.log(`[Socket] Received GET_LIVE_INDICATOR request for:`, requestPayload);
            socket.data.liveIndicatorInFlight = socket.data.liveIndicatorInFlight || new Map();
            const liveIndicatorRequestKey = JSON.stringify({
                symbol: String(requestPayload?.symbol || "").toUpperCase(),
                interval: String(requestPayload?.interval || "ONE_MINUTE").toUpperCase(),
                type: String(requestPayload?.type || "").toUpperCase(),
                exchange: String(requestPayload?.exchange || "").toUpperCase(),
                body: requestPayload?.body || null,
                length: requestPayload?.length || null,
                id: effectiveRequestId || null,
                requestId: effectiveRequestId || null
            });

            if (socket.data.liveIndicatorInFlight.has(liveIndicatorRequestKey)) {
                try {
                    console.log(`[LiveIndicator] Coalescing duplicate request for ${requestPayload?.symbol || "UNKNOWN"} ${requestPayload?.type || "UNKNOWN"}`);
                    const cachedLiveIndicatorPayload = await socket.data.liveIndicatorInFlight.get(liveIndicatorRequestKey);
                    socket.emit(EVENTS.LIVE_INDICATOR_RESPONSE, {
                        ...cachedLiveIndicatorPayload,
                        requestId: effectiveRequestId,
                        instance_id: effectiveRequestId,
                        id: effectiveRequestId,
                        // indicatorId: effectiveRequestId,
                        coalesced: true
                    });
                } catch (err) {
                    socket.emit(EVENTS.LIVE_INDICATOR_RESPONSE, {
                        success: false,
                        symbol: requestPayload?.symbol || null,
                        type: requestPayload?.type || null,
                        requestId: effectiveRequestId,
                        instance_id: effectiveRequestId,
                        id: effectiveRequestId,
                        // indicatorId: effectiveRequestId,
                        error: err.message,
                        data: []
                    });
                }
                return;
            }

            let resolveLiveIndicatorRequest;
            const liveIndicatorPromise = new Promise((resolve) => {
                resolveLiveIndicatorRequest = resolve;
            });
            socket.data.liveIndicatorInFlight.set(liveIndicatorRequestKey, liveIndicatorPromise);
            let liveIndicatorStreamKey = null;
            let liveIndicatorRequestVersion = 0;

            try {
                const { type, symbol, interval, exchange } = requestPayload; // Ignore dates for history

                const intervalMap = {
                    "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "one_minute": "ONE_MINUTE",
                    "3": "THREE_MINUTE", "3m": "THREE_MINUTE", "three_minute": "THREE_MINUTE",
                    "5": "FIVE_MINUTE", "5m": "FIVE_MINUTE", "five_minute": "FIVE_MINUTE",
                    "10": "TEN_MINUTE", "10m": "TEN_MINUTE", "ten_minute": "TEN_MINUTE",
                    "15": "FIFTEEN_MINUTE", "15m": "FIFTEEN_MINUTE", "fifteen_minute": "FIFTEEN_MINUTE",
                    "30": "THIRTY_MINUTE", "30m": "THIRTY_MINUTE", "thirty_minute": "THIRTY_MINUTE",
                    "60": "ONE_HOUR", "1h": "ONE_HOUR", "one_hour": "ONE_HOUR",
                    "day": "ONE_DAY", "1d": "ONE_DAY", "d": "ONE_DAY", "one_day": "ONE_DAY"
                };
                const finalInterval = intervalMap[String(interval).toLowerCase()] || interval || "ONE_MINUTE";

                const uSym = symbol.toUpperCase();
                const isCommodity = uSym === "GOLD" || uSym === "SILVER";
                let finalExchange = (exchange || (isCommodity ? "MCX" : "NSE")).toUpperCase();
                const reqId = effectiveRequestId || null;
                liveIndicatorStreamKey = getLiveIndicatorStreamKey(uSym, type, finalInterval, reqId);
                liveIndicatorRequestVersion = bumpLiveIndicatorRequestVersion(socket, liveIndicatorStreamKey);
                const clearedSubscriptions = clearMatchingLiveIndicatorSubscriptions(socket.id, uSym, type, finalInterval, reqId);
                if (clearedSubscriptions > 0) {
                    console.log(`[LiveIndicator] Cleared ${clearedSubscriptions} stale subscription(s) for ${uSym} ${type} ${finalInterval} (reqId: ${reqId || 'NONE'})`);
                }

                // Auto-detect NFO for options/futures
                if (finalExchange === "NSE" && isDerivativeContractSymbol(uSym)) {
                    finalExchange = "NFO";
                }
                const mappedExchange = finalExchange;

                const userTopStocks = [
                    "ABB", "POWERINDIA", "ADANIENT", "ADANIGREEN", "ADANIPORTS", "ADANIENSOL", "ABCAPITAL", "ALKEM",
                    "AMBUJACEM", "AMBER", "ANGELONE", "APLAPOLLO", "APOLLOHOSP", "ASHOKLEY", "ASIANPAINT", "ASTRAL",
                    "AUROPHARMA", "AUBANK", "DMART", "AXISBANK", "BAJAJ-AUTO", "BAJAJFINSV", "BAJFINANCE", "BAJAJHLDNG",
                    "BANDHANBNK", "BANKBARODA", "BANKINDIA", "BHARTIARTL", "BDL", "BEL", "BHARATFORG", "INDUSTOWER",
                    "BPCL", "BHEL", "BIOCON", "BLUESTARCO", "BOSCHLTD", "BRITANNIA", "BSE", "ZYDUSLIFE", "CANBK", "CDSL",
                    "CHOLAFIN", "CIPLA", "COALINDIA", "COLPAL", "CAMS", "CONCOR", "CROMPTON", "CGPOWER", "CUMMINSIND",
                    "DABUR", "DELHIVERY", "DIVISLAB", "DIXON", "DLF", "DRREDDY", "EICHERMOT", "EXIDEIND", "FEDERALBNK",
                    "FORTIS", "NYKAA", "GAIL", "GLENMARK", "GMRAIRPORT", "GODREJCP", "GODREJPROP", "GRASIM", "HAVELLS",
                    "HCLTECH", "HDFCAMC", "HDFCBANK", "HDFCLIFE", "HEROMOTOCO", "HAL", "HINDALCO", "HINDUNILVR",
                    "HINDPETRO", "HINDZINC", "HUDCO", "ICICIBANK", "ICICIGI", "ICICIPRULI", "IDEA", "IDFCFIRSTB",
                    "360ONE", "INDUSINDBK", "IEX", "SAMMAANCAP", "INDHOTEL", "INDIANB", "IOC", "IRFC", "IREDA",
                    "NAUKRI", "INFY", "INOXWIND", "INDIGO", "ITC", "JINDALSTEL", "JIOFIN", "JSWENERGY", "JSWSTEEL",
                    "JUBLFOOD", "KALYANKJIL", "KAYNES", "KEI", "KFINTECH", "KOTAKBANK", "KPITTECH", "LT", "LAURUSLABS",
                    "LICI", "LICHSGFIN", "LTF", "LTM", "LUPIN", "LODHA", "M&M", "MANAPPURAM", "MANKIND", "MARICO",
                    "MARUTI", "MFSL", "MAXHEALTH", "MAZDOCK", "MCX", "UNOMINDA", "MOTHERSON", "MPHASIS", "MUTHOOTFIN",
                    "NATIONALUM", "NMDC", "NBCC", "NESTLEIND", "NHPC", "COFORGE", "NTPC", "NUVAMA", "OBEROIRLTY",
                    "DALBHARAT", "OIL", "PAYTM", "ONGC", "OFSS", "PAGEIND", "POLICYBZR", "PERSISTENT", "PETRONET",
                    "PGEL", "PHOENIXLTD", "PIDILITIND", "PIIND", "PPLPHARMA", "PNBHOUSING", "POLYCAB", "PFC", "POWERGRID",
                    "PREMIERENE", "PRESTIGE", "PNB", "RVNL", "RBLBANK", "RELIANCE", "PATANJALI", "RECLTD", "SAIL",
                    "SBICARD", "SBILIFE", "SHREECEM", "SHRIRAMFIN", "SIEMENS", "SOLARINDS", "SONACOMS", "SRF", "SBIN",
                    "SUNPHARMA", "SUPREMEIND", "SUZLON", "SWIGGY", "SYNGENE", "TATAELXSI", "TATACONSUM", "TMPV",
                    "TATAPOWER", "TATASTEEL", "TATATECH", "TCS", "TECHM", "TITAN", "TORNTPHARM", "TORNTPOWER", "TRENT",
                    "TIINDIA", "TVSMOTOR", "ULTRACEMCO", "UNIONBANK", "UPL", "UNITDSPR", "VBL", "VEDL", "VOLTAS",
                    "WAAREEENER", "WIPRO", "YESBANK", "ETERNAL"
                ];

                let finalToken = store.symbolToTokenMaster[uSym] || store.symbolToTokenMaster[`${uSym}:NSE`];
                if (uSym === "GOLD") finalToken = "234454";
                if (uSym === "SILVER") finalToken = "234455";

                let extraInfo = null;

                if (!finalToken) {
                    // Try robust NFO resolution
                    const noSpaceSym = uSym.replace(/\s+/g, '');
                    const shortYearSym = noSpaceSym.replace(/20([2-3][0-9])/, '$1');
                    const nfoMatch = (store.nfoMasterData || []).find(s => {
                        const t = s.symbol.toUpperCase();
                        const tr = s.tradingSymbol?.toUpperCase();
                        return t === uSym || t === noSpaceSym || t === shortYearSym ||
                            tr === uSym || tr === noSpaceSym || tr === shortYearSym;
                    });
                    if (nfoMatch) {
                        finalToken = nfoMatch.token;
                        if (nfoMatch.symbol.endsWith("CE") || nfoMatch.symbol.endsWith("PE")) {
                            extraInfo = {
                                underlying: nfoMatch.name,
                                strike: parseFloat(nfoMatch.strike) / 100,
                                expiry: nfoMatch.expiry,
                                optionType: nfoMatch.symbol.endsWith("CE") ? "CE" : "PE"
                            };
                        }
                    }
                }

                if (!finalToken) throw new Error(`Token not found for ${symbol}`);

                // --- AUTO-SUBSCRIBE TO WEBSOCKET IF NOT ALREADY TRACKED ---
                if (store.wsClient && !store.liveCandles[finalToken]) {
                    const currentSubscribedMode = getSubscribedTokenMode(finalToken);

                    if (currentSubscribedMode === 0) {
                        console.log(`[LiveIndicator] Auto-subscribing WebSocket for ${uSym} (Token: ${finalToken}, Exchange: ${mappedExchange})`);

                        // Add to mappings so formatter knows what it is
                        store.tokenToName[finalToken] = uSym;
                        store.tokenToExchange[finalToken] = mappedExchange;

                        // Action 1 = Subscribe, Mode 2 = Full (or 3 for Quote)
                        const subscribed = safeFetchData(store.wsClient, {
                            correlationID: `live_ind_${uSym}_${Date.now()}`,
                            action: 1,
                            mode: 2,
                            exchangeType: mappedExchange === "NFO" ? 2 : (mappedExchange === "MCX" ? 5 : 1),
                            tokens: [finalToken]
                        }, `live indicator subscription for ${uSym}`);
                        if (subscribed) recordSubscribedTokenMode(finalToken, 2);
                    } else {
                        console.log(`[LiveIndicator] ${uSym} (${finalToken}) already subscribed in mode ${currentSubscribedMode}. Skipping duplicate.`);
                    }
                }
                // --- AUTOMATIC LOOKBACK FOR WARMUP (5 Days for 1m) ---
                let dynamicFrom = null;
                // BEFORE
                // let dynamicTo = formatDate(new Date(), "15:30"); // End of current day
                // AFTER
                let dynamicTo = formatDate(new Date(), "15:15");

                if (finalInterval === "ONE_MINUTE" || finalInterval === "THREE_MINUTE" || finalInterval === "FIVE_MINUTE") {
                    const fiveDaysAgo = new Date();
                    fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);
                    dynamicFrom = formatDate(fiveDaysAgo, "09:15");
                }

                const result = await getCandlesWithCache(uSym, finalToken, mappedExchange, finalInterval, dynamicFrom, dynamicTo, extraInfo);
                let candles = result?.data || [];

                if (candles.length < 20) {
                    throw new Error(`Insufficient data for ${symbol}. Got ${candles.length} candles.`);
                }

                const configPayload = { ...savedConfig, ...requestPayload, ...(requestPayload.body || {}) };
                const liveIndicatorState = await waitForLiveIndicatorTick({
                    symbol: uSym,
                    token: finalToken,
                    exchange: mappedExchange,
                });
                const liveIndicatorTick = liveIndicatorState.tick;
                const useAngelLiveResponse = Boolean(liveIndicatorTick && liveIndicatorState.isAngelLive);

                if (useAngelLiveResponse) {
                    candles = mergeCurrentTickIntoIndicatorCandles(candles, liveIndicatorTick, {
                        symbol: uSym,
                        token: finalToken,
                        exchange: mappedExchange,
                        interval: finalInterval,
                    });
                }
                const results = await prepareCandlesWithIndicators(type, candles, { json: d => d, send: d => d }, configPayload);

                if (results?.length > 0) {
                    const indKey = type.toLowerCase();
                    const latest = selectIndicatorResultRow(type, results, configPayload, useAngelLiveResponse);

                    let val = getLiveIndicatorScalar(type, latest, configPayload);
                    if ((val === undefined || val === null) && type.toUpperCase() !== 'MA_RIBBON') {
                        console.warn(`[LiveIndicator] ${uSym} ${type} is null even after searching history.`);
                    }

                    const timeFields = buildLiveIndicatorTimeFields(latest);

                    if (type.toUpperCase() !== 'MA_RIBBON') {
                        console.log(`[LiveIndicator] ${uSym} ${type} final value: ${formatIndicatorLogValue(val)} (IST: ${new Date(timeFields.tickTime).toLocaleTimeString()})`);
                    } else {
                        console.log(`[LiveIndicator] ${uSym} ${type} final value: ma1=${latest.ma1}, ma2=${latest.ma2} (IST: ${new Date(timeFields.tickTime).toLocaleTimeString()})`);
                    }

                    const responseData = {
                        ...timeFields,
                        receivedAt: new Date().toISOString(),
                        [indKey]: toIndicatorPayloadValue(val),
                        last_traded_price: parseFloat(
                            getPositiveNumber(
                                useAngelLiveResponse ? liveIndicatorTick?.last_traded_price : null,
                                latest.last_traded_price,
                                latest.close,
                                candles.length > 0 ? candles[candles.length - 1].close : null
                            ) || 0
                        ),
                        isLive: useAngelLiveResponse,
                        source: useAngelLiveResponse ? "ws" : "database",
                        status: true
                    };

                    appendLiveIndicatorMovingAverageFields(responseData, latest, configPayload);
                    appendExtendedIndicatorFields(type, responseData, latest);

                    if (isVWAPType(type)) {
                        appendVWAPFields(responseData, latest);
                    }

                    if (isBody915DNAType(type)) {
                        appendBody915DNAFields(responseData, latest);
                    }

                    if (isMACDType(type)) {
                        appendMACDFields(responseData, latest);
                    }

                    if (isPVOType(type)) {
                        appendPVOFields(responseData, latest);
                    }

                    if (isCMFType(type)) {
                        appendCMFFields(responseData, latest);
                    }

                    if (isBollingerBandsType(type)) {
                        appendBollingerBandsFields(responseData, latest);
                    }

                    if (isKeltnerChannelsType(type)) {
                        appendKeltnerChannelsFields(responseData, latest);
                    }

                    if (isDonchianChannelsType(type)) {
                        appendDonchianChannelsFields(responseData, latest);
                    }

                    if (isIchimokuType(type)) {
                        appendIchimokuFields(responseData, latest);
                    }

                    if (isVolatilityMomentumType(type)) {
                        appendVolatilityMomentumFields(responseData, latest);
                    }

                    if (isSuperSmootherType(type)) {
                        appendSuperSmootherFields(responseData, latest);
                    }

                    if (isHealthyBoxType(type)) {
                        appendHealthyBoxFields(responseData, latest);
                    }

                    if (isHMA60BoxDistanceType(type)) {
                        appendHMA60BoxDistanceFields(responseData, latest);
                    }

                    if (type.toUpperCase() === 'MA_RIBBON') {
                        responseData.ma1 = latest.ma1;
                        responseData.ma2 = latest.ma2;
                        responseData.ma3 = latest.ma3;
                        responseData.ma4 = latest.ma4;
                    }

                    // SSL_HYBRID: send all sub-fields so frontend gets full data
                    if (type.toUpperCase() === 'SSL_HYBRID') {
                        responseData.ssl1 = latest.ssl1;
                        responseData.ssl2 = latest.ssl2;
                        responseData.sslExit = latest.sslExit;
                        responseData.baseline = latest.baseline;
                        responseData.upperChannel = latest.upperChannel;
                        responseData.lowerChannel = latest.lowerChannel;
                        responseData.atrUpper = latest.atrUpper;
                        responseData.atrLower = latest.atrLower;
                        responseData.buySignal = latest.buySignal;
                        responseData.sellSignal = latest.sellSignal;
                        responseData.baseCrossLong = latest.baseCrossLong;
                        responseData.baseCrossShort = latest.baseCrossShort;
                        responseData.candlesizeViolation = latest.candlesizeViolation;
                        responseData.atr = latest.atr;
                        responseData.atrPercentile = latest.atrPercentile;
                        responseData.riskLevel = latest.riskLevel;
                        responseData.entryDistance = latest.entryDistance;
                    }

                    if (effectiveRequestId) {
                        responseData.requestId = effectiveRequestId;
                        responseData.instance_id = effectiveRequestId;
                        responseData.id = effectiveRequestId;
                        // responseData.indicatorId = effectiveRequestId;
                    }

                    const liveIndicatorPayload = {
                        success: true,
                        symbol: uSym,
                        type,
                        requestId: effectiveRequestId,
                        instance_id: effectiveRequestId,
                        id: effectiveRequestId,
                        // indicatorId: effectiveRequestId,
                        isLive: useAngelLiveResponse,
                        source: useAngelLiveResponse ? "ws" : "database",
                        data: [responseData]
                    };

                    if (!isLatestLiveIndicatorRequest(socket, liveIndicatorStreamKey, liveIndicatorRequestVersion)) {
                        console.log(`[LiveIndicator] Skipped stale response for ${uSym} ${type} ${finalInterval}`);
                        resolveLiveIndicatorRequest(liveIndicatorPayload);
                        return;
                    }

                    socket.emit(EVENTS.LIVE_INDICATOR_RESPONSE, liveIndicatorPayload);
                    logSmaRibbonIndicatorResponse(liveIndicatorPayload, {
                        event: EVENTS.LIVE_INDICATOR_RESPONSE,
                        type,
                        symbol: uSym,
                        interval: finalInterval,
                        requestId: effectiveRequestId || requestPayload.requestId || requestPayload.id || null,
                    });
                    resolveLiveIndicatorRequest(liveIndicatorPayload);
                    console.log(`[LiveIndicator] Emitted liveIndicatorResponse for ${uSym} ${type}`);

                    // --- TRACK SUBSCRIPTION FOR LIVE UPDATES ---
                    if (!store.indicatorSubscriptions.has(socket.id)) {
                        store.indicatorSubscriptions.set(socket.id, new Map());
                    }
                    const socketSubs = store.indicatorSubscriptions.get(socket.id);
                    const subReqId = effectiveRequestId || JSON.stringify(requestPayload.body || requestPayload.length || 'default');
                    const subKey = `${uSym}_${type}_${finalInterval}_${subReqId}`;
                    socketSubs.set(subKey, {
                        ...configPayload,
                        ...requestPayload,
                        id: effectiveRequestId,
                        requestId: effectiveRequestId,
                        instance_id: effectiveRequestId,
                        indicatorId: effectiveRequestId,
                        symbol: uSym,
                        token: finalToken,
                        type,
                        interval: finalInterval,
                        exchange: mappedExchange,
                        extraInfo
                    });
                } else {
                    throw new Error(`Calculation failed for ${type} on ${symbol}`);
                }
            } catch (err) {
                console.error("[Socket Live Indicator] Error:", err.message);
                const errorPayload = {
                    success: false,
                    symbol: requestPayload?.symbol || null,
                    type: requestPayload?.type || null,
                    requestId: effectiveRequestId,
                    instance_id: effectiveRequestId,
                    id: effectiveRequestId,
                    // indicatorId: effectiveRequestId,
                    error: err.message,
                    data: []
                };
                if (
                    liveIndicatorStreamKey &&
                    liveIndicatorRequestVersion &&
                    !isLatestLiveIndicatorRequest(socket, liveIndicatorStreamKey, liveIndicatorRequestVersion)
                ) {
                    resolveLiveIndicatorRequest(errorPayload);
                    return;
                }
                socket.emit(EVENTS.LIVE_INDICATOR_RESPONSE, errorPayload);
                socket.emit(EVENTS.INDICATOR_DETAILS_ERROR, { success: false, error: err.message });
                resolveLiveIndicatorRequest(errorPayload);
            } finally {
                socket.data.liveIndicatorInFlight.delete(liveIndicatorRequestKey);
            }
        });

        // --- 3.5 DYNAMIC INDICATOR UPDATE ---
        socket.on(EVENTS.UPDATE_INDICATOR, async (payload) => {
            const start = Date.now();
            try {
                saveIndicatorConfig(socket.id, payload);
                const requestPayload = normalizeIndicatorPayload(payload);
                const { symbol, type, interval, exchange } = requestPayload;
                if (!symbol || !type) throw new Error("Symbol and type are required");

                if (isSmaRibbonDistanceType(type)) {
                    const responseId =
                        requestPayload.id ||
                        requestPayload.instanceId ||
                        requestPayload.instance_id ||
                        requestPayload.indicatorId ||
                        requestPayload.indicator_id ||
                        null;
                    const context = resolveIndicatorContext({
                        ...requestPayload,
                        id: responseId,
                        instance_id: responseId,
                        type: "SMA_RIBBON_DISTANCE",
                        indicator: "SMA_RIBBON_DISTANCE",
                    });
                    const { candles } = await getIndicatorCandlesForContext(context);
                    const response = await computeIndicatorResponseFromCandles(context, candles, {
                        ...requestPayload,
                        id: responseId,
                        instance_id: responseId,
                        type: "SMA_RIBBON_DISTANCE",
                        indicator: "SMA_RIBBON_DISTANCE",
                    });

                    if (!store.indicatorSubscriptions.has(socket.id)) {
                        store.indicatorSubscriptions.set(socket.id, new Map());
                    }

                    const socketSubs = store.indicatorSubscriptions.get(socket.id);
                    const reqId = responseId || JSON.stringify(requestPayload.body || requestPayload.length || 'default');
                    const subKey = `${context.symbol}_SMA_RIBBON_DISTANCE_${context.finalInterval}_${reqId}`;

                    for (const [key, sub] of socketSubs.entries()) {
                        if (responseId && (
                            sub.id === responseId ||
                            sub.instanceId === responseId ||
                            sub.instance_id === responseId
                        )) {
                            socketSubs.delete(key);
                        } else if (
                            !responseId &&
                            sub.symbol === context.symbol &&
                            isSmaRibbonDistanceType(sub.type) &&
                            sub.interval === context.finalInterval
                        ) {
                            socketSubs.delete(key);
                        }
                    }

                    socketSubs.set(subKey, {
                        ...requestPayload,
                        id: responseId,
                        instanceId: responseId,
                        instance_id: responseId,
                        symbol: context.symbol,
                        token: context.token,
                        type: "SMA_RIBBON_DISTANCE",
                        indicator: "SMA_RIBBON_DISTANCE",
                        interval: context.finalInterval,
                        exchange: context.exchange,
                        lastEmit: Date.now()
                    });

                    const responseData = {
                        ...response,
                        message: "Indicator parameters updated",
                        event: EVENTS.UPDATE_INDICATOR_RESPONSE,
                        requestEvent: EVENTS.UPDATE_INDICATOR,
                    };

                    logSmaRibbonIndicatorResponse(responseData, {
                        event: EVENTS.UPDATE_INDICATOR_RESPONSE,
                        type: "SMA_RIBBON_DISTANCE",
                        symbol: context.symbol,
                        interval: context.finalInterval,
                        requestId: responseData.requestId || responseId || null,
                    });

                    socket.emit(EVENTS.UPDATE_INDICATOR_RESPONSE, responseData);
                    console.log(`[Socket] SMA_RIBBON_DISTANCE update success: ${Date.now() - start}ms | Returned: ${Array.isArray(responseData.data) ? responseData.data.length : 0}`);
                    return;
                }

                const intervalMap = {
                    "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "one_minute": "ONE_MINUTE",
                    "3": "THREE_MINUTE", "3m": "THREE_MINUTE", "three_minute": "THREE_MINUTE",
                    "5": "FIVE_MINUTE", "5m": "FIVE_MINUTE", "five_minute": "FIVE_MINUTE",
                    "10": "TEN_MINUTE", "10m": "TEN_MINUTE", "ten_minute": "TEN_MINUTE",
                    "15": "FIFTEEN_MINUTE", "15m": "FIFTEEN_MINUTE", "fifteen_minute": "FIFTEEN_MINUTE",
                    "30": "THIRTY_MINUTE", "30m": "THIRTY_MINUTE", "thirty_minute": "THIRTY_MINUTE",
                    "60": "ONE_HOUR", "1h": "ONE_HOUR", "one_hour": "ONE_HOUR",
                    "day": "ONE_DAY", "1d": "ONE_DAY", "d": "ONE_DAY", "one_day": "ONE_DAY"
                };
                const finalInterval = intervalMap[String(interval).toLowerCase()] || interval || "ONE_MINUTE";

                const uSym = symbol.toUpperCase();
                const isCommodity = uSym === "GOLD" || uSym === "SILVER";
                let finalExchange = (exchange || (isCommodity ? "MCX" : "NSE")).toUpperCase();

                if (finalExchange === "NSE" && isDerivativeContractSymbol(uSym)) {
                    finalExchange = "NFO";
                }

                const userTopStocks = [
                    "ABB", "POWERINDIA", "ADANIENT", "ADANIGREEN", "ADANIPORTS", "ADANIENSOL", "ABCAPITAL", "ALKEM",
                    "AMBUJACEM", "AMBER", "ANGELONE", "APLAPOLLO", "APOLLOHOSP", "ASHOKLEY", "ASIANPAINT", "ASTRAL",
                    "AUROPHARMA", "AUBANK", "DMART", "AXISBANK", "BAJAJ-AUTO", "BAJAJFINSV", "BAJFINANCE", "BAJAJHLDNG",
                    "BANDHANBNK", "BANKBARODA", "BANKINDIA", "BHARTIARTL", "BDL", "BEL", "BHARATFORG", "INDUSTOWER",
                    "BPCL", "BHEL", "BIOCON", "BLUESTARCO", "BOSCHLTD", "BRITANNIA", "BSE", "ZYDUSLIFE", "CANBK", "CDSL",
                    "CHOLAFIN", "CIPLA", "COALINDIA", "COLPAL", "CAMS", "CONCOR", "CROMPTON", "CGPOWER", "CUMMINSIND",
                    "DABUR", "DELHIVERY", "DIVISLAB", "DIXON", "DLF", "DRREDDY", "EICHERMOT", "EXIDEIND", "FEDERALBNK",
                    "FORTIS", "NYKAA", "GAIL", "GLENMARK", "GMRAIRPORT", "GODREJCP", "GODREJPROP", "GRASIM", "HAVELLS",
                    "HCLTECH", "HDFCAMC", "HDFCBANK", "HDFCLIFE", "HEROMOTOCO", "HAL", "HINDALCO", "HINDUNILVR",
                    "HINDPETRO", "HINDZINC", "HUDCO", "ICICIBANK", "ICICIGI", "ICICIPRULI", "IDEA", "IDFCFIRSTB",
                    "360ONE", "INDUSINDBK", "IEX", "SAMMAANCAP", "INDHOTEL", "INDIANB", "IOC", "IRFC", "IREDA",
                    "NAUKRI", "INFY", "INOXWIND", "INDIGO", "ITC", "JINDALSTEL", "JIOFIN", "JSWENERGY", "JSWSTEEL",
                    "JUBLFOOD", "KALYANKJIL", "KAYNES", "KEI", "KFINTECH", "KOTAKBANK", "KPITTECH", "LT", "LAURUSLABS",
                    "LICI", "LICHSGFIN", "LTF", "LTM", "LUPIN", "LODHA", "M&M", "MANAPPURAM", "MANKIND", "MARICO",
                    "MARUTI", "MFSL", "MAXHEALTH", "MAZDOCK", "MCX", "UNOMINDA", "MOTHERSON", "MPHASIS", "MUTHOOTFIN",
                    "NATIONALUM", "NMDC", "NBCC", "NESTLEIND", "NHPC", "COFORGE", "NTPC", "NUVAMA", "OBEROIRLTY",
                    "DALBHARAT", "OIL", "PAYTM", "ONGC", "OFSS", "PAGEIND", "POLICYBZR", "PERSISTENT", "PETRONET",
                    "PGEL", "PHOENIXLTD", "PIDILITIND", "PIIND", "PPLPHARMA", "PNBHOUSING", "POLYCAB", "PFC", "POWERGRID",
                    "PREMIERENE", "PRESTIGE", "PNB", "RVNL", "RBLBANK", "RELIANCE", "PATANJALI", "RECLTD", "SAIL",
                    "SBICARD", "SBILIFE", "SHREECEM", "SHRIRAMFIN", "SIEMENS", "SOLARINDS", "SONACOMS", "SRF", "SBIN",
                    "SUNPHARMA", "SUPREMEIND", "SUZLON", "SWIGGY", "SYNGENE", "TATAELXSI", "TATACONSUM", "TMPV",
                    "TATAPOWER", "TATASTEEL", "TATATECH", "TCS", "TECHM", "TITAN", "TORNTPHARM", "TORNTPOWER", "TRENT",
                    "TIINDIA", "TVSMOTOR", "ULTRACEMCO", "UNIONBANK", "UPL", "UNITDSPR", "VBL", "VEDL", "VOLTAS",
                    "WAAREEENER", "WIPRO", "YESBANK", "ETERNAL"
                ];

                let finalToken = store.symbolToTokenMaster[uSym] || store.symbolToTokenMaster[`${uSym}:NSE`];
                if (uSym === "GOLD") finalToken = "234454";
                if (uSym === "SILVER") finalToken = "234455";
                let extraInfo = null;

                if (!finalToken) {
                    const noSpaceSym = uSym.replace(/\s+/g, '');
                    const shortYearSym = noSpaceSym.replace(/20([2-3][0-9])/, '$1');
                    const nfoMatch = (store.nfoMasterData || []).find(s => {
                        const t = s.symbol.toUpperCase();
                        const tr = s.tradingSymbol?.toUpperCase();
                        return t === uSym || t === noSpaceSym || t === shortYearSym ||
                            tr === uSym || tr === noSpaceSym || tr === shortYearSym;
                    });
                    if (nfoMatch) {
                        finalToken = nfoMatch.token;
                        if (nfoMatch.symbol.endsWith("CE") || nfoMatch.symbol.endsWith("PE")) {
                            extraInfo = {
                                underlying: nfoMatch.name,
                                strike: parseFloat(nfoMatch.strike) / 100,
                                expiry: nfoMatch.expiry,
                                optionType: nfoMatch.symbol.endsWith("CE") ? "CE" : "PE"
                            };
                        }
                    }
                }

                if (!finalToken) throw new Error(`Token not found for ${symbol}`);

                // --- SMART DATE HANDLING (User Dates + Warmup) ---
                const fD = requestPayload.fromDate || requestPayload.fromdate;
                const tD = requestPayload.toDate || requestPayload.todate;

                let formattedFromDate = fD;
                let formattedToDate = tD;

                if (fD && fD.length === 10) {
                    formattedFromDate = formatDate(new Date(fD), isCommodity ? "09:00" : "09:15", finalInterval);
                }
                // BEFORE
                // if (tD && tD.length === 10) {
                //     formattedToDate = formatDate(new Date(tD), isCommodity ? "23:55" : "15:30", finalInterval);
                // }
                // AFTER
                if (tD && tD.length === 10) {
                    formattedToDate = formatDate(new Date(tD), isCommodity ? "23:55" : "15:15", finalInterval);
                }

                // If no dates provided, fallback to last 5 days
                if (!formattedFromDate) {
                    const fiveDaysAgo = new Date();
                    fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);
                    formattedFromDate = formatDate(fiveDaysAgo, "09:15", finalInterval);
                }
                // BEFORE
                // if (!formattedToDate) {
                //     formattedToDate = formatDate(new Date(), isCommodity ? "23:55" : "15:30", finalInterval);
                // }
                // AFTER
                if (!formattedToDate) {
                    formattedToDate = formatDate(new Date(), isCommodity ? "23:55" : "15:15", finalInterval);
                }
                // --- AUTOMATIC LOOKBACK FOR WARMUP ---
                let dynamicFrom = formattedFromDate;
                if (formattedFromDate) {
                    const warmupDate = new Date(formattedFromDate);
                    if (finalInterval.includes("MINUTE")) warmupDate.setDate(warmupDate.getDate() - 7);
                    else if (finalInterval === "ONE_DAY") warmupDate.setDate(warmupDate.getDate() - 100);
                    else warmupDate.setDate(warmupDate.getDate() - 30);
                    dynamicFrom = formatDate(warmupDate, isCommodity ? "09:00" : "09:15", finalInterval);
                }

                const result = await getCandlesWithCache(uSym, finalToken, finalExchange, finalInterval, dynamicFrom, formattedToDate, extraInfo);
                const candles = result?.data || [];

                if (candles.length < 2) throw new Error("Insufficient data");
                const configPayload = { ...requestPayload, ...(requestPayload.body || {}) };
                const results = await prepareCandlesWithIndicators(type, candles, { json: d => d, send: d => d }, configPayload);

                // Update the subscription so the live broadcast loop uses these NEW parameters
                if (!store.indicatorSubscriptions.has(socket.id)) {
                    store.indicatorSubscriptions.set(socket.id, new Map());
                }
                const socketSubs = store.indicatorSubscriptions.get(socket.id);

                const targetId = requestPayload.id || requestPayload.requestId || requestPayload.instance_id || requestPayload.instanceId || requestPayload.indicatorId || null;
                const reqId = targetId || JSON.stringify(requestPayload.body || requestPayload.length || 'default');
                const subKey = `${uSym}_${type}_${finalInterval}_${reqId}`;

                // Clear old matching subscription to apply the new values immediately
                for (const [key, sub] of socketSubs.entries()) {
                    if (targetId && (sub.id === targetId || sub.requestId === targetId || sub.instance_id === targetId || sub.instanceId === targetId || sub.indicatorId === targetId)) {
                        socketSubs.delete(key);
                    } else if (!targetId && sub.symbol === uSym && sub.type === type && sub.interval === finalInterval && !sub.id && !sub.requestId) {
                        socketSubs.delete(key);
                    }
                }

                socketSubs.set(subKey, {
                    ...requestPayload,
                    id: targetId,
                    requestId: targetId,
                    instance_id: targetId,
                    symbol: uSym,
                    token: finalToken,
                    type: type,
                    interval: finalInterval,
                    exchange: finalExchange,
                    lastEmit: Date.now()
                });

                const finalResults = withDateTime(results);

                const indKey = type.toLowerCase();
                const latest = selectIndicatorResultRow(type, finalResults, configPayload);
                let val = getLiveIndicatorScalar(type, latest, configPayload);

                // Slice result back to requested range (remove warmup data)
                let filteredResults = finalResults;
                if (formattedFromDate && Array.isArray(finalResults) && finalResults.length > 0) {
                    const startTs = new Date(formattedFromDate).getTime();
                    filteredResults = finalResults.filter(r => {
                        let dtMs = typeof r.time === 'number' ? r.time : new Date(r.time).getTime();
                        if (dtMs < 100000000000) dtMs *= 1000;
                        return dtMs >= startTs;
                    });
                }
                if ((!filteredResults || filteredResults.length === 0) && finalResults.length > 0) {
                    filteredResults = finalResults.slice(-300);
                }

                // Optimize response by removing repetitive keys
                filteredResults = filteredResults.map(r => {
                    const obj = buildIndicatorResponseRow(type, r, configPayload);
                    delete obj.symbol;
                    delete obj.token;
                    delete obj.exchange;
                    delete obj.interval;
                    delete obj.createdAt;
                    delete obj.updatedAt;

                    if (isBody915DNAType(type) && obj.is915 === false) {
                        obj[indKey] = null;
                    } else {
                        obj[indKey] = toIndicatorPayloadValue(getLiveIndicatorScalar(type, obj, configPayload));
                    }
                    appendExtendedIndicatorFields(type, obj, r);
                    if (isBody915DNAType(type)) {
                        appendBody915DNAFields(obj, r);
                    }
                    if (isBollingerBandsType(type)) {
                        appendBollingerBandsFields(obj, r);
                    }
                    if (isPVOType(type)) {
                        appendPVOFields(obj, r);
                    }
                    if (isCMFType(type)) {
                        appendCMFFields(obj, r);
                    }
                    if (isKeltnerChannelsType(type)) {
                        appendKeltnerChannelsFields(obj, r);
                    }
                    if (isDonchianChannelsType(type)) {
                        appendDonchianChannelsFields(obj, r);
                    }
                    if (isIchimokuType(type)) {
                        appendIchimokuFields(obj, r);
                    }
                    if (isVolatilityMomentumType(type)) {
                        appendVolatilityMomentumFields(obj, r);
                    }
                    if (isSuperSmootherType(type)) {
                        appendSuperSmootherFields(obj, r);
                    }
                    if (isHealthyBoxType(type)) {
                        appendHealthyBoxFields(obj, r);
                    }
                    if (isHMA60BoxDistanceType(type)) {
                        appendHMA60BoxDistanceFields(obj, r);
                    }
                    if (isSSLHybridType(type)) {
                        appendSSLHybridFields(obj, r);
                    }
                    if (isVWAPType(type)) {
                        appendVWAPFields(obj, r);
                    }

                    Object.keys(obj).forEach(key => {
                        if (key.toLowerCase() === indKey && key !== indKey) {
                            delete obj[key];
                        }
                    });
                    if (obj.value !== undefined && indKey !== 'value' && !shouldPreserveIndicatorValueField(type)) delete obj.value;
                    if (type && type !== indKey && obj[type] !== undefined) {
                        delete obj[type];
                    }
                    return obj;
                });

                console.log(`[Socket] ${type} update success: ${Date.now() - start}ms | Val: ${val} | Returned: ${filteredResults.length}`);

                const responseData = {
                    success: true,
                    message: "Indicator parameters updated",
                    data: filteredResults,
                    type,
                    symbol: uSym,
                    requestId: targetId,
                    instance_id: targetId,
                    id: targetId,
                    // indicatorId: targetId
                };
                logSmaRibbonIndicatorResponse(responseData, {
                    event: EVENTS.UPDATE_INDICATOR_RESPONSE,
                    type,
                    symbol: uSym,
                    interval: finalInterval,
                    requestId: requestPayload.requestId || requestPayload.id || null,
                });

                socket.emit(EVENTS.UPDATE_INDICATOR_RESPONSE, responseData);

            } catch (err) {
                console.error("[Socket Update Indicator] Error:", err.message);
                socket.emit(EVENTS.UPDATE_INDICATOR_RESPONSE, { success: false, error: err.message });
            }
        });

        // --- UNSUBSCRIBE INDICATOR EVENT ---
        socket.on(EVENTS.UNSUBSCRIBE_INDICATOR, (payload = {}) => {
            const { symbol, type, interval, id, requestId, instance_id, instanceId, indicatorId, all } = payload || {};
            const targetId = id || requestId || instance_id || instanceId || indicatorId || null;

            try {
                const store = require('./marketStore');
                const socketSubs = store.indicatorSubscriptions.get(socket.id);
                if (!socketSubs || socketSubs.size === 0) {
                    return socket.emit(EVENTS.UNSUBSCRIBE_INDICATOR_RESPONSE, {
                        success: true,
                        message: "No active indicator subscriptions found for this client",
                        removedCount: 0,
                        id: targetId,
                        requestId: targetId,
                        instance_id: targetId,
                        symbol: symbol || null,
                        type: type || null,
                        interval: interval || null,
                        removedIds: []
                    });
                }

                let removedCount = 0;
                const removedIds = [];

                if (all === true || (!symbol && !type && !interval && !targetId)) {
                    // Unsubscribe from ALL indicators for this socket
                    removedCount = socketSubs.size;
                    for (const [key, sub] of socketSubs.entries()) {
                        const subId = sub.id || sub.requestId || sub.instance_id || sub.instanceId || sub.indicatorId || key;
                        removedIds.push(subId);
                    }
                    store.indicatorSubscriptions.delete(socket.id);
                    console.log(`[Socket Unsubscribe] Cleared ALL (${removedCount}) indicator subscriptions for socket ${socket.id}`);
                } else if (targetId) {
                    // Unsubscribe by specific request ID / instance_id
                    for (const [key, sub] of socketSubs.entries()) {
                        const subId = sub.id || sub.requestId || sub.instance_id || sub.instanceId || sub.indicatorId;
                        if (
                            subId === targetId ||
                            sub.id === targetId ||
                            sub.requestId === targetId ||
                            sub.instance_id === targetId ||
                            sub.instanceId === targetId ||
                            sub.indicatorId === targetId ||
                            key.endsWith(`_${targetId}`) ||
                            key.includes(targetId)
                        ) {
                            socketSubs.delete(key);
                            removedIds.push(subId || targetId);
                            removedCount++;
                        }
                    }
                    if (socketSubs.size === 0) store.indicatorSubscriptions.delete(socket.id);
                    console.log(`[Socket Unsubscribe] Cleared ${removedCount} subscription(s) with id/requestId=${targetId} for socket ${socket.id}`);
                } else {
                    // Unsubscribe by symbol / type / interval matching
                    const normalizedSymbol = symbol ? normalizeTickSymbol(symbol) : null;
                    const normalizedType = type ? String(type).toUpperCase() : null;
                    const intervalMap = {
                        "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "one_minute": "ONE_MINUTE",
                        "3": "THREE_MINUTE", "3m": "THREE_MINUTE", "three_minute": "THREE_MINUTE",
                        "5": "FIVE_MINUTE", "5m": "FIVE_MINUTE", "five_minute": "FIVE_MINUTE",
                        "10": "TEN_MINUTE", "10m": "TEN_MINUTE", "ten_minute": "TEN_MINUTE",
                        "15": "FIFTEEN_MINUTE", "15m": "FIFTEEN_MINUTE", "fifteen_minute": "FIFTEEN_MINUTE",
                        "30": "THIRTY_MINUTE", "30m": "THIRTY_MINUTE", "thirty_minute": "THIRTY_MINUTE",
                        "60": "ONE_HOUR", "1h": "ONE_HOUR", "one_hour": "ONE_HOUR",
                        "day": "ONE_DAY", "1d": "ONE_DAY", "d": "ONE_DAY", "one_day": "ONE_DAY"
                    };
                    const normalizedInterval = interval ? (intervalMap[String(interval).toLowerCase()] || String(interval).toUpperCase()) : null;

                    for (const [key, sub] of socketSubs.entries()) {
                        const matchSymbol = !normalizedSymbol || normalizeTickSymbol(sub.symbol) === normalizedSymbol;
                        const matchType = !normalizedType || String(sub.type || "").toUpperCase() === normalizedType;
                        const matchInterval = !normalizedInterval || String(sub.interval || "ONE_MINUTE").toUpperCase() === normalizedInterval;

                        if (matchSymbol && matchType && matchInterval) {
                            const subId = sub.id || sub.requestId || sub.instance_id || sub.instanceId || sub.indicatorId || key;
                            socketSubs.delete(key);
                            removedIds.push(subId);
                            removedCount++;
                        }
                    }
                    if (socketSubs.size === 0) store.indicatorSubscriptions.delete(socket.id);
                    console.log(`[Socket Unsubscribe] Cleared ${removedCount} matching indicator subscription(s) for socket ${socket.id}`);
                }

                socket.emit(EVENTS.UNSUBSCRIBE_INDICATOR_RESPONSE, {
                    success: true,
                    message: `Unsubscribed ${removedCount} indicator subscription(s)`,
                    removedCount,
                    id: targetId || (removedIds.length === 1 ? removedIds[0] : null),
                    requestId: targetId || (removedIds.length === 1 ? removedIds[0] : null),
                    instance_id: targetId || (removedIds.length === 1 ? removedIds[0] : null),
                    symbol: symbol || null,
                    type: type || null,
                    interval: interval || null,
                    removedIds
                });
            } catch (err) {
                console.error("[Socket Unsubscribe Indicator] Error:", err.message);
                socket.emit(EVENTS.UNSUBSCRIBE_INDICATOR_RESPONSE, {
                    success: false,
                    error: err.message,
                    id: targetId,
                    requestId: targetId,
                    instance_id: targetId
                });
            }
        });


        // --- 4. SCANNER & ALERT EVENTS ---
        socket.on(EVENTS.GET_RSI_SCANNER, async (payload) => {
            try {
                const { rsi_threshold = 60, interval = '5m' } = payload;
                const { calculateRSIIndicator } = require('../Indicators/rsi-indicator');
                const { Candle } = require('../models');
                const store = require('./marketStore');

                const intervalMap = { "1m": "ONE_MINUTE", "5m": "FIVE_MINUTE", "15m": "FIFTEEN_MINUTE", "1h": "ONE_HOUR", "1d": "ONE_DAY" };
                const dbInterval = intervalMap[interval] || "FIVE_MINUTE";
                const results = [];

                for (const stock of store.stocks.slice(0, 50)) {
                    const dbCandles = await Candle.findAll({
                        where: { symbol: stock.name, interval: dbInterval },
                        order: [['timestamp', 'DESC']],
                        limit: 30
                    });

                    let candles = dbCandles.map(c => c.toJSON()).reverse();

                    // Merge live candle for real-time scanner accuracy
                    const live = store.liveCandles[stock.token];
                    if (live && interval === "5m") { // Scanner mostly uses 5m, adjust if needed
                        const liveTs = new Date(live.minute);
                        const lastCandle = candles[candles.length - 1];
                        if (!lastCandle || liveTs.getTime() > new Date(lastCandle.timestamp).getTime()) {
                            candles.push({
                                ...live,
                                timestamp: liveTs,
                                close: parseFloat(live.close)
                            });
                        } else if (liveTs.getTime() === new Date(lastCandle.timestamp).getTime()) {
                            candles[candles.length - 1] = { ...lastCandle, ...live, close: parseFloat(live.close) };
                        }
                    }

                    if (candles.length >= 15) {
                        const rsiVals = await calculateRSIIndicator(candles.map(c => ({ close: parseFloat(c.close) })), 14);
                        if (rsiVals.length >= 2) {
                            const currentRSI = rsiVals[rsiVals.length - 1]?.rsi;
                            const prevRSI = rsiVals[rsiVals.length - 2]?.rsi;
                            const threshold = parseFloat(rsi_threshold);

                            if (currentRSI > threshold && prevRSI <= threshold) {
                                results.push({
                                    symbol: stock.name,
                                    rsi: currentRSI.toFixed(2),
                                    ltp: parseFloat(candles[0].close).toFixed(2),
                                    type: 'CROSS_ABOVE'
                                });
                            }
                        }
                    }
                }
                socket.emit(EVENTS.RSI_SCANNER_RESPONSE, { success: true, data: results });
            } catch (err) {
                socket.emit(EVENTS.RSI_SCANNER_ERROR, { success: false });
            }
        });

        socket.on(EVENTS.SET_RSI_ALERT, (payload) => {
            socketAlerts.set(socket.id, { threshold: parseFloat(payload.rsi_threshold), interval: payload.interval || '5m' });
            console.log(`[Alert] Active for ${socket.id}`);
        });

        // --- 5. OPTION CHAIN EVENTS (+5 and -5 strikes streaming) ---
        socket.on(EVENTS.SUBSCRIBE_OPTION_CHAIN, async (payload = {}) => {
            try {
                const optionSubManager = require('./optionSubscriptionManager');
                const { symbol, expiry, range = 5 } = payload;
                if (!symbol) {
                    const errPayload = {
                        success: false,
                        isDerivative: false,
                        code: 'SYMBOL_REQUIRED',
                        message: 'symbol is required'
                    };
                    socket.emit(EVENTS.OPTION_CHAIN_ERROR, errPayload);
                    socket.emit(EVENTS.OPTION_CHAIN_UPDATE, errPayload);
                    return;
                }

                const result = await optionSubManager.getOptionChainSnapshotAndSubscribe(symbol, expiry, range, socket.id);
                if (!result || !result.success) {
                    const errPayload = {
                        success: false,
                        isDerivative: result?.isDerivative !== undefined ? result.isDerivative : false,
                        code: result?.code || 'OPTION_CHAIN_ERROR',
                        symbol: String(symbol).toUpperCase().trim(),
                        message: result?.error || 'Failed to resolve option chain'
                    };
                    socket.emit(EVENTS.OPTION_CHAIN_ERROR, errPayload);
                    socket.emit(EVENTS.OPTION_CHAIN_UPDATE, errPayload);
                    return;
                }

                // Join all 22 contract rooms so socket directly receives optionTickUpdate events as well
                if (Array.isArray(result.chain)) {
                    result.chain.forEach(row => {
                        if (row.call?.token) socket.join(optionSubManager.getOptionTickRoomName(row.call.token));
                        if (row.put?.token) socket.join(optionSubManager.getOptionTickRoomName(row.put.token));
                    });
                }
                socket.join(`option_chain_${result.symbol}`);

                socket.emit(EVENTS.OPTION_CHAIN_UPDATE, result);
            } catch (err) {
                console.error('[Socket Option Chain] Subscribe Error:', err.message);
                const errPayload = {
                    success: false,
                    isDerivative: false,
                    code: 'SERVER_ERROR',
                    message: err.message
                };
                socket.emit(EVENTS.OPTION_CHAIN_ERROR, errPayload);
                socket.emit(EVENTS.OPTION_CHAIN_UPDATE, errPayload);
            }
        });

        socket.on(EVENTS.UNSUBSCRIBE_OPTION_CHAIN, (payload = {}) => {
            try {
                const optionSubManager = require('./optionSubscriptionManager');
                const { symbol } = payload;
                optionSubManager.unsubscribeOptionChain(socket.id, symbol);
                if (symbol) {
                    socket.leave(`option_chain_${String(symbol).toUpperCase().trim()}`);
                }
            } catch (err) {
                console.error('[Socket Option Chain] Unsubscribe Error:', err.message);
            }
        });

        // --- 5.5 ON-DEMAND OPTION TICK STREAMING EVENTS ---
        socket.on(EVENTS.SUBSCRIBE_OPTION_TICK, async (payload = {}) => {
            try {
                const optionSubManager = require('./optionSubscriptionManager');
                const { securityId, exchangeSegment = 'NSE_FNO', symbol, underlying, strike, optionType, expiry } = payload;
                if (!securityId) {
                    return socket.emit(EVENTS.OPTION_TICK_ERROR, { message: 'securityId is required' });
                }

                const roomName = optionSubManager.getOptionTickRoomName(securityId);
                socket.join(roomName);

                // Register in manager and trigger upstream Dhan subscription if needed
                const initialSnapshot = await optionSubManager.addSubscriber(securityId, socket.id, exchangeSegment, symbol, {
                    underlying,
                    strike,
                    optionType,
                    expiry
                });

                // Handle rejection or error from subscription manager
                if (initialSnapshot && initialSnapshot.error) {
                    socket.leave(roomName);
                    return socket.emit(EVENTS.OPTION_TICK_ERROR, { message: initialSnapshot.error });
                }

                // Immediately emit instant snapshot if available in L1 cache
                if (initialSnapshot) {
                    socket.emit(EVENTS.OPTION_INITIAL_SNAPSHOT, initialSnapshot);
                }
            } catch (err) {
                console.error('[Socket Option Tick] Subscribe Error:', err.message);
                socket.emit(EVENTS.OPTION_TICK_ERROR, { message: err.message });
            }
        });

        socket.on(EVENTS.UNSUBSCRIBE_OPTION_TICK, (payload = {}) => {
            try {
                const optionSubManager = require('./optionSubscriptionManager');
                const { securityId } = payload;
                if (!securityId) return;

                const roomName = optionSubManager.getOptionTickRoomName(securityId);
                socket.leave(roomName);
                optionSubManager.removeSubscriber(securityId, socket.id);
            } catch (err) {
                console.error('[Socket Option Tick] Unsubscribe Error:', err.message);
            }
        });

        socket.on(EVENTS.GET_OPTION_TICK_SNAPSHOT, async (payload = {}) => {
            try {
                const optionSubManager = require('./optionSubscriptionManager');
                const { securityId } = payload;
                if (!securityId) {
                    return socket.emit(EVENTS.OPTION_TICK_ERROR, { message: 'securityId is required' });
                }

                const snapshot = optionSubManager.getLatestOptionTick(securityId);
                socket.emit(EVENTS.OPTION_INITIAL_SNAPSHOT, snapshot || { message: 'No option tick snapshot found yet', securityId });
            } catch (err) {
                socket.emit(EVENTS.OPTION_TICK_ERROR, { message: err.message });
            }
        });

        // --- 6. BACKTEST DASHBOARD EVENTS ---
        socket.on(EVENTS.GET_BACKTEST_DASHBOARD, async (payload) => {
            try {
                const backtestService = require('./backtestService');
                let trades = await backtestService.getTradesFromDB();

                const { symbol, initialCapital = 10000, riskFreeRate = 0.05 } = payload || {};

                if (symbol) {
                    const symbolTarget = symbol.toUpperCase();
                    trades = trades.filter(t => t.symbol.toUpperCase() === symbolTarget);
                }

                const metrics = backtestService.calculateBacktestMetrics(trades, Number(initialCapital), Number(riskFreeRate));

                socket.emit(EVENTS.BACKTEST_DASHBOARD_RESPONSE, {
                    success: true,
                    data: metrics
                });
            } catch (err) {
                console.error("[Socket Backtest Dashboard] Error:", err.message);
                socket.emit(EVENTS.BACKTEST_DASHBOARD_RESPONSE, { success: false, error: err.message });
            }
        });

        // --- 6.5 200-LEVEL FULL MARKET DEPTH EVENTS ---
        socket.on(EVENTS.SUBSCRIBE_DEPTH_200, async (payload = {}) => {
            try {
                const depthService = require('./marketDepthService');
                const { securityId, exchangeSegment = 'NSE_EQ', symbol } = payload;
                if (!securityId) {
                    return socket.emit(EVENTS.DEPTH_200_ERROR, { message: 'securityId is required' });
                }

                const roomName = `depth_200_${securityId}`;
                socket.join(roomName);

                // Register subscriber and lazy-connect Dhan upstream
                depthService.addDepthSubscriber(securityId, socket.id, exchangeSegment, symbol);

                // Send immediate snapshot from L1 cache / DB
                const snapshot = await depthService.getLatestDepth(securityId);
                if (snapshot) {
                    socket.emit(EVENTS.DEPTH_200_SNAPSHOT, snapshot);
                }
            } catch (err) {
                console.error('[Socket Depth 200] Subscribe Error:', err.message);
                socket.emit(EVENTS.DEPTH_200_ERROR, { message: err.message });
            }
        });

        socket.on(EVENTS.UNSUBSCRIBE_DEPTH_200, (payload = {}) => {
            try {
                const depthService = require('./marketDepthService');
                const { securityId } = payload;
                if (!securityId) return;

                const roomName = `depth_200_${securityId}`;
                socket.leave(roomName);
                depthService.removeDepthSubscriber(securityId, socket.id);
            } catch (err) {
                console.error('[Socket Depth 200] Unsubscribe Error:', err.message);
            }
        });

        socket.on(EVENTS.GET_DEPTH_200_SNAPSHOT, async (payload = {}) => {
            try {
                const depthService = require('./marketDepthService');
                const { securityId } = payload;
                if (!securityId) {
                    return socket.emit(EVENTS.DEPTH_200_ERROR, { message: 'securityId is required' });
                }

                const snapshot = await depthService.getLatestDepth(securityId);
                socket.emit(EVENTS.DEPTH_200_SNAPSHOT, snapshot || { message: 'No depth snapshot found yet', securityId });
            } catch (err) {
                socket.emit(EVENTS.DEPTH_200_ERROR, { message: err.message });
            }
        });

        // --- 7. CLEANUP ---
        socket.on("disconnect", (reason) => {
            const store = require('./marketStore');
            console.log(`[Socket] Client disconnected: ${socket.id} reason=${reason}`);
            try {
                const depthService = require('./marketDepthService');
                depthService.handleClientDisconnect(socket.id);
            } catch (_) { }
            try {
                const optionSubManager = require('./optionSubscriptionManager');
                optionSubManager.handleClientDisconnect(socket.id);
            } catch (_) { }
            store.indicatorSubscriptions.delete(socket.id);
            for (const key of indicatorConfigCache.keys()) {
                if (key.startsWith(`${socket.id}::`)) {
                    indicatorConfigCache.delete(key);
                }
            }
            const activeSymbols = socketToLiveSymbols.get(socket.id);
            if (activeSymbols) {
                for (const cleanSymbol of [...activeSymbols]) {
                    unregisterSocketLiveSymbol(socket.id, cleanSymbol);
                }
            }
            socketAlerts.delete(socket.id);
            // optionChainService removed
        });
    });
};

/**
 * Background Auto-Scanner (Runs every 10 seconds)
 */
setInterval(async () => {
    if (socketAlerts.size === 0) return;
    const { calculateRSIIndicator } = require('../Indicators/rsi-indicator');
    const { Candle } = require('../models');
    const store = require('./marketStore');

    for (const [socketId, config] of socketAlerts.entries()) {
        if (!config.threshold) continue;
        try {
            const socket = io.sockets.sockets.get(socketId);
            if (!socket) { socketAlerts.delete(socketId); continue; }

            const results = [];
            const dbInt = { "1m": "ONE_MINUTE", "5m": "FIVE_MINUTE", "15m": "FIFTEEN_MINUTE", "1h": "ONE_HOUR", "1d": "ONE_DAY" }[config.interval] || "FIVE_MINUTE";

            for (const stock of store.stocks.slice(0, 50)) {
                const dbCandles = await Candle.findAll({
                    where: { symbol: stock.name, interval: dbInt },
                    order: [['timestamp', 'DESC']],
                    limit: 25
                });

                let candles = dbCandles.map(c => c.toJSON()).reverse();

                // Merge live candle for real-time alert accuracy
                const live = store.liveCandles[stock.token];
                if (live && (config.interval === "1m" || config.interval === "5m")) {
                    const liveTs = new Date(live.minute);
                    const lastCandle = candles[candles.length - 1];
                    if (!lastCandle || liveTs.getTime() > new Date(lastCandle.timestamp).getTime()) {
                        candles.push({
                            ...live,
                            timestamp: liveTs,
                            close: parseFloat(live.close)
                        });
                    } else if (liveTs.getTime() === new Date(lastCandle.timestamp).getTime()) {
                        candles[candles.length - 1] = { ...lastCandle, ...live, close: parseFloat(live.close) };
                    }
                }

                if (candles.length >= 15) {
                    const rsiVals = await calculateRSIIndicator(candles.map(c => ({ close: parseFloat(c.close) })), 14);
                    if (rsiVals.length >= 2) {
                        const currentRSI = rsiVals[rsiVals.length - 1]?.rsi;
                        const prevRSI = rsiVals[rsiVals.length - 2]?.rsi;
                        const threshold = config.threshold;

                        if (currentRSI > threshold && prevRSI <= threshold) {
                            results.push({
                                symbol: stock.name,
                                rsi: currentRSI.toFixed(2),
                                ltp: parseFloat(candles[candles.length - 1].close).toFixed(2),
                                type: 'CROSS_ABOVE',
                                timestamp: new Date().toISOString()
                            });
                        }
                    }
                }
            }
            if (results.length > 0) {
                results.forEach(alert => {
                    socket.emit(EVENTS.ALERT_TRIGGERED, alert);
                });
                socket.emit(EVENTS.RSI_SCANNER_RESPONSE, { success: true, data: results, isAuto: true });
            }
        } catch (err) { }
    }
}, 10000);

const startGoldBroadcast = () => {
    const { fetchGoldHistory } = require('./commodityService');
    const broadcast = async () => {
        if (!io) return;

        // MCX Market Hours Check (9:00 AM to 11:30 PM/23:30)
        const now = new Date();
        const hr = now.getHours();
        const min = now.getMinutes();
        const isWeekend = now.getDay() === 0 || now.getDay() === 6;
        const timeVal = hr + min / 60;
        if (isWeekend || timeVal < 9.0 || timeVal > 15.5) {
            return; // Skip polling when MCX is closed to prevent 403 errors
        }

        try {
            // Fetch last 1 day of 1m data for Gold
            const results = await fetchGoldHistory("1m", 1);
            if (results?.length > 0) {
                const goldData = results.find(r => r.name === 'GOLD');
                if (goldData && goldData.data.length > 0) {
                    const lastCandle = goldData.data[goldData.data.length - 1];
                    // Format for chart: { time, open, high, low, close }
                    const formattedTickForChart = {
                        symbol: "GOLD",
                        data: {
                            time: Math.floor(new Date(lastCandle.timestamp).getTime() / 1000),
                            open: parseFloat(lastCandle.open),
                            high: parseFloat(lastCandle.high),
                            low: parseFloat(lastCandle.low),
                            close: parseFloat(lastCandle.close),
                        }
                    };
                    io.emit(EVENTS.GOLD_UPDATE, formattedTickForChart);

                    // Update store so AlertService and dbService can see the live candle
                    const goldToken = goldData.token;
                    const liveData = {
                        open: parseFloat(lastCandle.open),
                        high: parseFloat(lastCandle.high),
                        low: parseFloat(lastCandle.low),
                        close: parseFloat(lastCandle.close),
                        volume: 0,
                        minute: lastCandle.timestamp
                    };
                    store.liveCandles["GOLD"] = liveData;
                    store.liveCandles[goldToken] = liveData;

                    // Trigger Alert Scanner with real numeric token
                    const alertService = require('./alertService');
                    alertService.checkAlerts({
                        token: goldToken,
                        symbol: "GOLD",
                        last_traded_price: Number(lastCandle.close)
                    });

                    // Persistent Save to DB is DISABLED for GOLD/MCX as per user request
                }
            }
        } catch (err) {
            console.error("[GoldBroadcast] Error:", err.message);
        }
    };
    setInterval(broadcast, 5000);
};

const indicatorCandleCache = new Map(); // Map<subKey, { candles, lastFetch }>

const getIO = () => {
    if (!io) throw new Error("Socket.io not initialized!");
    return io;
};

const handleIndicatorBroadcast = async (tick) => {
    const store = require('./marketStore');
    if (!io || !store.indicatorSubscriptions || store.indicatorSubscriptions.size === 0) return;

    const { prepareCandlesWithIndicators } = require('../helper');
    const { getCandlesWithCache, formatDate } = require('./dbService');

    const cleanToken = String(tick.token || "").replace(/\"/g, "").trim();
    const tickSymbol = String(tick.symbol || store.tokenToName[cleanToken] || "").toUpperCase();

    for (const [socketId, subs] of store.indicatorSubscriptions.entries()) {
        const socket = io.sockets.sockets.get(socketId);
        if (!socket) {
            store.indicatorSubscriptions.delete(socketId);
            continue;
        }

        for (const [subKey, sub] of subs.entries()) {
            // Match by token or symbol
            if (String(sub.token || "").replace(/\"/g, "").trim() === cleanToken || String(sub.symbol || "").toUpperCase() === tickSymbol) {
                try {
                    const now = Date.now();
                    const isCMFLiveSub = isCMFType(sub.type);

                    // --- INTERVAL-BASED THROTTLING ---
                    // Only emit when a new candle would have started for the subscribed interval
                    const intervalMs = getIndicatorIntervalMs(sub.interval);
                    const tickTimeMs = parseExchangeTimeToMs(
                        tick.exchange_timestamp ||
                        tick.exchangeTimestamp ||
                        tick.tickTime ||
                        tick.last_update_time ||
                        now
                    );
                    if (!isDhanLiveTickAllowed(tickTimeMs, tick.exchange || sub.exchange || "NSE")) {
                        continue;
                    }
                    const currentIntervalBucket = Math.floor(tickTimeMs / intervalMs);

                    const isNewIntervalBucket = sub.lastIntervalBucket !== currentIntervalBucket;
                    const throttleMs = isCMFLiveSub ? LIVE_CMF_THROTTLE_MS : LIVE_INDICATOR_PUSH_THROTTLE_MS;
                    if (sub.liveIndicatorBroadcastInFlight) {
                        continue;
                    }
                    if (!isNewIntervalBucket && sub.lastLiveIndicatorEmitAt && now - sub.lastLiveIndicatorEmitAt < throttleMs) {
                        continue;
                    }
                    sub.liveIndicatorBroadcastInFlight = true;

                    console.log(`[IndicatorMatch] Live indicator push for ${tickSymbol} ${sub.type} (${sub.interval}) - Socket: ${socketId}`);

                    // --- AUTOMATIC LOOKBACK FOR WARMUP ---
                    let dynamicFrom = null;
                    // BEFORE
                    // let dynamicTo = formatDate(new Date(), "15:30");
                    // AFTER
                    let dynamicTo = formatDate(new Date(), "15:15");
                    if (sub.interval === "ONE_MINUTE" || sub.interval === "THREE_MINUTE" || sub.interval === "FIVE_MINUTE") {
                        const fiveDaysAgo = new Date();
                        fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);
                        dynamicFrom = formatDate(fiveDaysAgo, "09:15");
                    }

                    const candleCacheKey = `${sub.symbol}_${sub.interval}`;
                    const cacheEntry = indicatorCandleCache.get(candleCacheKey);
                    let candles = [];

                    if (
                        cacheEntry &&
                        Array.isArray(cacheEntry.candles) &&
                        cacheEntry.candles.length > 0 &&
                        now - cacheEntry.lastFetch < INDICATOR_CANDLE_CACHE_TTL_MS
                    ) {
                        candles = cacheEntry.candles.map((candle) => ({ ...candle }));
                    }

                    if (candles.length === 0) {
                        // Mark as fetching immediately to prevent promise explosion on rapid ticks
                        indicatorCandleCache.set(candleCacheKey, { candles: cacheEntry ? cacheEntry.candles : [], lastFetch: now });

                        const result = await getCandlesWithCache(sub.symbol, sub.token, sub.exchange, sub.interval, dynamicFrom, dynamicTo, sub.extraInfo);
                        candles = result?.data || [];
                        indicatorCandleCache.set(candleCacheKey, { candles: [...candles], lastFetch: Date.now() });
                    }


                    if (candles.length < 15) {
                        console.warn(`[LivePush] ${sub.symbol} has only ${candles.length} candles. Indicator ${sub.type} might be 0/null.`);
                    }

                    candles = mergeCurrentTickIntoIndicatorCandles(candles, tick, sub);

                    const indType = (sub.type || "RSI").toUpperCase();
                    const configSub = { ...sub, ...(sub.body || {}) };
                    const indResults = await prepareCandlesWithIndicators(indType, candles, { json: d => d, send: d => d }, configSub);
                    if (indResults && indResults.length > 0) {
                        const indKey = sub.type.toLowerCase();
                        const latest = selectIndicatorResultRow(sub.type, indResults, configSub, true);
                        let val = getLiveIndicatorScalar(sub.type, latest, configSub);

                        const timeFields = buildLiveIndicatorTimeFields(latest);
                        const livePushData = {
                            ...timeFields,
                            receivedAt: new Date().toISOString(),
                            [indKey]: toIndicatorPayloadValue(val),
                            last_traded_price: parseFloat(
                                getPositiveNumber(tick.last_traded_price, tick.ltp, tick.close, latest.last_traded_price, latest.close) || 0
                            ),
                            isLive: true,
                            source: "ws",
                            status: true
                        };

                        appendLiveIndicatorMovingAverageFields(livePushData, latest, configSub);
                        appendExtendedIndicatorFields(sub.type, livePushData, latest);

                        if (isVWAPType(sub.type)) {
                            appendVWAPFields(livePushData, latest);
                        }

                        if (isBody915DNAType(sub.type)) {
                            appendBody915DNAFields(livePushData, latest);
                        }

                        if (isMACDType(sub.type)) {
                            appendMACDFields(livePushData, latest);
                        }

                        if (isPVOType(sub.type)) {
                            appendPVOFields(livePushData, latest);
                        }

                        if (isCMFType(sub.type)) {
                            appendCMFFields(livePushData, latest);
                        }

                        if (isBollingerBandsType(sub.type)) {
                            appendBollingerBandsFields(livePushData, latest);
                        }

                        if (isKeltnerChannelsType(sub.type)) {
                            appendKeltnerChannelsFields(livePushData, latest);
                        }

                        if (isDonchianChannelsType(sub.type)) {
                            appendDonchianChannelsFields(livePushData, latest);
                        }

                        if (isIchimokuType(sub.type)) {
                            appendIchimokuFields(livePushData, latest);
                        }

                        if (isVolatilityMomentumType(sub.type)) {
                            appendVolatilityMomentumFields(livePushData, latest);
                        }

                        if (isSuperSmootherType(sub.type)) {
                            appendSuperSmootherFields(livePushData, latest);
                        }

                        if (isHealthyBoxType(sub.type)) {
                            appendHealthyBoxFields(livePushData, latest);
                        }

                        if (isHMA60BoxDistanceType(sub.type)) {
                            appendHMA60BoxDistanceFields(livePushData, latest);
                        }

                        if (isSSLHybridType(sub.type)) {
                            appendSSLHybridFields(livePushData, latest);
                        }

                        if (sub.type && sub.type.toUpperCase() === 'MA_RIBBON') {
                            livePushData.ma1 = latest.ma1;
                            livePushData.ma2 = latest.ma2;
                            livePushData.ma3 = latest.ma3;
                            livePushData.ma4 = latest.ma4;
                        }

                        Object.keys(livePushData).forEach(key => {
                            if (key.toLowerCase() === indKey && key !== indKey) {
                                delete livePushData[key];
                            }
                        });
                        if (livePushData.value !== undefined && indKey !== 'value' && !shouldPreserveIndicatorValueField(sub.type)) delete livePushData.value;
                        if (sub.type && sub.type !== indKey && livePushData[sub.type] !== undefined) {
                            delete livePushData[sub.type];
                        }
                        if (sub.type && sub.type.toUpperCase() !== indKey && livePushData[sub.type.toUpperCase()] !== undefined) {
                            delete livePushData[sub.type.toUpperCase()];
                        }

                        const subId = sub.id || sub.requestId || sub.instance_id || sub.instanceId || sub.indicatorId || null;
                        if (subId) {
                            livePushData.requestId = subId;
                            livePushData.instance_id = subId;
                            livePushData.id = subId;
                            livePushData.indicatorId = subId;
                        }

                        const livePushPayload = {
                            success: true,
                            symbol: sub.symbol,
                            type: sub.type,
                            requestId: subId,
                            instance_id: subId,
                            id: subId,
                            // indicatorId: subId,
                            isLivePush: true,
                            isLive: true,
                            source: "ws",
                            data: [livePushData]
                        };

                        socket.emit(EVENTS.LIVE_INDICATOR_RESPONSE, livePushPayload);
                        logSmaRibbonIndicatorResponse(livePushPayload, {
                            event: EVENTS.LIVE_INDICATOR_RESPONSE,
                            type: sub.type,
                            symbol: sub.symbol,
                            interval: sub.interval,
                            requestId: subId || sub.id || null,
                        });
                        const emittedAt = Date.now();
                        sub.lastIntervalBucket = currentIntervalBucket;
                        sub.lastLiveIndicatorEmitAt = emittedAt;
                        sub.lastEmit = emittedAt;
                        console.log(`[LivePush] Emitted liveIndicatorResponse for ${sub.symbol} ${sub.type} | ${indKey}=${formatIndicatorLogValue(val)}`);
                    }
                } catch (err) {
                    console.error(`[LivePush] Indicator broadcast error for ${sub.symbol || tickSymbol} ${sub.type || ""}:`, err.message);
                } finally {
                    sub.liveIndicatorBroadcastInFlight = false;
                }
            }
        }
    }
};

let liveIndicatorPeriodicInFlight = false;
setInterval(async () => {
    if (
        liveIndicatorPeriodicInFlight ||
        !io ||
        !store.indicatorSubscriptions ||
        store.indicatorSubscriptions.size === 0
    ) {
        return;
    }

    const tickByKey = new Map();
    for (const subs of store.indicatorSubscriptions.values()) {
        for (const sub of subs.values()) {
            const token = String(sub.token || "").replace(/\"/g, "").trim();
            const symbol = String(sub.symbol || "").toUpperCase();
            const exchange = sub.exchange || "NSE";
            const live = (token && store.liveCandles[token]) || store.liveCandles[symbol];
            const raw =
                store.latestMarketData[`${symbol}:${exchange}`] ||
                store.latestMarketData[symbol] ||
                null;

            if (!live && !raw) continue;

            const lastPrice = Number(raw?.last_traded_price || raw?.ltp || raw?.close || live?.close);
            if (!Number.isFinite(lastPrice) || lastPrice <= 0) continue;

            tickByKey.set(`${symbol}:${exchange}:${token}`, {
                ...(raw || {}),
                token,
                symbol,
                exchange,
                close: Number(raw?.close || live?.close || lastPrice),
                last_traded_price: lastPrice,
                volume: Number(live?.volume || raw?.volume || raw?.tradeVolume || raw?.vol_traded || raw?.total_traded_quantity || 0),
                tickTime: raw?.exchange_timestamp || raw?.tickTime || live?.tickTime || live?.minute || Date.now(),
                last_update_time: raw?.last_update_time || raw?.exchange_timestamp || live?.minute || Date.now(),
            });
        }
    }

    if (tickByKey.size === 0) return;

    liveIndicatorPeriodicInFlight = true;
    try {
        await Promise.allSettled(
            Array.from(tickByKey.values()).map((tick) => handleIndicatorBroadcast(tick))
        );
    } finally {
        liveIndicatorPeriodicInFlight = false;
    }
}, LIVE_INDICATOR_PERIODIC_POLL_MS);

module.exports = {
    connectSocket,
    getIO,
    startGoldBroadcast,
    handleIndicatorBroadcast,
    handleMasterWatchlistTickBroadcast,
    calculateIndicatorDetailsResponse,
};
