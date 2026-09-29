const { prepareCandlesWithIndicators, dispatchOrder, indicatorEngine, withDateTime } = require('../helper');
const { logSmaRibbonIndicatorResponse } = require('../services/smaRibbonResponseLogger');
const store = require('../services/marketStore');
const { syncLivePrices, syncCandleData } = require('../services/stockService');
const { Timeframe, Indicator, Order, Candle } = require('../models');
const { SMA } = require('technicalindicators');
const { Sequelize, Op } = require('sequelize');
const { response } = require('express');
const { getIO } = require('../services/socket');

const smartApi = require('../services/smartApi');
const { isDerivativeContractSymbol, isFuturesContractSymbol, isOptionContractSymbol } = require('../services/symbolClassifier');
const MASTER_WATCHLIST_CACHE_TTL_MS = Number(process.env.MASTER_WATCHLIST_CACHE_TTL_MS || 15000);
const METADATA_CACHE_TTL_MS = Number(process.env.METADATA_CACHE_TTL_MS || 5 * 60 * 1000);
let masterWatchlistCache = { data: null, expiresAt: 0 };
let masterWatchlistInFlight = null;

let stocksCache = { data: null, lastUpdatedAt: 0 };
let indicesCache = { data: null, lastUpdatedAt: 0 };
let timeframeCache = { data: null, expiresAt: 0, inFlight: null };
let indicatorCache = { data: null, expiresAt: 0, inFlight: null };

function resolveIndicatorTypeFromRequest(req, fallback = "RSI") {
    return (
        req.query?.type ||
        req.body?.type ||
        req.query?.indicator ||
        req.body?.indicator ||
        req.query?.indicatorType ||
        req.body?.indicatorType ||
        req.query?.indicator_type ||
        req.body?.indicator_type ||
        req.query?.slug ||
        req.body?.slug ||
        req.query?.name ||
        req.body?.name ||
        req.query?.label ||
        req.body?.label ||
        fallback
    );
}

function isDbAcquireTimeout(error) {
    return error?.name === 'SequelizeConnectionAcquireTimeoutError' ||
        error?.parent?.name === 'TimeoutError' ||
        error?.original?.name === 'TimeoutError';
}

async function loadTimeframes() {
    const now = Date.now();
    if (timeframeCache.data && timeframeCache.expiresAt > now) return timeframeCache.data;
    if (timeframeCache.inFlight) return timeframeCache.inFlight;

    timeframeCache.inFlight = Timeframe.findAll({ order: [["seconds", "ASC"]], raw: true })
        .then((timeframes) => {
            const grouped = timeframes.reduce((acc, tf) => {
                acc[tf.category] ??= [];
                acc[tf.category].push({
                    label: tf.label,
                    value: tf.value,
                    seconds: tf.seconds
                });
                return acc;
            }, {});

            timeframeCache = {
                data: grouped,
                expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
                inFlight: null
            };
            return grouped;
        })
        .catch((error) => {
            timeframeCache.inFlight = null;
            throw error;
        });

    return timeframeCache.inFlight;
}

async function loadIndicators() {
    const now = Date.now();
    if (indicatorCache.data && indicatorCache.expiresAt > now) return indicatorCache.data;
    if (indicatorCache.inFlight) return indicatorCache.inFlight;

    indicatorCache.inFlight = Indicator.findAll({ raw: true })
        .then((indicators) => {
            indicatorCache = {
                data: indicators,
                expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
                inFlight: null
            };
            return indicators;
        })
        .catch((error) => {
            indicatorCache.inFlight = null;
            throw error;
        });

    return indicatorCache.inFlight;
}

const getStocks = (req, res) => {
    const now = Date.now();
    if (stocksCache.data && now - stocksCache.lastUpdatedAt < 2000) {
        return res.json(stocksCache.data);
    }

    const stocksWithPrice = store.stocks.map(s => {
        const key = `${s.name}:${s.segment}`;
        const liveData = store.latestMarketData[key] || {};

        const ltpVal = liveData.last_traded_price || "0.00";
        const closeVal = liveData.close_price || "0.00";
        const ltp = parseFloat(ltpVal);
        const close = parseFloat(closeVal);

        const changeStr = liveData.change || (close > 0 ? ((ltp - close) > 0 ? "+" : "") + (ltp - close).toFixed(2) : "0.00");
        const pChange = liveData.percent_change || (close > 0 ? (((ltp - close) / close) * 100).toFixed(2) : "0.00");

        return {
            ...s,
            ltp: ltpVal,
            change: changeStr,
            percent_change: pChange,
            sentiment: liveData.sentiment || (ltp > close ? "bullish" : ltp < close ? "bearish" : "neutral")
        };
    });

    const responsePayload = {
        success: true,
        count: stocksWithPrice.length,
        stocks: stocksWithPrice
    };
    stocksCache = { data: responsePayload, lastUpdatedAt: now };

    res.json(responsePayload);
};

const getIndices = (req, res) => {
    const now = Date.now();
    if (indicesCache.data && now - indicesCache.lastUpdatedAt < 2000) {
        return res.json(indicesCache.data);
    }

    const indicesData = store.indices.map(s => {
        const key = `${s.name}:${s.segment}`;
        const liveData = store.latestMarketData[key] || store.latestMarketData[s.name] || {};

        const ltpVal = liveData.last_traded_price || liveData.ltp || "0.00";
        const closeVal = liveData.close_price || liveData.close || "0.00";

        const ltp = parseFloat(ltpVal);
        const close = parseFloat(closeVal);
        const rawChange = ltp - close;
        const changeStr = close > 0 ? (rawChange > 0 ? "+" : "") + rawChange.toFixed(2) : "0.00";
        const pChange = close > 0 ? ((rawChange / close) * 100).toFixed(2) : "0.00";

        return {
            ...s,
            ltp: ltpVal,
            change: changeStr,
            percent_change: pChange,
            sentiment: liveData.sentiment || "neutral"
        };
    });

    const responsePayload = {
        success: true,
        count: indicesData.length,
        data: indicesData
    };
    indicesCache = { data: responsePayload, lastUpdatedAt: now };

    res.json(responsePayload);
};

const getLiveEquity = (req, res) => {
    const symbol = req.query.symbol;
    let data = Object.values(store.latestMarketData).filter(d => !isDerivativeContractSymbol(d.symbol));

    if (symbol) {
        const uSym = symbol.toUpperCase().trim();
        const existing = data.filter(d => d.symbol.toUpperCase() === uSym);

        if (existing.length > 0) {
            data = existing;
        } else {
            // Auto-Add to Tracking
            const token = store.symbolToTokenMaster[uSym];
            const exchange = store.tokenToExchange[token] || "NSE";

            if (token && store.wsClient) {
                console.log(`[LiveEquity] Auto-subscribing to: ${uSym} (${token}) on ${exchange}`);
                const exchType = (exchange === "BSE") ? 3 : 1;
                safeFetchData(store.wsClient, {
                    correlationID: `live_eq_add_${uSym}`,
                    action: 1,
                    mode: 2,
                    exchangeType: exchType,
                    tokens: [token]
                }, `live equity subscription for ${uSym}`);

                const key = `${uSym}:${exchange}`;
                store.latestMarketData[key] = {
                    symbol: uSym,
                    token: token,
                    ltp: "0.00",
                    status: "subscribing...",
                    exchange: exchange
                };
                data = [store.latestMarketData[key]];
            } else {
                data = [];
            }
        }
    }

    res.json({
        success: true,
        data: data
    });
};

const syncLiveEquityToDB = async (req, res) => {
    try {
        const interval = req.query.interval;
        const symbol = req.query.symbol;
        await new Promise(resolve => setTimeout(resolve, 1000));
        let data;
        let mode;

        if (interval) {
            console.log(`[Sync] Interval detected: ${interval}. Switching to LIVE Candle Sync.`);
            data = await syncCandleData(interval, true, symbol);
            mode = `Live Candle Sync (${interval}${symbol ? ' for ' + symbol : ''})`;
        } else {
            console.log(`[Sync] No interval. Using Live Snapshot (Full Mode).`);
            data = await syncLivePrices(); // Note: syncLivePrices doesn't support symbol yet, but we can add it if needed
            if (symbol) {
                data = data.filter(d => d.symbol.toUpperCase() === symbol.toUpperCase());
            }
            mode = "Live Snapshot (Full Mode)";
        }

        res.json({
            success: true,
            message: `Synced ${data.length} stocks to DB using ${mode}`,
            data: data
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
};

const syncDynamicCandleData = async (req, res) => {
    try {
        const interval = req.query.interval || "FIVE_MINUTE";
        const symbol = req.query.symbol;
        const data = await syncCandleData(interval, false, symbol);
        res.json({
            success: true,
            message: `Synced last 24h ${interval} candles for ${data.length} stocks`,
            results: data
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
};

const getLiveOptions = (req, res) => {
    const symbol = req.query.symbol;
    let data = Object.values(store.latestMarketData).filter(d => isOptionContractSymbol(d.symbol));

    if (symbol) {
        const uSym = symbol.toUpperCase().trim();
        const existing = data.filter(d => d.symbol.toUpperCase() === uSym);

        if (existing.length > 0) {
            data = existing;
        } else {
            // Auto-Add to Tracking if found in master
            const option = store.nfoMasterData.find(o => o.symbol === uSym);
            if (option && store.wsClient) {
                console.log(`[LiveOptions] Auto-subscribing to: ${uSym}`);
                const exchType = option.exch_seg === "BFO" ? 4 : 2;
                safeFetchData(store.wsClient, {
                    correlationID: `live_opt_add_${uSym}`,
                    action: 1,
                    mode: 2,
                    exchangeType: exchType,
                    tokens: [option.token]
                }, `live option subscription for ${uSym}`);

                const key = `${uSym}:${option.exch_seg}`;
                store.latestMarketData[key] = {
                    symbol: uSym,
                    token: option.token,
                    ltp: "0.00",
                    status: "subscribing...",
                    exchange: option.exch_seg
                };
                data = [store.latestMarketData[key]];
            } else {
                data = [];
            }
        }
    }

    res.json({
        success: true,
        data: data
    });
};

const getLiveFutures = (req, res) => {
    const symbol = req.query.symbol;
    let data = Object.values(store.latestMarketData).filter(d => isFuturesContractSymbol(d.symbol));

    if (symbol) {
        data = data.filter(d => d.symbol.toUpperCase() === symbol.toUpperCase());
    }

    res.json({
        success: true,
        data: data
    });
};

const getFuturesSymbols = async (req, res) => {
    try {
        const { Future } = require('../models');
        const futures = await Future.findAll({
            order: [['name', 'ASC'], ['expiry', 'ASC']]
        });

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const parseExpiry = (expiryStr) => {
            if (!expiryStr || expiryStr.length < 9) return new Date(0);
            const day = parseInt(expiryStr.substring(0, 2));
            const monthStr = expiryStr.substring(2, 5).toUpperCase();
            const year = parseInt(expiryStr.substring(5, 9));
            const months = {
                'JAN': 0, 'FEB': 1, 'MAR': 2, 'APR': 3, 'MAY': 4, 'JUN': 5,
                'JUL': 6, 'AUG': 7, 'SEP': 8, 'OCT': 9, 'NOV': 10, 'DEC': 11
            };
            return new Date(year, months[monthStr], day);
        };

        const validFutures = futures.filter(f => {
            const expDate = parseExpiry(f.expiry);
            return expDate >= today;
        });

        res.json({
            success: true,
            count: validFutures.length,
            data: validFutures
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
};


// --- Clean Indicator Functions ---
const indicatorDetails = async (req, res) => {
    try {
        const params = { ...req.query, ...req.body };
        const { type, symbol, interval, fromdate, todate, fromDate, toDate, exchange } = params;
        if (!symbol) return res.status(400).json({ success: false, message: "Symbol is required" });

        const intervalMap = {
            "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "3": "THREE_MINUTE", "5": "FIVE_MINUTE",
            "15": "FIFTEEN_MINUTE", "30": "THIRTY_MINUTE", "60": "ONE_HOUR", "day": "ONE_DAY"
        };
        const finalInterval = intervalMap[String(interval).toLowerCase()] || interval || "ONE_MINUTE";
        const finalFromDate = fromdate || fromDate;
        const finalToDate = todate || toDate;

        const { formatDate, getCandlesWithCache } = require('../services/dbService');

        let formattedFromDate = finalFromDate;
        let formattedToDate = finalToDate;
        if (typeof finalFromDate === 'string' && finalFromDate.length === 10) {
            formattedFromDate = formatDate(new Date(finalFromDate), "09:15", finalInterval);
        }
        if (typeof finalToDate === 'string' && finalToDate.length === 10) {
            formattedToDate = formatDate(new Date(finalToDate), "15:30", finalInterval);
        }

        const manualMap = {
            "ABB": "ABB", "ABBPOW": "POWERINDIA", "ADAENT": "ADANIENT", "ADAGRE": "ADANIGREEN", "ADAPOR": "ADANIPORTS", "ADATRA": "ADANIENSOL",
            "ADICAP": "ABCAPITAL", "ALKLAB": "ALKEM", "AMBCE": "AMBUJACEM", "AMBEN": "AMBER", "ANGBRO": "ANGELONE", "APLAPO": "APLAPOLLO", "APOHOS": "APOLLOHOSP",
            "ASHLEY": "ASHOKLEY", "ASIPAI": "ASIANPAINT", "ASTPOL": "ASTRAL", "AURPHA": "AUROPHARMA", "AUSMA": "AUBANK", "AVESUP": "DMART", "AXIBAN": "AXISBANK",
            "BAAUTO": "BAJAJ-AUTO", "BAFINS": "BAJAJFINSV", "BAJFI": "BAJFINANCE", "BAJHOL": "BAJAJHLDNG", "BANBAN": "BANDHANBNK", "BANBAR": "BANKBARODA",
            "BANIND": "BANKINDIA", "BHAAIR": "BHARTIARTL", "BHADYN": "BDL", "BHAELE": "BEL", "BHAFOR": "BHARATFORG", "BHAINF": "INDUSTOWER", "BHAPET": "BPCL",
            "BHEL": "BHEL", "BIOCON": "BIOCON", "BLUSTA": "BLUESTARCO", "BOSLIM": "BOSCHLTD", "BRIIND": "BRITANNIA", "BSE": "BSE", "CADHEA": "ZYDUSLIFE",
            "CANBAN": "CANBK", "CDSL": "CDSL", "CHOINV": "CHOLAFIN", "CIPLA": "CIPLA", "COALIN": "COALINDIA", "COLPAL": "COLPAL", "COMAGE": "CAMS",
            "CONCOR": "CONCOR", "CROGR": "CROMPTON", "CROGRE": "CGPOWER", "CUMIND": "CUMMINSIND", "DABIND": "DABUR", "DELLIM": "DELHIVERY",
            "DIVLAB": "DIVISLAB", "DIXTEC": "DIXON", "DLFLIM": "DLF", "DRREDD": "DRREDDY", "EICMOT": "EICHERMOT", "EXIIND": "EXIDEIND", "FEDBAN": "FEDERALBNK",
            "FORHEA": "FORTIS", "FSNECO": "NYKAA", "GAIL": "GAIL", "GLEPHA": "GLENMARK", "GMRINF": "GMRAIRPORT", "GODCON": "GODREJCP", "GODPRO": "GODREJPROP",
            "GRASIM": "GRASIM", "HAVIND": "HAVELLS", "HCLTEC": "HCLTECH", "HDFAMC": "HDFCAMC", "HDFBAN": "HDFCBANK", "HDFSTA": "HDFCLIFE", "HERHON": "HEROMOTOCO",
            "HINAER": "HAL", "HINDAL": "HINDALCO", "HINLEV": "HINDUNILVR", "HINPET": "HINDPETRO", "HINZIN": "HINDZINC", "HUDCO": "HUDCO", "ICIBAN": "ICICIBANK",
            "ICILOM": "ICICIGI", "ICIPRU": "ICICIPRULI", "IDECEL": "IDEA", "IDFBAN": "IDFCFIRSTB", "IIFWEA": "360ONE", "INDBA": "INDUSINDBK", "INDEN": "IEX",
            "INDHO": "SAMMAANCAP", "INDHOT": "INDHOTEL", "INDIBA": "INDIANB", "INDOIL": "IOC", "INDR": "IRFC", "INDREN": "IREDA", "INFEDG": "NAUKRI",
            "INFTEC": "INFY", "INOWIN": "INOXWIND", "INTAVI": "INDIGO", "ITC": "ITC", "JINSP": "JINDALSTEL", "JIOFIN": "JIOFIN", "JSWENE": "JSWENERGY",
            "JSWSTE": "JSWSTEEL", "JUBFOO": "JUBLFOOD", "KALJEW": "KALYANKJIL", "KAYTEC": "KAYNES", "KEIIND": "KEI", "KFITEC": "KFINTECH", "KOTMAH": "KOTAKBANK",
            "KPITE": "KPITTECH", "LARTOU": "LT", "LAULAB": "LAURUSLABS", "LIC": "LICI", "LICHF": "LICHSGFIN", "LTFINA": "LTF", "LTINFO": "LTM", "LUPIN": "LUPIN",
            "MACDEV": "LODHA", "MAHMAH": "M&M", "MANAFI": "MANAPPURAM", "MAPHA": "MANKIND", "MARLIM": "MARICO", "MARUTI": "MARUTI", "MAXFIN": "MFSL",
            "MAXHEA": "MAXHEALTH", "MAZDOC": "MAZDOCK", "MCX": "MCX", "MININD": "UNOMINDA", "MOTSUM": "MOTHERSON", "MPHLIM": "MPHASIS", "MUTFIN": "MUTHOOTFIN",
            "NATALU": "NATIONALUM", "NATMIN": "NMDC", "NBCC": "NBCC", "NESIND": "NESTLEIND", "NHPC": "NHPC", "NIITEC": "COFORGE", "NTPC": "NTPC", "NUVWEA": "NUVAMA",
            "OBEREA": "OBEROIRLTY", "ODICEM": "DALBHARAT", "OILIND": "OIL", "ONE97": "PAYTM", "ONGC": "ONGC", "ORAFIN": "OFSS", "PAGIND": "PAGEIND",
            "PBFINT": "POLICYBZR", "PERSYS": "PERSISTENT", "PETLNG": "PETRONET", "PGELEC": "PGEL", "PHOMIL": "PHOENIXLTD", "PIDIND": "PIDILITIND",
            "PIIND": "PIIND", "PIRPHA": "PPLPHARMA", "PNBHOU": "PNBHOUSING", "POLI": "POLYCAB", "POWFIN": "PFC", "POWGRI": "POWERGRID", "PREENR": "PREMIERENE",
            "PREEST": "PRESTIGE", "PUNBAN": "PNB", "RAIVIK": "RVNL", "RBLBAN": "RBLBANK", "RELIND": "RELIANCE", "RUCSOY": "PATANJALI", "RURELE": "RECLTD",
            "SAIL": "SAIL", "SBICAR": "SBICARD", "SBILIF": "SBILIFE", "SHRCEM": "SHREECEM", "SHRTRA": "SHRIRAMFIN", "SIEMEN": "SIEMENS", "SOLIN": "SOLARINDS",
            "SONBLW": "SONACOMS", "SRF": "SRF", "STABAN": "SBIN", "SUNPHA": "SUNPHARMA", "SUPIND": "SUPREMEIND", "SUZENE": "SUZLON", "SYNINT": "SYNGENE",
            "SWILIM": "SWIGGY", "TATELX": "TATAELXSI", "TATGLO": "TATACONSUM", "TATMOT": "TMPV", "TATPOW": "TATAPOWER", "TATSTE": "TATASTEEL",
            "TATTEC": "TATATECH", "TCS": "TCS", "TECMAH": "TECHM", "TITIND": "TITAN", "TORPHA": "TORNTPHARM", "TORPOW": "TORNTPOWER", "TRENT": "TRENT",
            "TUBIN": "TIINDIA", "TVSMOT": "TVSMOTOR", "ULTCEM": "ULTRACEMCO", "UNIBAN": "UNIONBANK", "UNIP": "UPL", "UNISPI": "UNITDSPR", "VARBEV": "VBL",
            "VEDLIM": "VEDL", "VOLTAS": "VOLTAS", "WAAENE": "WAAREEENER", "WIPRO": "WIPRO", "YESBAN": "YESBANK", "ZOMLIM": "ETERNAL"
        };

        const uSym = symbol.toUpperCase().trim();
        const mappedSymbol = manualMap[uSym] || uSym;
        const mappedExchange = (exchange || "NSE").toUpperCase();

        let finalToken = store.symbolToTokenMaster[mappedSymbol];
        if (!finalToken) throw new Error(`Token not found for ${symbol} (Mapped: ${mappedSymbol})`);

        let dynamicFrom = formattedFromDate;
        if (formattedFromDate) {
            const warmupDate = new Date(formattedFromDate);
            if (finalInterval.includes("MINUTE")) warmupDate.setDate(warmupDate.getDate() - 7);
            else if (finalInterval === "ONE_DAY") warmupDate.setDate(warmupDate.getDate() - 100);
            else warmupDate.setDate(warmupDate.getDate() - 30);
            dynamicFrom = formatDate(warmupDate, "09:15", finalInterval);
        }

        const result = await getCandlesWithCache(mappedSymbol, finalToken, mappedExchange, finalInterval, dynamicFrom, formattedToDate);
        const candles = result.data;

        const typeToUse = String(resolveIndicatorTypeFromRequest(req, type || "RSI")).toUpperCase();
        const payload = {
            ...req.body,
            type: typeToUse,
            source: req.body?.source || "close",
            length: Number(req.body?.length || 14)
        };

        const indicatorResult = await indicatorEngine(candles, payload);

        let finalResult = indicatorResult.filter(r => {
            if (!formattedFromDate) return true;
            const ts = r.time * 1000;
            const startTs = new Date(formattedFromDate).getTime();
            return ts >= startTs;
        });

        if (finalResult.length === 0 && indicatorResult.length > 0) {
            finalResult = indicatorResult.slice(-300);
        }

        const responsePayload = { statusCode: 200, message: `Indicator details fetched by ${typeToUse}`, data: finalResult };
        logSmaRibbonIndicatorResponse(responsePayload, {
            event: "REST /equity/indicatorDetails",
            type: typeToUse,
            symbol: mappedSymbol,
            interval: finalInterval,
        });
        return res.json(responsePayload);

    } catch (error) {
        console.error("[IndicatorDetails] Error:", error.message);
        res.status(500).json({ success: false, error: error.message });
    }
};

const updateIndicator = async (req, res) => {
    try {
        const params = { ...req.query, ...req.body };
        const { type, symbol, interval, fromdate, todate, fromDate, toDate, exchange } = params;
        if (!symbol) return res.status(400).json({ success: false, message: "Symbol required" });

        const { formatDate, getCandlesWithCache } = require('../services/dbService');
        const intervalMap = {
            "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "3": "THREE_MINUTE", "5": "FIVE_MINUTE",
            "15": "FIFTEEN_MINUTE", "30": "THIRTY_MINUTE", "60": "ONE_HOUR", "day": "ONE_DAY"
        };
        const finalInterval = intervalMap[String(interval).toLowerCase()] || interval || "ONE_MINUTE";
        const finalFromDate = fromdate || fromDate;
        const finalToDate = todate || toDate;

        let formattedFromDate = finalFromDate;
        let formattedToDate = finalToDate;
        if (typeof finalFromDate === 'string' && finalFromDate.length === 10) {
            formattedFromDate = formatDate(new Date(finalFromDate), "09:15", finalInterval);
        }
        if (typeof finalToDate === 'string' && finalToDate.length === 10) {
            formattedToDate = formatDate(new Date(finalToDate), "15:30", finalInterval);
        }

        const manualMap = {
            "ABB": "ABB", "ABBPOW": "POWERINDIA", "ADAENT": "ADANIENT", "ADAGRE": "ADANIGREEN", "ADAPOR": "ADANIPORTS", "ADATRA": "ADANIENSOL",
            "ADICAP": "ABCAPITAL", "ALKLAB": "ALKEM", "AMBCE": "AMBUJACEM", "AMBEN": "AMBER", "ANGBRO": "ANGELONE", "APLAPO": "APLAPOLLO", "APOHOS": "APOLLOHOSP",
            "ASHLEY": "ASHOKLEY", "ASIPAI": "ASIANPAINT", "ASTPOL": "ASTRAL", "AURPHA": "AUROPHARMA", "AUSMA": "AUBANK", "AVESUP": "DMART", "AXIBAN": "AXISBANK",
            "BAAUTO": "BAJAJ-AUTO", "BAFINS": "BAJAJFINSV", "BAJFI": "BAJFINANCE", "BAJHOL": "BAJAJHLDNG", "BANBAN": "BANDHANBNK", "BANBAR": "BANKBARODA",
            "BANIND": "BANKINDIA", "BHAAIR": "BHARTIARTL", "BHADYN": "BDL", "BHAELE": "BEL", "BHAFOR": "BHARATFORG", "BHAINF": "INDUSTOWER", "BHAPET": "BPCL",
            "BHEL": "BHEL", "BIOCON": "BIOCON", "BLUSTA": "BLUESTARCO", "BOSLIM": "BOSCHLTD", "BRIIND": "BRITANNIA", "BSE": "BSE", "CADHEA": "ZYDUSLIFE",
            "CANBAN": "CANBK", "CDSL": "CDSL", "CHOINV": "CHOLAFIN", "CIPLA": "CIPLA", "COALIN": "COALINDIA", "COLPAL": "COLPAL", "COMAGE": "CAMS",
            "CONCOR": "CONCOR", "CROGR": "CROMPTON", "CROGRE": "CGPOWER", "CUMIND": "CUMMINSIND", "DABIND": "DABUR", "DELLIM": "DELHIVERY",
            "DIVLAB": "DIVISLAB", "DIXTEC": "DIXON", "DLFLIM": "DLF", "DRREDD": "DRREDDY", "EICMOT": "EICHERMOT", "EXIIND": "EXIDEIND", "FEDBAN": "FEDERALBNK",
            "FORHEA": "FORTIS", "FSNECO": "NYKAA", "GAIL": "GAIL", "GLEPHA": "GLENMARK", "GMRINF": "GMRAIRPORT", "GODCON": "GODREJCP", "GODPRO": "GODREJPROP",
            "GRASIM": "GRASIM", "HAVIND": "HAVELLS", "HCLTEC": "HCLTECH", "HDFAMC": "HDFCAMC", "HDFBAN": "HDFCBANK", "HDFSTA": "HDFCLIFE", "HERHON": "HEROMOTOCO",
            "HINAER": "HAL", "HINDAL": "HINDALCO", "HINLEV": "HINDUNILVR", "HINPET": "HINDPETRO", "HINZIN": "HINDZINC", "HUDCO": "HUDCO", "ICIBAN": "ICICIBANK",
            "ICILOM": "ICICIGI", "ICIPRU": "ICICIPRULI", "IDECEL": "IDEA", "IDFBAN": "IDFCFIRSTB", "IIFWEA": "360ONE", "INDBA": "INDUSINDBK", "INDEN": "IEX",
            "INDHO": "SAMMAANCAP", "INDHOT": "INDHOTEL", "INDIBA": "INDIANB", "INDOIL": "IOC", "INDR": "IRFC", "INDREN": "IREDA", "INFEDG": "NAUKRI",
            "INFTEC": "INFY", "INOWIN": "INOXWIND", "INTAVI": "INDIGO", "ITC": "ITC", "JINSP": "JINDALSTEL", "JIOFIN": "JIOFIN", "JSWENE": "JSWENERGY",
            "JSWSTE": "JSWSTEEL", "JUBFOO": "JUBLFOOD", "KALJEW": "KALYANKJIL", "KAYTEC": "KAYNES", "KEIIND": "KEI", "KFITEC": "KFINTECH", "KOTMAH": "KOTAKBANK",
            "KPITE": "KPITTECH", "LARTOU": "LT", "LAULAB": "LAURUSLABS", "LIC": "LICI", "LICHF": "LICHSGFIN", "LTFINA": "LTF", "LTINFO": "LTM", "LUPIN": "LUPIN",
            "MACDEV": "LODHA", "MAHMAH": "M&M", "MANAFI": "MANAPPURAM", "MAPHA": "MANKIND", "MARLIM": "MARICO", "MARUTI": "MARUTI", "MAXFIN": "MFSL",
            "MAXHEA": "MAXHEALTH", "MAZDOC": "MAZDOCK", "MCX": "MCX", "MININD": "UNOMINDA", "MOTSUM": "MOTHERSON", "MPHLIM": "MPHASIS", "MUTFIN": "MUTHOOTFIN",
            "NATALU": "NATIONALUM", "NATMIN": "NMDC", "NBCC": "NBCC", "NESIND": "NESTLEIND", "NHPC": "NHPC", "NIITEC": "COFORGE", "NTPC": "NTPC", "NUVWEA": "NUVAMA",
            "OBEREA": "OBEROIRLTY", "ODICEM": "DALBHARAT", "OILIND": "OIL", "ONE97": "PAYTM", "ONGC": "ONGC", "ORAFIN": "OFSS", "PAGIND": "PAGEIND",
            "PBFINT": "POLICYBZR", "PERSYS": "PERSISTENT", "PETLNG": "PETRONET", "PGELEC": "PGEL", "PHOMIL": "PHOENIXLTD", "PIDIND": "PIDILITIND",
            "PIIND": "PIIND", "PIRPHA": "PPLPHARMA", "PNBHOU": "PNBHOUSING", "POLI": "POLYCAB", "POWFIN": "PFC", "POWGRI": "POWERGRID", "PREENR": "PREMIERENE",
            "PREEST": "PRESTIGE", "PUNBAN": "PNB", "RAIVIK": "RVNL", "RBLBAN": "RBLBANK", "RELIND": "RELIANCE", "RUCSOY": "PATANJALI", "RURELE": "RECLTD",
            "SAIL": "SAIL", "SBICAR": "SBICARD", "SBILIF": "SBILIFE", "SHRCEM": "SHREECEM", "SHRTRA": "SHRIRAMFIN", "SIEMEN": "SIEMENS", "SOLIN": "SOLARINDS",
            "SONBLW": "SONACOMS", "SRF": "SRF", "STABAN": "SBIN", "SUNPHA": "SUNPHARMA", "SUPIND": "SUPREMEIND", "SUZENE": "SUZLON", "SYNINT": "SYNGENE",
            "SWILIM": "SWIGGY", "TATELX": "TATAELXSI", "TATGLO": "TATACONSUM", "TATMOT": "TMPV", "TATPOW": "TATAPOWER", "TATSTE": "TATASTEEL",
            "TATTEC": "TATATECH", "TCS": "TCS", "TECMAH": "TECHM", "TITIND": "TITAN", "TORPHA": "TORNTPHARM", "TORPOW": "TORNTPOWER", "TRENT": "TRENT",
            "TUBIN": "TIINDIA", "TVSMOT": "TVSMOTOR", "ULTCEM": "ULTRACEMCO", "UNIBAN": "UNIONBANK", "UNIP": "UPL", "UNISPI": "UNITDSPR", "VARBEV": "VBL",
            "VEDLIM": "VEDL", "VOLTAS": "VOLTAS", "WAAENE": "WAAREEENER", "WIPRO": "WIPRO", "YESBAN": "YESBANK", "ZOMLIM": "ETERNAL"
        };


        const uSym = symbol.toUpperCase().trim();
        const mappedSymbol = manualMap[uSym] || uSym;
        const mappedExchange = (exchange || "NSE").toUpperCase();

        let finalToken = store.symbolToTokenMaster[mappedSymbol];
        if (!finalToken) throw new Error(`Token not found for ${symbol} (Mapped: ${mappedSymbol})`);

        let dynamicFrom = formattedFromDate;
        if (formattedFromDate) {
            const warmupDate = new Date(formattedFromDate);
            if (finalInterval.includes("MINUTE")) warmupDate.setDate(warmupDate.getDate() - 7);
            else if (finalInterval === "ONE_DAY") warmupDate.setDate(warmupDate.getDate() - 100);
            else warmupDate.setDate(warmupDate.getDate() - 30);
            dynamicFrom = formatDate(warmupDate, "09:15", finalInterval);
        }

        const candleResult = await getCandlesWithCache(mappedSymbol, finalToken, mappedExchange, finalInterval, dynamicFrom, formattedToDate);
        const candles = candleResult.data;

        const typeToUse = String(resolveIndicatorTypeFromRequest(req, type || "RSI")).toUpperCase();
        const payload = {
            ...req.body,
            type: typeToUse,
            source: req.body?.source || "close",
            length: Number(req.body?.length || 14)
        };

        const indicatorResult = await indicatorEngine(candles, payload);

        let finalResult = indicatorResult.filter(r => {
            if (!formattedFromDate) return true;
            const ts = r.time * 1000;
            const startTs = new Date(formattedFromDate).getTime();
            return ts >= startTs;
        });

        if (finalResult.length === 0 && indicatorResult.length > 0) {
            finalResult = indicatorResult.slice(-300);
        }

        const responsePayload = { statusCode: 200, message: `Indicator updated by ${type}`, data: finalResult };
        logSmaRibbonIndicatorResponse(responsePayload, {
            event: "REST /equity/updateIndicator",
            type,
            symbol: mappedSymbol,
            interval: finalInterval,
        });
        return res.json(responsePayload);

    } catch (error) {
        console.error("Indicator calculation error:", error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

const getTimeFrames = async (req, res) => {
    try {
        const grouped = await loadTimeframes();
        return await res.json({ statusCode: 200, message: 'Timeframes fetched successfully', data: grouped });
    } catch (error) {
        console.error("[getTimeFrames] Error:", error.message);
        if (timeframeCache.data) {
            return res.json({
                statusCode: 200,
                message: 'Timeframes fetched successfully from cache',
                data: timeframeCache.data,
                stale: true
            });
        }
        const statusCode = isDbAcquireTimeout(error) ? 503 : 500;
        return res.status(statusCode).json({
            statusCode,
            success: false,
            message: isDbAcquireTimeout(error)
                ? 'Database is busy. Please retry in a moment.'
                : 'Unable to fetch timeframes',
            error: error.message
        });
    }
}

const getIndicators = async (req, res) => {
    try {

        let findIndicators = await loadIndicators();
        // let customIndicator = await CustomIndicator.findAll({
        //     order: [['createdAt', 'ASC']]
        // });
        // return res.send(customIndicator);

        // const divider = { type: "-----------------------------Custom Indicator-----------------------------" };

        // Combine data: standard indicators → divider → custom indicators
        // const response = [
        //     ...findIndicators,
        //    customIndicator 
        // ];


        const { q } = req.query;
        if (q) {
            const result = await findIndicators.filter((vall) => vall?.label == q);
            return await res.json({ statusCode: 200, message: 'Indicators fetched successfully', query: q, data: result });
        }
        else {
            return await res.json({ statusCode: 200, message: 'Indicators fetched successfully', query: q, data: findIndicators });
        }
    } catch (error) {
        console.error("[getIndicators] Error:", error.message);
        if (indicatorCache.data) {
            const { q } = req.query;
            const data = q
                ? indicatorCache.data.filter((vall) => vall?.label == q)
                : indicatorCache.data;
            return res.json({
                statusCode: 200,
                message: 'Indicators fetched successfully from cache',
                query: q,
                data,
                stale: true
            });
        }
        const statusCode = isDbAcquireTimeout(error) ? 503 : 500;
        return res.status(statusCode).json({
            statusCode,
            success: false,
            message: isDbAcquireTimeout(error)
                ? 'Database is busy. Please retry in a moment.'
                : 'Unable to fetch indicators',
            error: error.message
        });
    }
}

const orderDispatch = async (req, res) => {
    try {
        if (!req.body || !req.body.tradingsymbol || !req.body.symboltoken || !req.body.transactiontype || !req.body.ordertype || !req.body.price || !req.body.quantity) {
            return await res.status(400).json({ statusCode: 400, message: 'Missing required fields in the request body' });
        } else {
            const { smartApi } = req.angel;

            const { tradingsymbol, symboltoken, transactiontype, ordertype, price, quantity, exchange, producttype, duration, variety, squareoff, stoploss } = req.body;
            let payload = {
                tradingsymbol: tradingsymbol,
                symboltoken: symboltoken,
                transactiontype: transactiontype,
                exchange: exchange,
                ordertype: ordertype,
                producttype: producttype,
                duration: duration,
                price: price,
                quantity: quantity,
                variety: variety,
                squareoff: squareoff,
                stoploss: stoploss
            };

            const dispatchResult = await dispatchOrder(smartApi, payload);
            return res.send(dispatchResult);

            // Extract the actual Angel One API response
            // const angelResponse = dispatchResult?.data;

            // ⚠️ Safety check (API fail case)
            // if (!dispatchResult || !dispatchResult.data || !dispatchResult.data.orderid) {
            //     return res.status(500).json({
            //         statusCode: 500,
            //         message: 'Order dispatch failed',
            //         data: dispatchResult
            //     });
            // }


            // return res.sen/d(dispatchResult);

            // 🔹 2. Save in DB
            const savedOrder = await Order.create({
                order_id: dispatchResult?.data?.data?.orderid,
                user_id: req.user.id,
                // client_id: dispatchResult?.data?.data?.clientid,
                strike_price: req.body.strike_price,
                expirey_date: req.body.expirey_date,
                uniqueorderid: dispatchResult?.data?.data?.uniqueorderid,
                tradingsymbol: tradingsymbol,
                symboltoken: symboltoken,
                transactiontype: transactiontype,
                ordertype: ordertype,
                price: price,
                quantity: quantity,
                exchange: exchange,
                product_type: producttype,
                duration: duration,
                status: 'OPEN',
                status_message: dispatchResult?.message || null,
                order_time: new Date(),
                raw_response: dispatchResult
            });

            // 🔹 3. Response
            return res.json({
                statusCode: 200,
                message: 'Order dispatched & saved successfully',
                data: {
                    order: savedOrder,
                    broker: dispatchResult
                }
            });

            return await res.json({ statusCode: 200, message: 'Order dispatched successfully', data: dispatchResult });
        }
    } catch (error) {
        console.error("Order Dispatch Error:", error);

        return res.status(500).json({
            statusCode: 500,
            message: 'Internal Server Error',
            error: error.message
        });
    }
}

const fetchOrders = async (req, res) => {
    try {
        const userId = req.user.id;
        const orders = await Order.findAll({
            where: { user_id: userId },
            order: [['order_time', 'DESC']],
            limit: 100
        });

        res.json({
            statusCode: 200,
            message: "Orders fetched successfully",
            data: orders
        });
    } catch (error) {
        console.error("Error fetching orders:", error);
        res.status(500).json({
            statusCode: 500,
            message: "Failed to fetch orders",
            error: error.message
        });
    }
};

const getOptionsChain = async (req, res) => {
    try {
        const { symbol, expiry } = req.query;
        if (!symbol) return res.status(400).json({ success: false, message: "Symbol is required" });

        const uSym = symbol.toUpperCase().trim();

        // 1. Get Underlying LTP
        // Try exact match first, then partial match if needed
        let stockEntry = store.stocks.find(s => s.name === uSym || s.userCode === uSym);
        const underlyingKey = stockEntry?.segment === "BSE" ? `${uSym}:BSE` : `${uSym}:NSE`;
        const underlyingData = store.latestMarketData[underlyingKey] || store.latestMarketData[uSym] || {};
        const underlyingLtp = parseFloat(underlyingData.last_traded_price || underlyingData.ltp || 0);

        // 2. Filter Master Data for this symbol's options (Exact name match)
        const allOptions = store.nfoMasterData.filter(o =>
            (o.name === uSym) && (o.instrumenttype === "OPTIDX" || o.instrumenttype === "OPTSTK")
        );

        if (allOptions.length === 0) {
            return res.status(404).json({ success: false, message: `No options found for ${uSym}` });
        }

        // 3. Get Expiries and choose one (Filter out past expiries)
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const uniqueExpiries = [...new Set(allOptions.map(o => o.expiry))]
            .filter(e => {
                const expDate = new Date(e);
                return expDate >= today;
            })
            .sort((a, b) => new Date(a) - new Date(b))
            .slice(0, 10); // Show top 10 near-term expiries instead of 4, just to be safe

        let selectedExpiry = uniqueExpiries[0];
        if (expiry) {
            const clean = (s) => String(s).toUpperCase().replace(/[- ]/g, '');
            const passedClean = clean(expiry);
            const matched = uniqueExpiries.find(e => clean(e) === passedClean);
            if (matched) {
                selectedExpiry = matched;
            } else {
                const passedDate = new Date(expiry).setHours(0, 0, 0, 0);
                if (!isNaN(passedDate)) {
                    const dateMatched = uniqueExpiries.find(e => new Date(e).setHours(0, 0, 0, 0) === passedDate);
                    if (dateMatched) selectedExpiry = dateMatched;
                    else selectedExpiry = expiry;
                } else {
                    selectedExpiry = expiry;
                }
            }
        }

        // 4. Filter for selected expiry and group by strike
        const expiryOptions = allOptions.filter(o => o.expiry === selectedExpiry);
        const strikeMap = {};

        expiryOptions.forEach(o => {
            const strike = parseFloat(o.strike) / 100;
            if (!strikeMap[strike]) strikeMap[strike] = { strike, call: null, put: null };

            if (o.symbol.endsWith("CE")) strikeMap[strike].call = o;
            else if (o.symbol.endsWith("PE")) strikeMap[strike].put = o;
        });

        const strikes = Object.values(strikeMap).sort((a, b) => a.strike - b.strike);

        // 5. Fetch Live Data for all tokens in batches of 50
        const allTokens = expiryOptions.map(o => o.token);
        const liveMarketMap = {};

        // -- DB FALLBACK FOR OFF-HOURS --
        // (DailyOptionData removed - using marketStore live data only)


        const batchSize = 50;
        for (let i = 0; i < allTokens.length; i += batchSize) {
            const batch = allTokens.slice(i, i + batchSize);
            try {
                // Check if we are inside market hours, if not and we have db data, we can skip API to save time
                // But let's just query API anyway to be safe, it will just return empty if closed
                const marketRes = await smartApi.marketData({
                    mode: "FULL",
                    exchangeTokens: { "NFO": batch }
                });

                if (marketRes?.data?.fetched) {
                    marketRes.data.fetched.forEach(item => {
                        liveMarketMap[item.symbolToken] = item; // API overwrites DB
                    });
                }
            } catch (err) {
                console.error(`[OptionChain] Batch ${i} failed:`, err.message);
            }
        }

        // 6. Format Final Response
        const finalChain = strikes.map(s => {
            const formatData = (opt) => {
                if (!opt) return null;
                const live = liveMarketMap[opt.token] || {};
                const ltp = parseFloat(live.ltp || 0);
                const close = parseFloat(live.close || 0);
                return {
                    symbol: opt.symbol,
                    token: opt.token,
                    ltp: ltp.toFixed(2),
                    change: (ltp - close).toFixed(2),
                    pChange: close > 0 ? (((ltp - close) / close) * 100).toFixed(2) : "0.00",
                    oi: live.opnInterest || "0",
                    oiChange: "0", // Angel One doesn't provide OI change directly in marketData
                    volume: live.tradeVolume || "0",
                    iv: "0", // IV not available in standard marketData
                    bidPrice: live.depth?.buy?.[0]?.price || "0",
                    askPrice: live.depth?.sell?.[0]?.price || "0",
                    bidQty: live.depth?.buy?.[0]?.quantity || "0",
                    askQty: live.depth?.sell?.[0]?.quantity || "0"
                };
            };

            return {
                strike: s.strike,
                isATM: Math.abs(s.strike - underlyingLtp) < (strikes[1].strike - strikes[0].strike) / 2, // Simple ATM logic
                call: formatData(s.call),
                put: formatData(s.put)
            };
        });

        res.json({
            success: true,
            symbol: uSym,
            underlyingLtp,
            expiry: selectedExpiry,
            allExpiries: uniqueExpiries,
            count: finalChain.length,
            chain: finalChain
        });

    } catch (error) {
        console.error("Error in getOptionsChain:", error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const syncOptionsChainHistory = async (req, res) => {
    try {
        const { symbol, interval = "FIVE_MINUTE" } = req.body;
        if (!symbol) return res.status(400).json({ success: false, message: "Symbol is required" });

        const { fetchTop200Stocks } = require('../services/stockService');
        if (!store.nfoMasterData || store.nfoMasterData.length === 0) {
            console.log("[OptionSync] NFO Master Data empty, fetching...");
            await fetchTop200Stocks();
        }

        const uSym = symbol.toUpperCase().trim();
        const allOptions = store.nfoMasterData.filter(o =>
            (o.name === uSym || o.symbol.startsWith(uSym)) && (o.instrumenttype === "OPTIDX" || o.instrumenttype === "OPTSTK")
        );

        console.log(`[OptionSync] Found ${allOptions.length} options for ${uSym} in master data.`);

        if (allOptions.length === 0) {
            return res.status(404).json({
                success: false,
                message: `No options found for ${uSym}. Make sure master data is loaded.`,
                masterDataSize: store.nfoMasterData.length
            });
        }

        // Run in background to avoid timeout
        const startSync = async () => {
            // optionSyncService removed
            console.log(`[syncOptionsChainHistory] optionSyncService removed. Skipping sync for ${uSym}.`);
        };
        startSync();

        res.json({
            status: true,
            message: `Started background sync for ${allOptions.length} contracts of ${uSym}. This may take a few minutes.`
        });
    } catch (error) {
        console.error("Error in syncOptionsChainHistory:", error);
        res.status(500).json({ status: false, message: error.message });
    }
};

const getHistoricalOptionChain = async (req, res) => {
    try {
        let { symbol, timestamp, fromDate, toDate, fromdate, todate, interval = "FIVE_MINUTE" } = req.query;
        if (!symbol) {
            return res.status(400).json({ success: false, message: "Symbol is required" });
        }

        const { formatDate } = require('../services/dbService');

        let finalFromDate = fromDate || fromdate;
        let finalToDate = toDate || todate;

        if (!timestamp && (!finalFromDate || !finalToDate)) {
            return res.status(400).json({ success: false, message: "Either 'timestamp' OR 'fromDate' and 'toDate' are required" });
        }

        // Auto-append market times if only Date (YYYY-MM-DD) is provided
        if (finalFromDate && finalFromDate.length === 10) {
            finalFromDate = formatDate(new Date(finalFromDate), "09:15", interval);
        }
        if (finalToDate && finalToDate.length === 10) {
            finalToDate = formatDate(new Date(finalToDate), "15:30", interval);
        }

        const uSym = symbol.toUpperCase().trim();
        const { OptionChain } = require('../models');

        // 1. Fetch all matching contracts from master data
        const allOptions = store.nfoMasterData.filter(o =>
            (o.name === uSym || o.symbol.startsWith(uSym)) && (o.instrumenttype === "OPTIDX" || o.instrumenttype === "OPTSTK")
        );

        // 2. Query DB for candles
        const whereClause = {
            underlying: uSym,
            interval: interval
        };

        if (timestamp) {
            whereClause.timestamp = new Date(timestamp);
        } else {
            whereClause.timestamp = {
                [Op.between]: [new Date(finalFromDate), new Date(finalToDate)]
            };
        }

        const candles = await OptionChain.findAll({
            where: whereClause,
            order: [['timestamp', 'ASC']]
        });

        if (candles.length === 0) {
            return res.status(404).json({
                status: false,
                message: `No historical data found in database for ${uSym}. Make sure to sync data first.`
            });
        }

        // 3. Group by timestamp
        const groupedByTime = {};

        candles.forEach(c => {
            const timeKey = c.timestamp.toISOString();
            if (!groupedByTime[timeKey]) {
                groupedByTime[timeKey] = {}; // strikeMap for this timestamp
            }

            const opt = allOptions.find(o => o.token === c.token);
            if (!opt) return;

            const strike = parseFloat(opt.strike) / 100;
            if (!groupedByTime[timeKey][strike]) {
                groupedByTime[timeKey][strike] = { strike, call: null, put: null };
            }

            const formatted = {
                symbol: opt.symbol,
                token: opt.token,
                open: c.open,
                high: c.high,
                low: c.low,
                close: c.close,
                volume: c.volume
            };

            if (opt.symbol.endsWith("CE")) groupedByTime[timeKey][strike].call = formatted;
            else if (opt.symbol.endsWith("PE")) groupedByTime[timeKey][strike].put = formatted;
        });

        // 4. Format output
        const allTimestamps = Object.keys(groupedByTime).sort();
        const totalTimestamps = allTimestamps.length;
        const dataRangeFrom = totalTimestamps > 0 ? allTimestamps[0] : null;
        const dataRangeTo = totalTimestamps > 0 ? allTimestamps[totalTimestamps - 1] : null;

        // If only a single timestamp was requested, return a simplified structure
        if (timestamp && totalTimestamps === 1) {
            const timeKey = allTimestamps[0];
            const sortedChain = Object.values(groupedByTime[timeKey]).sort((a, b) => a.strike - b.strike);
            return res.json({
                status: true,
                symbol: uSym,
                timestamp: timeKey,
                count: sortedChain.length,
                chain: sortedChain
            });
        }

        res.json({
            status: true,
            metadata: {
                symbol: uSym,
                interval: interval,
                totalTimestamps: totalTimestamps,
                dataRangeFrom: dataRangeFrom,
                dataRangeTo: dataRangeTo,
                requestedRange: { from: fromDate, to: toDate }
            },
            data: groupedByTime
        });
    } catch (error) {
        console.error("Error in getHistoricalOptionChain:", error);
        res.status(500).json({ status: false, message: error.message });
    }
};

const getStockOverview = async (req, res) => {
    try {
        const { symbol, exchange = "NSE" } = req.query;
        if (!symbol) return res.status(400).json({ success: false, message: "Symbol is required" });

        const uSym = symbol.toUpperCase().trim();
        const exch = exchange.toUpperCase().trim();

        // Find token
        let token = null;
        if (exch === "NSE" || exch === "BSE") {
            token = store.symbolToTokenMaster[uSym] || store.symbolToTokenMaster[`${uSym}_${exch}`];
            if (!token) {
                const stock = store.stocks.find(s => s.name === uSym && s.segment === exch);
                if (stock) token = stock.token;
            }
        } else {
            const nfoStock = store.nfoMasterData.find(f => f.symbol === uSym && f.exch_seg === exch);
            if (nfoStock) token = nfoStock.token;
        }

        if (!token) {
            return res.status(404).json({ success: false, message: `Symbol ${uSym} not found on ${exch}` });
        }

        const smartApi = require('../services/smartApi');
        if (!smartApi.access_token) {
            return res.status(503).json({ success: false, message: "API still authenticating..." });
        }

        // Fetch FULL market data
        const payload = {
            mode: "FULL",
            exchangeTokens: {
                [exch]: [token]
            }
        };

        const response = await smartApi.marketData(payload);

        if (response && response.status && response.data && response.data.fetched && response.data.fetched.length > 0) {
            const raw = response.data.fetched[0];

            // Format to match user requested profile
            const profile = {
                symbol: uSym,
                exchange: exch,
                activity: {
                    open: raw.open,
                    high: raw.high,
                    low: raw.low,
                    close: raw.close,
                    ltp: raw.ltp
                },
                priceDetails: {
                    averagePrice: raw.avgPrice || 0, // Average Trade Price
                    volume: raw.tradeVolume || 0,        // Volume
                    openInterest: raw.opnInterest || 0,
                    bid: raw.depth && raw.depth.buy && raw.depth.buy.length > 0 ? raw.depth.buy[0].price : 0,
                    ask: raw.depth && raw.depth.sell && raw.depth.sell.length > 0 ? raw.depth.sell[0].price : 0
                },
                circuitLimits: {
                    lower: raw.lowerCircuit || 0,
                    upper: raw.upperCircuit || 0
                },
                fiftyTwoWeek: {
                    low: raw["52WeekLow"] || 0,
                    high: raw["52WeekHigh"] || 0
                },
                raw_data: raw // keeping raw data just in case
            };

            return res.json({ success: true, data: profile });
        } else {
            return res.status(400).json({ success: false, message: "Could not fetch market data from API" });
        }
    } catch (err) {
        console.error("Error in getStockOverview:", err);
        return res.status(500).json({ success: false, error: err.message });
    }
};

const getRSIScanner = async (req, res) => {
    try {
        const { calculateRSIIndicator } = require('../Indicators/rsi-indicator');
        const { Candle } = require('../models');

        // 1. Get Dynamic Parameters
        const { rsi_threshold = 60 } = req.body;
        const { interval = '5m', fromDate, toDate } = req.query;

        // 2. Map Interval
        const intervalMap = {
            "1m": "ONE_MINUTE", "3m": "THREE_MINUTE", "5m": "FIVE_MINUTE",
            "15m": "FIFTEEN_MINUTE", "30m": "THIRTY_MINUTE", "1h": "ONE_HOUR", "1d": "ONE_DAY"
        };
        const dbInterval = intervalMap[interval.toLowerCase()] || "FIVE_MINUTE";
        const threshold = parseFloat(rsi_threshold);

        const results = [];
        console.log(`[Scanner] Running Custom RSI > ${threshold} scan on ${dbInterval}...`);

        // Helper to enrich with live or historical data
        const enrichWithMarketData = (symbol, segment, extra, historicalLtp = null) => {
            const key = `${symbol}:${segment}`;
            const liveData = store.latestMarketData[key] || {};

            // If historical scan, use the historical close price
            const ltp = historicalLtp !== null ? parseFloat(historicalLtp) : parseFloat(liveData.last_traded_price || 0);
            const close = parseFloat(liveData.close_price || 0); // Previous day close (might be inaccurate for deep history, but standard for scanner)

            const rawChange = historicalLtp !== null ? 0 : (ltp - close); // For historical, change relative to itself is 0 unless we fetch prev candle
            const changeStr = historicalLtp === null ? (close > 0 ? (rawChange > 0 ? "+" : "") + rawChange.toFixed(2) : "0.00") : "0.00";
            const pChange = historicalLtp === null ? (close > 0 ? ((rawChange / close) * 100).toFixed(2) : "0.00") : "0.00";

            return {
                symbol,
                segment,
                ...extra,
                ltp: ltp.toFixed(2),
                change: changeStr,
                percent_change: pChange,
                sentiment: historicalLtp ? "historical" : (liveData.sentiment || "neutral")
            };
        };

        // 3. Scan Equities
        for (const stock of store.stocks) {
            try {
                const whereClause = { symbol: stock.name, interval: dbInterval };
                if (fromDate && toDate) {
                    const toDateObj = new Date(toDate);
                    toDateObj.setHours(23, 59, 59, 999); // Include end of day
                    whereClause.timestamp = { [Op.between]: [new Date(fromDate), toDateObj] };
                } else if (toDate) {
                    const toDateObj = new Date(toDate);
                    toDateObj.setHours(23, 59, 59, 999);
                    whereClause.timestamp = { [Op.lte]: toDateObj };
                }

                const candles = await Candle.findAll({
                    where: whereClause,
                    order: [['timestamp', 'DESC']],
                    limit: 100
                });

                if (candles.length >= 14) {
                    const chronCandles = candles.reverse();
                    const rsiData = await calculateRSIIndicator(chronCandles, { length: 14 });
                    const currentRSI = rsiData[rsiData.length - 1].rsi;
                    const histLtp = (fromDate || toDate) ? chronCandles[chronCandles.length - 1].close : null;

                    if (currentRSI > threshold) {
                        results.push(enrichWithMarketData(stock.name, stock.segment, {
                            rsi: currentRSI.toFixed(2),
                            type: 'EQUITY'
                        }, histLtp));
                    }
                }
            } catch (e) {
                // ignore
                console.error(e)
            }
        }

        // 4. Scan Futures (Disabled per user request)
        // const stockNames = store.stocks.map(s => s.name);
        // for (const name of stockNames) { ... }

        res.json({
            success: true,
            parameters: { interval: interval, threshold: threshold, fromDate, toDate },
            count: results.length,
            data: results
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
};

const getLiveGold = async (req, res) => {
    try {
        const smartApi = require('../services/smartApi');
        const store = require('../services/marketStore');

        // Search for Gold Futures contracts in MCX
        const goldContracts = (store.mcxMasterData || []).filter(s =>
            (s.name === 'GOLD' || s.name === 'GOLDM' || s.name === 'GOLDPETAL' || s.name === 'GOLDGUINEA') &&
            s.instrumenttype === 'FUTCOM'
        );

        if (goldContracts.length === 0) {
            return res.status(404).json({ success: false, message: "No Gold futures found in MCX master data." });
        }


        // Group by name (e.g., GOLD, GOLDM) and pick the nearest active expiry for each
        const nearestContracts = {};
        const todayForExpiry = new Date();
        todayForExpiry.setHours(0, 0, 0, 0);

        for (const contract of goldContracts) {
            const expDate = new Date(contract.expiry);
            if (expDate < todayForExpiry) continue; // Skip expired

            if (!nearestContracts[contract.name]) {
                nearestContracts[contract.name] = contract;
            } else {
                const currentExpiry = new Date(nearestContracts[contract.name].expiry);
                if (expDate < currentExpiry) {
                    nearestContracts[contract.name] = contract;
                }
            }
        }

        const { fromDate, toDate, interval = "1d" } = req.query;

        // Map common interval strings to Angel One format
        const intervalMap = {
            "1m": "ONE_MINUTE", "3m": "THREE_MINUTE", "5m": "FIVE_MINUTE",
            "15m": "FIFTEEN_MINUTE", "30m": "THIRTY_MINUTE", "1h": "ONE_HOUR", "1d": "ONE_DAY"
        };
        const apiInterval = intervalMap[interval.toLowerCase()] || "ONE_DAY";

        // Default dates if not provided
        const tDate = toDate ? new Date(toDate) : new Date();
        const fDate = fromDate ? new Date(fromDate) : new Date();
        if (!fromDate) {
            fDate.setDate(tDate.getDate() - 30);
        }

        // Use 23:59 for the end date to ensure we get the latest data for that day
        const tDateStr = tDate.toISOString().split('T')[0] + " 23:59";
        const fDateStr = fDate.toISOString().split('T')[0] + " 00:00";


        const { getCandlesWithCache } = require('../services/dbService');

        const results = [];
        for (const contract of Object.values(nearestContracts)) {
            try {
                const candles = await getCandlesWithCache(
                    contract.symbol,
                    contract.token,
                    "MCX",
                    apiInterval,
                    fDateStr,
                    tDateStr
                );

                if (candles && candles.length > 0) {
                    // Add IST Time for clarity
                    const enrichedCandles = candles.map(c => {
                        const istDate = new Date(c.timestamp);
                        istDate.setMinutes(istDate.getMinutes() + 330); // UTC to IST
                        return {
                            ...c,
                            timeIST: istDate.toISOString().replace('T', ' ').split('.')[0]
                        };
                    });

                    results.push({
                        name: contract.name,
                        symbol: contract.symbol,
                        token: contract.token,
                        expiry: contract.expiry,
                        exchange: "MCX",
                        data: enrichedCandles
                    });
                }
            } catch (err) {
                console.error(`Failed to fetch historical data for ${contract.symbol}`, err);
            }
        }

        return res.json({
            success: true,
            parameters: { interval: apiInterval, fromDate: fDateStr, toDate: tDateStr },
            count: results.length,
            data: results
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
};

const debugStore = (req, res) => {
    return res.json({
        nfoMasterCount: store.nfoMasterData.length,
        stocksCount: store.stocks.length,
        latestPriceKeys: Object.keys(store.latestMarketData).slice(0, 10),
        sampleMaster: store.nfoMasterData.slice(0, 2).map(o => ({ name: o.name, symbol: o.symbol, instrument: o.instrumenttype }))
    });
};

const triggerOptionSnapshot = async (req, res) => {
    try {
        const { symbols } = req.query;
        let symList;

        if (symbols) {
            symList = symbols.split(',');
        } else {
            // Default to ALL Indices + ALL Loaded Stocks
            const stockNames = store.stocks.map(s => s.name);
            const indices = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"];
            symList = [...new Set([...indices, ...stockNames])];
        }

        // Fire and forget so request doesn't timeout
        // optionChainService.saveDailySnapshot removed
        console.log(`[triggerOptionSnapshot] optionChainService removed. Snapshot skipped.`);

        return res.json({
            success: true,
            message: `Option chain snapshot triggered for ${symList.length} symbols.`,
            symbols: symList.slice(0, 10).concat("...")
        });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};

const getTrendingOptions = async (req, res) => {
    try {
        let { symbol = "NIFTY", type = "CALL" } = req.query;
        symbol = symbol.toUpperCase();
        type = type.toUpperCase();

        const suffix = type === "CALL" ? "CE" : "PE";

        // 1. Get Underlying LTP
        const underlyingToken = store.symbolToTokenMaster[symbol];
        const underlyingKey = `${symbol}:${store.tokenToExchange[underlyingToken] || "NSE"}`;
        const underlyingLtp = parseFloat(store.latestMarketData[underlyingKey]?.last_traded_price || 0);

        if (underlyingLtp === 0) {
            return res.status(404).json({ success: false, error: `Live price for ${symbol} not found.` });
        }

        // 2. Filter Master Data for this symbol and type
        const contracts = store.nfoMasterData.filter(o => o.name === symbol && o.symbol.endsWith(suffix));

        if (contracts.length === 0) {
            return res.status(404).json({ success: false, error: `No ${type} options found for ${symbol}.` });
        }

        // 3. Find unique expiries and pick the nearest one
        const expiries = [...new Set(contracts.map(c => c.expiry))].sort((a, b) => new Date(a) - new Date(b));
        const nearestExpiry = expiries[0];

        // 4. Filter for nearest expiry and find strikes near ATM
        const nearExpiryContracts = contracts.filter(c => c.expiry === nearestExpiry);

        // Sort by strike to find ATM
        nearExpiryContracts.sort((a, b) => parseFloat(a.strike) - parseFloat(b.strike));

        // Find ATM index
        let atmIndex = nearExpiryContracts.findIndex(c => parseFloat(c.strike) >= underlyingLtp);
        if (atmIndex === -1) atmIndex = nearExpiryContracts.length - 1;

        // Take 3-5 strikes near ATM
        const start = Math.max(0, atmIndex - 2);
        const selectedContracts = nearExpiryContracts.slice(start, start + 5);

        // 5. Fetch Live Data for these tokens
        const tokens = selectedContracts.map(c => c.token);
        // getLivePricesForTokens: use store directly since optionChainService is removed
        const livePrices = {};
        tokens.forEach(t => { livePrices[t] = store.latestMarketData[`${t}:NFO`] || store.latestMarketData[`${t}:NSE`] || {}; });

        // 6. Format Response
        const data = selectedContracts.map(c => {
            const live = livePrices[c.token] || {};
            const ltp = parseFloat(live.last_traded_price || 0);
            const close = parseFloat(live.close_price || 0);
            const rawChange = ltp - close;
            const changeStr = close > 0 ? (rawChange > 0 ? "+" : "") + rawChange.toFixed(2) : "0.00";
            const pChange = close > 0 ? ((rawChange / close) * 100).toFixed(2) : "0.00";

            // Format date for display: 12MAY2026 -> 12 May 2026
            const day = c.expiry.substring(0, 2);
            const mon = c.expiry.substring(2, 5).toLowerCase();
            const year = c.expiry.substring(5);
            const months = { jan: 'Jan', feb: 'Feb', mar: 'Mar', apr: 'Apr', may: 'May', jun: 'Jun', jul: 'Jul', aug: 'Aug', sep: 'Sep', oct: 'Oct', nov: 'Nov', dec: 'Dec' };
            const formattedDate = `${day} ${months[mon]} ${year}`;

            return {
                displayName: `${c.name} ${formattedDate} ${parseFloat(c.strike)} ${suffix}`,
                symbol: c.symbol,
                token: c.token,
                exchange: "NSE FO",
                ltp: ltp.toFixed(2),
                change: changeStr,
                pChange: pChange,
                strike: c.strike,
                optionType: suffix
            };
        });

        res.json({
            success: true,
            symbol,
            type,
            expiry: nearestExpiry,
            data
        });

    } catch (error) {
        console.error("getTrendingOptions Error:", error.message);
        res.status(500).json({ success: false, error: error.message });
    }
};


const getFormattedOptionChain = async (req, res) => {
    try {
        const { symbol, expiry } = req.query;
        if (!symbol) {
            return res.status(400).json({ success: false, error: "Symbol is required." });
        }
        const data = await (async () => {
            // optionChainService removed
            return { success: false, message: 'Option chain service has been removed from this project.' };
        })();
        return res.json(data);
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};

const generateMasterWatchlistData = async (options = {}) => {
    try {
        const {
            forceRefresh = false,
            skipTrendingSubscription = false,
        } = options || {};

        if (!forceRefresh && masterWatchlistCache.data && Date.now() < masterWatchlistCache.expiresAt) {
            return masterWatchlistCache.data;
        }

        if (!forceRefresh && masterWatchlistInFlight) {
            return masterWatchlistInFlight;
        }

        masterWatchlistInFlight = (async () => {
            if (!store.stocks || store.stocks.length === 0) {
                console.log("[MasterWatchlist] store.stocks is empty. Forcing master data load...");
                const { fetchTop200Stocks } = require('../services/stockService');
                await fetchTop200Stocks();
            }

            if (!skipTrendingSubscription && Object.keys(store.latestMarketData).length < 50) {
                console.log("[MasterWatchlist] latestMarketData is empty or incomplete. Force syncing...");
                try {
                    const { syncLivePrices } = require('../services/stockService');
                    await syncLivePrices();
                } catch (err) {
                    console.warn("[MasterWatchlist] Force sync failed, proceeding with available data:", err.message);
                }
            }

            const formatItem = (item, isIndex = false) => {
                const exchange = isIndex ? "NSE" : (item.segment || "NSE");
                const key = `${item.name}:${exchange}`;

                // Try key-based lookup first
                let liveData = store.latestMarketData[key];

                // Fallback: search by token if key lookup fails
                if (!liveData && item.token) {
                    liveData = Object.values(store.latestMarketData).find(d => String(d.token) === String(item.token));
                }

                if (!liveData) liveData = {};

                const ltpVal = liveData.last_traded_price || liveData.ltp || "0.00";
                const closeVal = liveData.close_price || liveData.close || "0.00";
                const ltp = parseFloat(ltpVal);
                const close = parseFloat(closeVal);

                let changeStr = liveData.change || "0.00";
                let pChange = liveData.percent_change || liveData.pChange || "0.00";

                // Recalculate if we have LTP and Close but no change (happens on some API responses)
                if (ltp !== 0 && close !== 0 && (changeStr === "0.00" || changeStr === "0")) {
                    const diff = ltp - close;
                    changeStr = (diff >= 0 ? "+" : "") + diff.toFixed(2);
                    pChange = ((diff / close) * 100).toFixed(2);
                }

                return {
                    name: item.name,
                    token: item.token,
                    ltp: ltpVal,
                    change: changeStr,
                    pChange: pChange,
                    segment: item.segment || "NSE",
                    isOptionable: !isIndex && store.nfoMasterData.some(o => o.name === item.name)
                };
            };

            const indices = (store.indices || []).map(i => formatItem(i, true));
            const equity = (store.stocks || []).map(s => formatItem(s));
            // Futures disabled for master watchlist
            // const futures = (store.futures || []).map(f => {
            //     const liveData = store.latestMarketData[`${f.symbol}:NFO`] || {};
            //     return {
            //         name: f.symbol,
            //         token: f.token,
            //         expiry: f.expiry,
            //         ltp: liveData.last_traded_price || "0.00",
            //         change: liveData.change || "0.00",
            //         pChange: liveData.percent_change || "0.00"
            //     };
            // });
            const futures = [];

            // Helper to get trending options internally
            const getInternalTrendingContracts = (symbol) => {
                try {
                    const underlyingToken = store.symbolToTokenMaster[symbol];
                    const underlyingKey = `${symbol}:${store.tokenToExchange[underlyingToken] || "NSE"}`;
                    const underlyingLtp = parseFloat(store.latestMarketData[underlyingKey]?.last_traded_price || 0);
                    if (underlyingLtp === 0) return [];

                    const contracts = store.nfoMasterData.filter(o => o.name === symbol && (o.symbol.endsWith("CE") || o.symbol.endsWith("PE")));
                    const expiries = [...new Set(contracts.map(c => c.expiry))].sort((a, b) => new Date(a) - new Date(b));
                    const nearestExpiry = expiries[0];

                    const nearExpiryContracts = contracts.filter(c => c.expiry === nearestExpiry);
                    nearExpiryContracts.sort((a, b) => parseFloat(a.strike) - parseFloat(b.strike));

                    // Get unique strikes and find ATM
                    const uniqueStrikes = [...new Set(nearExpiryContracts.map(c => parseFloat(c.strike) / 100))].sort((a, b) => a - b);
                    const atmStrike = uniqueStrikes.reduce((prev, curr) => Math.abs(curr - underlyingLtp) < Math.abs(prev - underlyingLtp) ? curr : prev);
                    const atmIdx = uniqueStrikes.indexOf(atmStrike);

                    // Take ATM, 1 strike above, and 1 strike below (Total 3 strikes)
                    const targetStrikes = uniqueStrikes.slice(Math.max(0, atmIdx - 1), Math.min(uniqueStrikes.length, atmIdx + 2));

                    const selected = [];
                    targetStrikes.forEach(strike => {
                        const ce = nearExpiryContracts.find(c => parseFloat(c.strike) / 100 === strike && c.symbol.endsWith("CE"));
                        const pe = nearExpiryContracts.find(c => parseFloat(c.strike) / 100 === strike && c.symbol.endsWith("PE"));
                        if (ce) selected.push(ce);
                        if (pe) selected.push(pe);
                    });

                    return selected;
                } catch (e) { return []; }
            };

            const allSelectedContracts = [
                ...getInternalTrendingContracts("NIFTY"),
                ...getInternalTrendingContracts("BANKNIFTY"),
                ...getInternalTrendingContracts("FINNIFTY"),
                ...getInternalTrendingContracts("MIDCPNIFTY")
            ];

            const allTokens = allSelectedContracts.map(c => c.token);
            let allLivePrices = {};

            if (allTokens.length > 0) {
                // getLivePricesForTokens: use store directly since optionChainService is removed
                allTokens.forEach(t => { allLivePrices[t] = store.latestMarketData[`${t}:NFO`] || store.latestMarketData[`${t}:NSE`] || {}; });

                // Auto-subscribe to these options for WebSocket updates if market is open
                if (store.wsClient && !skipTrendingSubscription) {
                    safeFetchData(store.wsClient, {
                        correlationID: `trending_opts_sub_all`,
                        action: 1, mode: 2, exchangeType: 2, // 2 is NFO
                        tokens: allTokens
                    }, "trending options subscription");
                }
            }

            const trendingOptions = allSelectedContracts.map(c => {
                // Priority: REST API -> Live Market Data -> Fallback
                const live = allLivePrices[c.token] || store.latestMarketData[`${c.symbol}:NFO`] || {};
                const ltp = live.ltp || live.last_traded_price || "0.00";
                const change = live.netChange || live.net_change || live.change || "0.00";
                const pChange = live.percentChange || live.pChange || "0.00";

                return {
                    name: `${c.name} ${c.expiry} ${parseFloat(c.strike) / 100} ${c.symbol.endsWith("CE") ? "CE" : "PE"}`,
                    token: c.token,
                    ltp: ltp,
                    change: (parseFloat(change) > 0 ? "+" : "") + parseFloat(change).toFixed(2),
                    pChange: parseFloat(pChange).toFixed(2)
                };
            });

            const payload = {
                indices,
                equity,
                futures,
                trendingOptions
            };
            masterWatchlistCache = {
                data: payload,
                expiresAt: Date.now() + MASTER_WATCHLIST_CACHE_TTL_MS
            };
            return payload;
        })();

        return await masterWatchlistInFlight;
    } catch (error) {
        throw error;
    } finally {
        masterWatchlistInFlight = null;
    }
};

const getMasterWatchlist = async (req, res) => {
    try {
        const data = await generateMasterWatchlistData();
        res.json({
            success: true,
            timestamp: new Date().toISOString(),
            data
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

const addSMA = (candles) => {
    const closes = candles.map(c => parseFloat(c.close));

    const sma20 = SMA.calculate({ period: 20, values: closes });
    const sma50 = SMA.calculate({ period: 50, values: closes });
    const sma100 = SMA.calculate({ period: 100, values: closes });
    const sma200 = SMA.calculate({ period: 200, values: closes });

    return candles.map((candle, index) => ({
        ...candle,
        SMA_20: index >= 19 ? sma20[index - 19] : null,
        SMA_50: index >= 49 ? sma50[index - 49] : null,
        SMA_100: index >= 99 ? sma100[index - 99] : null,
        SMA_200: index >= 199 ? sma200[index - 199] : null
    }));
}

function checkSmaConditions(df, lookback = 3) {
    if (!df || df.length < lookback + 1) {
        return { trend: null, setup: null };
    }

    // Filter rows with all SMAs (Equivalent to dropna in Python)
    const valid_df = df.filter(x => x.SMA_20 && x.SMA_50 && x.SMA_100 && x.SMA_200);
    if (valid_df.length === 0) return { trend: null, setup: null };

    const row = valid_df[valid_df.length - 1];
    const o = parseFloat(row.open);
    const c = parseFloat(row.close);

    const smas = [
        row.SMA_20,
        row.SMA_50,
        row.SMA_100,
        row.SMA_200
    ];

    const max_sma = Math.max(...smas);
    const min_sma = Math.min(...smas);

    // Current candle structure
    const above_all = c > max_sma;
    const below_all = c < min_sma;

    const cross_last_up = (o <= max_sma && max_sma <= c);
    const cross_last_down = (c <= min_sma && min_sma <= o);

    if (!(above_all || cross_last_up || below_all || cross_last_down)) {
        return { trend: null, setup: null };
    }

    // Previous candles (Slicing same as Python df.iloc[-(lookback+1):-1])
    const last3 = valid_df.slice(-(lookback + 1), -1);

    let below_all_cnt = 0;
    let above_all_cnt = 0;
    let cross_any = false;

    for (const prev of last3) {
        const pc = parseFloat(prev.close);
        const prev_smas = [
            prev.SMA_20,
            prev.SMA_50,
            prev.SMA_100,
            prev.SMA_200
        ];

        const pmax = Math.max(...prev_smas);
        const pmin = Math.min(...prev_smas);

        if (pc < pmin) {
            below_all_cnt += 1;
        } else if (pc > pmax) {
            above_all_cnt += 1;
        } else {
            cross_any = true;
        }
    }

    // Final decision
    if (above_all || cross_last_up) {
        if (cross_any) {
            return { trend: "UP", setup: "CROSS_CONTINUATION" };
        }
        if (below_all_cnt === lookback) {
            return { trend: "UP", setup: "REVERSAL" };
        }
    }

    if (below_all || cross_last_down) {
        if (cross_any) {
            return { trend: "DOWN", setup: "CROSS_CONTINUATION" };
        }
        if (above_all_cnt === lookback) {
            return { trend: "DOWN", setup: "REVERSAL" };
        }
    }

    return { trend: null, setup: null };
}

module.exports = {
    getStocks,
    getLiveEquity,
    syncLiveEquityToDB,
    syncDynamicCandleData,
    getLiveOptions,
    getLiveFutures,
    getIndices,
    syncOptionsChainHistory,
    getHistoricalOptionChain,
    generateMasterWatchlistData,
    getStockOverview,
    getFuturesSymbols,
    getRSIScanner,
    getLiveGold,
    triggerOptionSnapshot,
    debugStore,
    getFormattedOptionChain,
    getTrendingOptions,
    getMasterWatchlist,
    indicatorDetails,
    updateIndicator,
    getTimeFrames,
    getIndicators,
    orderDispatch,
    fetchOrders,
    getOptionsChain
};
