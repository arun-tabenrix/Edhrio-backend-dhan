'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cron = require('node-cron');
const store = require('./marketStore');
const { isNSEOpen } = require('./webSocketService');
const { NEWS_LIMIT } = require('../constants/marketConfig');

const DHAN_API_BASE = 'https://api.dhan.co/v2';

function getDhanHeaders() {
    const accessToken = process.env.DHAN_ACCESS_TOKEN;
    const clientId = process.env.DHAN_CLIENT_ID;

    return {
        'access-token': accessToken,
        'client-id': clientId,
        'Content-Type': 'application/json'
    };
}

function getISTParts() {
    const now = new Date();
    const istTimeStr = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' }); // 'HH:MM:SS'
    const [hours, minutes, seconds] = istTimeStr.split(':').map(Number);
    return {
        hours,
        minutes,
        seconds,
        totalMinutes: hours * 60 + minutes,
        istTimeStr
    };
}

// Pure In-Memory RAM Cache for klypto-backend-dhan
// Zero writes to Test_db or dhan_db (all DB writes happen strictly in landing_page)
const memoryCache = new Map();

function setCache(key, payload) {
    memoryCache.set(key, {
        payload,
        updatedAt: new Date().toISOString()
    });
}

function getCache(key) {
    return memoryCache.get(key) || null;
}

/**
 * 1. Fetch News Headlines (every 30 mins)
 */
async function syncNewsHeadlines() {
    const accessToken = process.env.DHAN_ACCESS_TOKEN;
    if (!accessToken) {
        console.warn('[LandingSync] DHAN_ACCESS_TOKEN not found. Skipping news headlines sync.');
        return;
    }

    const { totalMinutes, istTimeStr } = getISTParts();

    // 3:25 PM to 4:30 PM IST Blackout Window (15:25 - 16:30)
    // Completely silence landing sync during post-market 5m candle repair
    if (totalMinutes >= 925 && totalMinutes <= 990) {
        console.log(`[LandingSync] Post-market candle repair window active (${istTimeStr}). Skipping news sync.`);
        return;
    }

    try {
        const body = {
            dhanClientId: process.env.DHAN_CLIENT_ID,
            categories: ['ALL'],
            limit: NEWS_LIMIT,
            stockList: []
        };

        const response = await axios.post(`${DHAN_API_BASE}/data/newsheadline`, body, {
            headers: getDhanHeaders(),
            timeout: 12000
        });

        let rawArticles = [];
        if (Array.isArray(response.data)) {
            rawArticles = response.data;
        } else if (Array.isArray(response.data?.data?.latestNews)) {
            rawArticles = response.data.data.latestNews;
        } else if (Array.isArray(response.data?.data)) {
            rawArticles = response.data.data;
        } else if (Array.isArray(response.data?.latestNews)) {
            rawArticles = response.data.latestNews;
        }

        if (rawArticles.length > 0) {
            // Strictly cap at NEWS_LIMIT articles and normalize with convenient top-level accessors
            const articles = rawArticles.slice(0, NEWS_LIMIT).map(item => {
                const title = item.title || item.newsObject?.title || '';
                const text = item.text || item.newsObject?.text || '';
                const sentiment = item.sentiment || item.newsObject?.overallSentiment || 'neutral';
                return {
                    ...item,
                    title,
                    text,
                    sentiment
                };
            });

            setCache('news_headlines', articles);
            console.log(`[LandingSync] News headlines successfully updated (${articles.length} articles).`);
            return articles;
        } else {
            console.warn('[LandingSync] Dhan news API returned 0 articles or unrecognized structure.');
            return [];
        }
    } catch (err) {
        console.error('[LandingSync] News headlines sync error:', err.response?.data || err.message);
        return [];
    }
}

/**
 * 2. Fetch Market Movers: Gainers, Losers
 * Runs every 10 mins between 9:15 AM and 3:25 PM IST (Mon-Fri)
 * Supports force=true on bootstrap if cache is empty.
 */
async function syncMarketMovers(force = false) {
    const accessToken = process.env.DHAN_ACCESS_TOKEN;
    if (!accessToken) {
        return;
    }

    const { totalMinutes, istTimeStr } = getISTParts();

    // Check if we should enforce market hour restrictions
    if (!force) {
        // 3:25 PM is (15 * 60 + 25) = 925 minutes
        // Market opens at 9:15 AM (9 * 60 + 15) = 555 minutes
        if (totalMinutes < 555 || totalMinutes >= 925) {
            console.log(`[LandingSync] Off-hours or post-3:25 PM safeguard active (${istTimeStr}). Skipping scheduled market movers.`);
            return;
        }

        if (typeof isNSEOpen === 'function' && !isNSEOpen()) {
            console.log(`[LandingSync] NSE is closed today. Skipping scheduled market movers.`);
            return;
        }
    }

    try {
        // Note: DhanHQ supports PRICE_GAINERS and PRICE_LOSERS for NSE_EQ EQUITY
        const categories = [
            { category: 'PRICE_GAINERS', key: 'gainers' },
            { category: 'PRICE_LOSERS', key: 'losers' }
        ];

        const aggregatedResult = {
            gainers: [],
            losers: [],
            topVolume: []
        };

        for (const item of categories) {
            try {
                const body = {
                    exchangeSegment: 'NSE_EQ',
                    instrument: ['EQUITY'],
                    category: item.category,
                    universe: 'NIFTY_200',
                    limit: 10
                };

                const response = await axios.post(`${DHAN_API_BASE}/data/marketmovers`, body, {
                    headers: getDhanHeaders(),
                    timeout: 10000
                });

                if (response.data) {
                    aggregatedResult[item.key] = response.data.data || response.data || [];
                }
            } catch (catErr) {
                console.warn(`[LandingSync] Category ${item.category} warning:`, catErr.response?.data?.errorMessage || catErr.message);
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }

        if (aggregatedResult.gainers.length > 0 || aggregatedResult.losers.length > 0) {
            await setCache('market_movers', aggregatedResult);
            console.log(`[LandingSync] Market movers (Gainers & Losers) updated in RAM cache at ${istTimeStr}.`);
        }
    } catch (err) {
        console.error('[LandingSync] Market movers sync error:', err.response?.data || err.message);
    }
}

let tokenLookupMap = null;
let symbolLookupMap = null;

function initStockLookup() {
    if (tokenLookupMap && symbolLookupMap) return;

    tokenLookupMap = new Map();
    symbolLookupMap = new Map();

    try {
        const scripFile = path.join(__dirname, '../data/scrip_master_cache.json');
        const nseCacheFile = path.join(__dirname, '../data/nse_equity_cache.json');

        let nseMap = {};
        if (fs.existsSync(nseCacheFile)) {
            nseMap = JSON.parse(fs.readFileSync(nseCacheFile, 'utf8'));
        }

        if (fs.existsSync(scripFile)) {
            const scrips = JSON.parse(fs.readFileSync(scripFile, 'utf8'));
            for (let i = 0; i < scrips.length; i++) {
                const s = scrips[i];
                if (s.exch_seg === 'NSE' && s.segment === 'E' && s.instrumenttype === 'EQUITY') {
                    const cleanSym = (s.symbol || '').replace('-EQ', '').trim().toUpperCase();
                    const fullName = nseMap[cleanSym] || s.name || cleanSym;
                    const meta = {
                        token: String(s.token),
                        symbol: cleanSym,
                        fullName: fullName,
                        exchange: 'NSE',
                        segment: 'E'
                    };
                    tokenLookupMap.set(String(s.token), meta);
                    if (!symbolLookupMap.has(cleanSym)) {
                        symbolLookupMap.set(cleanSym, meta);
                    }
                }
            }
        }
    } catch (err) {
        console.warn('[LandingSync] Failed to initialize stock lookup maps:', err.message);
    }
}

function resolveStockMetadata(identifier) {
    if (!identifier) return null;
    initStockLookup();

    const str = String(identifier).trim();
    const isNumeric = /^\d+$/.test(str);

    if (isNumeric && tokenLookupMap?.has(str)) {
        return tokenLookupMap.get(str);
    }

    const cleanSym = str.toUpperCase().replace('-EQ', '');
    if (symbolLookupMap?.has(cleanSym)) {
        return symbolLookupMap.get(cleanSym);
    }

    if (isNumeric && store.tokenToName?.[str]) {
        const sym = store.tokenToName[str];
        return {
            token: str,
            symbol: sym,
            fullName: sym
        };
    }
    if (!isNumeric && store.symbolToTokenMaster?.[cleanSym]) {
        const tok = String(store.symbolToTokenMaster[cleanSym]);
        return {
            token: tok,
            symbol: cleanSym,
            fullName: cleanSym
        };
    }

    return {
        token: str,
        symbol: cleanSym,
        fullName: cleanSym
    };
}

/**
 * 3. Fetch Company Info (On-demand with 24-hour cache and resilient fallback)
 * Works dynamically with both token (e.g. '11703') and symbol (e.g. 'ALKEM').
 */
async function getOrFetchCompanyInfo(securityId, forceRefresh = false) {
    if (!securityId) return null;

    const stockMeta = resolveStockMetadata(securityId);
    const tokenKey = `company_info_${stockMeta.token}`;
    const symbolKey = `company_info_${stockMeta.symbol}`;

    try {
        // 1. Check in-memory RAM cache first
        const cached = getCache(tokenKey) || getCache(symbolKey);
        if (cached && !forceRefresh) {
            const ageMs = Date.now() - new Date(cached.updatedAt).getTime();
            const twentyFourHours = 24 * 60 * 60 * 1000;
            if (ageMs < twentyFourHours) {
                return cached.payload;
            }
        }

        // 2. Attempt live Dhan HQ fetch if token exists
        const accessToken = process.env.DHAN_ACCESS_TOKEN;
        if (accessToken) {
            try {
                const body = {
                    securityId: String(stockMeta.token),
                    exchangeSegment: 'NSE_EQ',
                    instrument: 'EQUITY',
                    metrics: ['CO', 'RATIOS', 'SHP']
                };

                const response = await axios.post(`${DHAN_API_BASE}/data/companyinfo`, body, {
                    headers: getDhanHeaders(),
                    timeout: 8000
                });

                if (response.data && response.data.data) {
                    const dhanPayload = {
                        ...response.data,
                        securityId: String(stockMeta.token),
                        symbol: stockMeta.symbol,
                        companyName: stockMeta.fullName,
                        source: 'dhan_hq'
                    };
                    setCache(tokenKey, dhanPayload);
                    setCache(symbolKey, dhanPayload);
                    return dhanPayload;
                }
            } catch (dhanErr) {
                const status = dhanErr.response?.status;
                if (status === 429) {
                    console.warn(`[LandingSync] Dhan 429 rate limit hit for ${stockMeta.symbol}. Backing off 800ms and retrying...`);
                    await new Promise(r => setTimeout(r, 800));
                    try {
                        const retryRes = await axios.post(`${DHAN_API_BASE}/data/companyinfo`, body, {
                            headers: getDhanHeaders(),
                            timeout: 8000
                        });
                        if (retryRes.data && retryRes.data.data) {
                            const dhanPayload = {
                                ...retryRes.data,
                                securityId: String(stockMeta.token),
                                symbol: stockMeta.symbol,
                                companyName: stockMeta.fullName,
                                source: 'dhan_hq'
                            };
                            setCache(tokenKey, dhanPayload);
                            setCache(symbolKey, dhanPayload);
                            return dhanPayload;
                        }
                    } catch (retryErr) {
                        console.warn(`[LandingSync] Dhan retry also failed for ${stockMeta.symbol}:`, retryErr.message);
                    }
                }
                console.warn(`[LandingSync] Dhan companyinfo live fetch failed for ${stockMeta.symbol} (${stockMeta.token}):`, dhanErr.response?.data?.errorMessage || dhanErr.message);
            }
        }

        // 3. Stale cache fallback if already present
        if (cached) {
            return cached.payload;
        }

        // 4. Structured market master fallback so API never returns 404 for valid equities
        const liveData = store.latestMarketData?.[`${stockMeta.symbol}:NSE`] || store.latestMarketData?.[stockMeta.symbol];
        const fallbackPayload = {
            data: {
                CO: {
                    companyName: stockMeta.fullName,
                    symbol: stockMeta.symbol,
                    SECTOR: "Equities",
                    INDUSTRY: "NSE Equity",
                    BOOK_VALUE: null,
                    MARKET_CAP: null,
                    DIVIDEND_YIELD: null,
                    FIFTY_TWO_WEEK_LOW: liveData?.fiftytwo_week_low ? Number(liveData.fiftytwo_week_low) : null,
                    FIFTY_TWO_WEEK_HIGH: liveData?.fiftytwo_week_high ? Number(liveData.fiftytwo_week_high) : null,
                    LAST_TRADED_PRICE: liveData?.last_traded_price ? Number(liveData.last_traded_price) : null,
                    CLOSE_PRICE: liveData?.close_price ? Number(liveData.close_price) : null,
                    CHANGE: liveData?.change ? Number(liveData.change) : null,
                    PERCENT_CHANGE: liveData?.percent_change ? Number(liveData.percent_change) : null
                },
                SHP: {
                    DII_HOLDING: null,
                    FII_HOLDING: null,
                    PUBLIC_HOLDING: null,
                    PROMOTER_HOLDING: null,
                    REPORTING_PERIOD: null,
                    CHANGE_IN_DII_HOLDING: null,
                    CHANGE_IN_FII_HOLDING: null
                },
                RATIOS: {
                    ROE: null,
                    ROCE: null,
                    PB_RATIO: null,
                    PE_RATIO: null,
                    INDUSTRY_EPS: null,
                    DEBT_TO_EQUITY: null,
                    PE_TO_SECTOR_PE: null,
                    INDUSTRY_PB_RATIO: null,
                    INDUSTRY_CURRENT_RATIO: null,
                    INDUSTRY_DEBT_TO_EQUITY: null,
                    INDUSTRY_DIVIDEND_YIELD: null,
                    INDUSTRY_OPERATING_MARGIN: null
                }
            },
            securityId: String(stockMeta.token),
            symbol: stockMeta.symbol,
            companyName: stockMeta.fullName,
            source: "market_master"
        };

        setCache(tokenKey, fallbackPayload);
        setCache(symbolKey, fallbackPayload);
        return fallbackPayload;
    } catch (err) {
        console.error(`[LandingSync] Company info error for securityId ${securityId}:`, err.message);
        const fallback = getCache(tokenKey) || getCache(symbolKey);
        return fallback ? fallback.payload : null;
    }
}

/**
 * Start cron schedulers in klypto-backend-dhan
 */
function startLandingSchedulers() {
    console.log('[LandingSync] Arming landing page data sync schedulers...');

    // 1. News Headlines: runs every 30 minutes
    cron.schedule('*/30 * * * *', () => {
        syncNewsHeadlines().catch(err => {
            console.error('[LandingSync] Scheduled news headlines failed:', err.message);
        });
    }, {
        scheduled: true,
        timezone: 'Asia/Kolkata'
    });

    // 2. Market Movers: every 10 minutes from 9 AM to 3 PM, Mon-Fri
    // The internal function strictly enforces the 9:15 AM - 3:25 PM window and halts before 3:30 PM.
    cron.schedule('*/10 9-15 * * 1-5', () => {
        syncMarketMovers().catch(err => {
            console.error('[LandingSync] Scheduled market movers failed:', err.message);
        });
    }, {
        scheduled: true,
        timezone: 'Asia/Kolkata'
    });

    // Run initial sync 15 seconds after server bootstrap (non-blocking)
    setTimeout(() => {
        console.log('[LandingSync] Running initial bootstrap sync for news and movers...');
        syncNewsHeadlines();
        syncMarketMovers(true); // Force sync once on boot so off-hours visitors see closing movers
    }, 15000);
}

module.exports = {
    syncNewsHeadlines,
    syncMarketMovers,
    getOrFetchCompanyInfo,
    startLandingSchedulers,
    getCache,
    setCache
};
