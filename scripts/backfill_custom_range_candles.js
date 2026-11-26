require("dotenv").config();

const { sequelize } = require("../models");
const { login } = require("../services/authService");
const { fetchTop200Stocks } = require("../services/stockService");
const smartApi = require("../services/smartApi");
const store = require("../services/marketStore");

const DELAY_MS = 1200; // 1.2s delay between stock API calls to observe rate limits
const INTERVAL = "ONE_MINUTE"; // Strictly dedicated to 1-minute candle ingestion

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function printUsage() {
    console.log(`
===================================================================
      KLYPTO 1-MINUTE CUSTOM RANGE BACKFILL SCRIPT (CANDLES)
===================================================================
Usage:
  node scripts/backfill_custom_range_candles.js --from=YYYY-MM-DD --to=YYYY-MM-DD [options]

Required Options:
  --from=YYYY-MM-DD    Start date (e.g. --from=2026-11-20)
  --to=YYYY-MM-DD      End date (e.g. --to=2026-11-23)

Optional Options:
  --symbol=SYMBOL      Backfill single stock (e.g. --symbol=RELIANCE). If omitted, backfills all 206 stocks.
  --help               Display this help guide

Notes:
  - This script is EXCLUSIVELY dedicated to 1-Minute ('ONE_MINUTE') candles.
  - Target table: 'candles' (PostgreSQL).

Examples:
  # Backfill 1-minute candles for all 206 stocks:
  node scripts/backfill_custom_range_candles.js --from=2026-11-20 --to=2026-11-20

  # Backfill RELIANCE only:
  node scripts/backfill_custom_range_candles.js --from=2026-11-20 --to=2026-11-20 --symbol=RELIANCE
===================================================================
`);
}

function parseArgs() {
    const args = {
        fromDate: null,
        toDate: null,
        symbol: null,
        showHelp: false,
    };

    process.argv.slice(2).forEach(arg => {
        if (arg === "--help" || arg === "-h") {
            args.showHelp = true;
            return;
        }

        const match = arg.match(/^--([^=]+)=(.*)$/);
        if (!match) return;

        const key = match[1].toLowerCase();
        const value = match[2].trim();

        if (key === "from" || key === "fromdate") args.fromDate = value;
        if (key === "to" || key === "todate") args.toDate = value;
        if (key === "symbol" || key === "stock") args.symbol = value.toUpperCase();
    });

    return args;
}

/**
 * Validates, formats, and performs batch upsert directly into 'candles' table for 1-minute candles.
 */
async function insertDirectToCandlesTable(stock, candles) {
    if (!candles || candles.length === 0) return 0;

    const symbol = stock.name.toUpperCase();
    if (!symbol || /^\d+$/.test(symbol)) {
        console.warn(`[Backfill] Skipping invalid numeric symbol: ${symbol}`);
        return 0;
    }
    const token = String(stock.token);
    const exchange = stock.segment || "NSE";

    const values = [];
    const binds = [];
    let bindIdx = 1;

    for (const c of candles) {
        const ts = Array.isArray(c) ? c[0] : c.timestamp;
        const open = Array.isArray(c) ? c[1] : c.open;
        const high = Array.isArray(c) ? c[2] : c.high;
        const low = Array.isArray(c) ? c[3] : c.low;
        const close = Array.isArray(c) ? c[4] : c.close;
        const rawVolume = Array.isArray(c) ? c[5] : c.volume;

        if (!ts || rawVolume === null || rawVolume === undefined || isNaN(Number(rawVolume))) continue;
        const volume = Math.abs(Number(rawVolume));

        const d = (ts instanceof Date) ? ts : new Date(ts);
        if (isNaN(d.getTime())) continue;

        // Inspect IST wall-clock hours/minutes for standard market session alignment (09:15 to 15:29)
        const istDate = new Date(d.getTime() + (5.5 * 60 * 60 * 1000));
        const hours = istDate.getUTCHours();
        const minutes = istDate.getUTCMinutes();

        // Omit out-of-market ticks (Regular NSE market hours: 09:15 - 15:30)
        if (hours < 9 || (hours === 9 && minutes < 15)) continue;
        if (hours > 15 || (hours === 15 && minutes >= 30)) continue;

        const isoTimestamp = d.toISOString();

        values.push(`($${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, NOW(), NOW())`);
        binds.push(symbol, token, exchange, INTERVAL, isoTimestamp, open, high, low, close, volume);
    }

    if (values.length === 0) return 0;

    const BATCH_SIZE = 500;
    let totalInserted = 0;

    for (let i = 0; i < values.length; i += BATCH_SIZE) {
        const batchValues = values.slice(i, i + BATCH_SIZE);
        const batchBinds = binds.slice(i * 10, (i + BATCH_SIZE) * 10);

        const reindexedValues = batchValues.map((_, idx) => {
            const start = idx * 10 + 1;
            return `($${start}, $${start + 1}, $${start + 2}, $${start + 3}, $${start + 4}, $${start + 5}, $${start + 6}, $${start + 7}, $${start + 8}, $${start + 9}, NOW(), NOW())`;
        });

        const sql = `
            INSERT INTO candles (symbol, token, exchange, interval, timestamp, open, high, low, close, volume, "createdAt", "updatedAt")
            VALUES ${reindexedValues.join(", ")}
            ON CONFLICT (symbol, exchange, interval, timestamp) DO UPDATE SET
                token = EXCLUDED.token,
                open = EXCLUDED.open,
                high = EXCLUDED.high,
                low = EXCLUDED.low,
                close = EXCLUDED.close,
                volume = EXCLUDED.volume,
                "updatedAt" = NOW();
        `;

        await sequelize.query(sql, { bind: batchBinds });
        totalInserted += batchValues.length;
    }

    return totalInserted;
}

/**
 * Fetches 1-minute candles from Dhan API in 45-day chunks and inserts directly into 'candles'
 */
async function fetchAndInsertDirect(stock, fromDateStr, toDateStr) {
    const startDate = new Date(fromDateStr);
    const endDate = new Date(toDateStr);
    let currentStart = new Date(startDate);
    let totalStockCandles = 0;

    while (currentStart < endDate) {
        let currentEnd = new Date(currentStart);
        currentEnd.setDate(currentEnd.getDate() + 45);
        if (currentEnd > endDate) currentEnd = new Date(endDate);

        const fStr = `${currentStart.getFullYear()}-${String(currentStart.getMonth() + 1).padStart(2, "0")}-${String(currentStart.getDate()).padStart(2, "0")} 00:00`;
        const tStr = `${currentEnd.getFullYear()}-${String(currentEnd.getMonth() + 1).padStart(2, "0")}-${String(currentEnd.getDate()).padStart(2, "0")} 23:59`;

        const response = await smartApi.getCandleData({
            exchange: "NSE",
            symboltoken: stock.token,
            interval: INTERVAL,
            fromdate: fStr,
            todate: tStr,
            symbol: stock.name
        });

        if (response && response.status && response.data && response.data.length > 0) {
            const inserted = await insertDirectToCandlesTable(stock, response.data);
            totalStockCandles += inserted;
        }

        currentStart = new Date(currentEnd);
        currentStart.setDate(currentStart.getDate() + 1);
        await new Promise(r => setTimeout(r, 500));
    }

    return totalStockCandles;
}

async function main() {
    const args = parseArgs();

    if (args.showHelp) {
        printUsage();
        process.exit(0);
    }

    if (!args.fromDate || !args.toDate) {
        console.error("\n[Error] Missing required arguments --from and --to.\n");
        printUsage();
        process.exit(1);
    }

    const fromDateStr = `${args.fromDate} 09:15`;
    const toDateStr = `${args.toDate} 15:30`;

    console.log("=================================================");
    console.log("   KLYPTO 1-MINUTE CUSTOM RANGE BACKFILL (CANDLES)");
    console.log("=================================================");
    console.log(`- From Date    : ${fromDateStr}`);
    console.log(`- To Date      : ${toDateStr}`);
    console.log(`- Interval     : ${INTERVAL} (Dedicated 1-Minute)`);
    console.log(`- Target       : ${args.symbol || "ALL 206 Stocks"}`);
    console.log(`- Target Table : 'candles'`);
    console.log("=================================================\n");

    console.log("[Backfill] Authenticating Dhan Session...");
    const loginResult = await login();
    if (!loginResult?.status) {
        throw new Error("Dhan login failed. Check DHAN_ACCESS_TOKEN in .env.");
    }

    console.log("[Backfill] Loading master stock list...");
    await fetchTop200Stocks();

    let stocks = (store.stocks || []).filter(s => s && s.token && s.segment === "NSE");
    if (args.symbol) {
        stocks = stocks.filter(s => s.name === args.symbol || s.userCode === args.symbol);
        if (stocks.length === 0) {
            const token = store.symbolToTokenMaster[args.symbol];
            if (token) {
                stocks = [{ name: args.symbol, token: token, segment: "NSE" }];
            } else {
                throw new Error(`Symbol '${args.symbol}' not found in stock master.`);
            }
        }
    }

    console.log(`[Backfill] Selected ${stocks.length} stock(s) for 1-minute backfilling.`);

    let completed = 0;
    let failed = 0;
    let totalCandlesSynced = 0;

    for (let i = 0; i < stocks.length; i++) {
        const stock = stocks[i];
        const pct = (((i + 1) / stocks.length) * 100).toFixed(1);
        console.log(`[${i + 1}/${stocks.length}] [${pct}%] Backfilling 1M for ${stock.name} (${stock.token})...`);

        try {
            const count = await fetchAndInsertDirect(stock, fromDateStr, toDateStr);
            console.log(`  -> Direct Insertion: ${count} 1-minute records saved to 'candles'.`);
            totalCandlesSynced += count;
            completed++;
        } catch (err) {
            console.error(`  -> Error: Failed ${stock.name}:`, err.message);
            failed++;
        }

        if (i < stocks.length - 1) {
            await sleep(DELAY_MS);
        }
    }

    const [totalCandles] = await sequelize.query(`
        SELECT COUNT(*) AS total 
        FROM candles 
        WHERE interval = :interval AND exchange = 'NSE'
    `, { replacements: { interval: INTERVAL } });

    console.log("\n=================================================");
    console.log("[1-Minute Backfill Complete Summary]");
    console.log(`- Stocks Checked : ${stocks.length}`);
    console.log(`- Succeeded      : ${completed}`);
    console.log(`- Failed         : ${failed}`);
    console.log(`- Interval       : ${INTERVAL}`);
    console.log(`- Total 1M Rows  : ${totalCandles[0].total} in 'candles' table`);
    console.log("=================================================");

    process.exit(0);
}

main().catch(err => {
    console.error("\n[Fatal Backfill Error]:", err.message);
    process.exit(1);
});
