require("dotenv").config();

const { sequelize } = require("../models");
const { login } = require("../services/authService");
const { fetchTop200Stocks } = require("../services/stockService");
const smartApi = require("../services/smartApi");
const store = require("../services/marketStore");

const DELAY_MS = 1200; // 1.2s delay between stock API calls to observe rate limits

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function printUsage() {
    console.log(`
===================================================================
                KLYPTO CUSTOM RANGE BACKFILL SCRIPT
===================================================================
Usage:
  node scripts/backfill_custom_range.js --from=YYYY-MM-DD --to=YYYY-MM-DD [options]

Required Options:
  --from=YYYY-MM-DD    Start date (e.g. --from=2026-08-01)
  --to=YYYY-MM-DD      End date (e.g. --to=2026-08-31)

Optional Options:
  --interval=INTERVAL  Interval: FIVE_MINUTE (default), ONE_MINUTE, 5m, 1m, FIFTEEN_MINUTE
  --symbol=SYMBOL      Backfill single stock (e.g. --symbol=RELIANCE). If omitted, backfills all 206 stocks.
  --help               Display this help guide

Examples:
  # Backfill 5-minute candles directly into 'historical_candles5m' for all 206 stocks:
  node scripts/backfill_custom_range.js --from=2026-08-01 --to=2026-08-31

  # Backfill RELIANCE only:
  node scripts/backfill_custom_range.js --from=2026-08-24 --to=2026-08-31 --symbol=RELIANCE

===================================================================
`);
}

function parseArgs() {
    const args = {
        fromDate: null,
        toDate: null,
        interval: "FIVE_MINUTE",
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
        if (key === "interval") {
            const intervalMap = {
                "1": "ONE_MINUTE", "1m": "ONE_MINUTE", "one_minute": "ONE_MINUTE",
                "3": "THREE_MINUTE", "3m": "THREE_MINUTE", "three_minute": "THREE_MINUTE",
                "5": "FIVE_MINUTE", "5m": "FIVE_MINUTE", "five_minute": "FIVE_MINUTE",
                "15": "FIFTEEN_MINUTE", "15m": "FIFTEEN_MINUTE", "fifteen_minute": "FIFTEEN_MINUTE",
                "30": "THIRTY_MINUTE", "30m": "THIRTY_MINUTE", "thirty_minute": "THIRTY_MINUTE",
                "60": "ONE_HOUR", "1h": "ONE_HOUR", "one_hour": "ONE_HOUR",
                "day": "ONE_DAY", "1d": "ONE_DAY", "one_day": "ONE_DAY"
            };
            args.interval = intervalMap[value.toLowerCase()] || value.toUpperCase();
        }
    });

    return args;
}

/**
 * Directly formats candles with IST wall-clock strings and performs batch upsert into 'historical_candles5m'
 */
async function insertDirectToHistoricalTable(symbol, candles) {
    if (!candles || candles.length === 0) return 0;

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

        // Convert UTC timestamp to IST wall-clock string (YYYY-MM-DD HH:mm:ss)
        const d = new Date(ts);
        const istDate = new Date(d.getTime() + (5.5 * 60 * 60 * 1000));
        const year = istDate.getUTCFullYear();
        const month = String(istDate.getUTCMonth() + 1).padStart(2, "0");
        const day = String(istDate.getUTCDate()).padStart(2, "0");
        const hours = String(istDate.getUTCHours()).padStart(2, "0");
        const minutes = String(istDate.getUTCMinutes()).padStart(2, "0");
        const seconds = String(istDate.getUTCSeconds()).padStart(2, "0");
        const datetimeIst = `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;

        // Omit post-market settlement ticks at 15:30:00 for standard 5-minute market sessions
        const hNum = Number(hours);
        const mNum = Number(minutes);
        if (hNum === 15 && mNum > 25) continue;

        // Omit non-5-minute aligned timestamps (e.g. 09:37:00)
        if (mNum % 5 !== 0) continue;

        values.push(`($${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++}, $${bindIdx++})`);
        binds.push(symbol, datetimeIst, open, high, low, close, volume);
    }

    if (values.length === 0) return 0;

    const BATCH_SIZE = 1000;
    let totalInserted = 0;

    for (let i = 0; i < values.length; i += BATCH_SIZE) {
        const batchValues = values.slice(i, i + BATCH_SIZE);
        const batchBinds = binds.slice(i * 7, (i + BATCH_SIZE) * 7);

        const reindexedValues = batchValues.map((_, idx) => {
            const start = idx * 7 + 1;
            return `($${start}, $${start + 1}, $${start + 2}, $${start + 3}, $${start + 4}, $${start + 5}, $${start + 6})`;
        });

        const sql = `
            INSERT INTO historical_candles5m (symbol, timestamp, open, high, low, close, volume)
            VALUES ${reindexedValues.join(", ")}
            ON CONFLICT (symbol, timestamp) DO UPDATE SET
                open = EXCLUDED.open,
                high = EXCLUDED.high,
                low = EXCLUDED.low,
                close = EXCLUDED.close,
                volume = EXCLUDED.volume;
        `;

        await sequelize.query(sql, { bind: batchBinds });
        totalInserted += batchValues.length;
    }

    return totalInserted;
}

/**
 * Fetches candles from Dhan API in 45-day chunks and inserts DIRECTLY into 'historical_candles5m'
 */
async function fetchAndInsertDirect(stock, fromDateStr, toDateStr, interval) {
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
            interval: interval,
            fromdate: fStr,
            todate: tStr,
            symbol: stock.name
        });

        if (response && response.status && response.data && response.data.length > 0) {
            const inserted = await insertDirectToHistoricalTable(stock.name, response.data);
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
    console.log("       KLYPTO DYNAMIC CUSTOM RANGE BACKFILL");
    console.log("=================================================");
    console.log(`- From Date    : ${fromDateStr}`);
    console.log(`- To Date      : ${toDateStr}`);
    console.log(`- Interval     : ${args.interval}`);
    console.log(`- Target       : ${args.symbol || "ALL 206 Stocks"}`);
    console.log(`- Target Table : 'historical_candles5m' ONLY (Direct IST)`);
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

    console.log(`[Backfill] Selected ${stocks.length} stock(s) for backfilling.`);

    let completed = 0;
    let failed = 0;
    let totalIstSynced = 0;

    for (let i = 0; i < stocks.length; i++) {
        const stock = stocks[i];
        const pct = (((i + 1) / stocks.length) * 100).toFixed(1);
        console.log(`[${i + 1}/${stocks.length}] [${pct}%] Backfilling ${stock.name} (${stock.token})...`);

        try {
            const count = await fetchAndInsertDirect(stock, fromDateStr, toDateStr, args.interval);
            console.log(`  -> Direct IST Insertion: ${count} records saved to 'historical_candles5m'.`);
            totalIstSynced += count;
            completed++;
        } catch (err) {
            console.error(`  -> Error: Failed ${stock.name}:`, err.message);
            failed++;
        }

        if (i < stocks.length - 1) {
            await sleep(DELAY_MS);
        }
    }

    const [totalHist] = await sequelize.query("SELECT COUNT(*) AS total FROM historical_candles5m");

    console.log("\n=================================================");
    console.log("[Backfill Complete Summary]");
    console.log(`- Stocks Checked : ${stocks.length}`);
    console.log(`- Succeeded      : ${completed}`);
    console.log(`- Failed         : ${failed}`);
    console.log(`- Total IST Rows : ${totalHist[0].total} in 'historical_candles5m'`);
    console.log("=================================================");

    process.exit(0);
}

main().catch(err => {
    console.error("\n[Fatal Backfill Error]:", err.message);
    process.exit(1);
});
