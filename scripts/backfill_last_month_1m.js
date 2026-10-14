require("dotenv").config();

const { sequelize } = require("../models");
const { login } = require("../services/authService");
const { fetchTop200Stocks } = require("../services/stockService");
const { getCandlesWithCache, formatDate } = require("../services/dbService");
const store = require("../services/marketStore");

const DELAY_MS = 1500; // 1.5 seconds delay between stocks to respect Dhan API rate limits

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
    console.log("[Backfill 1M] Preparing Dhan session...");
    const loginResult = await login();
    if (!loginResult?.status) {
        throw new Error("Login failed.");
    }

    console.log("[Backfill 1M] Loading stock list...");
    await fetchTop200Stocks();

    const stocks = (store.stocks || []).filter(s => s && s.token && s.segment === "NSE");
    console.log(`[Backfill 1M] Found ${stocks.length} stocks to backfill for 1-MINUTE interval.`);

    if (stocks.length === 0) {
        throw new Error("No NSE stocks found in store.");
    }

    // Date range: last 31 days
    const now = new Date();
    const past = new Date();
    past.setDate(now.getDate() - 31);

    const fromDateStr = formatDate(past, "09:15", "ONE_MINUTE");
    const toDateStr = formatDate(now, "15:15", "ONE_MINUTE");

    console.log(`[Backfill 1M] Date range: ${fromDateStr} to ${toDateStr} (last 31 days, ONE_MINUTE)`);
    console.log(`[Backfill 1M] Starting 1-minute backfill for ${stocks.length} stocks...`);

    let completed = 0;
    let failed = 0;

    for (let i = 0; i < stocks.length; i++) {
        const stock = stocks[i];
        const pct = ((i / stocks.length) * 100).toFixed(1);
        console.log(`\n[${i + 1}/${stocks.length}] [${pct}%] Backfilling 1M for ${stock.name} (Token: ${stock.token})...`);

        try {
            const result = await getCandlesWithCache(
                stock.name,
                stock.token,
                "NSE",
                "ONE_MINUTE",
                fromDateStr,
                toDateStr,
                null,
                true // forceApi = true
            );

            const count = result?.data ? result.data.length : 0;
            console.log(`[Success 1M] ${stock.name}: Fetched/Cached ${count} ONE_MINUTE candles.`);
            completed++;
        } catch (err) {
            console.error(`[Error 1M] Failed to backfill ${stock.name}:`, err.message);
            failed++;
        }

        await sleep(DELAY_MS);
    }

    console.log("\n=================================================");
    console.log("[1-Minute Backfill Summary]");
    console.log(`- Total Checked: ${stocks.length}`);
    console.log(`- Completed: ${completed}`);
    console.log(`- Failed: ${failed}`);
    console.log("=================================================\n");
}

main()
    .catch(err => {
        console.error("[Backfill 1M Critical Error]:", err.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await sequelize.close().catch(() => {});
    });
