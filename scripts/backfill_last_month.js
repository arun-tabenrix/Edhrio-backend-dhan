require("dotenv").config();

const { sequelize } = require("../models");
const { login } = require("../services/authService");
const { fetchTop200Stocks } = require("../services/stockService");
const { getCandlesWithCache, formatDate } = require("../services/dbService");
const store = require("../services/marketStore");

const DELAY_MS = 1500; // 1.5 seconds between stocks to prevent API rate limits

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
    console.log("[Backfill] Preparing Angel/Dhan session...");
    const loginResult = await login();
    if (!loginResult?.status) {
        throw new Error("Login failed.");
    }

    console.log("[Backfill] Loading stock list...");
    await fetchTop200Stocks();

    const stocks = (store.stocks || []).filter(s => s && s.token && s.segment === "NSE");
    console.log(`[Backfill] Found ${stocks.length} stocks to backfill.`);

    if (stocks.length === 0) {
        throw new Error("No NSE stocks found in store.");
    }

    // Define date range: last 31 days to ensure full 1-month coverage
    const now = new Date();
    const past = new Date();
    past.setDate(now.getDate() - 31);

    const fromDateStr = formatDate(past, "09:15", "FIVE_MINUTE");
    const toDateStr = formatDate(now, "15:15", "FIVE_MINUTE");

    console.log(`[Backfill] Date range: ${fromDateStr} to ${toDateStr} (last 31 days)`);
    console.log(`[Backfill] Starting backfill for ${stocks.length} stocks...`);

    let completed = 0;
    let failed = 0;

    for (let i = 0; i < stocks.length; i++) {
        const stock = stocks[i];
        const pct = ((i / stocks.length) * 100).toFixed(1);
        console.log(`\n[${i + 1}/${stocks.length}] [${pct}%] Backfilling ${stock.name} (Token: ${stock.token})...`);

        try {
            // forceApi = true to force fetching fresh data from Dhan and caching it in local Candles table
            const result = await getCandlesWithCache(
                stock.name,
                stock.token,
                "NSE",
                "FIVE_MINUTE",
                fromDateStr,
                toDateStr,
                null,
                true // forceApi
            );

            const count = result?.data ? result.data.length : 0;
            console.log(`[Success] ${stock.name}: Fetched/Cached ${count} candles from Dhan API.`);
            completed++;
        } catch (err) {
            console.error(`[Error] Failed to backfill ${stock.name}:`, err.message);
            failed++;
        }

        // Throttle request
        await sleep(DELAY_MS);
    }

    console.log("\n=================================================");
    console.log("[Backfill Summary]");
    console.log(`- Total Checked: ${stocks.length}`);
    console.log(`- Completed: ${completed}`);
    console.log(`- Failed: ${failed}`);
    console.log("=================================================\n");
}

main()
    .catch(err => {
        console.error("[Backfill Critical Error]:", err.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await sequelize.close().catch(() => {});
    });
