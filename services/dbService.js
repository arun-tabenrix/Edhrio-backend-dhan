const { Candle, OptionChain } = require('../models');
const { Op } = require('sequelize');
const store = require('./marketStore');
const smartApi = require('./smartApi');
const { cacheHistoricalCandles, getAggregatedLiveCandle, getRecentAggregatedLiveCandles, INTERVAL_MINUTES } = require('./liveCandleUtils');
const { getExpectedIntradaySlots, getNseSessionForDate, isExchangeOpenNow, isIntradayTimestampAllowed, isSpecialTradingDate } = require('./marketCalendar');

// ============================================================
// PRODUCTION-GRADE API RATE LIMITER
// Handles Angel One "exceeding access rate" with:
//   1. Serial queue — max 1 call per second guaranteed
//   2. Exponential backoff — waits 2s → 4s → 8s on rate limit
//   3. Auto-retry — up to 3 retries per request
//   4. Circuit breaker — pauses ALL calls for 60s when
//      Angel One is consistently refusing (3 failures in row)
// Result: Server NEVER gets stuck. Requests queue up calmly.
// ============================================================
let _apiQueue = Promise.resolve();
let _lastApiCallTime = 0;
let _consecutiveRateLimitFails = 0;
let _circuitOpenUntil = 0;

const API_MIN_INTERVAL_MS = 1100;   // 1 call/sec max
const MAX_RETRIES = 3;
const CIRCUIT_BREAK_DURATION_MS = 60000; // 60s pause when circuit opens
const CIRCUIT_FAIL_THRESHOLD = 3;        // 3 consecutive failures = open circuit

let _apiQueueCount = 0;

function isIndexSymbol(symbol) {
    const s = String(symbol || '').trim().toUpperCase();
    return s.includes('NIFTY') || s.includes('SENSEX') || s.includes('BANKEX') || s.includes('FINNIFTY');
}

function overlayRecentLiveCandles(data, { token, symbol, exchange, interval, latestMarketData }) {
    if (!Array.isArray(data) || data.length === 0) return data;

    const recentLiveCandles = getRecentAggregatedLiveCandles({
        token,
        symbol,
        exchange,
        interval,
        latestMarketData,
        buckets: 12,
    });

    if (!recentLiveCandles.length) return data;

    // Historical/API candles are the source of truth for already formed buckets.
    // Live-reconstructed buckets are only safe to APPEND when the historical range
    // is missing them; replacing existing bars can drop valid candles because the
    // in-memory live bucket may still have zero volume or partial OHLC.
    const merged = data.map((candle) => ({ ...candle }));
    const existingTimes = new Set(merged.map((candle) => new Date(candle.timestamp).getTime()));
    recentLiveCandles.forEach((candle) => {
        const ts = new Date(candle.timestamp).getTime();
        if (!existingTimes.has(ts)) {
            merged.push({
                ...candle,
                isLive: true,
                source: "live_reconstructed",
            });
            existingTimes.add(ts);
        }
    });

    merged.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    return merged;
}

function isIndexSymbol(symbol) {
    const uSym = (symbol || "").toUpperCase();
    return uSym.includes("NIFTY") || uSym.includes("SENSEX") || uSym.includes("BANKEX") || uSym.includes("FINNIFTY");
}

function isCashEquitySymbol(symbol, exchange) {
    return ["NSE", "BSE"].includes(String(exchange || "").toUpperCase()) && !isIndexSymbol(symbol);
}

function isPlaceholderVolumeCandle(candle, { symbol, exchange }) {
    if (!isCashEquitySymbol(symbol || candle?.symbol, exchange || candle?.exchange)) return false;
    const volume = Number(candle?.volume);
    return Number.isFinite(volume) && volume <= 1;
}

function getIstDateString(value) {
    const raw = value?.timestamp ?? value?.time ?? value;
    const ms = typeof raw === "number"
        ? (raw < 10000000000 ? raw * 1000 : raw)
        : new Date(raw).getTime();

    if (!Number.isFinite(ms)) return null;
    return new Date(ms + (5.5 * 60 * 60 * 1000)).toISOString().slice(0, 10);
}

function parseAngelCandleTimestamp(rawTs) {
    if (rawTs instanceof Date) return rawTs;
    if (typeof rawTs === "string" && !rawTs.includes("T") && !rawTs.includes("Z") && !rawTs.includes("+")) {
        return new Date(`${rawTs} +05:30`);
    }
    return new Date(rawTs);
}

function buildDbCandleFromAngel(raw, { symbol, token, exchange, interval, extraInfo = null }) {
    const timestamp = parseAngelCandleTimestamp(raw[0]);
    if (Number.isNaN(timestamp.getTime())) return null;
    if (!isIntradayTimestampAllowed(timestamp, exchange, interval)) return null;

    const candle = {
        symbol: symbol.toUpperCase(),
        token,
        exchange,
        interval,
        timestamp,
        time: Math.floor(timestamp.getTime() / 1000),
        open: parseFloat(raw[1]),
        high: parseFloat(raw[2]),
        low: parseFloat(raw[3]),
        close: parseFloat(raw[4]),
        volume: parseInt(raw[5], 10),
    };

    if (
        !Number.isFinite(candle.open) ||
        !Number.isFinite(candle.high) ||
        !Number.isFinite(candle.low) ||
        !Number.isFinite(candle.close) ||
        candle.open <= 0 ||
        candle.high <= 0 ||
        candle.low <= 0 ||
        candle.close <= 0 ||
        candle.high < candle.low ||
        candle.high < candle.open ||
        candle.high < candle.close ||
        candle.low > candle.open ||
        candle.low > candle.close
    ) {
        return null;
    }

    if (!Number.isFinite(candle.volume)) candle.volume = 0;

    // For cash equity candles, volume 0/1 is usually our old placeholder/incomplete live data.
    // Do not save it as a formed market candle; let the historical API repair path provide real volume.
    if (isPlaceholderVolumeCandle(candle, { symbol, exchange })) return null;

    if (extraInfo) {
        Object.assign(candle, {
            underlying: extraInfo.underlying,
            strike: extraInfo.strike,
            expiry: extraInfo.expiry,
            optionType: extraInfo.optionType,
        });
    }

    return candle;
}

async function fetchAngelCandleDataWithRetry(params, symbol) {
    let response = await queuedApiCall(params);
    const message = String(response?.message || response?.data || "");
    const invalidToken = (
        String(response?.status) === "403" ||
        response?.errorcode === "AB1004" ||
        response?.errorCode === "AG8003" ||
        message.includes("Invalid Token") ||
        message.includes("Token missing")
    );

    if (invalidToken) {
        console.log(`[DB Repair] Token expired while repairing ${symbol}. Refreshing Angel session...`);
        const { login } = require('./authService');
        await login(true);
        response = await queuedApiCall(params);
    }

    return response;
}

async function reloadDbCandles(ModelToUse, symbol, exchange, interval, fromDate, toDate) {
    return ModelToUse.findAll({
        attributes: ['timestamp', 'open', 'high', 'low', 'close', 'volume'],
        where: {
            symbol: symbol.toUpperCase(),
            exchange,
            interval,
            timestamp: { [Op.between]: [new Date(fromDate), new Date(toDate)] }
        },
        order: [['timestamp', 'ASC']],
        raw: true
    });
}

async function repairLastDayPlaceholderVolumes({
    ModelToUse,
    dbCandles,
    symbol,
    token,
    exchange,
    interval,
    fromDate,
    toDate,
    extraInfo = null,
}) {
    if (!isCashEquitySymbol(symbol, exchange)) return dbCandles;
    if (!Array.isArray(dbCandles) || dbCandles.length === 0) return dbCandles;

    const latestDate = dbCandles
        .map((candle) => getIstDateString(candle.timestamp))
        .filter(Boolean)
        .sort()
        .pop();

    if (!latestDate) return dbCandles;

    const badCandles = dbCandles.filter((candle) =>
        getIstDateString(candle.timestamp) === latestDate &&
        isPlaceholderVolumeCandle(candle, { symbol, exchange })
    );
    if (!badCandles.length) return dbCandles;

    const session = getNseSessionForDate(latestDate);
    if (!session) return dbCandles;

    const params = {
        exchange,
        symboltoken: token,
        interval,
        fromdate: `${latestDate} ${session.open}`,
        todate: `${latestDate} ${session.close}`,
    };

    console.warn(
        `[DB Repair] ${symbol} ${interval} ${latestDate}: found ${badCandles.length} ` +
        `placeholder volume candle(s). Refetching Angel One OHLCV...`
    );

    const response = await fetchAngelCandleDataWithRetry(params, symbol);
    if (!response?.status || !Array.isArray(response.data) || response.data.length === 0) {
        console.warn(`[DB Repair] ${symbol} ${latestDate}: Angel returned no repair data: ${JSON.stringify(response)}`);
        return dbCandles;
    }

    const repairRows = response.data
        .map((raw) => buildDbCandleFromAngel(raw, { symbol, token, exchange, interval, extraInfo }))
        .filter(Boolean);

    if (!repairRows.length || isIndexSymbol(symbol)) {
        if (!repairRows.length) console.warn(`[DB Repair] ${symbol} ${latestDate}: repair data had no valid non-placeholder volume candles.`);
        return dbCandles;
    }

    await ModelToUse.bulkCreate(repairRows, {
        updateOnDuplicate: ['open', 'high', 'low', 'close', 'volume']
    });

    console.log(`[DB Repair] ${symbol} ${latestDate}: saved ${repairRows.length} repaired candle(s).`);
    return reloadDbCandles(ModelToUse, symbol, exchange, interval, fromDate, toDate);
}

const lastRepairAttempt = new Map();

async function repairRequestedLastDayMissingCandles({
    ModelToUse,
    dbCandles,
    symbol,
    token,
    exchange,
    interval,
    fromDate,
    toDate,
    extraInfo = null,
}) {
    const intervalMinutes = INTERVAL_MINUTES[interval];
    if (!isCashEquitySymbol(symbol, exchange) || !intervalMinutes) return dbCandles;

    const cooldownKey = `${symbol}_${interval}`;
    const lastAttempt = lastRepairAttempt.get(cooldownKey) || 0;
    if (Date.now() - lastAttempt < 5 * 60 * 1000) {
        return dbCandles; // Skip only after a successful recent repair.
    }

    const requestedDate = getIstDateString(toDate);
    const requestStartDate = getIstDateString(fromDate);
    if (!requestedDate || (requestStartDate && requestedDate < requestStartDate)) return dbCandles;

    const session = getNseSessionForDate(requestedDate);
    if (!session) return dbCandles;

    // const expectedNow = new Date(toDate);
    const expectedNow = new Date(Math.min(new Date(toDate).getTime(), Date.now()));
    const expectedSlots = getExpectedIntradaySlots(
        requestedDate,
        intervalMinutes,
        Number.isNaN(expectedNow.getTime()) ? new Date() : expectedNow
    );
    if (!expectedSlots.length) return dbCandles;

    const expectedSlotSet = new Set(expectedSlots.map((slot) => slot.timestamp.getTime()));
    const existingSlotSet = new Set(
        (dbCandles || [])
            .filter((candle) =>
                getIstDateString(candle.timestamp) === requestedDate &&
                !isPlaceholderVolumeCandle(candle, { symbol, exchange })
            )
            .map((candle) => new Date(candle.timestamp).getTime())
            .filter((ts) => expectedSlotSet.has(ts))
    );

    const missingCount = expectedSlots.length - existingSlotSet.size;
    if (missingCount <= 0) return dbCandles;

    const params = {
        exchange,
        symboltoken: token,
        interval,
        fromdate: `${requestedDate} ${session.open}`,
        todate: `${requestedDate} ${session.close}`,
    };

    console.warn(
        `[DB Repair] ${symbol} ${interval} ${requestedDate}: missing ${missingCount}/${expectedSlots.length} ` +
        `requested-day candle(s). Refetching Angel One OHLCV...`
    );

    let response;
    try {
        response = await fetchAngelCandleDataWithRetry(params, symbol);
    } catch (error) {
        console.warn(`[DB Repair] ${symbol} ${requestedDate}: repair request failed: ${error.message}`);
        return dbCandles;
    }

    if (!response?.status || !Array.isArray(response.data) || response.data.length === 0) {
        console.warn(`[DB Repair] ${symbol} ${requestedDate}: Angel returned no missing-day data: ${JSON.stringify(response)}`);
        return dbCandles;
    }

    const repairRows = response.data
        .map((raw) => buildDbCandleFromAngel(raw, { symbol, token, exchange, interval, extraInfo }))
        .filter((candle) => candle && expectedSlotSet.has(candle.timestamp.getTime()));

    if (!repairRows.length || isIndexSymbol(symbol)) {
        if (!repairRows.length) console.warn(`[DB Repair] ${symbol} ${requestedDate}: no valid missing-day candles after validation.`);
        return dbCandles;
    }

    await ModelToUse.bulkCreate(repairRows, {
        updateOnDuplicate: ['open', 'high', 'low', 'close', 'volume']
    });

    lastRepairAttempt.set(cooldownKey, Date.now());
    console.log(`[DB Repair] ${symbol} ${requestedDate}: saved ${repairRows.length} missing-day candle(s).`);
    return reloadDbCandles(ModelToUse, symbol, exchange, interval, fromDate, toDate);
}

function normalizeCandleTime(candle) {
    const raw = candle.timestamp ?? candle.time;
    const ms = typeof raw === "number"
        ? (raw < 10000000000 ? raw * 1000 : raw)
        : new Date(raw).getTime();

    if (!Number.isFinite(ms)) return candle;
    return {
        ...candle,
        timestamp: candle.timestamp || new Date(ms),
        time: candle.time || Math.floor(ms / 1000),
    };
}

function isValidResponseCandle(candle, { symbol, exchange, interval }) {
    const normalized = normalizeCandleTime(candle);
    const isLiveCandle = normalized.isLive === true || String(normalized.source || "").startsWith("live");
    if (!isIntradayTimestampAllowed(normalized.timestamp, exchange, interval)) return false;
    if (Number(normalized.close) === 0 || Number(normalized.open) === 0) return false;
    if (!isLiveCandle && isPlaceholderVolumeCandle(normalized, { symbol, exchange })) return false;
    if (!isLiveCandle && !isIndexSymbol(symbol) && Number(normalized.volume) <= 0) return false;

    if (
        !isLiveCandle &&
        Number(normalized.volume) === 0 &&
        Number(normalized.open) === Number(normalized.high) &&
        Number(normalized.high) === Number(normalized.low) &&
        Number(normalized.low) === Number(normalized.close)
    ) return false;

    return true;
}

function mergeLiveCandles(data, { token, symbol, exchange, interval, extraInfo = null }) {
    cacheHistoricalCandles({ token, symbol, exchange, interval, candles: data });

    const liveData = store.latestMarketData[`${symbol.toUpperCase()}:${exchange}`];
    const responseData = overlayRecentLiveCandles(
        data.map((candle) => normalizeCandleTime({ ...candle })),
        { token, symbol, exchange, interval, latestMarketData: liveData },
    );
    const live = getAggregatedLiveCandle({
        token,
        symbol,
        exchange,
        interval,
        latestMarketData: liveData,
    });

    if (!live && !liveData) return responseData;
    if (!isExchangeOpenNow(exchange)) return responseData;

    const intervalMs = (INTERVAL_MINUTES[interval] || 1) * 60 * 1000;
    const liveTs = live?.timestamp ? new Date(live.timestamp).getTime() : 0;
    const currentIntervalStartTs = liveTs || Math.floor(Date.now() / intervalMs) * intervalMs;
    const serverIntervalStartTs = Math.floor(Date.now() / intervalMs) * intervalMs;
    const isFreshLiveInterval = currentIntervalStartTs >= serverIntervalStartTs - intervalMs;

    if (!isFreshLiveInterval || !isIntradayTimestampAllowed(new Date(currentIntervalStartTs), exchange, interval)) {
        return responseData;
    }

    const lastD = responseData[responseData.length - 1];
    const lastTs = lastD ? new Date(lastD.timestamp).getTime() : 0;
    if (currentIntervalStartTs < lastTs) return responseData;

    let formingCandle;
    if (currentIntervalStartTs === lastTs) {
        formingCandle = responseData[responseData.length - 1];
    } else {
        let fallbackPrice = liveData ? parseFloat(liveData.last_traded_price || liveData.ltp || liveData.close || 0) : 0;
        if (!Number.isFinite(fallbackPrice) || fallbackPrice <= 0) fallbackPrice = lastD ? parseFloat(lastD.close) : 0;

        formingCandle = {
            symbol: symbol.toUpperCase(),
            token,
            exchange,
            interval,
            timestamp: live?.timestamp || new Date(currentIntervalStartTs),
            time: Math.floor(currentIntervalStartTs / 1000),
            open: live ? parseFloat(live.open) : fallbackPrice,
            high: live ? parseFloat(live.high) : fallbackPrice,
            low: live ? parseFloat(live.low) : fallbackPrice,
            close: live ? parseFloat(live.close) : fallbackPrice,
            volume: live ? parseFloat(live.volume || 0) : 0,
            isLive: true,
            source: "live_reconstructed",
        };
        if (extraInfo) Object.assign(formingCandle, extraInfo);
        responseData.push(formingCandle);
    }

    if (formingCandle && liveData) {
        const ltp = parseFloat(liveData.last_traded_price || liveData.ltp || liveData.close);
        if (!Number.isNaN(ltp) && ltp > 0) {
            formingCandle.close = ltp;
            if (ltp > formingCandle.high) formingCandle.high = ltp;
            if (ltp < formingCandle.low) formingCandle.low = ltp;
        }
    }

    return responseData;
}

async function _executeApiCall(params, attempt = 1) {
    _apiQueueCount++;
    const qSize = _apiQueueCount;
    const startWait = Date.now();
    let currentAttempt = attempt;

    try {
        while (true) {
            if (Date.now() < _circuitOpenUntil) {
                const waitMs = _circuitOpenUntil - Date.now();
                console.warn(`[API Queue] Circuit OPEN — waiting ${Math.ceil(waitMs / 1000)}s before retrying...`);
                await new Promise(r => setTimeout(r, waitMs));
            }

            const now = Date.now();
            const elapsed = now - _lastApiCallTime;
            if (elapsed < API_MIN_INTERVAL_MS) {
                await new Promise(r => setTimeout(r, API_MIN_INTERVAL_MS - elapsed));
            }
            _lastApiCallTime = Date.now();

            const waitedFor = Date.now() - startWait;
            console.log(`[API Queue] Executing ${params.symboltoken} (Waited: ${waitedFor}ms, Queue size: ${qSize})`);

            let response;
            try {
                response = await smartApi.getCandleData(params);
            } catch (err) {
                if (currentAttempt <= MAX_RETRIES) {
                    const backoff = Math.pow(2, currentAttempt) * 1000;
                    console.warn(`[API Queue] Network error (attempt ${currentAttempt}/${MAX_RETRIES}), backing off ${backoff}ms: ${err.message}`);
                    _consecutiveRateLimitFails++;
                    if (_consecutiveRateLimitFails >= CIRCUIT_FAIL_THRESHOLD) {
                        _circuitOpenUntil = Date.now() + CIRCUIT_BREAK_DURATION_MS;
                        console.error(`[API Queue] Circuit BREAKER TRIPPED — all API calls paused for 60s`);
                    }
                    currentAttempt += 1;
                    await new Promise(r => setTimeout(r, backoff));
                    continue;
                }
                throw err;
            }

            const isRateLimited = response && (
                (typeof response === 'string' && response.includes('exceeding access rate')) ||
                (response.message && response.message.includes('exceeding access rate')) ||
                (!response.status && response.errorcode === 'AG8001')
            );

            if (isRateLimited) {
                _consecutiveRateLimitFails++;
                if (_consecutiveRateLimitFails >= CIRCUIT_FAIL_THRESHOLD) {
                    _circuitOpenUntil = Date.now() + CIRCUIT_BREAK_DURATION_MS;
                    console.error(`[API Queue] Circuit BREAKER TRIPPED — pausing all API calls for 60s`);
                }
                if (currentAttempt <= MAX_RETRIES) {
                    const backoff = Math.pow(2, currentAttempt) * 1500;
                    console.warn(`[API Queue] Rate limited (attempt ${currentAttempt}/${MAX_RETRIES}), backing off ${backoff}ms`);
                    currentAttempt += 1;
                    await new Promise(r => setTimeout(r, backoff));
                    continue;
                }

                console.error(`[API Queue] All ${MAX_RETRIES} retries exhausted for ${params.symboltoken}. Giving up.`);
                return { status: false, data: [], message: 'rate_limit_exhausted' };
            }

            if (_consecutiveRateLimitFails > 0) {
                console.log(`[API Queue] Circuit reset after success.`);
                _consecutiveRateLimitFails = 0;
            }

            return response;
        }
    } finally {
        _apiQueueCount = Math.max(0, _apiQueueCount - 1);
    }
}

function queuedApiCall(params) {
    _apiQueue = _apiQueue
        .catch((err) => {
            console.warn(`[API Queue] Recovering after previous failure: ${err.message}`);
        })
        .then(() => _executeApiCall(params));
    return _apiQueue;
}
// ============================================================


const formatDate = (date, time, interval) => {
    if (!date) return null;
    const d = new Date(date);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');


    if (time) {
        return `${year}-${month}-${day} ${time}`;
    }
    return `${year}-${month}-${day}`;
};

const inFlightRequests = new Map();

async function getCandlesWithCacheCore(symbol, token, exchange, interval, fromDate, toDate, extraInfo = null, forceApi = false, options = {}) {
    try {
        const skipInlineRepair = options?.skipInlineRepair === true;
        const skipPlaceholderRepair = skipInlineRepair || options?.skipPlaceholderRepair === true;
        const skipMissingDayRepair = skipInlineRepair || options?.skipMissingDayRepair === true;
        const isOption = extraInfo !== null || exchange === "NFO" || exchange === "BFO";
        const ModelToUse = (isOption && extraInfo) ? OptionChain : Candle;

        console.log(`[dbService] Fetching ${symbol} | Exchange: ${exchange} | isOption: ${isOption} | Model: ${ModelToUse?.name} | forceApi: ${forceApi}`);

        // Default to last 30 days if no dates provided
        if (!fromDate || !toDate) {
            const now = new Date();
            const past = new Date();
            past.setDate(now.getDate() - 30);
            fromDate = formatDate(past, "09:15");
            toDate = formatDate(now, "15:30");
        }

        // 1. Check local DB first
        let dbCandles = await reloadDbCandles(ModelToUse, symbol, exchange, interval, fromDate, toDate);

        if (!skipPlaceholderRepair) {
            dbCandles = await repairLastDayPlaceholderVolumes({
                ModelToUse,
                dbCandles,
                symbol,
                token,
                exchange,
                interval,
                fromDate,
                toDate,
                extraInfo: isOption && extraInfo ? extraInfo : null,
            });
        }

        if (!skipMissingDayRepair) {
            dbCandles = await repairRequestedLastDayMissingCandles({
                ModelToUse,
                dbCandles,
                symbol,
                token,
                exchange,
                interval,
                fromDate,
                toDate,
                extraInfo: isOption && extraInfo ? extraInfo : null,
            });
        }

        // Self-healing: if the DB has premature candles (where open === close === high for all checked candles),
        // we force an API fetch to overwrite them with fully-formed candles.
        if (!forceApi && dbCandles.length > 5) {
            const sampleCandles = dbCandles.slice(0, 15);
            const allIdentical = sampleCandles.every(c => parseFloat(c.open) === parseFloat(c.close) && parseFloat(c.open) === parseFloat(c.high));
            if (allIdentical) {
                console.log(`[dbService] DB candles for ${symbol} look premature (open === close === high). Forcing API fetch to self-heal...`);
                forceApi = true;
            }
        }

        // Only serve from DB if we have enough data and forceApi is false
        if (!forceApi && dbCandles.length > 0) {
            const diffMs = new Date(toDate) - new Date(fromDate);
            const rangeDays = diffMs / (1000 * 60 * 60 * 24);

            const intervalInMinutes = {
                "ONE_MINUTE": 1, "THREE_MINUTE": 3, "FIVE_MINUTE": 5,
                "TEN_MINUTE": 10, "FIFTEEN_MINUTE": 15, "THIRTY_MINUTE": 30,
                "ONE_HOUR": 60, "ONE_DAY": 1440 // 1 candle per day
            }[interval] || 1;

            const marketHoursPerDay = interval === "ONE_DAY" ? 24 : 6.25;
            const expectedCandlesPerDay = interval === "ONE_DAY" ? (5 / 7) : (marketHoursPerDay * 60) / intervalInMinutes;
            const expectedCount = Math.max(1, Math.floor(rangeDays * expectedCandlesPerDay) * 0.6); // 60% threshold to prevent unnecessary API fetches for holidays

            const lastCandle = dbCandles[dbCandles.length - 1];
            const lastTs = new Date(lastCandle.timestamp);
            const targetTs = new Date(toDate);
            const nowTs = new Date().getTime();
            const effectiveTargetTs = targetTs.getTime() > nowTs ? new Date(nowTs) : targetTs;
            const gapHours = (effectiveTargetTs - lastTs) / (1000 * 60 * 60);

            const isToday = targetTs.toDateString() === new Date().toDateString();

            const isMarketOpen = isExchangeOpenNow(exchange);

            // If today and market is open: We should only use the DB if the gap is LESS THAN the interval duration.
            const maxAllowedGapHours = (intervalInMinutes * 1.5) / 60;
            const gapThreshold = isToday ? (isMarketOpen ? maxAllowedGapHours : 0.5) : 24;

            // If we have records and they are fresh enough OR we met the count threshold
            if ((dbCandles.length >= expectedCount && gapHours < gapThreshold) || (rangeDays < 0.1 && dbCandles.length > 0)) {
                console.log(`[DB Cache] Serving ${dbCandles.length} records from ${ModelToUse.name} for ${symbol} (Gap: ${gapHours.toFixed(1)}h, Threshold: ${gapThreshold}h)`);

                const finalData = dbCandles.map(c => {
                    const d = c.toJSON ? c.toJSON() : c;
                    return { ...d, time: Math.floor(new Date(d.timestamp).getTime() / 1000) };
                }).filter(c => isValidResponseCandle(c, { symbol, exchange, interval }));

                const responseData = mergeLiveCandles(finalData, {
                    token,
                    symbol,
                    exchange,
                    interval,
                    extraInfo: isOption && extraInfo ? extraInfo : null,
                });

                const gapFilledData = fillIntradayGaps(responseData, interval, exchange, fromDate, toDate);
                return {
                    source: "database",
                    data: gapFilledData,
                    raw_response: null
                };
            }
            console.log(`[DB Cache] Gap too large (${gapHours.toFixed(1)}h) for ${symbol}.`);

            // Auto-fill is globally disabled for chart requests unless forceApi is strictly true
            if (!forceApi) {
                console.log(`[DB Cache] Auto-fill DISABLED. Returning ${dbCandles.length} records for ${symbol} directly from DB.`);
                const fallbackData = dbCandles.map(c => {
                    const d = c.toJSON ? c.toJSON() : c;
                    return { ...d, time: Math.floor(new Date(d.timestamp).getTime() / 1000) };
                });
                return {
                    source: "database_autofill_disabled",
                    data: fillIntradayGaps(
                        mergeLiveCandles(fallbackData, { token, symbol, exchange, interval, extraInfo: isOption && extraInfo ? extraInfo : null }),
                        interval,
                        exchange,
                        fromDate,
                        toDate,
                    ),
                };
            }

            console.log(`[DB Cache] Falling back to API because forceApi is true.`);

            // Also ensure we don't have a massive gap at the START (e.g. user requested Oct 2024 but DB starts at May 2025)
            const hasStartGap = dbCandles.length > 0 && (new Date(dbCandles[0].timestamp).getTime() > new Date(fromDate).getTime() + (24 * 60 * 60 * 1000));

            // If market is closed and DB has at least some data AND the missing gap is very small (< 15 mins), serve from DB to avoid queue blockage
            if (!isMarketOpen && dbCandles.length > 10 && gapHours < 0.25 && !hasStartGap) {
                console.log(`[DB Cache] Market is CLOSED (Gap: ${gapHours.toFixed(1)}h) — skipping API, serving existing ${dbCandles.length} records for ${symbol}`);
                const fallbackData = dbCandles.map(c => {
                    const d = c.toJSON ? c.toJSON() : c;
                    return { ...d, time: Math.floor(new Date(d.timestamp).getTime() / 1000) };
                });
                return {
                    source: "database_market_closed",
                    data: fillIntradayGaps(
                        mergeLiveCandles(fallbackData, { token, symbol, exchange, interval, extraInfo: isOption && extraInfo ? extraInfo : null }),
                        interval,
                        exchange,
                        fromDate,
                        toDate,
                    ),
                };
            }
        }

        if (!forceApi) {
            console.log(`[DB Cache] API Fallback is hard-blocked. Returning ${dbCandles.length} records for ${symbol} directly from DB.`);
            const fallbackData = dbCandles.map(c => {
                const d = c.toJSON ? c.toJSON() : c;
                return { ...d, time: Math.floor(new Date(d.timestamp).getTime() / 1000) };
            });
            return {
                source: "database_autofill_disabled",
                data: fillIntradayGaps(
                    mergeLiveCandles(fallbackData, { token, symbol, exchange, interval, extraInfo: isOption && extraInfo ? extraInfo : null }),
                    interval,
                    exchange,
                    fromDate,
                    toDate,
                ),
            };
        }

        // 2. Fallback to Dhan API
        console.log(`[API Fallback] Fetching ${symbol} from Dhan (${exchange})... Threshold not met (Got ${dbCandles.length}, need ~${Math.floor(((new Date(toDate) - new Date(fromDate)) / (1000 * 60 * 60 * 24)) * (interval === "ONE_DAY" ? 5 / 7 : 1) * 0.7)})`);

        const maxDaysMap = {
            "ONE_MINUTE": 14, "THREE_MINUTE": 30, "FIVE_MINUTE": 45,
            "TEN_MINUTE": 45, "FIFTEEN_MINUTE": 60, "THIRTY_MINUTE": 60,
            "ONE_HOUR": 90, "ONE_DAY": 365
        };
        const maxDaysPerChunk = maxDaysMap[interval] || 30;

        // We will fetch the full range from fromDate to toDate.
        // Merging and deduplication is handled below.
        const finalEndDate = new Date(toDate);

        let currentStartDate = new Date(fromDate);
        const intervalInMinutes = INTERVAL_MINUTES[interval] || 1;
        let overlapWindowStartTs = null;
        if (!forceApi && dbCandles.length > 0) {
            const firstDbTs = new Date(dbCandles[0].timestamp);
            // Only fast-forward the start date if the DB already has the requested start data
            // If the DB is missing the older historical data, we MUST start fetching from 'fromDate'
            if (firstDbTs.getTime() <= currentStartDate.getTime() + (24 * 60 * 60 * 1000)) {
                const lastDbTs = new Date(dbCandles[dbCandles.length - 1].timestamp);
                if (lastDbTs.getTime() > currentStartDate.getTime()) {
                    const rewindMs = intervalInMinutes * 3 * 60 * 1000;
                    overlapWindowStartTs = Math.max(
                        new Date(fromDate).getTime(),
                        lastDbTs.getTime() - rewindMs,
                    );
                    currentStartDate = new Date(overlapWindowStartTs);
                }
            } else {
                // We have a gap at the beginning. We need to fetch from fromDate to firstDbTs.
                // We don't fast-forward currentStartDate.
                // Note: The loop will fetch from currentStartDate to finalEndDate, which will
                // re-fetch some DB data, but since we use upsert, it's safe.
            }
        }

        console.log(`[API Fallback] Fetching missing range from ${currentStartDate.toISOString()} to ${finalEndDate.toISOString()}`);

        let allCandles = [...dbCandles.map(c => {
            const d = c.toJSON ? c.toJSON() : c;
            return [d.timestamp, d.open, d.high, d.low, d.close, d.volume];
        })];

        // Ensure initial data is sorted
        allCandles.sort((a, b) => new Date(a[0]).getTime() - new Date(b[0]).getTime());

        while (currentStartDate < finalEndDate) {
            if (!forceApi && dbCandles.length > 0) {
                const firstDbTs = new Date(dbCandles[0].timestamp);
                const lastDbTs = new Date(dbCandles[dbCandles.length - 1].timestamp);
                // If currentStartDate has entered the range we already have in the DB, fast-forward to the end of it
                if (
                    currentStartDate.getTime() >= firstDbTs.getTime() &&
                    currentStartDate.getTime() < lastDbTs.getTime() &&
                    (
                        overlapWindowStartTs === null ||
                        currentStartDate.getTime() < overlapWindowStartTs
                    )
                ) {
                    const fastForwardTarget = overlapWindowStartTs !== null
                        ? new Date(overlapWindowStartTs)
                        : new Date(lastDbTs.getTime());
                    console.log(`[API Fallback] Fast-forwarding over existing DB data from ${currentStartDate.toISOString()} to ${fastForwardTarget.toISOString()}`);
                    currentStartDate = fastForwardTarget;
                    if (currentStartDate >= finalEndDate) break;
                }
            }

            let currentChunkEndDate = new Date(currentStartDate);
            currentChunkEndDate.setDate(currentChunkEndDate.getDate() + maxDaysPerChunk);

            // If the chunk overlaps with existing DB data, cap it at the start of the DB data
            if (!forceApi && dbCandles.length > 0) {
                const firstDbTs = new Date(dbCandles[0].timestamp);
                if (currentStartDate.getTime() < firstDbTs.getTime() && currentChunkEndDate.getTime() > firstDbTs.getTime()) {
                    currentChunkEndDate = new Date(firstDbTs.getTime());
                }
            }

            if (currentChunkEndDate > finalEndDate) currentChunkEndDate = new Date(finalEndDate);

            const isMCX = exchange === "MCX";
            const isToday = currentChunkEndDate.toDateString() === new Date().toDateString();
            const now = new Date();
            const currentTimeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

            const fStr = formatDate(currentStartDate, isMCX ? "09:00" : "09:15", interval);
            let effectiveEndTime = isMCX ? "23:30" : "15:15";
            if (!isMCX) {
                const chunkDateStr = `${currentChunkEndDate.getFullYear()}-${String(currentChunkEndDate.getMonth() + 1).padStart(2, '0')}-${String(currentChunkEndDate.getDate()).padStart(2, '0')}`;
                const chunkSession = getNseSessionForDate(chunkDateStr);
                const chunkClose = chunkSession ? chunkSession.close : "15:15";
                effectiveEndTime = isToday ? currentTimeStr : chunkClose;
                if (isToday && parseInt(currentTimeStr.replace(':', ''), 10) > Number(chunkClose.replace(':', ''))) {
                    effectiveEndTime = chunkClose;
                }
            }
            const tStr = formatDate(currentChunkEndDate, effectiveEndTime, interval);

            console.log(`[Dhan API] Requesting ${symbol} (${token}) | Interval: ${interval} | From: ${fStr} | To: ${tStr}`);

            try {
                // Use the global queued API caller to prevent rate-limit floods
                const apiPromise = queuedApiCall({
                    exchange,
                    symboltoken: token,
                    interval: interval,
                    fromdate: fStr,
                    todate: tStr
                });

                const timeoutPromise = new Promise((_, reject) =>
                    setTimeout(() => reject(new Error("Dhan API Timeout")), 20000)
                );

                const response = await Promise.race([apiPromise, timeoutPromise]);

                if (response && response.status && response.data) {
                    console.log(`[Dhan API] Success for ${symbol}: Received ${response.data.length} candles.`);
                    allCandles.push(...response.data);
                } else {
                    console.log(`[API Chunk] ${symbol} Empty or Error response:`, JSON.stringify(response));
                    // --- SELF HEALING: Token Expiry / 403 Recovery ---
                    if (response && (String(response.status) === "403" || response.errorcode === "AB1004" || response.errorCode === "AG8003" || String(response.message).includes("Invalid Token") || String(response.message).includes("Token missing"))) {
                        console.log(`[DB Service] Token Expired/Invalid detected for ${symbol}! Forcing Re-Login...`);
                        const { login } = require('./authService');
                        await login(true); // Force fetch new token and save to file
                        // Retry this chunk once after login
                        console.log(`[DB Service] Retrying chunk for ${symbol} after re-login...`);
                        const retryResponse = await queuedApiCall({
                            exchange, symboltoken: token, interval: interval, fromdate: fStr, todate: tStr
                        });
                        if (retryResponse && retryResponse.status && retryResponse.data) {
                            allCandles.push(...retryResponse.data);
                        }
                        continue; // Proceed to next chunk
                    }
                    if (response && response.message && response.message.includes("exceeding access rate")) {
                        console.warn(`[API Fallback] Rate limited for ${symbol}. Stopping chunks.`);
                        break;
                    }
                }
            } catch (err) {
                console.error(`[API Chunk] Error fetching ${symbol}:`, err.message);
                // If it's a timeout or serious error, stop further chunks for this request
                if (err.message.includes("Timeout") || err.message.includes("429") || err.message.includes("exceeding access rate")) break;
            }

            currentStartDate = new Date(currentChunkEndDate.getTime() + 1000); // Ensure we move forward
            if (currentStartDate >= finalEndDate) break;
            // No extra delay needed - the global queue enforces 1100ms between calls
        }

        // 3. Save to DB and Return
        if (allCandles.length > 0) {
            console.log(`[API Result] Returning ${allCandles.length} candles for ${symbol}`);
        } else if (dbCandles.length > 0) {
            console.log(`[DB Fallback] API returned nothing, returning existing ${dbCandles.length} DB records for ${symbol}`);
            return {
                source: "database_fallback",
                data: dbCandles.map(c => {
                    const d = c.toJSON ? c.toJSON() : c;
                    return { ...d, time: Math.floor(new Date(d.timestamp).getTime() / 1000) };
                })
            };
        }

        const formattedData = allCandles
            .map((candle) => buildDbCandleFromAngel(candle, {
                symbol,
                token,
                exchange,
                interval,
                extraInfo: isOption && extraInfo ? extraInfo : null,
            }))
            .filter(Boolean);

        // Use a Map to ensure uniqueness by timestamp AND sort them
        const uniqueData = Array.from(new Map(
            formattedData
                .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
                .map(item => [item.timestamp.getTime(), item])
        ).values());

        // --- SORT AND MARKET HOURS FILTERING ---
        const sortedData = uniqueData.sort((a, b) => a.timestamp - b.timestamp);

        const filteredData = sortedData.filter(c => isIntradayTimestampAllowed(c.timestamp, exchange, interval));
        // NSE / BSE / NFO / BFO — 15:25 is the last valid intraday candle marker

        if (filteredData?.length > 0 && exchange !== "MCX" && !isIndexSymbol(symbol)) {
            await ModelToUse.bulkCreate(filteredData, {
                updateOnDuplicate: ['open', 'high', 'low', 'close', 'volume']
            });
            console.log(`[API Fallback] Saved/Updated ${filteredData.length} records in ${ModelToUse.name} for ${symbol}`);
        }

        const liveDataAPI = store.latestMarketData[`${symbol.toUpperCase()}:${exchange}`];
        const responseData = overlayRecentLiveCandles(
            filteredData.map((c) => ({ ...c })),
            { token, symbol, exchange, interval, latestMarketData: liveDataAPI },
        );
        const live = getAggregatedLiveCandle({
            token,
            symbol,
            exchange,
            interval,
            latestMarketData: liveDataAPI,
        });

        if (live || liveDataAPI) {
            const intervalMs = (INTERVAL_MINUTES[interval] || 1) * 60 * 1000;
            const currentIntervalStartTs = live?.timestamp
                ? new Date(live.timestamp).getTime()
                : 0;
            const serverIntervalStartTs = Math.floor(Date.now() / intervalMs) * intervalMs;
            const isFreshLiveInterval =
                currentIntervalStartTs > 0 &&
                currentIntervalStartTs >= serverIntervalStartTs - intervalMs;

            const lastHist = responseData.length > 0 ? responseData[responseData.length - 1] : null;
            const lastTs = lastHist ? new Date(lastHist.timestamp).getTime() : 0;

            if (isFreshLiveInterval && currentIntervalStartTs >= lastTs) {
                let formingCandle;
                if (currentIntervalStartTs === lastTs) {
                    formingCandle = responseData[responseData.length - 1];
                } else {
                    formingCandle = {
                        symbol: symbol.toUpperCase(),
                        token: token,
                        exchange,
                        interval,
                        timestamp: live?.timestamp || new Date(currentIntervalStartTs),
                        time: Math.floor(currentIntervalStartTs / 1000),
                        open: live ? parseFloat(live.open) : parseFloat(liveDataAPI?.last_traded_price || 0),
                        high: live ? parseFloat(live.high) : parseFloat(liveDataAPI?.last_traded_price || 0),
                        low: live ? parseFloat(live.low) : parseFloat(liveDataAPI?.last_traded_price || 0),
                        close: liveDataAPI ? parseFloat(liveDataAPI.last_traded_price || liveDataAPI.ltp) : (live ? parseFloat(live.close) : 0),
                        volume: live ? parseFloat(live.volume || 0) : 0,
                        isLive: true,
                        source: "live_reconstructed",
                    };
                    if (isOption && extraInfo) Object.assign(formingCandle, extraInfo);
                    responseData.push(formingCandle);
                }

                if (liveDataAPI && liveDataAPI.last_traded_price) {
                    const ltp = parseFloat(liveDataAPI.last_traded_price);
                    if (!isNaN(ltp) && ltp > 0) {
                        formingCandle.close = ltp;
                        if (ltp > formingCandle.high) formingCandle.high = ltp;
                        if (ltp < formingCandle.low) formingCandle.low = ltp;
                    }
                }
            }
        }

        const gapFilledData = fillIntradayGaps(responseData, interval, exchange, fromDate, toDate);
        return { source: "api_chunked", data: gapFilledData, raw_response: null };
    } catch (err) {
        throw err;
    }
}

// Helper to filter out future candles, weekends, and prevent duplicate identical flat candles
function fillIntradayGaps(candles, interval, exchange, fromDate, toDate) {
    if (!candles || candles.length === 0) return candles;

    // Sort candles by timestamp to ensure chronological order
    const sortedCandles = [...candles].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    const fromTs = fromDate ? new Date(fromDate).getTime() : null;
    const toTs = toDate ? new Date(toDate).getTime() : null;

    const currentSec = Math.floor(Date.now() / 1000);
    const filtered = [];

    for (let i = 0; i < sortedCandles.length; i++) {
        const c = normalizeCandleTime(sortedCandles[i]);

        // 1. Don't include future candles
        if (c.time > currentSec) continue;
        if (!isIntradayTimestampAllowed(c.timestamp, exchange, interval)) continue;

        const ms = c.time * 1000;
        if (Number.isFinite(fromTs) && ms < fromTs) continue;
        if (Number.isFinite(toTs) && ms > toTs) continue;

        const istDate = new Date(ms + 5.5 * 60 * 60 * 1000);
        const dayOfWeek = istDate.getUTCDay();
        const dateStr = istDate.toISOString().split('T')[0];

        // 2. Skip regular weekends, but keep exchange-announced special sessions.
        if ((dayOfWeek === 0 || dayOfWeek === 6) && !isSpecialTradingDate(dateStr)) continue;

        // 2.5 Skip known market holidays (e.g. Muharram 26 June 2026)
        const NSE_HOLIDAYS_2026 = [
            "2026-01-26", "2026-03-03", "2026-03-24", "2026-04-03", "2026-04-14",
            "2026-04-20", "2026-05-01", "2026-06-26", "2026-08-15", "2026-08-27",
            "2026-10-02", "2026-10-19", "2026-11-08", "2026-11-23", "2026-12-25"
        ];
        if (false && NSE_HOLIDAYS_2026.includes(dateStr)) continue;

        // 3. Strictly filter out invalid candles:
        //    a) Candles where price is 0
        //    b) Zero-volume candles where all OHLC values are exactly equal (flat/fake candles)
        //       These are always artificial, regardless of what the previous candle was.
        if (Number(c.close) === 0 || Number(c.open) === 0) continue;

        const isLiveCandle = c.isLive === true || String(c.source || "").startsWith("live");
        if (!isLiveCandle && isPlaceholderVolumeCandle(c, { symbol: c.symbol || "", exchange })) continue;
        if (!isLiveCandle && !isIndexSymbol(c.symbol || "") && Number(c.volume) <= 0) continue;

        if (
            !isLiveCandle &&
            Number(c.volume) === 0 &&
            Number(c.open) === Number(c.high) &&
            Number(c.high) === Number(c.low) &&
            Number(c.low) === Number(c.close)
        ) {
            continue; // Skip ALL zero-volume flat candles, not just duplicates
        }

        filtered.push(c);
    }

    return filtered;
}

async function getCandlesWithCache(symbol, token, exchange, interval, fromDate, toDate, extraInfo = null, forceApi = false, options = {}) {
    const requestedToDate = toDate ? getIstDateString(toDate) : null;
    const isLiveIntradayRequest =
        interval !== "ONE_DAY" &&
        requestedToDate &&
        requestedToDate === getIstDateString(new Date()) &&
        isExchangeOpenNow(exchange);

    // Historical dates can coalesce by day; live intraday requests must include the
    // requested minute so an earlier partial current-day response is not reused.
    const normFrom = fromDate ? fromDate.toString().substring(0, isLiveIntradayRequest ? 16 : 10) : "";
    const normTo = toDate ? toDate.toString().substring(0, isLiveIntradayRequest ? 16 : 10) : "";
    const cacheOptions = [];
    if (options?.skipInlineRepair) cacheOptions.push("skipInlineRepair");
    if (options?.skipMissingDayRepair) cacheOptions.push("skipMissingDayRepair");
    if (options?.skipPlaceholderRepair) cacheOptions.push("skipPlaceholderRepair");
    const cacheOptionsKey = cacheOptions.join("-");
    const cacheKey = `${symbol}_${interval}_${normFrom}_${normTo}_${exchange}_${Boolean(extraInfo)}_${forceApi}_${cacheOptionsKey}`;

    console.log(`[dbService] Request cacheKey: ${cacheKey}`);

    if (inFlightRequests.has(cacheKey)) {
        console.log(`[dbService] Coalescing concurrent request for ${cacheKey}`);
        return inFlightRequests.get(cacheKey);
    }
    const promise = getCandlesWithCacheCore(symbol, token, exchange, interval, fromDate, toDate, extraInfo, forceApi, options);
    inFlightRequests.set(cacheKey, promise);
    try {
        const result = await promise;
        setTimeout(() => inFlightRequests.delete(cacheKey), isLiveIntradayRequest ? 250 : 5000);
        return result;
    } catch (e) {
        inFlightRequests.delete(cacheKey);
        throw e;
    }
}

module.exports = {
    getCandlesWithCache,
    formatDate,
    queuedApiCall
};
