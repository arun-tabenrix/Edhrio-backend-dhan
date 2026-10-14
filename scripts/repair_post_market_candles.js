require("dotenv").config();

const { sequelize } = require("../models");
const { login } = require("../services/authService");
const { fetchTop200Stocks } = require("../services/stockService");
const { runPostMarketCandleRepair } = require("../services/postMarketCandleRepairService");
const { getIstPartsFromMs } = require("../services/marketCalendar");

const DEFAULT_LOOP_INTERVAL_MS = 5 * 60 * 1000;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function parseArgs() {
    const args = {
        dateStr: getIstPartsFromMs(Date.now()).dateStr,
        loop: false,
        intervalMs: DEFAULT_LOOP_INTERVAL_MS,
        maxRuns: 0,
    };

    process.argv.slice(2).forEach(arg => {
        if (arg === "--loop" || arg === "--watch") {
            args.loop = true;
            return;
        }

        const match = arg.match(/^--([^=]+)=(.*)$/);
        if (!match) return;

        const key = match[1];
        const value = match[2];

        if (key === "date") args.dateStr = value.slice(0, 10);
        if (key === "interval-ms") args.intervalMs = Number(value) || DEFAULT_LOOP_INTERVAL_MS;
        if (key === "max-runs") args.maxRuns = Number(value) || 0;
    });

    return args;
}

function isComplete(summary) {
    return Boolean(
        summary &&
        !summary.skipped &&
        !summary.rateLimited &&
        summary.checked > 0 &&
        summary.incomplete === 0
    );
}

function printResult(summary, runNumber) {
    const prefix = `[ManualPostMarketRepair] Run ${runNumber}`;

    if (!summary || summary.skipped) {
        console.log(`${prefix}: SKIPPED - ${summary?.reason || "unknown_reason"}`);
        return false;
    }

    console.log(
        `${prefix}: checked=${summary.checked}, complete=${summary.alreadyComplete}, ` +
        `repaired=${summary.repaired}, incomplete=${summary.incomplete}, ` +
        `saved=${summary.saved}, removedPlaceholders=${summary.removedPlaceholders}, ` +
        `rateLimited=${Boolean(summary.rateLimited)}`
    );

    if (isComplete(summary)) {
        console.log(`[ManualPostMarketRepair] COMPLETE: ${summary.dateStr} all checked stocks are complete.`);
        return true;
    }

    if (summary.rateLimited) {
        console.log(`[ManualPostMarketRepair] INCOMPLETE: Angel rate limit hit. Run again after a few minutes.`);
    } else {
        console.log(`[ManualPostMarketRepair] INCOMPLETE: ${summary.incomplete} stock(s) still have missing/unrepairable candles.`);
    }

    return false;
}

async function main() {
    const args = parseArgs();

    console.log(`[ManualPostMarketRepair] Target date: ${args.dateStr}`);
    console.log("[ManualPostMarketRepair] Loading Angel master stock list...");
    await fetchTop200Stocks();

    console.log("[ManualPostMarketRepair] Preparing Angel session...");
    const loginResult = await login();
    if (!loginResult?.status) {
        throw new Error("Angel One login/session failed.");
    }

    let runNumber = 0;
    while (true) {
        runNumber += 1;
        console.log(`[ManualPostMarketRepair] Starting repair run ${runNumber}...`);

        const summary = await runPostMarketCandleRepair({
            dateStr: args.dateStr,
            force: true,
        });

        const complete = printResult(summary, runNumber);
        if (complete || !args.loop) break;
        if (args.maxRuns > 0 && runNumber >= args.maxRuns) break;

        console.log(`[ManualPostMarketRepair] Waiting ${Math.round(args.intervalMs / 1000)}s before next run...`);
        await sleep(args.intervalMs);
    }
}

main()
    .catch(err => {
        console.error("[ManualPostMarketRepair] FAILED:", err.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await sequelize.close().catch(() => {});
    });
