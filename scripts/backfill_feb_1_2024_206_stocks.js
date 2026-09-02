require("dotenv").config();

const smartApi = require("../services/smartApi");
const { Op } = require("sequelize");
const { login } = require("../services/authService");
const { fetchTop200Stocks } = require("../services/stockService");
const store = require("../services/marketStore");
const { Candle, sequelize } = require("../models");
const {
    getExpectedIntradaySlots,
    getIstPartsFromMs,
    getNseSessionForDate,
    isIntradayTimestampAllowed,
    minutesToHHMM,
} = require("../services/marketCalendar");

const TARGET_DATE = "2026-08-04";
const EXCHANGE = "NSE";
const DEFAULT_INTERVAL = "FIVE_MINUTE";
const API_GAP_MS = 1250;
const MAX_API_RETRIES = 5;
const BULK_BATCH_SIZE = 1000;
const INDEX_SYMBOLS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"]);

const INTERVAL_MINUTES = {
    ONE_MINUTE: 1,
    THREE_MINUTE: 3,
    FIVE_MINUTE: 5,
    TEN_MINUTE: 10,
    FIFTEEN_MINUTE: 15,
    THIRTY_MINUTE: 30,
    ONE_HOUR: 60,
};

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseCliArgs() {
    const args = {};
    process.argv.slice(2).forEach((arg) => {
        if (arg === "--force") args.force = true;
        else if (arg === "--dry-run") args.dryRun = true;
        else if (arg === "--fresh-login") args.freshLogin = true;
        else {
            const match = arg.match(/^--([^=]+)=(.*)$/);
            if (match) args[match[1]] = match[2];
        }
    });
    return args;
}

function normalizeInterval(value) {
    const intervalMap = {
        "1": "ONE_MINUTE",
        "1m": "ONE_MINUTE",
        "3": "THREE_MINUTE",
        "3m": "THREE_MINUTE",
        "5": "FIVE_MINUTE",
        "5m": "FIVE_MINUTE",
        "10": "TEN_MINUTE",
        "10m": "TEN_MINUTE",
        "15": "FIFTEEN_MINUTE",
        "15m": "FIFTEEN_MINUTE",
        "30": "THIRTY_MINUTE",
        "30m": "THIRTY_MINUTE",
        "60": "ONE_HOUR",
        "1h": "ONE_HOUR",
    };
    return intervalMap[String(value || DEFAULT_INTERVAL).toLowerCase()] || String(value || DEFAULT_INTERVAL).toUpperCase();
}

function istDateTimeToUtc(dateStr, timeStr) {
    const [yyyy, mm, dd] = dateStr.split("-").map(Number);
    const [hh, min] = timeStr.split(":").map(Number);
    return new Date(Date.UTC(yyyy, mm - 1, dd, hh, min, 0) - (5.5 * 60 * 60 * 1000));
}

function formatIst(timestamp) {
    const ms = new Date(timestamp).getTime();
    const { dateStr, hours, minutes } = getIstPartsFromMs(ms);
    return `${dateStr} ${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function parseAngelTimestamp(rawTs) {
    if (rawTs instanceof Date) return rawTs;
    if (typeof rawTs === "string" && !rawTs.includes("T") && !rawTs.includes("Z") && !rawTs.includes("+")) {
        return new Date(`${rawTs} +05:30`);
    }
    return new Date(rawTs);
}

function normalizeAngelCandle(raw, stock, interval, expectedSlotSet) {
    const timestamp = parseAngelTimestamp(raw[0]);
    if (Number.isNaN(timestamp.getTime())) return null;
    if (!expectedSlotSet.has(timestamp.getTime())) return null;
    if (!isIntradayTimestampAllowed(timestamp, EXCHANGE, interval)) return null;

    const item = {
        symbol: stock.name,
        token: String(stock.token),
        exchange: EXCHANGE,
        interval,
        timestamp,
        open: Number(raw[1]),
        high: Number(raw[2]),
        low: Number(raw[3]),
        close: Number(raw[4]),
        volume: Number(raw[5]),
    };

    if (item.open <= 0 || item.high <= 0 || item.low <= 0 || item.close <= 0) return null;
    if (item.high < item.low || item.high < item.open || item.high < item.close) return null;
    if (item.low > item.open || item.low > item.close) return null;
    //if (!Number.isFinite(item.volume) || item.volume <= 0) return null;

    item.volume = Math.trunc(item.volume);
    return item;
}

function isIndexLikeStock(stock) {
    const names = [
        stock.name,
        stock.userCode,
        stock.actualSymbol,
        stock.fullName,
    ]
        .filter(Boolean)
        .map((value) => String(value).replace("-EQ", "").toUpperCase());

    return names.some((name) => INDEX_SYMBOLS.has(name));
}

function getPlanSlotMs(timestamp, plan) {
    const ms = timestamp instanceof Date ? timestamp.getTime() : new Date(timestamp).getTime();
    const parts = getIstPartsFromMs(ms);
    if (parts.dateStr !== TARGET_DATE) return null;

    const offsetMinutes = parts.totalMinutes - plan.session.openMinutes;
    if (offsetMinutes < 0) return null;

    const slotMinutes = plan.session.openMinutes + (Math.floor(offsetMinutes / plan.intervalMinutes) * plan.intervalMinutes);
    if (slotMinutes > plan.session.closeMinutes - plan.intervalMinutes) return null;

    return istDateTimeToUtc(TARGET_DATE, minutesToHHMM(slotMinutes)).getTime();
}

function aggregateOneMinuteFallback(rawCandles, stock, plan) {
    const oneMinuteExpectedSlotSet = new Set(
        getExpectedIntradaySlots(TARGET_DATE, 1, plan.closeUtc).map((slot) => slot.timestamp.getTime())
    );
    const grouped = new Map();

    rawCandles.forEach((raw) => {
        const minuteCandle = normalizeAngelCandle(raw, stock, "ONE_MINUTE", oneMinuteExpectedSlotSet);
        if (!minuteCandle) return;

        const slotMs = getPlanSlotMs(minuteCandle.timestamp, plan);
        if (!slotMs || !plan.expectedSlotSet.has(slotMs)) return;

        if (!grouped.has(slotMs)) grouped.set(slotMs, []);
        grouped.get(slotMs).push(minuteCandle);
    });

    const aggregated = [];
    grouped.forEach((rows, slotMs) => {
        rows.sort((a, b) => a.timestamp - b.timestamp);
        const uniqueRows = new Map(rows.map((row) => [row.timestamp.getTime(), row]));
        const candles = Array.from(uniqueRows.values()).sort((a, b) => a.timestamp - b.timestamp);
        if (candles.length !== plan.intervalMinutes) return;

        aggregated.push({
            symbol: stock.name,
            token: String(stock.token),
            exchange: EXCHANGE,
            interval: plan.interval,
            timestamp: new Date(Number(slotMs)),
            open: Number(candles[0].open),
            high: Math.max(...candles.map((c) => Number(c.high))),
            low: Math.min(...candles.map((c) => Number(c.low))),
            close: Number(candles[candles.length - 1].close),
            volume: candles.reduce((sum, candle) => sum + Number(candle.volume || 0), 0),
        });
    });

    return aggregated.sort((a, b) => a.timestamp - b.timestamp);
}

async function fillMissingFromOneMinute(stock, plan, uniqueCandles) {
    if (plan.interval === "ONE_MINUTE" || plan.intervalMinutes <= 1) {
        return { raw: 0, aggregated: 0, added: 0 };
    }

    const missingSlotSet = new Set(
        Array.from(plan.expectedSlotSet).filter((slotMs) => !uniqueCandles.has(slotMs))
    );
    if (!missingSlotSet.size) return { raw: 0, aggregated: 0, added: 0 };

    await sleep(API_GAP_MS);
    try {
        const rawOneMinute = await fetchCandleChunk(stock, "ONE_MINUTE", plan.fromDateTime, plan.toDateTime);
        const aggregated = aggregateOneMinuteFallback(rawOneMinute, stock, plan);
        let added = 0;

        aggregated.forEach((candle) => {
            const slotMs = candle.timestamp.getTime();
            if (missingSlotSet.has(slotMs) && !uniqueCandles.has(slotMs)) {
                uniqueCandles.set(slotMs, candle);
                added += 1;
            }
        });

        console.log(
            `[Fallback] ${stock.name}: one-minute raw=${rawOneMinute.length}, ` +
            `aggregated=${aggregated.length}, added=${added}`
        );

        return { raw: rawOneMinute.length, aggregated: aggregated.length, added };
    } catch (err) {
        console.warn(`[Fallback] ${stock.name}: one-minute repair failed: ${err.message}`);
        return { raw: 0, aggregated: 0, added: 0, error: err.message };
    }
}

async function fetchCandleChunk(stock, interval, fromDateTime, toDateTime, attempt = 1) {
    const params = {
        exchange: EXCHANGE,
        symboltoken: String(stock.token),
        interval,
        fromdate: fromDateTime,
        todate: toDateTime,
    };

    console.log(`[AngelOne] ${stock.name} (${stock.token}) ${interval} ${fromDateTime} -> ${toDateTime} attempt=${attempt}`);

    let response;
    try {
        response = await smartApi.getCandleData(params);
    } catch (err) {
        response = { status: false, message: err.message };
    }

    const message = String(response?.message || response?.data || "");
    const invalidToken = (
        String(response?.status) === "403" ||
        response?.errorcode === "AB1004" ||
        response?.errorCode === "AG8003" ||
        message.toLowerCase().includes("invalid token") ||
        message.toLowerCase().includes("token missing")
    );
    const rateLimited = (
        message.toLowerCase().includes("exceeding access rate") ||
        response?.errorcode === "AG8001"
    );

    if ((invalidToken || rateLimited || !response?.status) && attempt < MAX_API_RETRIES) {
        if (invalidToken) {
            console.warn(`[AngelOne] ${stock.name}: token invalid/expired, refreshing login...`);
            await login(true);
        }

        const backoffMs = rateLimited ? attempt * 3500 : attempt * 1500;
        console.warn(`[AngelOne] ${stock.name}: retrying after ${backoffMs}ms. Response=${JSON.stringify(response)}`);
        await sleep(backoffMs);
        return fetchCandleChunk(stock, interval, fromDateTime, toDateTime, attempt + 1);
    }

    if (!response?.status || !Array.isArray(response.data)) {
        throw new Error(`Angel One returned no valid data: ${JSON.stringify(response)}`);
    }

    return response.data;
}

async function upsertCandles(candles) {
    if (!candles.length) return 0;

    let saved = 0;
    for (let i = 0; i < candles.length; i += BULK_BATCH_SIZE) {
        const batch = candles.slice(i, i + BULK_BATCH_SIZE);
        await Candle.bulkCreate(batch, {
            updateOnDuplicate: ["token", "open", "high", "low", "close", "volume", "updatedAt"],
        });
        saved += batch.length;
    }
    return saved;
}

async function auditStock(stock, interval, openUtc, closeUtc, expectedSlotSet) {
    const rows = await Candle.findAll({
        where: {
            symbol: stock.name,
            exchange: EXCHANGE,
            interval,
            timestamp: {
                [Op.gte]: openUtc,
                [Op.lt]: closeUtc,
            },
        },
        attributes: ["timestamp", "open", "high", "low", "close", "volume"],
        order: [["timestamp", "ASC"]],
        raw: true,
    });

    const seen = new Map();
    rows.forEach((row) => {
        const ts = new Date(row.timestamp).getTime();
        seen.set(ts, (seen.get(ts) || 0) + 1);
    });

    const missing = Array.from(expectedSlotSet)
        .filter((ts) => !seen.has(ts))
        .map((ts) => formatIst(ts));

    const duplicates = Array.from(seen.entries())
        .filter(([, count]) => count > 1)
        .map(([ts, count]) => ({ time: formatIst(ts), count }));

    const zeroOrBad = rows.filter((row) =>
        Number(row.open) <= 0 ||
        Number(row.high) <= 0 ||
        Number(row.low) <= 0 ||
        Number(row.close) <= 0 ||
        Number(row.high) < Number(row.low) ||
        Number(row.high) < Number(row.open) ||
        Number(row.high) < Number(row.close) ||
        Number(row.low) > Number(row.open) ||
        Number(row.low) > Number(row.close) ||
        Number(row.volume) <= 0
    );

    return {
        count: rows.length,
        missing,
        duplicates,
        zeroOrBad,
    };
}

function pickStocks(args) {
    let stocks = (store.stocks || []).filter((stock) => stock.segment === EXCHANGE && !isIndexLikeStock(stock));
    const only = args.only
        ? new Set(args.only.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))
        : null;

    if (only) {
        stocks = stocks.filter((stock) =>
            only.has(String(stock.name).toUpperCase()) ||
            only.has(String(stock.userCode || "").toUpperCase()) ||
            only.has(String(stock.actualSymbol || "").replace("-EQ", "").toUpperCase())
        );
    }

    const unique = new Map();
    stocks.forEach((stock) => {
        if (stock.token && !unique.has(String(stock.token))) {
            unique.set(String(stock.token), stock);
        }
    });

    return Array.from(unique.values()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

async function processStock(stock, plan, args) {
    const before = await auditStock(stock, plan.interval, plan.openUtc, plan.closeUtc, plan.expectedSlotSet);
    if (!args.force && before.missing.length === 0 && before.zeroOrBad.length === 0 && before.count >= plan.expectedCount) {
        console.log(`[Skip] ${stock.name}: already complete (${before.count}/${plan.expectedCount})`);
        return { symbol: stock.name, skipped: true, before, after: before, upserted: 0, raw: 0, valid: 0 };
    }

    const raw = await fetchCandleChunk(stock, plan.interval, plan.fromDateTime, plan.toDateTime);
    const unique = new Map();
    raw.forEach((candle) => {
        const normalized = normalizeAngelCandle(candle, stock, plan.interval, plan.expectedSlotSet);
        if (normalized) unique.set(normalized.timestamp.getTime(), normalized);
    });

    const fallback = await fillMissingFromOneMinute(stock, plan, unique);
    const candles = Array.from(unique.values()).sort((a, b) => a.timestamp - b.timestamp);
    const upserted = args.dryRun ? 0 : await upsertCandles(candles);
    const after = args.dryRun
        ? before
        : await auditStock(stock, plan.interval, plan.openUtc, plan.closeUtc, plan.expectedSlotSet);

    console.log(
        `[Done] ${stock.name}: raw=${raw.length}, valid=${candles.length}, upserted=${upserted}, ` +
        `db=${after.count}/${plan.expectedCount}, missing=${after.missing.length}, bad=${after.zeroOrBad.length}`
    );

    return {
        symbol: stock.name,
        token: stock.token,
        skipped: false,
        raw: raw.length,
        valid: candles.length,
        fallback,
        upserted,
        before,
        after,
    };
}

async function main() {
    const args = parseCliArgs();
    const interval = normalizeInterval(args.interval || DEFAULT_INTERVAL);
    const intervalMinutes = INTERVAL_MINUTES[interval];
    if (!intervalMinutes) {
        throw new Error(`Unsupported intraday interval for this script: ${interval}`);
    }

    const session = getNseSessionForDate(TARGET_DATE);
    if (!session) {
        throw new Error(`${TARGET_DATE} is not configured as an NSE trading session.`);
    }

    const expectedSlots = getExpectedIntradaySlots(
        TARGET_DATE,
        intervalMinutes,
        istDateTimeToUtc(TARGET_DATE, session.close)
    );
    const expectedSlotSet = new Set(expectedSlots.map((slot) => slot.timestamp.getTime()));
    if (!expectedSlotSet.size) {
        throw new Error(`No expected ${interval} slots found for ${TARGET_DATE}.`);
    }

    const plan = {
        interval,
        intervalMinutes,
        session,
        fromDateTime: `${TARGET_DATE} ${session.open}`,
        toDateTime: `${TARGET_DATE} ${session.close}`,
        openUtc: istDateTimeToUtc(TARGET_DATE, session.open),
        closeUtc: istDateTimeToUtc(TARGET_DATE, session.close),
        expectedSlotSet,
        expectedCount: expectedSlotSet.size,
    };

    console.log(`[Start] ${TARGET_DATE} ${EXCHANGE} ${interval}`);
    console.log(`[Session] ${session.open} -> ${session.close}, expected candles per stock=${plan.expectedCount}`);
    console.log(`[Mode] dryRun=${Boolean(args.dryRun)}, force=${Boolean(args.force)}`);

    await login(Boolean(args.freshLogin));
    await fetchTop200Stocks();

    const stocks = pickStocks(args);
    const limit = args.limit ? Number(args.limit) : null;
    const selectedStocks = Number.isFinite(limit) && limit > 0 ? stocks.slice(0, limit) : stocks;
    if (!selectedStocks.length) {
        throw new Error("No NSE equity stocks found to backfill.");
    }

    console.log(`[Stocks] selected=${selectedStocks.length}, available=${stocks.length}`);

    const results = [];
    for (let i = 0; i < selectedStocks.length; i += 1) {
        const stock = selectedStocks[i];
        console.log(`\n[${i + 1}/${selectedStocks.length}] ${stock.name} (${stock.token})`);
        try {
            const result = await processStock(stock, plan, args);
            results.push(result);
        } catch (err) {
            console.error(`[Fail] ${stock.name}: ${err.stack || err.message}`);
            results.push({ symbol: stock.name, token: stock.token, failed: true, error: err.message });
        }
        await sleep(API_GAP_MS);
    }

    const failed = results.filter((r) => r.failed);
    const incomplete = results.filter((r) =>
        !r.failed &&
        !r.skipped &&
        (
            r.after.missing.length > 0 ||
            r.after.zeroOrBad.length > 0 ||
            r.after.count < plan.expectedCount
        )
    );

    const summary = {
        date: TARGET_DATE,
        exchange: EXCHANGE,
        interval,
        selectedStocks: selectedStocks.length,
        expectedCandlesPerStock: plan.expectedCount,
        skippedComplete: results.filter((r) => r.skipped).length,
        processed: results.filter((r) => !r.failed && !r.skipped).length,
        failedCount: failed.length,
        incompleteCount: incomplete.length,
        totalUpserted: results.reduce((sum, r) => sum + (r.upserted || 0), 0),
        failed: failed.map((r) => ({ symbol: r.symbol, token: r.token, error: r.error })),
        incomplete: incomplete.slice(0, 30).map((r) => ({
            symbol: r.symbol,
            token: r.token,
            dbCount: r.after.count,
            missingCount: r.after.missing.length,
            firstMissing: r.after.missing.slice(0, 10),
            badCount: r.after.zeroOrBad.length,
        })),
    };

    console.log("\n[Final Summary]");
    console.log(JSON.stringify(summary, null, 2));

    if (failed.length || incomplete.length) {
        process.exitCode = 1;
    }
}

main()
    .catch((err) => {
        console.error("[Backfill Feb 1 2024] Failed:", err.stack || err.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await sequelize.close();
    });
