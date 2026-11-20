const axios = require("axios");
const store = require("./marketStore");
const { Stock, LivePrice, Candle, Future } = require('../models');
const smartApi = require('./smartApi');
const { formatDate } = require('./dbService');
const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const predictionSymbols = require('./prediction_engine/symbols');
const { USER_SYMBOLS: userSymbols, MANUAL_MAP: manualMap, INDICES } = require('../constants/stockSymbols');

const CACHE_FILE = path.join(__dirname, '../data/scrip_master_cache.json');
const CSV_URL = "https://images.dhan.co/api-data/api-scrip-master.csv";

const NSE_CSV_URL = "https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv";
const NSE_CACHE_FILE = path.join(__dirname, '../data/nse_equity_cache.json');

const LIVE_SYNC_CHUNK_SIZE = Number(process.env.LIVE_SYNC_CHUNK_SIZE || 40);
const LIVE_SYNC_CHUNK_DELAY_MS = Number(process.env.LIVE_SYNC_CHUNK_DELAY_MS || 2500);
const LIVE_SYNC_MIN_INTERVAL_MS = Number(process.env.LIVE_SYNC_MIN_INTERVAL_MS || 120000);
const LIVE_SYNC_RATE_LIMIT_COOLDOWN_MS = Number(process.env.LIVE_SYNC_RATE_LIMIT_COOLDOWN_MS || 180000);

let liveSyncInFlight = null;
let liveSyncLastCompletedAt = 0;
let liveSyncCooldownUntil = 0;
let liveSyncLastSkipLogAt = 0;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function shouldLogLiveSyncSkip() {
    const now = Date.now();
    if (now - liveSyncLastSkipLogAt < 30000) return false;
    liveSyncLastSkipLogAt = now;
    return true;
}

function isRateLimitResponse(response) {
    const text = typeof response === "string"
        ? response
        : JSON.stringify(response || "");
    return text.toLowerCase().includes("exceeding access rate") ||
        text.toLowerCase().includes("access denied") ||
        text.toLowerCase().includes("rate_limit_cooldown") ||
        text.toLowerCase().includes("cooldown active") ||
        text.toLowerCase().includes("rate limit backoff") ||
        text.toLowerCase().includes("backoff active");
}

function isInvalidTokenResponse(response) {
    const text = typeof response === "string"
        ? response
        : JSON.stringify(response || "");
    return String(response?.status) === "403" ||
        response?.errorcode === "AB1004" ||
        text.includes("Invalid Token") ||
        text.includes("Token missing");
}

async function fetchQuoteChunk(exchangeTokens) {
    return smartApi.marketData({ mode: "FULL", exchangeTokens });
}

function applyQuoteResponse(response) {
    const fetched = response?.data?.fetched;
    if (!Array.isArray(fetched)) return 0;

    fetched.forEach(item => {
        const token = String(item.symbolToken || item.token);
        const name = store.tokenToName[token] || item.tradingSymbol || item.symbol;
        const segment = item.exchange || "NSE";
        const key = `${name}:${segment}`;

        const ltp = parseFloat(item.ltp || 0);
        const close = parseFloat(item.close || 0);
        const rawChange = ltp - close;
        const pChange = close > 0 ? ((rawChange / close) * 100).toFixed(2) : "0.00";

        store.latestMarketData[key] = {
            symbol: name,
            token,
            exchange: segment,
            last_traded_price: ltp.toFixed(2),
            close_price: close.toFixed(2),
            change: (rawChange > 0 ? "+" : "") + rawChange.toFixed(2),
            percent_change: pChange,
            last_update_time: new Date().toISOString(),
            status: "live",
            lastTradeQty: item.lastTradeQty || 0,
            last_traded_quantity: item.lastTradeQty || 0,
            volume: item.tradeVolume || item.totalTradedQuantity || 0,
        };
    });

    return fetched.length;
}

function downloadAndParseCSV(url) {
    return new Promise(async (resolve, reject) => {
        try {
            console.log(`[MasterScrip] Downloading CSV from ${url}...`);
            const response = await axios({
                method: 'get',
                url: url,
                responseType: 'stream'
            });

            const scrips = [];
            response.data
                .pipe(csv())
                .on('data', (row) => {
                    scrips.push({
                        token: row.SEM_SMST_SECURITY_ID,
                        exch_seg: row.SEM_EXM_EXCH_ID,
                        symbol: row.SEM_TRADING_SYMBOL,
                        segment: row.SEM_SEGMENT,
                        instrumenttype: row.SEM_INSTRUMENT_NAME,
                        expiry: row.SEM_EXPIRY_DATE ? row.SEM_EXPIRY_DATE.trim() : null,
                        name: row.SEM_CUSTOM_SYMBOL || row.SEM_TRADING_SYMBOL
                    });
                })
                .on('end', () => {
                    console.log(`[MasterScrip] Successfully parsed ${scrips.length} scrips from Dhan CSV.`);
                    resolve(scrips);
                })
                .on('error', (err) => {
                    reject(err);
                });
        } catch (error) {
            reject(error);
        }
    });
}

/**
 * Downloads and parses NSE EQUITY_L.csv into a Map (SYMBOL -> NAME OF COMPANY)
 */
function downloadAndParseNseCSV() {
    return new Promise(async (resolve) => {
        try {
            console.log(`[NSE Master] Downloading EQUITY_L.csv from ${NSE_CSV_URL}...`);
            const response = await axios({
                method: 'get',
                url: NSE_CSV_URL,
                responseType: 'stream',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.5'
                },
                timeout: 10000
            });

            const companyMap = new Map();
            response.data
                .pipe(csv())
                .on('data', (row) => {
                    const symbol = (row['SYMBOL'] || row['Symbol'] || '').trim().toUpperCase();
                    const companyName = (row['NAME OF COMPANY'] || row['Name of Company'] || '').trim();
                    if (symbol && companyName) {
                        companyMap.set(symbol, companyName);
                    }
                })
                .on('end', () => {
                    console.log(`[NSE Master] Successfully parsed ${companyMap.size} company full names from NSE.`);
                    resolve(companyMap);
                })
                .on('error', (err) => {
                    console.error("[NSE Master] CSV parse error:", err.message);
                    resolve(new Map());
                });
        } catch (error) {
            console.error("[NSE Master] CSV download error:", error.message);
            resolve(new Map());
        }
    });
}

/**
 * Loads NSE company map from local cache or downloads fresh
 */
async function loadNseCompanyMap() {
    try {
        if (fs.existsSync(NSE_CACHE_FILE)) {
            const cached = JSON.parse(fs.readFileSync(NSE_CACHE_FILE, 'utf8'));
            downloadAndParseNseCSV().then(map => {
                if (map.size > 0) {
                    fs.writeFileSync(NSE_CACHE_FILE, JSON.stringify(Object.fromEntries(map)));
                }
            }).catch(() => { });
            return new Map(Object.entries(cached));
        }
    } catch (e) {
        console.warn("[NSE Master] Cache load failed, downloading fresh...");
    }

    const map = await downloadAndParseNseCSV();
    if (map.size > 0) {
        try {
            const dir = path.dirname(NSE_CACHE_FILE);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(NSE_CACHE_FILE, JSON.stringify(Object.fromEntries(map)));
        } catch (e) { }
    }
    return map;
}

async function fetchTop200Stocks() {
    try {
        let allScrips = [];
        const [dhanScrips, nseCompanyMap] = await Promise.all([
            (async () => {
                if (fs.existsSync(CACHE_FILE)) {
                    console.log("[MasterScrip] Loading Dhan scrips from local cache...");
                    const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
                    downloadAndParseCSV(CSV_URL).then(scrips => {
                        fs.writeFileSync(CACHE_FILE, JSON.stringify(scrips));
                        console.log("[MasterScrip] Background Dhan cache updated successfully.");
                    }).catch(e => console.error("[MasterScrip] Background update failed:", e.message));
                    return data;
                } else {
                    console.log("Fetching Master Scrip list from Dhan CSV (first time)...");
                    const scrips = await downloadAndParseCSV(CSV_URL);
                    const dir = path.dirname(CACHE_FILE);
                    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                    fs.writeFileSync(CACHE_FILE, JSON.stringify(scrips));
                    return scrips;
                }
            })(),
            loadNseCompanyMap()
        ]);

        allScrips = dhanScrips;

        const nseEquity = allScrips.filter(s => s.exch_seg === "NSE" && s.segment === "E" && s.instrumenttype === "EQUITY" && !s.name.includes("NCD"));
        const bseEquity = allScrips.filter(s => s.exch_seg === "BSE" && s.segment === "E" && s.instrumenttype === "EQUITY" && !s.name.includes("NCD"));
        const nfoScrips = allScrips.filter(s => s.exch_seg === "NSE" && s.segment === "D");
        const mcxScrips = allScrips.filter(s => s.exch_seg === "MCX");

        store.nfoMasterData = nfoScrips;
        store.mcxMasterData = mcxScrips;

        const uniqueStocksMap = new Map();
        const indicesList = [];
        const currentFutures = [];

        INDICES.forEach(idx => {
            const foundToken = idx.token;

            store.symbolToTokenMaster[idx.name] = foundToken;
            store.symbolToTokenMaster[`${idx.name}:IDX_I`] = foundToken;
            store.tokenToName[foundToken] = idx.name;
            store.tokenToExchange[foundToken] = idx.segment || "IDX_I";

            if (idx.dhanToken) {
                const dhanTokStr = String(idx.dhanToken);
                store.symbolToTokenMaster[`${idx.name}:DHAN`] = dhanTokStr;
                store.tokenToName[`IDX_I:${dhanTokStr}`] = idx.name;
                store.tokenToExchange[`IDX_I:${dhanTokStr}`] = idx.segment || "IDX_I";
            }

            const idxFuts = nfoScrips.filter(f => f.name === idx.name && (f.instrumenttype === "FUTIDX" || f.symbol.startsWith(idx.name)));
            const expiries = [...new Set(idxFuts.map(f => f.expiry))].sort((a, b) => new Date(a) - new Date(b)).slice(0, 3);

            indicesList.push({
                name: idx.name,
                userCode: idx.name,
                token: foundToken,
                dhanToken: idx.dhanToken,
                actualSymbol: idx.name,
                fullName: idx.name,
                segment: idx.segment || "IDX_I",
                expiry: expiries[0] || null,
                expiries: expiries
            });
        });

        console.log(`[MasterScrip] Indexing all NSE (${nseEquity.length}) and BSE (${bseEquity.length}) symbols for global historical support...`);
        nseEquity.forEach(s => {
            const sym = s.symbol.replace("-EQ", "");
            store.symbolToTokenMaster[sym.toUpperCase()] = s.token;
            store.tokenToName[s.token] = sym;
            store.tokenToExchange[s.token] = "NSE";
            store.tokenToName[`NSE:${s.token}`] = sym;
            store.tokenToExchange[`NSE:${s.token}`] = "NSE";
        });
        bseEquity.forEach(s => {
            const sym = s.symbol.replace("-EQ", "");
            store.symbolToTokenMaster[`${sym.toUpperCase()}_BSE`] = s.token;
            store.tokenToName[s.token] = sym;
            store.tokenToExchange[s.token] = "BSE";
            store.tokenToName[`BSE:${s.token}`] = sym;
            store.tokenToExchange[`BSE:${s.token}`] = "BSE";
        });

        for (const [sym, tok] of Object.entries(predictionSymbols)) {
            if (!store.tokenToName[tok]) {
                store.tokenToName[tok] = sym;
            }
        }

        const commodityNames = ["GOLD", "GOLDM", "SILVER", "SILVERM", "CRUDEOIL", "NATURALGAS"];
        const todayForMCX = new Date();
        todayForMCX.setHours(0, 0, 0, 0);

        commodityNames.forEach(name => {
            const contracts = mcxScrips.filter(s => s.name === name && s.instrumenttype === 'FUTCOM');
            const active = contracts.filter(c => new Date(c.expiry) >= todayForMCX);
            if (active.length > 0) {
                const nearest = active.sort((a, b) => new Date(a.expiry) - new Date(b.expiry))[0];
                store.symbolToTokenMaster[name] = nearest.token;
                if (!store.tokenToExchange[nearest.token]) {
                    store.tokenToName[nearest.token] = name;
                    store.tokenToExchange[nearest.token] = "MCX";
                }
            }
        });

        mcxScrips.forEach(s => {
            store.symbolToTokenMaster[s.symbol.toUpperCase()] = s.token;
            if (!store.tokenToExchange[s.token]) {
                store.tokenToName[s.token] = s.symbol;
                store.tokenToExchange[s.token] = "MCX";
            }
        });

        for (const userSym of userSymbols) {
            const cleanUserSym = userSym.toUpperCase().trim();
            const searchSym = manualMap[cleanUserSym] || cleanUserSym;

            let nseS = nseEquity.find(s => s.symbol === `${searchSym}-EQ` || s.symbol === searchSym);
            if (!nseS) {
                nseS = nseEquity.find(s => s.symbol.startsWith(`${searchSym}-`) || s.symbol === searchSym);
            }

            if (!nseS) {
                console.log(`[MasterSync] Missing symbol: ${userSym}`);
                continue;
            }

            const symFuts = nfoScrips.filter(f => f.name === searchSym || f.symbol.startsWith(searchSym));
            const expiries = [...new Set(symFuts.map(f => f.expiry))].sort((a, b) => new Date(a) - new Date(b)).slice(0, 3);

            if (!INDICES.some(i => i.name === cleanUserSym)) {
                const sym = nseS.symbol.replace("-EQ", "").trim().toUpperCase();
                const matchedFullName = nseCompanyMap.get(sym) || nseS.name;

                uniqueStocksMap.set(nseS.token, {
                    name: sym,
                    userCode: userSym,
                    token: nseS.token,
                    actualSymbol: nseS.symbol,
                    fullName: matchedFullName,
                    segment: 'NSE',
                    expiry: expiries[0] || null,
                    expiries: expiries
                });
            }

            const symFutures = nfoScrips.filter(f =>
                (f.name === searchSym || f.symbol.startsWith(searchSym)) &&
                f.instrumenttype && (f.instrumenttype.startsWith("FUT"))
            );

            symFutures.forEach(f => {
                store.tokenToName[f.token] = f.symbol;
                store.tokenToExchange[f.token] = "NFO";
                currentFutures.push({
                    name: f.symbol,
                    fullName: f.name,
                    symbol: f.symbol,
                    userCode: userSym,
                    segment: 'NFO',
                    type: 'FUTURE',
                    expiry: f.expiry,
                    token: f.token
                });
            });
        }

        const finalStocks = Array.from(uniqueStocksMap.values());
        console.log(`[MasterScrip] Matched ${finalStocks.length} unique NSE Equity stocks, ${indicesList.length} indices, and ${currentFutures.length} futures.`);
        store.stocks = finalStocks;
        store.indices = indicesList;

        const DIAG_STOCKS_14 = ['APOLLOHOSP', 'ASHOKLEY', 'ASIANPAINT', 'AUROPHARMA', 'BAJFINANCE', 'BAJAJHLDNG', 'BEL', 'BHARATFORG', 'BRITANNIA', 'CAMS', 'HDFCLIFE', 'IEX', 'MAZDOCK', 'TIINDIA'];
        setTimeout(() => {
            DIAG_STOCKS_14.forEach(sym => {
                const entry = (store.stocks || []).find(s => s.name === sym);
                if (entry) {
                    console.log(`[DIAG-Stocks] ${sym} IN store.stocks | token=${entry.token} segment=${entry.segment} | fullName=${entry.fullName}`);
                } else {
                    console.warn(`[DIAG-Stocks] ${sym} MISSING from store.stocks`);
                }
            });
        }, 3000);
        store.futures = currentFutures;

        Stock.bulkCreate(finalStocks, {
            updateOnDuplicate: ['fullName', 'name', 'userCode', 'actualSymbol', 'segment', 'updatedAt']
        }).then(() => {
            console.log(`[MasterScrip] Successfully synced and updated ${finalStocks.length} stocks with full company names in DB.`);
        }).catch(e => console.error("DB Sync Error (Stocks):", e.message));

    } catch (err) {
        console.error("fetchTop200Stocks Error:", err.message);
    }
}

async function syncMasterScrips() {
    return await fetchTop200Stocks();
}

async function syncLivePrices(options = {}) {
    if (liveSyncInFlight) {
        if (shouldLogLiveSyncSkip()) {
            console.log("[LiveSync] Existing sync already running. Reusing it instead of starting another quote burst.");
        }
        return liveSyncInFlight;
    }

    const now = Date.now();
    if (!options.force && liveSyncCooldownUntil > now) {
        if (shouldLogLiveSyncSkip()) {
            console.warn(`[LiveSync] Skipping REST quote sync during DhanHQ rate-limit cooldown (${Math.ceil((liveSyncCooldownUntil - now) / 1000)}s left).`);
        }
        return { skipped: true, reason: "rate_limit_cooldown" };
    }

    if (!options.force && liveSyncLastCompletedAt && now - liveSyncLastCompletedAt < LIVE_SYNC_MIN_INTERVAL_MS) {
        if (shouldLogLiveSyncSkip()) {
            console.log(`[LiveSync] Skipping duplicate REST quote sync; last run was ${Math.round((now - liveSyncLastCompletedAt) / 1000)}s ago.`);
        }
        return { skipped: true, reason: "recently_synced" };
    }

    liveSyncInFlight = syncLivePricesCore(options)
        .finally(() => {
            liveSyncInFlight = null;
        });

    return liveSyncInFlight;
}

async function syncLivePricesCore(options = {}) {
    try {
        const allItems = [
            ...(store.stocks || []),
            ...(store.indices || []),
            ...(options.includeFutures === false ? [] : (store.futures || []))
        ];

        if (allItems.length === 0) {
            console.log("[LiveSync] No items in store to sync.");
            return { skipped: true, reason: "no_items" };
        }

        console.log(`[LiveSync] Performing LTP sync for ${allItems.length} items...`);

        const chunks = [];
        for (let i = 0; i < allItems.length; i += LIVE_SYNC_CHUNK_SIZE) {
            chunks.push(allItems.slice(i, i + LIVE_SYNC_CHUNK_SIZE));
        }

        let totalFetched = 0;
        for (const chunk of chunks) {
            try {
                const exchangeTokens = {};
                chunk.forEach(item => {
                    const seg = item.segment || (item.exch_seg) || "NSE";
                    if (!exchangeTokens[seg]) exchangeTokens[seg] = [];
                    exchangeTokens[seg].push(item.token);
                });

                if (Object.keys(exchangeTokens).length === 0) continue;

                let response = await fetchQuoteChunk(exchangeTokens);

                if (response && response.status && response.data && response.data.fetched) {
                    totalFetched += applyQuoteResponse(response);
                } else if (isRateLimitResponse(response)) {
                    liveSyncCooldownUntil = Date.now() + LIVE_SYNC_RATE_LIMIT_COOLDOWN_MS;
                    console.warn(`[LiveSync] DhanHQ quote API rate limited. Stopping this cycle and cooling down for ${Math.round(LIVE_SYNC_RATE_LIMIT_COOLDOWN_MS / 1000)}s.`);
                    break;
                } else {
                    console.warn(`[LiveSync] Unexpected API response format:`, response instanceof Error ? response.message : response);
                    if (response && isInvalidTokenResponse(response)) {
                        console.log(`[LiveSync] Token Expired! Forcing Re-Login...`);
                        const { login } = require('./authService');
                        await login(true);

                        console.log(`[LiveSync] Retrying chunk...`);

                        const retryResponse = await fetchQuoteChunk(exchangeTokens);

                        if (retryResponse && retryResponse.status && retryResponse.data && retryResponse.data.fetched) {
                            totalFetched += applyQuoteResponse(retryResponse);
                            console.log(`[LiveSync] Retry successful.`);
                        } else if (isRateLimitResponse(retryResponse)) {
                            liveSyncCooldownUntil = Date.now() + LIVE_SYNC_RATE_LIMIT_COOLDOWN_MS;
                            console.warn(`[LiveSync] Retry hit rate limit. Cooling down for ${Math.round(LIVE_SYNC_RATE_LIMIT_COOLDOWN_MS / 1000)}s.`);
                            break;
                        }
                    }
                }
            } catch (chunkError) {
                console.error(`[LiveSync] Chunk Sync Failed:`, chunkError.message);
            }
            await sleep(LIVE_SYNC_CHUNK_DELAY_MS);
        }
        liveSyncLastCompletedAt = Date.now();
        console.log(`[LiveSync] LTP sync completed. Updated ${totalFetched} quote(s).`);
        return { success: true, updated: totalFetched };
    } catch (err) {
        console.error("syncLivePrices Error:", err.message);
        return { success: false, error: err.message };
    }
}

async function syncCandleData() {
}

module.exports = {
    fetchTop200Stocks,
    syncMasterScrips,
    syncLivePrices,
    syncCandleData
};
