'use strict';

const axios = require('axios');
const cron = require('node-cron');
const { isNSEOpen } = require('./webSocketService');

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
            limit: 10,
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
            // Strictly cap at 10 articles and normalize with convenient top-level accessors
            const articles = rawArticles.slice(0, 10).map(item => {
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

/**
 * 3. Fetch Company Info (On-demand with 24-hour cache)
 */
async function getOrFetchCompanyInfo(securityId) {
    if (!securityId) return null;

    const cacheKey = `company_info_${securityId}`;

    try {
        // Check in-memory cache first
        const cached = getCache(cacheKey);
        if (cached) {
            const ageMs = Date.now() - new Date(cached.updatedAt).getTime();
            const twentyFourHours = 24 * 60 * 60 * 1000;
            if (ageMs < twentyFourHours) {
                return cached.payload;
            }
        }

        // If not cached or older than 24h, fetch from Dhan
        const accessToken = process.env.DHAN_ACCESS_TOKEN;
        if (!accessToken) {
            return cached ? cached.payload : null;
        }

        const body = {
            securityId: String(securityId),
            exchangeSegment: 'NSE_EQ',
            instrument: 'EQUITY',
            metrics: ['CO', 'RATIOS', 'SHP']
        };

        const response = await axios.post(`${DHAN_API_BASE}/data/companyinfo`, body, {
            headers: getDhanHeaders(),
            timeout: 12000
        });

        if (response.data) {
            setCache(cacheKey, response.data);
            return response.data;
        }

        return cached ? cached.payload : null;
    } catch (err) {
        console.error(`[LandingSync] Company info error for securityId ${securityId}:`, err.response?.data || err.message);
        const fallback = getCache(cacheKey);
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
        console.log('[LandingSync] Running initial bootstrap sync for news, movers, and benchmark company info...');
        syncNewsHeadlines();
        syncMarketMovers(true); // Force sync once on boot so off-hours visitors see closing movers
        getOrFetchCompanyInfo('1333'); // Pre-seed benchmark HDFC Bank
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
