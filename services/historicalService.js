
const store = require('./marketStore');
const { getHistoricalCandle } = require('./angelOne');
const { formatDate, getCandlesWithCache } = require('./dbService');
const { isDbConnectionError, retryTransientDbOperation } = require('./dbResilience');
const { getExpectedIntradaySlots, getNseSessionForDate, isIntradayTimestampAllowed } = require('./marketCalendar');
const { isDerivativeContractSymbol, normalizeSymbol } = require('./symbolClassifier');
const smartApi = require('./smartApi');

/**
 * Safely fetches candle data from Dhan smartApi with retry and ECONNRESET protection
 */
async function safeFetchData(params, retries = 3, delayMs = 500) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const response = await smartApi.getCandleData(params);
            if (response && (response.status === "success" || Array.isArray(response.data))) {
                return response;
            }
            return { status: "success", data: [] };
        } catch (err) {
            const isNetworkError = err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || (err.message && err.message.includes('ECONNRESET'));
            const isRateLimit = err.response && err.response.status === 429;

            if ((isNetworkError || isRateLimit) && attempt < retries) {
                console.warn(`[HistoricalService] Retry ${attempt}/${retries} for ${params.symbol || 'stock'} due to: ${err.message}`);
                await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
                continue;
            }

            console.error(`[HistoricalService] Error fetching candle data for ${params.symbol || 'stock'}:`, err.message);
            return { status: "error", message: err.message, data: [] };
        }
    }
    return { status: "error", message: "Max retries reached", data: [] };
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const STALE_HISTORICAL_CACHE_TTL_MS = Number(process.env.STALE_HISTORICAL_CACHE_TTL_MS || 5 * 60 * 1000);
const lastGoodHistoricalResponses = new Map();

function fillIntradayMissingCandles(data, intervalStr, exchange) {
    if (exchange === "MCX") return data;

    const intervalMapMins = {
        "ONE_MINUTE": 1, "THREE_MINUTE": 3, "FIVE_MINUTE": 5,
        "TEN_MINUTE": 10, "FIFTEEN_MINUTE": 15, "THIRTY_MINUTE": 30, "ONE_HOUR": 60
    };
    const mins = intervalMapMins[intervalStr];
    if (!mins) return data;

    if (!data || data.length === 0) return data;

    const parseTime = (t) => {
        if (typeof t === 'number') return new Date(t < 100000000000 ? t * 1000 : t);
        return new Date(t);
    };

    const getISTDateString = (d) => {
        const istDate = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
        return istDate.toISOString().split('T')[0];
    };

    const candlesByDate = {};
    for (const c of data) {
        const timeVal = c.time ?? c.timestamp ?? c.datetime;
        if (!timeVal) continue;
        const d = parseTime(timeVal);
        const dateStr = getISTDateString(d);
        if (!candlesByDate[dateStr]) candlesByDate[dateStr] = [];
        candlesByDate[dateStr].push({ ...c, parsedDate: d });
    }

    const todayStr = getISTDateString(new Date());

    const filledData = [];
    const sortedDates = Object.keys(candlesByDate).sort();
    let lastValidClose = null;

    for (const dateStr of sortedDates) {
        const dayCandles = candlesByDate[dateStr];
        dayCandles.sort((a, b) => a.parsedDate - b.parsedDate);

        const candleMap = {};
        for (const c of dayCandles) {
            candleMap[c.parsedDate.getTime()] = c;
        }

        const [yyyy, mm, dd] = dateStr.split('-').map(Number);
        // BEFORE
        //const session = getNseSessionForDate(dateStr) || { open: "09:15", close: "15:30" };
        // AFTER
        const session = getNseSessionForDate(dateStr) || { open: "09:15", close: "15:15" };
        const [openHour, openMinute] = session.open.split(':').map(Number);
        const [closeHour, closeMinute] = session.close.split(':').map(Number);
        const startOfDayTs = Date.UTC(yyyy, mm - 1, dd, openHour, openMinute, 0) - (5.5 * 60 * 60 * 1000);
        const endOfDayTs = Date.UTC(yyyy, mm - 1, dd, closeHour, closeMinute, 0) - (5.5 * 60 * 60 * 1000);

        // Pre-9:15 candles
        for (const c of dayCandles) {
            if (c.parsedDate.getTime() < startOfDayTs) {
                const clone = { ...c };
                delete clone.parsedDate;
                filledData.push(clone);
                lastValidClose = clone.close;
            }
        }

        // Only fill gaps inside the range that actually has real candles.
        const realCandles = dayCandles.filter(c => c.parsedDate.getTime() >= startOfDayTs && c.parsedDate.getTime() <= endOfDayTs);
        if (realCandles.length === 0) {
            continue;
        }

        const firstRealCandleTs = realCandles[0].parsedDate.getTime();
        const lastRealCandleTs = realCandles[realCandles.length - 1].parsedDate.getTime();

        let previousCandle = realCandles[0];
        let currentTs = firstRealCandleTs;

        while (currentTs <= lastRealCandleTs) {
            if (candleMap[currentTs]) {
                const c = { ...candleMap[currentTs] };
                delete c.parsedDate;
                filledData.push(c);
                previousCandle = c;
                lastValidClose = c.close;
            } else {
                if (previousCandle) {
                    const price = parseFloat(previousCandle.close || 0);

                    let filledTime = currentTs;
                    const sampleTime = data[0].time ?? data[0].timestamp ?? data[0].datetime;
                    if (typeof sampleTime === 'number') {
                        const isSeconds = sampleTime < 100000000000;
                        filledTime = isSeconds ? Math.floor(currentTs / 1000) : currentTs;
                    } else if (typeof sampleTime === 'string') {
                        filledTime = new Date(currentTs).toISOString();
                    }

                    const filledCandle = {
                        time: filledTime,
                        timestamp: filledTime,
                        datetime: filledTime,
                        open: price,
                        high: price,
                        low: price,
                        close: price,
                        volume: 0
                    };
                    filledData.push(filledCandle);
                }
            }
            currentTs += mins * 60 * 1000;
        }

        // Post-15:25 candles
        for (const c of dayCandles) {
            if (c.parsedDate.getTime() > endOfDayTs) {
                const clone = { ...c };
                delete clone.parsedDate;
                filledData.push(clone);
                lastValidClose = clone.close;
            }
        }
    }

    return filledData;
}


const apiCache = new Map();

function isLiveIntradayRequest(finalInterval, formattedToDate) {
    if (!formattedToDate || finalInterval === "ONE_DAY") return false;
    const requestedDay = String(formattedToDate).slice(0, 10);
    const today = getIstDateStringFromDate();
    return requestedDay === today;
}

function getIstParts(date = new Date()) {
    const istDate = new Date(date.getTime() + IST_OFFSET_MS);
    return {
        dateStr: istDate.toISOString().slice(0, 10),
        hours: istDate.getUTCHours(),
        minutes: istDate.getUTCMinutes(),
        seconds: istDate.getUTCSeconds(),
        totalMinutes: (istDate.getUTCHours() * 60) + istDate.getUTCMinutes(),
    };
}

function getIstDateStringFromDate(date = new Date()) {
    return getIstParts(date).dateStr;
}

function formatIstDateTime(date = new Date()) {
    const parts = getIstParts(date);
    return `${parts.dateStr} ${String(parts.hours).padStart(2, "0")}:${String(parts.minutes).padStart(2, "0")}:${String(parts.seconds).padStart(2, "0")}`;
}

function resolveIntradayToDateForNow(formattedToDate, finalInterval, exchange) {
    if (!formattedToDate || finalInterval === "ONE_DAY") return formattedToDate;
    const requestedDay = String(formattedToDate).slice(0, 10);
    const now = new Date();
    const nowParts = getIstParts(now);
    if (requestedDay !== nowParts.dateStr) return formattedToDate;

    const session = String(exchange || "").toUpperCase() === "MCX"
        ? { close: "23:55", closeMinutes: 23 * 60 + 55 }
        : getNseSessionForDate(requestedDay);

    if (!session) return formatIstDateTime(now);

    if (nowParts.totalMinutes >= session.closeMinutes) {
        return `${requestedDay} ${session.close}:00`;
    }

    return formatIstDateTime(now);
}

function getDefaultLookbackDays(finalInterval) {
    switch (finalInterval) {
        case "ONE_MINUTE":
        case "THREE_MINUTE":
        case "FIVE_MINUTE":
            return 20;
        case "TEN_MINUTE":
        case "FIFTEEN_MINUTE":
        case "THIRTY_MINUTE":
            return 45;
        case "ONE_HOUR":
            return 180;
        case "ONE_DAY":
        default:
            return 730;
    }
}

function normalizeDateInput(value, fallbackTime) {
    if (!value) return null;
    if (typeof value === 'string' && value.length === 10) {
        return fallbackTime ? `${value} ${fallbackTime}` : value;
    }
    return value;
}

function isCashEquityRequest(symbol, exchange) {
    const uSym = String(symbol || "").toUpperCase();
    const isIndex = uSym.includes("NIFTY") || uSym.includes("SENSEX") || uSym.includes("BANKEX") || uSym.includes("FINNIFTY");
    return ["NSE", "BSE"].includes(String(exchange || "").toUpperCase()) && !isIndex;
}

function hasPlaceholderVolume(candles, symbol, exchange) {
    if (!isCashEquityRequest(symbol, exchange) || !Array.isArray(candles)) return false;
    return candles.some((candle) => Number(candle?.volume) <= 1);
}

function getIstDateString(value) {
    const raw = value?.timestamp ?? value?.time ?? value?.datetime ?? value;
    const ms = typeof raw === "number"
        ? (raw < 10000000000 ? raw * 1000 : raw)
        : new Date(raw).getTime();

    if (!Number.isFinite(ms)) return null;
    return new Date(ms + (5.5 * 60 * 60 * 1000)).toISOString().slice(0, 10);
}

function hasMissingRequestedDayCandles(candles, toDate, interval, symbol, exchange) {
    if (!isCashEquityRequest(symbol, exchange) || !Array.isArray(candles)) return false;

    const intervalMinutes = {
        "ONE_MINUTE": 1,
        "THREE_MINUTE": 3,
        "FIVE_MINUTE": 5,
        "TEN_MINUTE": 10,
        "FIFTEEN_MINUTE": 15,
        "THIRTY_MINUTE": 30,
        "ONE_HOUR": 60,
    }[interval];
    if (!intervalMinutes) return false;

    const requestedDate = getIstDateString(toDate);
    if (!requestedDate || !getNseSessionForDate(requestedDate)) return false;

    const expectedNow = new Date(toDate);
    const expectedSlots = getExpectedIntradaySlots(
        requestedDate,
        intervalMinutes,
        Number.isNaN(expectedNow.getTime()) ? new Date() : expectedNow
    );
    if (!expectedSlots.length) return false;

    const seen = new Set(
        candles
            .filter((candle) => getIstDateString(candle) === requestedDate && Number(candle.volume) > 1)
            .map((candle) => {
                const raw = candle.time ?? candle.timestamp ?? candle.datetime;
                const ms = typeof raw === "number"
                    ? (raw < 10000000000 ? raw * 1000 : raw)
                    : new Date(raw).getTime();
                return Number.isFinite(ms) ? ms : null;
            })
            .filter((ms) => ms !== null)
    );

    return expectedSlots.some((slot) => !seen.has(slot.timestamp.getTime()));
}

function getMissingRequestedDayCandles(candles, toDate, interval, symbol, exchange) {
    if (!isCashEquityRequest(symbol, exchange) || !Array.isArray(candles)) return [];

    const intervalMinutes = {
        "ONE_MINUTE": 1,
        "THREE_MINUTE": 3,
        "FIVE_MINUTE": 5,
        "TEN_MINUTE": 10,
        "FIFTEEN_MINUTE": 15,
        "THIRTY_MINUTE": 30,
        "ONE_HOUR": 60,
    }[interval];
    if (!intervalMinutes) return [];

    const requestedDate = getIstDateString(toDate);
    if (!requestedDate || !getNseSessionForDate(requestedDate)) return [];

    const expectedNow = new Date(toDate);
    const expectedSlots = getExpectedIntradaySlots(
        requestedDate,
        intervalMinutes,
        Number.isNaN(expectedNow.getTime()) ? new Date() : expectedNow
    );
    if (!expectedSlots.length) return [];

    const seen = new Set(
        candles
            .filter((candle) => getIstDateString(candle) === requestedDate && Number(candle.volume) > 1)
            .map((candle) => {
                const raw = candle.time ?? candle.timestamp ?? candle.datetime;
                const ms = typeof raw === "number"
                    ? (raw < 10000000000 ? raw * 1000 : raw)
                    : new Date(raw).getTime();
                return Number.isFinite(ms) ? ms : null;
            })
            .filter((ms) => ms !== null)
    );

    return expectedSlots
        .filter((slot) => !seen.has(slot.timestamp.getTime()))
        .map((slot) => ({
            date: slot.date,
            time: slot.time,
            datetime: `${slot.date} ${slot.time}:00`,
            tickTime: slot.timestamp.getTime(),
            timeSeconds: Math.floor(slot.timestamp.getTime() / 1000),
        }));
}


async function fetchManualHistoricalData(payload) {
    let extraInfo = null;
    let fallbackCacheKey = null;
    try {
        const requestPayload = { ...(payload || {}), ...((payload && payload.body) || {}) };
        let symbol = requestPayload.symbol;
        const interval = requestPayload.interval;
        const fromDate = requestPayload.fromDate || requestPayload.fromdate;
        const toDate = requestPayload.toDate || requestPayload.todate;
        const exchange = requestPayload.exchange;
        const segment = requestPayload.segment;
        const skipInlineRepair = requestPayload.skipInlineRepair === true;
        const skipPlaceholderRepair = skipInlineRepair || requestPayload.skipPlaceholderRepair === true;
        const skipMissingDayRepair = skipInlineRepair || requestPayload.skipMissingDayRepair === true;

        // HARD BLOCK: Completely disable frontend-triggered API fallback.
        // Even if user hits refresh (which sends forceApi=true), we force it to false.
        const forceApi = false;

        if (!symbol || !interval) {
            return { success: false, error: "symbol and interval are required." };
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

        // Normalize parameter names
        const finalFromDate = fromDate || "2024-10-01";
        const finalToDate = toDate || getIstDateStringFromDate();

        if (!symbol || !finalInterval) {
            throw new Error(`Missing parameters: symbol=${symbol}, interval=${finalInterval} are required.`);
        }

        // Clean up accidental formatting issues
        let cleanedFromDate = typeof finalFromDate === 'string' ? finalFromDate.replace(/\s+:/, ' ') : finalFromDate;
        let cleanedToDate = typeof finalToDate === 'string' ? finalToDate.replace(/\s+:/, ' ') : finalToDate;

        const intervalOpenTime = finalInterval === "ONE_DAY" ? null : "09:15";
        const toDateSessionInfo = getNseSessionForDate(String(cleanedToDate || getIstDateStringFromDate()).slice(0, 10));
        const sessionCloseTime = toDateSessionInfo ? toDateSessionInfo.close : "15:15";
        const intervalCloseTime = finalInterval === "ONE_DAY" ? null : sessionCloseTime;

        let formattedFromDate = normalizeDateInput(cleanedFromDate, intervalOpenTime);
        let formattedToDate = normalizeDateInput(cleanedToDate, intervalCloseTime);

        if (!formattedFromDate || !formattedToDate) {
            const now = new Date();
            const past = new Date(now);
            past.setDate(now.getDate() - getDefaultLookbackDays(finalInterval));

            formattedFromDate = formattedFromDate || formatDate(
                past,
                finalInterval === "ONE_DAY" ? null : "09:15",
                finalInterval
            );
            formattedToDate = formattedToDate || formatDate(
                now,
                finalInterval === "ONE_DAY" ? null : sessionCloseTime,
                finalInterval
            );
        }

        // For intraday intervals, if toDate falls on today and market is closed,
        // force toDate to end at the session close so the last candle is always included
        if (finalInterval !== "ONE_DAY") {
            const nowIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
            const istHHMM = nowIST.getUTCHours() * 100 + nowIST.getUTCMinutes();
            const requestedToDay = new Date(formattedToDate).toDateString();
            const todayStr = nowIST.toUTCString().split(' ').slice(0, 4).join(' ');
            const isToDateToday = new Date(formattedToDate).toDateString() === new Date().toDateString();

            if (isToDateToday) {
                const todayBase = formattedToDate.substring(0, 10);
                const todaySessionInfo = getNseSessionForDate(todayBase);
                const todayClose = todaySessionInfo ? todaySessionInfo.close : "15:15";
                const todayCloseHHMM = Number(todayClose.replace(':', ''));
                if (istHHMM > todayCloseHHMM) {
                    formattedToDate = `${todayBase} ${todayClose}`;
                }
            }

        }

        symbol = normalizeSymbol(symbol);
        const uSym = symbol;
        const isCommodity = uSym === "GOLD" || uSym === "SILVER" || uSym === "CRUDEOIL" || uSym === "NATURALGAS";

        let finalExchange = (exchange || segment || (isCommodity ? "MCX" : "NSE")).toUpperCase();

        // Auto-detect NFO for options if exchange is NSE but symbol is clearly an option
        if (finalExchange === "NSE" && isDerivativeContractSymbol(uSym)) {
            finalExchange = "NFO";
        }

        const mappedExchange = finalExchange;

        if (finalInterval !== "ONE_DAY") {
            formattedToDate = resolveIntradayToDateForNow(formattedToDate, finalInterval, mappedExchange);
        }


        // Explicit Token Resolution with Hardcoded Map for Top Stocks (Only for Equity/Cash)
        const topStocksMap = {
            "TCS": "11536", "RELIANCE": "2885", "HDFCBANK": "1333", "ICICIBANK": "4963", "INFY": "1594",
            "SBIN": "3045", "BHARTIARTL": "10604", "HINDUNILVR": "1330", "ITC": "1660", "AXISBANK": "5900",
            "KOTAKBANK": "1922", "LT": "11483", "BAJFINANCE": "317", "MARUTI": "10999", "SUNPHARMA": "3351",
            "TITAN": "3506", "ADANIENT": "25", "ADANIPORTS": "15083", "TATAMOTORS": "3456", "TATASTEEL": "3499",
            "GOLD": "234454", "SILVER": "234455"
        };

        let finalToken = null;

        // Use topStocksMap ONLY if it's not an NFO request
        if (mappedExchange !== "NFO" && mappedExchange !== "MCX") {
            finalToken = topStocksMap[uSym];
        }

        if (!finalToken) {
            finalToken = store.symbolToTokenMaster[uSym] ||
                store.symbolToTokenMaster[`${uSym}-EQ`] ||
                store.symbolToTokenMaster[`${uSym}_${mappedExchange}`];
        }

        // Manual fallback for Indices
        if (!finalToken) {
            if (uSym === "BANKNIFTY") finalToken = "26009";
            else if (uSym === "NIFTY") finalToken = "26000";
            else if (uSym === "FINNIFTY") finalToken = "26037";
        }



        // Resolve MCX base names (GOLD, GOLDM, etc.) to nearest active contract
        if (!finalToken && finalExchange === "MCX") {
            const mcxContracts = (store.mcxMasterData || []).filter(s =>
                s.name === uSym && s.instrumenttype === 'FUTCOM'
            );

            if (mcxContracts.length > 0) {
                const todayForExpiry = new Date();
                todayForExpiry.setHours(0, 0, 0, 0);

                const active = mcxContracts.filter(c => new Date(c.expiry) >= todayForExpiry);
                if (active.length > 0) {
                    const nearest = active.sort((a, b) => new Date(a.expiry) - new Date(b.expiry))[0];
                    finalToken = nearest.token;
                    symbol = nearest.symbol; // Use the actual contract symbol (e.g. GOLD05JUN26FUT)
                }
            }
        }

        // Auto-resolve base symbols to NFO near-month futures if requested exchange is NFO
        if (!finalToken && mappedExchange === "NFO" && !isDerivativeContractSymbol(uSym)) {
            const nfoFutures = (store.nfoMasterData || []).filter(s =>
                s.name === uSym && s.instrumenttype === 'FUTSTK'
            );
            if (nfoFutures.length > 0) {
                const todayForExpiry = new Date();
                todayForExpiry.setHours(0, 0, 0, 0);
                const active = nfoFutures.filter(c => new Date(c.expiry) >= todayForExpiry);
                if (active.length > 0) {
                    const nearest = active.sort((a, b) => new Date(a.expiry) - new Date(b.expiry))[0];
                    finalToken = nearest.token;
                    symbol = nearest.symbol;
                }
            }
        }

        // Robust resolution for NFO contracts (even if token is cached, we need extraInfo for DB)
        const isNFO = mappedExchange === "NFO" || isDerivativeContractSymbol(uSym);

        if (isNFO) {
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
                // Populate metadata for OptionChain table
                extraInfo = {
                    underlying: nfoMatch.name,
                    strike: parseFloat(nfoMatch.strike) / 100,
                    expiry: nfoMatch.expiry,
                    optionType: nfoMatch.symbol.endsWith("CE") ? "CE" : "PE"
                };
                // Cache for future use
                store.tokenToName[finalToken] = uSym;
                store.tokenToExchange[finalToken] = mappedExchange;
            }
        }

        if (!finalToken) {
            console.warn(`[HistoricalService] 🛑 Note: Token not found for symbol: ${symbol}. Master list might still be loading or symbol is invalid.`);
            throw new Error(`Token not found for symbol: ${symbol}. Master list might still be loading or symbol is invalid.`);
        }

        // Subscribe via Angel One WebSocket
        // Add to tracked stocks if not present
        if (!store.stocks.some(s => s.token === finalToken)) {
            store.stocks.push({ name: uSym, token: finalToken, segment: mappedExchange });
        }

        // Avoid duplicate Angel One subscriptions while serving historical/indicator requests.
        // Re-subscribing the same token repeatedly can destabilize the upstream feed.
        if (store.wsClient) {
            if (!store.subscribedTokens) store.subscribedTokens = new Set();

            // Register symbol/exchange for tick formatting even if we skip the subscription.
            store.tokenToName[finalToken] = uSym;
            store.tokenToExchange[finalToken] = mappedExchange;

            if (!store.subscribedTokens.has(finalToken)) {
                const exchangeTypeMap = { "NSE": 1, "NFO": 2, "BSE": 3, "BFO": 4, "MCX": 5 };
                const exchType = exchangeTypeMap[mappedExchange] || 1;

                const subscribed = safeFetchData(store.wsClient, {
                    correlationID: `auto_add_${uSym}_${Date.now()}`,
                    action: 1,
                    mode: 3,
                    exchangeType: exchType,
                    tokens: [finalToken]
                }, `historical auto subscription for ${uSym}`);
                if (subscribed) {
                    store.subscribedTokens.add(finalToken);
                    console.log(`[HistoricalService] Auto-subscribed ${uSym} (${finalToken}) on ${mappedExchange} (Mode: 3)`);
                }
            } else {
                console.log(`[HistoricalService] ${uSym} (${finalToken}) already subscribed. Skipping duplicate fetchData.`);
            }
        }

        const cacheMode = skipInlineRepair
            ? "skipInlineRepair"
            : [
                skipMissingDayRepair ? "skipMissingDayRepair" : null,
                skipPlaceholderRepair ? "skipPlaceholderRepair" : null,
            ].filter(Boolean).join("-") || "normal";
        const cacheKey = `${uSym}_${mappedExchange}_${finalInterval}_${formattedFromDate}_${formattedToDate}_${cacheMode}`;
        fallbackCacheKey = cacheKey;
        const shouldBypassCache = isLiveIntradayRequest(finalInterval, formattedToDate);

        if (!forceApi && !shouldBypassCache && apiCache.has(cacheKey)) {
            const cached = apiCache.get(cacheKey);
            // Cache is valid for 1 hour for historical intra-day
            if (Date.now() - cached.timestamp < 3600000) {
                const cachedHasPlaceholderVolume = hasPlaceholderVolume(cached.data?.data, uSym, mappedExchange);
                const cachedMissingRequestedDay = hasMissingRequestedDayCandles(
                    cached.data?.data,
                    formattedToDate,
                    finalInterval,
                    uSym,
                    mappedExchange
                );

                if (!cachedHasPlaceholderVolume && !cachedMissingRequestedDay) {
                    return {
                        ...cached.data,
                        meta: {
                            ...(cached.data.meta || {}),
                            requestId: requestPayload.requestId || requestPayload.requestid || null,
                            requestedFromDate: formattedFromDate,
                            requestedToDate: formattedToDate,
                        }
                    };
                }

                apiCache.delete(cacheKey);
                console.log(`[HistoricalService] Dropping cached ${uSym} response because latest-day candles need repair.`);
            }
        }


        // Do not blindly trust tokenToExchange if mappedExchange is explicitly NSE/NFO
        const trueExchange = (mappedExchange === "NSE" || mappedExchange === "NFO") ? mappedExchange : (store.tokenToExchange[finalToken] || mappedExchange);

        let result;

        const querySymbol = uSym.endsWith('-EQ') ? uSym.slice(0, -3) : uSym;

        // Force use of getCandlesWithCache (which uses the Candles table + API) for ALL requests
        result = await retryTransientDbOperation(
            () => getCandlesWithCache(
                querySymbol,
                finalToken,
                trueExchange,
                finalInterval,
                formattedFromDate,
                formattedToDate,
                extraInfo,
                forceApi,
                {
                    skipInlineRepair,
                    skipMissingDayRepair,
                    skipPlaceholderRepair,
                }
            ),
            {
                label: `historical ${uSym} ${finalInterval}`,
                retries: 2,
                delayMs: 600,
                maxDelayMs: 1800,
            }
        );

        // We are disabling fillIntradayMissingCandles because it generates duplicate candles with 0 volume
        // result.data = fillIntradayMissingCandles(result.data, finalInterval, trueExchange);

        // OPTIMIZATION: Map to lightweight objects and FILTER out garbage, zero volume, weekends, and out-of-hours
        const OCT_1_2024_MS = new Date("2024-10-01T00:00:00+05:30").getTime();

        const optimizedData = result.data.map(c => {
            let timeMs;
            if (typeof c.time === 'number') {
                timeMs = c.time < 10000000000 ? c.time * 1000 : c.time;
            } else {
                let parseStr = String(c.time || c.timestamp || '');
                if (parseStr && !parseStr.includes("T") && !parseStr.includes("Z") && !parseStr.includes("+")) {
                    parseStr = `${parseStr} +05:30`;
                }
                timeMs = new Date(parseStr).getTime();
            }
            return {
                time: Math.floor(timeMs / 1000),
                timeMs: timeMs,
                datetime: new Date(timeMs).toLocaleString("en-US", { timeZone: "Asia/Kolkata" }),
                open: parseFloat(c.open) || 0,
                high: parseFloat(c.high) || 0,
                low: parseFloat(c.low) || 0,
                close: parseFloat(c.close) || 0,
                volume: parseFloat(c.volume) || 0,
                isLive: c.isLive === true || String(c.source || "").startsWith("live"),
                source: c.source || undefined
            };
        }).map(c => {
            // 1. Data starts from October 2024
            if (c.timeMs < OCT_1_2024_MS) return null;

            // 2. No garbage candles (Invalid Prices)
            if (c.open <= 0 || c.high <= 0 || c.low <= 0 || c.close <= 0) return null;
            if (c.high < c.low || c.high < c.open || c.high < c.close || c.low > c.open || c.low > c.close) return null;

            // 3. Never return placeholder volume candles for cash equity.
            // If DB has old volume 1 rows, dbService repairs the latest day from Angel One first.
            const isIndex = uSym.includes("NIFTY") || uSym.includes("SENSEX") || uSym.includes("BANKEX") || uSym.includes("FINNIFTY");
            const isCashEquity = ["NSE", "BSE"].includes(trueExchange) && !isIndex;
            if (isCashEquity && c.volume <= 1 && !c.isLive) {
                return null;
            }

            // 4. Keep only actual exchange sessions, including special Budget/Muhurat sessions.
            if (!isIntradayTimestampAllowed(c.timeMs, trueExchange, finalInterval)) return null;

            delete c.timeMs;
            return c;
        }).filter(Boolean);

        const filledOptimizedData = optimizedData;
        const missingCurrentDayCandles = getMissingRequestedDayCandles(
            filledOptimizedData,
            formattedToDate,
            finalInterval,
            uSym,
            trueExchange
        );

        if (missingCurrentDayCandles.length > 0) {
            console.warn(
                `[HistoricalService] ${uSym} ${finalInterval} is missing ${missingCurrentDayCandles.length} ` +
                `current-day candle(s) through ${formattedToDate}.`
            );
        }

        const finalResponse = {
            success: true,
            symbol: uSym,
            source: result.source,
            count: filledOptimizedData.length,
            data: filledOptimizedData,
            meta: {
                requestId: requestPayload.requestId || requestPayload.requestid || null,
                requestedFromDate: formattedFromDate,
                requestedToDate: formattedToDate,
                exchange: trueExchange,
                interval: finalInterval,
                expectedThrough: formattedToDate,
                missingCandleCount: missingCurrentDayCandles.length,
                missingCandles: missingCurrentDayCandles.slice(0, 200),
                upToDate: missingCurrentDayCandles.length === 0
            }
        };

        if (!forceApi && !shouldBypassCache) {
            apiCache.set(cacheKey, { timestamp: Date.now(), data: finalResponse });
        }
        lastGoodHistoricalResponses.set(cacheKey, { timestamp: Date.now(), data: finalResponse });


        return finalResponse;
    } catch (err) {
        if (isDbConnectionError(err)) {
            console.error("[HistoricalService] DB temporarily unavailable:", err.message);
            const cached = fallbackCacheKey ? lastGoodHistoricalResponses.get(fallbackCacheKey) : null;
            if (cached && Date.now() - cached.timestamp <= STALE_HISTORICAL_CACHE_TTL_MS) {
                return {
                    ...cached.data,
                    stale: true,
                    source: `${cached.data.source || "database"}_stale_cache`,
                    warning: "Database is temporarily busy. Returning last successful historical response.",
                    meta: {
                        ...(cached.data.meta || {}),
                        stale: true,
                        staleReason: err.message,
                        staleCachedAt: new Date(cached.timestamp).toISOString(),
                    },
                };
            }
        } else {
            console.error("[HistoricalService] Error:", err.message);
        }
        throw err;
    }
}

module.exports = {
    fetchManualHistoricalData
};
