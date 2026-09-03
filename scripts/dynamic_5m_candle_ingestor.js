require("dotenv").config();
const cron = require("node-cron");
const { sequelize } = require("../models");
const smartApi = require("../services/smartApi");
const store = require("../services/marketStore");
const { fetchTop200Stocks } = require("../services/stockService");

/**
 * Ensures the target table `historical_candles5m` exists and has unique constraint on (symbol, datetime).
 */
async function ensureHistoricalCandles5mTable() {
    await sequelize.query(`
        CREATE TABLE IF NOT EXISTS historical_candles5m (
            id SERIAL PRIMARY KEY,
            symbol VARCHAR(50) NOT NULL,
            timestamp TIMESTAMP WITHOUT TIME ZONE NOT NULL,
            open NUMERIC(12, 2) NOT NULL,
            high NUMERIC(12, 2) NOT NULL,
            low NUMERIC(12, 2) NOT NULL,
            close NUMERIC(12, 2) NOT NULL,
            volume BIGINT NOT NULL DEFAULT 0
        );
    `);

    await sequelize.query(`
        DO $$ 
        BEGIN 
            IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'unique_symbol_datetime_5m' OR conname = 'historical_candles5m_symbol_datetime_key'
            ) THEN 
                ALTER TABLE historical_candles5m ADD CONSTRAINT unique_symbol_datetime_5m UNIQUE (symbol, timestamp);
            END IF;
        END $$;
    `);

    console.log("[DB Initialization] Table 'historical_candles5m' verified and ready.");
}

/**
 * Format Date object into IST Wall-Clock String (YYYY-MM-DD HH:mm:ss)
 */
function formatISTString(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
}

/**
 * Convert ISO / UTC date string to IST Wall-Clock String (YYYY-MM-DD HH:mm:ss)
 */
function isoToISTString(isoStr) {
    const d = new Date(isoStr);
    return formatISTString(d);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Option B Core Ingestion Logic: DYNAMICALLY calculates the latest completed 5m candle timestamp.
 * @param {boolean} isManual - True if manually executed via CLI
 * @param {boolean} fetchFullDay - True if full day's candles (all 72 slots) should be ingested
 */
async function fetchAndInsertDynamic5mCandle(isManual = false, fetchFullDay = false) {
    const startTimeMs = Date.now();
    const startNow = new Date(startTimeMs);
    const startTimestampStr = formatISTString(startNow);

    const currentHour = startNow.getHours();
    const currentMin = startNow.getMinutes();
    const currentTotalMin = currentHour * 60 + currentMin;

    // Market hours guard (09:15 AM to 03:30 PM IST)
    const marketOpen = 9 * 60 + 15;
    const marketClose = 15 * 60 + 30;

    let targetDatetimeStr = null;
    const todayDateStr = formatISTString(startNow).split(' ')[0];

    if (!isManual && (currentTotalMin < marketOpen || currentTotalMin > marketClose)) {
        console.log(`[Dynamic5m Guard] Outside market hours (${startNow.toLocaleTimeString('en-IN')}). Skipping cron execution.`);
        return;
    }

    if (fetchFullDay) {
        targetDatetimeStr = "FULL DAY";
    } else if (currentTotalMin < marketOpen || currentTotalMin > marketClose) {
        // Outside market hours: Default to the last completed candle of the session (15:10:00)
        const lastCandleTime = new Date(startNow);
        if (currentTotalMin < marketOpen) {
            lastCandleTime.setDate(lastCandleTime.getDate() - 1);
        }
        lastCandleTime.setHours(15, 10, 0, 0);
        targetDatetimeStr = formatISTString(lastCandleTime);
        console.log(`[Dynamic5m Mode] Outside market hours. Targeting last session closing candle: ${targetDatetimeStr}`);
    } else {
        // DYNAMIC CALCULATION: Latest completed 5-minute candle timestamp
        const targetMin = Math.floor(currentMin / 5) * 5 - 5;
        const candleTime = new Date(startNow);
        if (targetMin < 0) {
            candleTime.setHours(currentHour - 1);
            candleTime.setMinutes(55);
        } else {
            candleTime.setMinutes(targetMin);
        }
        candleTime.setSeconds(0);
        candleTime.setMilliseconds(0);
        targetDatetimeStr = formatISTString(candleTime);
        console.log(`[Dynamic5m Mode] Dynamically calculated latest completed 5m candle: ${targetDatetimeStr}`);
    }

    console.log(`\n================================================================================`);
    console.log(`[CRON START] 🟢 Dynamic 5m Live Candle Ingestor Execution Started`);
    console.log(`- Execution Time  : ${startTimestampStr} (${startNow.toLocaleTimeString('en-IN')})`);
    console.log(`- Today's Date    : ${todayDateStr} (Dynamically detected)`);
    console.log(`- Target 5m Candle: ${fetchFullDay ? "FULL DAY (All 72 candles)" : targetDatetimeStr}`);
    console.log(`================================================================================`);

    // Ensure Master scrip list is loaded
    if (!store.stocks || store.stocks.length === 0) {
        await fetchTop200Stocks();
    }

    const stocks = (store.stocks || []).filter(s => s && s.token && s.segment === "NSE");
    console.log(`[Dynamic5m Process] Processing ${stocks.length} active NSE stocks...`);

    let insertedCount = 0;
    let errorCount = 0;

    // Process sequentially with 200ms delay to eliminate Dhan 429 rate limit errors
    for (let i = 0; i < stocks.length; i++) {
        const stock = stocks[i];
        const symbol = stock.name || stock.userCode;
        const securityId = stock.token;

        if (!securityId || !symbol) continue;

        try {
            // Fetch intraday chart data from Dhan API for dynamically detected today's date
            const response = await smartApi.getCandleData({
                exchange: "NSE",
                symboltoken: securityId,
                interval: "FIVE_MINUTE",
                fromdate: todayDateStr,
                todate: todayDateStr,
                symbol: symbol
            });

            if (response && response.status && Array.isArray(response.data)) {
                // Ingest matching candle(s)
                for (const row of response.data) {
                    const tickTimeStr = isoToISTString(row[0]);

                    // Filter: Match dynamically calculated target candle OR take all candles if fetchFullDay is true
                    if (fetchFullDay || tickTimeStr === targetDatetimeStr) {
                        const open = parseFloat(row[1]);
                        const high = parseFloat(row[2]);
                        const low = parseFloat(row[3]);
                        const close = parseFloat(row[4]);
                        const volume = Math.abs(Number(row[5] || 0));

                        // Upsert into historical_candles5m table using column 'datetime'
                        // 1. Insert into historical_candles5m (IST Timestamp)
                        await sequelize.query(`
                            INSERT INTO historical_candles5m (symbol, timestamp, open, high, low, close, volume)
                            VALUES (:symbol, :datetime, :open, :high, :low, :close, :volume)
                            ON CONFLICT (symbol, timestamp) DO UPDATE SET
                                open = EXCLUDED.open,
                                high = EXCLUDED.high,
                                low = EXCLUDED.low,
                                close = EXCLUDED.close,
                                volume = EXCLUDED.volume;
                        `, {
                            replacements: { symbol, datetime: tickTimeStr, open, high, low, close, volume }
                        });

                        // 2. Dual Insert into Candles table (UTC Timestamp with Security Token)
                        const utcTimestamp = new Date(tickTimeStr + " +05:30");
                        await sequelize.query(`
                            INSERT INTO candles (symbol, token, exchange, interval, timestamp, open, high, low, close, volume, "createdAt", "updatedAt")
                            VALUES (:symbol, :token, 'NSE', 'FIVE_MINUTE', :utcTimestamp, :open, :high, :low, :close, :volume, NOW(), NOW())
                            ON CONFLICT (symbol, exchange, interval, timestamp) DO UPDATE SET
                                token = EXCLUDED.token,
                                open = EXCLUDED.open,
                                high = EXCLUDED.high,
                                low = EXCLUDED.low,
                                close = EXCLUDED.close,
                                volume = EXCLUDED.volume,
                                "updatedAt" = NOW();
                        `, {
                            replacements: { symbol, token: securityId, utcTimestamp, open, high, low, close, volume }
                        });

                        insertedCount++;
                        if (!fetchFullDay) {
                            console.log(`[DB INSERT] 💾 Inserted/Updated 'historical_candles5m' | Symbol: ${symbol.padEnd(12)} | Datetime: ${tickTimeStr} | O: ${open.toFixed(2)}, H: ${high.toFixed(2)}, L: ${low.toFixed(2)}, C: ${close.toFixed(2)}, Vol: ${volume}`);
                        }
                    }
                }
                if (fetchFullDay) {
                    console.log(`[DB INSERT] 💾 Inserted/Updated full day candles for ${symbol.padEnd(12)}`);
                }
            }
        } catch (err) {
            errorCount++;
            console.error(`[DB INSERT ERROR] ❌ Symbol: ${symbol} | Error:`, err.message);
        }

        if (i < stocks.length - 1) {
            await sleep(200);
        }
    }

    const endTimeMs = Date.now();
    const endNow = new Date(endTimeMs);
    const endTimestampStr = formatISTString(endNow);
    const durationSeconds = ((endTimeMs - startTimeMs) / 1000).toFixed(3);

    console.log(`\n================================================================================`);
    console.log(`[CRON CLOSED] 🔴 Dynamic 5m Live Candle Ingestor Execution Completed`);
    console.log(`- Closed Timestamp : ${endTimestampStr} (${endNow.toLocaleTimeString('en-IN')})`);
    console.log(`- Execution Time   : ${durationSeconds} seconds`);
    console.log(`- Target Candle    : ${fetchFullDay ? "FULL DAY INGESTION" : targetDatetimeStr}`);
    console.log(`- Total DB Rows    : ${insertedCount} inserted/updated, ${errorCount} errors`);
    console.log(`================================================================================\n`);
}

/**
 * Initializes Cron Job Scheduler
 */
async function startCronScheduler() {
    await ensureHistoricalCandles5mTable();

    // Cron Expression: Runs at 10 seconds past every 5th minute during market hours (09:00 AM - 03:59 PM Mon-Fri)
    // node-cron syntax with 6 fields: 'second minute hour day-of-month month day-of-week'
    const cronSchedule = "10 */5 9-15 * * 1-5";

    console.log(`\n[Dynamic5m Scheduler] Initializing cron job schedule: "${cronSchedule}"`);
    console.log(`[Dynamic5m Scheduler] Service will fire automatically at 10s past every 5m boundary (e.g. 12:20:10 PM IST)...`);

    cron.schedule(cronSchedule, async () => {
        try {
            await fetchAndInsertDynamic5mCandle(false, false);
        } catch (err) {
            console.error("[CRON FATAL ERROR]:", err);
        }
    });
}

// CLI Execution flags
const isFullDay = process.argv.includes("--full-day") || process.argv.includes("--all");
const isNow = process.argv.includes("--now") || process.argv.includes("--force") || isFullDay;

if (isNow) {
    ensureHistoricalCandles5mTable().then(() => fetchAndInsertDynamic5mCandle(true, isFullDay)).then(() => process.exit(0));
} else {
    startCronScheduler();
}
