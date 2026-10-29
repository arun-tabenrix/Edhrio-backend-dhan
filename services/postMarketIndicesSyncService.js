'use strict';

const axios = require('axios');
const cron = require('node-cron');
const { sequelize } = require('../models');
const { isIntradayTimestampAllowed } = require('./marketCalendar');

const DHAN_API_URL = 'https://api.dhan.co/v2/charts/intraday';

const INDICES_CONFIG = [
    { symbol: "NIFTY", name: "NIFTY", dhanToken: "13", token: "99926000" },
    { symbol: "BANKNIFTY", name: "BANKNIFTY", dhanToken: "25", token: "99926009" },
    { symbol: "FINNIFTY", name: "FINNIFTY", dhanToken: "27", token: "99926037" },
    { symbol: "NIFTY IT", name: "NIFTY IT", dhanToken: "29", token: "99926008" },
    { symbol: "NIFTY FMCG", name: "NIFTY FMCG", dhanToken: "28", token: "99926021" },
    { symbol: "NIFTY PHARMA", name: "NIFTY PHARMA", dhanToken: "32", token: "99926023" },
    { symbol: "NIFTY PSU BANK", name: "NIFTY PSU BANK", dhanToken: "33", token: "99926025" },
    { symbol: "NIFTY AUTO", name: "NIFTY AUTO", dhanToken: "14", token: "99926029" },
    { symbol: "NIFTY METAL", name: "NIFTY METAL", dhanToken: "31", token: "99926030" },
    { symbol: "NIFTY COMMODITIES", name: "NIFTY COMMODITIES", dhanToken: "39", token: "99926035" },
];

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getIstDateStr(date = new Date()) {
    return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // 'YYYY-MM-DD'
}

/**
 * Fetch 5m candles from Dhan API with rate-limit backoff retry
 */
async function fetchDhanIndexCandlesWithRetry(securityId, fromDate, toDate, maxRetries = 3) {
    const accessToken = process.env.DHAN_ACCESS_TOKEN;
    const clientId = process.env.DHAN_CLIENT_ID;

    if (!accessToken || !clientId) {
        throw new Error('DhanHQ credentials (DHAN_ACCESS_TOKEN / DHAN_CLIENT_ID) missing.');
    }

    const payload = {
        securityId: String(securityId),
        exchangeSegment: 'IDX_I',
        instrument: 'INDEX',
        interval: '5',
        fromDate,
        toDate
    };

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const res = await axios.post(DHAN_API_URL, payload, {
                headers: {
                    'access-token': accessToken,
                    'client-id': clientId,
                    'Content-Type': 'application/json'
                },
                timeout: 12000
            });
            return res.data;
        } catch (err) {
            const status = err.response?.status;
            const errData = err.response?.data;
            const isRateLimit = status === 429 || errData?.errorCode === 'DH-904';

            if (isRateLimit && attempt < maxRetries) {
                const backoffMs = attempt * 1500;
                console.warn(`[Indices5mSync] Dhan rate limit hit for ${securityId}. Backing off ${backoffMs}ms (attempt ${attempt}/${maxRetries})`);
                await sleep(backoffMs);
                continue;
            }
            throw err;
        }
    }
}

/**
 * Ensure the table exists in Test_db
 */
async function ensureIndicesTableExists() {
    try {
        await sequelize.query(`
            CREATE TABLE IF NOT EXISTS indices (
                id BIGSERIAL PRIMARY KEY,
                symbol VARCHAR(50) NOT NULL,
                token VARCHAR(50),
                timestamp TIMESTAMP WITH TIME ZONE NOT NULL,
                open NUMERIC(14, 2) NOT NULL,
                high NUMERIC(14, 2) NOT NULL,
                low NUMERIC(14, 2) NOT NULL,
                close NUMERIC(14, 2) NOT NULL,
                volume BIGINT DEFAULT 0,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(symbol, timestamp)
            );
            CREATE INDEX IF NOT EXISTS idx_indices_symbol_timestamp ON indices(symbol, timestamp DESC);
        `);
        // Ensure created_at default exists even on existing tables
        await sequelize.query(`
            ALTER TABLE indices ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP;
        `).catch(() => {});
    } catch (e) {
        console.warn('[Indices5mSync] Table check note:', e.message);
    }
}

/**
 * Sync 5-minute candles for all 10 indices for a specific date or date range.
 * Defaults to today's trading day if no dates provided.
 */
async function syncDailyIndices5mCandles(fromDateParam, toDateParam) {
    await ensureIndicesTableExists();

    const todayStr = getIstDateStr();
    const fromDate = fromDateParam || todayStr;
    const toDate = toDateParam || todayStr;

    console.log(`[Indices5mSync] Starting post-market 5m candle sync for ${INDICES_CONFIG.length} indices (${fromDate} to ${toDate})...`);

    let totalSaved = 0;
    for (const cfg of INDICES_CONFIG) {
        try {
            const data = await fetchDhanIndexCandlesWithRetry(cfg.dhanToken, fromDate, toDate);

            if (data && Array.isArray(data.open) && data.open.length > 0) {
                const len = data.open.length;
                const tsArr = data.timestamp || data.start_Time;

                let inserted = 0;
                for (let i = 0; i < len; i++) {
                    const rawTs = tsArr[i];
                    const tsMs = rawTs > 9999999999 ? rawTs : rawTs * 1000;
                    const d = new Date(tsMs);

                    // Strict check: only include regular session candles (72 candles/day: 09:15 to 15:10)
                    if (!isIntradayTimestampAllowed(d, 'NSE', 'FIVE_MINUTE')) {
                        continue;
                    }

                    const candleTime = d.toISOString();

                    await sequelize.query(`
                        INSERT INTO indices (symbol, token, timestamp, open, high, low, close, volume, created_at)
                        VALUES (:symbol, :token, :timestamp, :open, :high, :low, :close, :volume, CURRENT_TIMESTAMP)
                        ON CONFLICT (symbol, timestamp) DO UPDATE SET
                            open = EXCLUDED.open,
                            high = EXCLUDED.high,
                            low = EXCLUDED.low,
                            close = EXCLUDED.close,
                            volume = EXCLUDED.volume
                    `, {
                        replacements: {
                            symbol: cfg.symbol,
                            token: cfg.token,
                            timestamp: candleTime,
                            open: data.open[i],
                            high: data.high[i],
                            low: data.low[i],
                            close: data.close[i],
                            volume: data.volume && data.volume[i] ? data.volume[i] : 0
                        }
                    });
                    inserted++;
                }

                console.log(`[Indices5mSync] ${cfg.symbol}: Stored ${inserted} 5m candles.`);
                totalSaved += inserted;
            } else {
                console.log(`[Indices5mSync] ${cfg.symbol}: 0 candles returned for ${fromDate}.`);
            }
        } catch (err) {
            console.error(`[Indices5mSync] ${cfg.symbol} sync error:`, err.response?.data?.errorMessage || err.message);
        }

        // Throttle 1100ms between indices to completely respect Dhan rate limits
        await sleep(1100);
    }

    console.log(`[Indices5mSync] Post-market 5m sync complete. Total ${totalSaved} candles saved in indices table.`);
    return { success: true, saved: totalSaved };
}

/**
 * Backfill recent days of 5m candles (e.g. last 5 days) for charts
 */
async function backfillIndices5mCandles(daysBack = 5) {
    const now = new Date();
    const toDate = getIstDateStr(now);
    const past = new Date(now.getTime() - daysBack * 24 * 60 * 60 * 1000);
    const fromDate = getIstDateStr(past);

    console.log(`[Indices5mSync] Initiating backfill for last ${daysBack} days (${fromDate} to ${toDate})...`);
    return await syncDailyIndices5mCandles(fromDate, toDate);
}

/**
 * Query 5m index candles from indices table for charts
 */
async function getIndex5mCandles(symbol, days = 5) {
    await ensureIndicesTableExists();
    const cleanSym = String(symbol || '').toUpperCase().trim();
    const compactSym = cleanSym.replace(/\s+/g, '');

    const [rows] = await sequelize.query(`
        SELECT 
            to_char(timestamp, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            EXTRACT(EPOCH FROM timestamp)::BIGINT AS time,
            open, high, low, close, volume
        FROM indices
        WHERE (UPPER(symbol) = :symbol OR REPLACE(UPPER(symbol), ' ', '') = :compactSym)
          AND timestamp >= NOW() - INTERVAL '${parseInt(days, 10) || 5} days'
        ORDER BY timestamp ASC
    `, {
        replacements: { symbol: cleanSym, compactSym }
    });

    return rows;
}

/**
 * Arm the 4:00 PM IST Post-Market Scheduler
 */
function startIndices5mSchedulers() {
    console.log('[Indices5mSync] Arming Post-Market 5m Indices Sync Scheduler (Mon-Fri at 4:00 PM IST)...');

    // Runs once every weekday at 16:00 (4:00 PM IST)
    cron.schedule('0 16 * * 1-5', async () => {
        console.log('\n======================================================');
        console.log('[Indices5mSync] 4:00 PM IST Trigger: Running Post-Market Indices Candle Ingestion');
        console.log('======================================================');
        await syncDailyIndices5mCandles().catch(err => {
            console.error('[Indices5mSync] 4:00 PM sync failure:', err.message);
        });
    }, {
        scheduled: true,
        timezone: 'Asia/Kolkata'
    });

    // Check on startup after 6 seconds: if table is empty, auto-backfill last 5 days
    setTimeout(async () => {
        try {
            await ensureIndicesTableExists();
            const [result] = await sequelize.query('SELECT COUNT(*) AS total FROM indices');
            const total = parseInt(result[0]?.total || 0, 10);
            if (total === 0) {
                console.log('[Indices5mSync] Test_db.indices table is empty. Running initial 5-day backfill for index charts...');
                await backfillIndices5mCandles(5);
            } else {
                console.log(`[Indices5mSync] Test_db.indices table already contains ${total} historical 5m candles.`);
            }
        } catch (e) {
            console.warn('[Indices5mSync] Startup backfill check warning:', e.message);
        }
    }, 6000);
}

module.exports = {
    syncDailyIndices5mCandles,
    backfillIndices5mCandles,
    getIndex5mCandles,
    startIndices5mSchedulers,
    INDICES_CONFIG
};
