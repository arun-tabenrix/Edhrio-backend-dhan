const store = require("./marketStore");

const INTERVAL_MINUTES = {
    ONE_MINUTE: 1,
    THREE_MINUTE: 3,
    FIVE_MINUTE: 5,
    TEN_MINUTE: 10,
    FIFTEEN_MINUTE: 15,
    THIRTY_MINUTE: 30,
    ONE_HOUR: 60,
};

const HISTORICAL_CANDLE_CACHE_TTL_MS = Number(process.env.LIVE_TICK_HISTORICAL_CANDLE_CACHE_TTL_MS || 10 * 60 * 1000);
const HISTORICAL_CANDLE_CACHE_MAX_PER_KEY = Number(process.env.LIVE_TICK_HISTORICAL_CANDLE_CACHE_MAX_PER_KEY || 120);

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
            JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
        };
        const monthIndex = monthLookup[mon.toUpperCase()];
        if (monthIndex !== undefined) {
            return Date.UTC(
                Number(yyyy),
                monthIndex,
                Number(dd),
                Number(hh),
                Number(mm),
                Number(ss),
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

function getIntervalMinutes(interval) {
    return INTERVAL_MINUTES[String(interval || "FIVE_MINUTE").toUpperCase()] || 5;
}

function getHistoricalCandleCacheKey({ token, symbol, exchange, interval }) {
    const tokenKey = String(token || "").replace(/\"/g, "").trim();
    const symbolKey = String(symbol || tokenKey || "").toUpperCase();
    const exchangeKey = String(exchange || "NSE").toUpperCase();
    const intervalKey = String(interval || "FIVE_MINUTE").toUpperCase();
    return `${tokenKey || symbolKey}|${symbolKey}|${exchangeKey}|${intervalKey}`;
}

function getCandleTimestampMs(candle = {}) {
    if (Number.isFinite(Number(candle.minute)) && Number(candle.minute) > 0) return Number(candle.minute);
    if (Number.isFinite(Number(candle.time)) && Number(candle.time) > 0) {
        const time = Number(candle.time);
        return time > 10000000000 ? time : time * 1000;
    }
    const parsed = new Date(candle.timestamp || candle.datetime || candle.date).getTime();
    return Number.isFinite(parsed) ? parsed : null;
}

function normalizeHistoricalCandle(candle, { token, symbol, exchange, interval }) {
    const timestampMs = getCandleTimestampMs(candle);
    if (!Number.isFinite(timestampMs)) return null;

    const open = Number(candle.open);
    const high = Number(candle.high);
    const low = Number(candle.low);
    const close = Number(candle.close);
    const volume = Number(candle.volume || 0);

    if (
        !Number.isFinite(open) ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        !Number.isFinite(close) ||
        open <= 0 ||
        high <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < low ||
        high < open ||
        high < close ||
        low > open ||
        low > close
    ) {
        return null;
    }

    const intervalMs = getIntervalMinutes(interval) * 60 * 1000;
    const bucketStartMs = Math.floor(timestampMs / intervalMs) * intervalMs;

    return {
        symbol: String(symbol || candle.symbol || "").toUpperCase(),
        token: String(token || candle.token || "").replace(/\"/g, "").trim(),
        exchange: String(exchange || candle.exchange || "NSE").toUpperCase(),
        interval: String(interval || candle.interval || "FIVE_MINUTE").toUpperCase(),
        timestamp: new Date(bucketStartMs),
        time: Math.floor(bucketStartMs / 1000),
        open,
        high,
        low,
        close,
        volume: Number.isFinite(volume) ? volume : 0,
        minute: bucketStartMs,
        tickTime: candle.tickTime || candle.datetime || candle.timestamp,
        source: candle.source || "historical_candle_cache",
        cachedAt: Date.now(),
    };
}

function ensureHistoricalCandleCache() {
    if (!store.historicalCandleCache) {
        store.historicalCandleCache = new Map();
    }
    return store.historicalCandleCache;
}

function cacheHistoricalCandles({ token, symbol, exchange, interval, candles = [] }) {
    if (!Array.isArray(candles) || candles.length === 0) return;

    const cache = ensureHistoricalCandleCache();
    const key = getHistoricalCandleCacheKey({ token, symbol, exchange, interval });
    const existing = cache.get(key) || new Map();

    for (const candle of candles) {
        if (candle?.isLive || String(candle?.source || "").startsWith("live")) continue;
        const normalized = normalizeHistoricalCandle(candle, { token, symbol, exchange, interval });
        if (!normalized) continue;
        existing.set(normalized.minute, normalized);
    }

    const sortedKeys = Array.from(existing.keys()).sort((a, b) => a - b);
    while (sortedKeys.length > HISTORICAL_CANDLE_CACHE_MAX_PER_KEY) {
        const oldest = sortedKeys.shift();
        existing.delete(oldest);
    }

    cache.set(key, existing);
}

function getCachedHistoricalCandle({ token, symbol, exchange, interval, latestMarketData, fallbackCandle }) {
    const cache = store.historicalCandleCache;
    if (!(cache instanceof Map)) return null;

    const intervalKey = String(interval || "FIVE_MINUTE").toUpperCase();
    const intervalMs = getIntervalMinutes(intervalKey) * 60 * 1000;
    const latestMs =
        Number(fallbackCandle?.minute) ||
        parseExchangeTimeToMs(
            latestMarketData?.exchange_timestamp ||
            latestMarketData?.exchangeTimestamp ||
            latestMarketData?.last_update_time ||
            latestMarketData?.tickTime ||
            latestMarketData?.datetime,
        );

    if (!Number.isFinite(latestMs) || latestMs <= 0) return null;

    const bucketStartMs = Math.floor(latestMs / intervalMs) * intervalMs;
    const keysToTry = [
        getHistoricalCandleCacheKey({ token, symbol, exchange, interval: intervalKey }),
        getHistoricalCandleCacheKey({ token: "", symbol, exchange, interval: intervalKey }),
    ];

    for (const key of keysToTry) {
        const bucketMap = cache.get(key);
        if (!(bucketMap instanceof Map)) continue;

        const staleCutoff = Date.now() - HISTORICAL_CANDLE_CACHE_TTL_MS;
        const candle = bucketMap.get(bucketStartMs);
        if (candle && (!candle.cachedAt || candle.cachedAt >= staleCutoff)) {
            return {
                ...candle,
                source: "historical_candle_cache",
                tickTime: latestMarketData?.exchange_timestamp || candle.tickTime,
            };
        }
    }

    return null;
}

function pruneMinuteHistory(historyMap, latestMinuteMs) {
    const retentionMs = 36 * 60 * 60 * 1000;
    const cutoff = latestMinuteMs - retentionMs;
    for (const minuteKey of historyMap.keys()) {
        if (minuteKey < cutoff) {
            historyMap.delete(minuteKey);
        }
    }
}

function upsertLiveMinuteCandle({
    token,
    symbol,
    exchange,
    ltp,
    totalVolume = 0,
    exchangeTime,
    exchangeTimestamp,
    readableTimestamp,
}) {
    let tokenKey = String(token || "");
    const price = Number(ltp);
    if (!tokenKey || !Number.isFinite(price) || price <= 0) return null;

    // Defense-in-depth: If exchange or symbol indicates an index, normalize any raw Dhan token ("13", "25", etc.)
    // to the unique 8-digit canonical index token ("99926000", "99926009", etc.)
    const normExchange = String(exchange || "").toUpperCase();
    const normSymbol = String(symbol || "").toUpperCase().replace(/-EQ$/, "").trim();
    if (normExchange === "IDX_I" || normExchange === "INDEX" || normSymbol === "NIFTY" || normSymbol === "BANKNIFTY" || normSymbol.startsWith("NIFTY ")) {
        const { INDICES } = require("../constants/stockSymbols");
        const idx = INDICES.find(i => i.name === normSymbol || String(i.dhanToken) === tokenKey || String(i.token) === tokenKey);
        if (idx) {
            tokenKey = String(idx.token);
        }
    }

    // Hard physical price circuit breaker:
    // Dhan security ID 13 is ABB on NSE (trades ~6,000-8,000) and NIFTY 50 on IDX_I (trades > 24,000).
    // Dhan security ID 25 is ADANIENT on NSE (trades ~2,000-3,500) and BANKNIFTY on IDX_I (trades > 50,000).
    if (tokenKey === "13" && price > 12000) {
        tokenKey = "99926000";
    } else if (tokenKey === "25" && price > 10000) {
        tokenKey = "99926009";
    } else if (tokenKey === "99926000" && price < 15000) {
        tokenKey = "13";
    } else if (tokenKey === "99926009" && price < 15000) {
        tokenKey = "25";
    }

    const exchangeMs = parseExchangeTimeToMs(exchangeTime || exchangeTimestamp);
    const currentMinute = Math.floor(exchangeMs / 60000) * 60000;
    const cumulativeVolume = parseInt(totalVolume, 10) || 0;

    const existing = store.liveCandles[tokenKey];
    // Self-healing: if an existing candle has prices diverging by >60% (e.g. index/stock price collision), reset it immediately
    const isContaminated = existing && (
        Math.abs(existing.open - price) / Math.min(existing.open, price) > 0.6 ||
        Math.abs(existing.high - price) / Math.min(existing.high, price) > 0.6
    );

    if (!existing || existing.minute !== currentMinute || isContaminated) {
        store.liveCandles[tokenKey] = {
            open: price,
            high: price,
            low: price,
            close: price,
            volume: 0,
            startVolume: cumulativeVolume,
            minute: currentMinute,
            tickTime: exchangeTimestamp || new Date(exchangeMs).toISOString(),
            readableTickTime: readableTimestamp,
        };
    } else {
        existing.high = Math.max(existing.high, price);
        existing.low = Math.min(existing.low, price);
        existing.close = price;
        existing.volume = Math.max(0, cumulativeVolume - (existing.startVolume || 0));
        existing.tickTime = exchangeTimestamp || new Date(exchangeMs).toISOString();
        existing.readableTickTime = readableTimestamp;
    }

    if (!store.liveMinuteHistory) {
        store.liveMinuteHistory = {};
    }
    if (!store.liveMinuteHistory[tokenKey]) {
        store.liveMinuteHistory[tokenKey] = new Map();
    }

    const history = store.liveMinuteHistory[tokenKey];
    const current = store.liveCandles[tokenKey];
    const previous = history.get(currentMinute);
    if (!previous) {
        history.set(currentMinute, {
            minute: currentMinute,
            open: current.open,
            high: current.high,
            low: current.low,
            close: current.close,
            volume: current.volume,
            tickTime: current.tickTime,
            readableTickTime: current.readableTickTime,
        });
    } else {
        const isPreviousCorrupted = (
            Math.abs(previous.high - price) / price > 0.4 ||
            Math.abs(previous.open - price) / price > 0.4
        );
        if (isPreviousCorrupted) {
            previous.open = price;
            previous.high = price;
            previous.low = price;
            previous.close = price;
        } else {
            previous.high = Math.max(previous.high, current.high);
            previous.low = Math.min(previous.low, current.low);
            previous.close = current.close;
        }
        previous.volume = current.volume;
        previous.tickTime = current.tickTime;
        previous.readableTickTime = current.readableTickTime;
    }

    pruneMinuteHistory(history, currentMinute);
    return store.liveCandles[tokenKey];
}

function getAggregatedLiveCandle({
    token,
    symbol,
    exchange,
    interval,
    latestMarketData,
}) {
    let tokenKey = String(token || "");
    if (!tokenKey) return null;

    const normExchange = String(exchange || latestMarketData?.exchange || "").toUpperCase();
    const normSymbol = String(symbol || latestMarketData?.symbol || "").toUpperCase().replace(/-EQ$/, "").trim();
    if (normExchange === "IDX_I" || normExchange === "INDEX" || normSymbol === "NIFTY" || normSymbol === "BANKNIFTY" || normSymbol.startsWith("NIFTY ")) {
        const { INDICES } = require("../constants/stockSymbols");
        const idx = INDICES.find(i => i.name === normSymbol || String(i.dhanToken) === tokenKey || String(i.token) === tokenKey);
        if (idx) {
            tokenKey = String(idx.token);
        }
    }

    const refPrice = parseFloat(
        latestMarketData?.last_traded_price ||
        latestMarketData?.ltp ||
        latestMarketData?.close ||
        store.liveCandles?.[tokenKey]?.close ||
        0
    );

    // Hard physical circuit breaker:
    if (tokenKey === "13" && refPrice > 12000) {
        tokenKey = "99926000";
    } else if (tokenKey === "25" && refPrice > 10000) {
        tokenKey = "99926009";
    }

    const minuteCandle = store.liveCandles[tokenKey];
    const minutes = getIntervalMinutes(interval);

    const latestMs = minuteCandle?.minute || parseExchangeTimeToMs(
        latestMarketData?.exchange_timestamp ||
        latestMarketData?.last_update_time ||
        latestMarketData?.tickTime,
    );

    if (!Number.isFinite(latestMs) || latestMs <= 0) return null;

    const intervalMs = minutes * 60 * 1000;
    const intervalStartMs = Math.floor(latestMs / intervalMs) * intervalMs;
    const history = store.liveMinuteHistory?.[tokenKey];

    let sourceCandles = [];
    if (history instanceof Map && history.size > 0) {
        for (const [minuteKey, candle] of history.entries()) {
            if (minuteKey >= intervalStartMs && minuteKey <= latestMs) {
                sourceCandles.push(candle);
            }
        }
    }

    if (sourceCandles.length === 0 && minuteCandle) {
        sourceCandles = [minuteCandle];
    }
    if (sourceCandles.length === 0) return null;

    if (refPrice > 0 && sourceCandles.length > 0 && normExchange !== "IDX_I") {
        const filtered = sourceCandles.filter(c => {
            const highDiv = Math.abs(Number(c.high) - refPrice) / refPrice;
            const openDiv = Math.abs(Number(c.open) - refPrice) / refPrice;
            const lowDiv = Math.abs(Number(c.low) - refPrice) / refPrice;
            return highDiv < 0.4 && openDiv < 0.4 && lowDiv < 0.4;
        });
        if (filtered.length > 0) {
            sourceCandles = filtered;
        } else if (minuteCandle && Math.abs(Number(minuteCandle.close) - refPrice) / refPrice < 0.4) {
            sourceCandles = [minuteCandle];
        }
    }

    sourceCandles.sort((a, b) => a.minute - b.minute);
    const first = sourceCandles[0];
    const last = sourceCandles[sourceCandles.length - 1];

    let open = Number(first.open);
    let high = Math.max(...sourceCandles.map((c) => Number(c.high)));
    let low = Math.min(...sourceCandles.map((c) => Number(c.low)));
    let close = Number(last.close);
    let volume = sourceCandles.reduce((sum, candle) => sum + (Number(candle.volume) || 0), 0);

    const latestPrice = parseFloat(
        latestMarketData?.last_traded_price ||
        latestMarketData?.ltp ||
        latestMarketData?.close ||
        close,
    );

    if (Number.isFinite(latestPrice) && latestPrice > 0) {
        close = latestPrice;
        high = Math.max(high, latestPrice);
        low = Math.min(low, latestPrice);
    }

    return {
        symbol: symbol.toUpperCase(),
        token,
        exchange,
        interval,
        timestamp: new Date(intervalStartMs),
        time: Math.floor(intervalStartMs / 1000),
        open,
        high,
        low,
        close,
        volume,
        minute: intervalStartMs,
        tickTime: last.tickTime || latestMarketData?.exchange_timestamp,
        readableTickTime: last.readableTickTime || latestMarketData?.readable_timestamp,
    };
}

function getPositiveFiniteNumber(...values) {
    for (const value of values) {
        const numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
    return null;
}

function getLiveChartCandle({
    token,
    symbol,
    exchange,
    interval = "FIVE_MINUTE",
    latestMarketData,
    fallbackCandle,
}) {
    const tokenKey = String(token || "");
    if (!tokenKey) return null;

    const normalizedInterval = String(interval || "FIVE_MINUTE").toUpperCase();
    const symbolKey = String(symbol || latestMarketData?.symbol || tokenKey).toUpperCase();
    const exchangeKey = String(exchange || latestMarketData?.exchange || "NSE").toUpperCase();
    const historicalCandle = getCachedHistoricalCandle({
        token: tokenKey,
        symbol: symbolKey,
        exchange: exchangeKey,
        interval: normalizedInterval,
        latestMarketData,
        fallbackCandle,
    });
    const aggregated = getAggregatedLiveCandle({
        token: tokenKey,
        symbol: symbolKey,
        exchange: exchangeKey,
        interval: normalizedInterval,
        latestMarketData,
    });
    const candle = historicalCandle || aggregated || fallbackCandle || null;

    const fallbackPrice = getPositiveFiniteNumber(
        latestMarketData?.last_traded_price,
        latestMarketData?.ltp,
        latestMarketData?.close,
        latestMarketData?.close_price,
        candle?.close,
        candle?.open,
        fallbackCandle?.close,
        fallbackCandle?.open,
    );
    if (!candle && !fallbackPrice) return null;

    const open = getPositiveFiniteNumber(candle?.open, fallbackCandle?.open, fallbackPrice);
    const close = getPositiveFiniteNumber(candle?.close, historicalCandle ? null : latestMarketData?.last_traded_price, historicalCandle ? null : latestMarketData?.ltp, fallbackPrice);
    if (!open || !close) return null;

    const highCandidates = [
        candle?.high,
        historicalCandle ? null : fallbackCandle?.high,
        open,
        close,
        historicalCandle ? null : fallbackPrice,
    ].map(Number).filter((value) => Number.isFinite(value) && value > 0);
    const lowCandidates = [
        candle?.low,
        historicalCandle ? null : fallbackCandle?.low,
        open,
        close,
        historicalCandle ? null : fallbackPrice,
    ].map(Number).filter((value) => Number.isFinite(value) && value > 0);

    const filteredHighCandidates = (fallbackPrice > 0 && exchangeKey !== "IDX_I")
        ? highCandidates.filter(val => Math.abs(val - fallbackPrice) / fallbackPrice < 0.4)
        : highCandidates;
    const finalHigh = filteredHighCandidates.length > 0 ? Math.max(...filteredHighCandidates) : fallbackPrice;

    const filteredLowCandidates = (fallbackPrice > 0 && exchangeKey !== "IDX_I")
        ? lowCandidates.filter(val => Math.abs(val - fallbackPrice) / fallbackPrice < 0.4)
        : lowCandidates;
    const finalLow = filteredLowCandidates.length > 0 ? Math.min(...filteredLowCandidates) : fallbackPrice;

    const minute = Number(candle?.minute || fallbackCandle?.minute || 0);

    return {
        ...(candle || {}),
        symbol: symbolKey,
        token: tokenKey,
        exchange: exchangeKey,
        interval: normalizedInterval,
        timestamp: candle?.timestamp || (minute > 0 ? new Date(minute) : undefined),
        time: candle?.time || (minute > 0 ? Math.floor(minute / 1000) : undefined),
        open,
        high: finalHigh,
        low: finalLow,
        close,
        volume: Math.max(0, Number(candle?.volume || fallbackCandle?.volume || 0) || 0),
        minute: minute || candle?.minute,
        tickTime: candle?.tickTime || fallbackCandle?.tickTime || latestMarketData?.exchange_timestamp,
        readableTickTime: candle?.readableTickTime || fallbackCandle?.readableTickTime || latestMarketData?.readable_timestamp,
    };
}

function buildBucketCandle({
    sourceCandles,
    bucketStartMs,
    symbol,
    token,
    exchange,
    interval,
    latestMarketData,
    isLatestBucket = false,
}) {
    if (!Array.isArray(sourceCandles) || sourceCandles.length === 0) return null;

    const first = sourceCandles[0];
    const last = sourceCandles[sourceCandles.length - 1];

    let open = Number(first.open);
    let high = Math.max(...sourceCandles.map((c) => Number(c.high)));
    let low = Math.min(...sourceCandles.map((c) => Number(c.low)));
    let close = Number(last.close);
    const volume = sourceCandles.reduce((sum, candle) => sum + (Number(candle.volume) || 0), 0);

    if (isLatestBucket) {
        const latestPrice = parseFloat(
            latestMarketData?.last_traded_price ||
            latestMarketData?.ltp ||
            latestMarketData?.close ||
            close,
        );
        if (Number.isFinite(latestPrice) && latestPrice > 0) {
            close = latestPrice;
            high = Math.max(high, latestPrice);
            low = Math.min(low, latestPrice);
        }
    }

    return {
        symbol: symbol.toUpperCase(),
        token,
        exchange,
        interval,
        timestamp: new Date(bucketStartMs),
        time: Math.floor(bucketStartMs / 1000),
        open,
        high,
        low,
        close,
        volume,
        minute: bucketStartMs,
        tickTime: last.tickTime || latestMarketData?.exchange_timestamp,
        readableTickTime: last.readableTickTime || latestMarketData?.readable_timestamp,
    };
}

function getRecentAggregatedLiveCandles({
    token,
    symbol,
    exchange,
    interval,
    latestMarketData,
    buckets = 12,
}) {
    let tokenKey = String(token || "");
    const normExchange = String(exchange || latestMarketData?.exchange || "").toUpperCase();
    const normSymbol = String(symbol || latestMarketData?.symbol || "").toUpperCase().replace(/-EQ$/, "").trim();
    if (normExchange === "IDX_I" || normExchange === "INDEX" || normSymbol === "NIFTY" || normSymbol === "BANKNIFTY" || normSymbol.startsWith("NIFTY ")) {
        const { INDICES } = require("../constants/stockSymbols");
        const idx = INDICES.find(i => i.name === normSymbol || String(i.dhanToken) === tokenKey || String(i.token) === tokenKey);
        if (idx) {
            tokenKey = String(idx.token);
        }
    }
    const history = store.liveMinuteHistory?.[tokenKey];
    if (!tokenKey || !(history instanceof Map) || history.size === 0) return [];

    const minutes = getIntervalMinutes(interval);
    const intervalMs = minutes * 60 * 1000;
    const minuteKeys = Array.from(history.keys()).sort((a, b) => a - b);
    const latestMs = minuteKeys[minuteKeys.length - 1];
    if (!Number.isFinite(latestMs) || latestMs <= 0) return [];

    const latestBucketStartMs = Math.floor(latestMs / intervalMs) * intervalMs;
    const candles = [];

    for (let offset = buckets - 1; offset >= 0; offset -= 1) {
        const bucketStartMs = latestBucketStartMs - (offset * intervalMs);
        const bucketEndMs = bucketStartMs + intervalMs;
        const sourceCandles = [];

        for (const [minuteKey, candle] of history.entries()) {
            if (minuteKey >= bucketStartMs && minuteKey < bucketEndMs) {
                sourceCandles.push(candle);
            }
        }

        if (sourceCandles.length === 0) continue;
        sourceCandles.sort((a, b) => a.minute - b.minute);

        const bucketCandle = buildBucketCandle({
            sourceCandles,
            bucketStartMs,
            symbol,
            token,
            exchange,
            interval,
            latestMarketData,
            isLatestBucket: bucketStartMs === latestBucketStartMs,
        });

        if (bucketCandle) candles.push(bucketCandle);
    }

    return candles;
}

function getIndicatorIntervalMs(interval) {
    const intervalMinutesMap = {
        ONE_MINUTE: 1,
        THREE_MINUTE: 3,
        FIVE_MINUTE: 5,
        TEN_MINUTE: 10,
        FIFTEEN_MINUTE: 15,
        THIRTY_MINUTE: 30,
        ONE_HOUR: 60,
        ONE_DAY: 1440,
    };
    return (intervalMinutesMap[String(interval || "").toUpperCase()] || 1) * 60 * 1000;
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
            volume: 0,
        }));
    }

    return output;
}

module.exports = {
    INTERVAL_MINUTES,
    cacheHistoricalCandles,
    getAggregatedLiveCandle,
    getCachedHistoricalCandle,
    getCandleTimeMs,
    getIndicatorIntervalMs,
    getLiveChartCandle,
    getRecentAggregatedLiveCandles,
    isSaneLiveOhlcValue,
    mergeCurrentTickIntoIndicatorCandles,
    parseExchangeTimeToMs,
    upsertLiveMinuteCandle,
};
