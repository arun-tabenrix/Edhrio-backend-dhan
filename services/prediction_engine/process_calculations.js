const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const smartApi = require('../smartApi');
const store = require('../marketStore');
const db = require('./db');
const { getNseSessionForDate, minutesToHHMM, timeToMinutes, isNseTradingDate } = require('../marketCalendar');
const { generate_payload } = require('./calculate_parameters');

// DB query replaces HIST_FOLDER
const PREDICTION_INTERVAL_MINUTES = 5;

function getDatePart(datetime) {
    return String(datetime || '').split(' ')[0] || null;
}

function getTimePart(datetime) {
    return String(datetime || '').split(' ')[1] || null;
}

function buildSixCandlePayload(processed = []) {
    if (!Array.isArray(processed) || processed.length === 0) {
        throw new Error("Cannot build payload: no processed candles available");
    }
    const sorted = [...processed].sort((a, b) =>
        String(a.datetime).localeCompare(String(b.datetime))
    );
    const latestFive = sorted.slice(-5);
    const latest915 = [...sorted].reverse().find(row => {
        const match = String(row?.datetime || "").match(
            /[T\s](\d{2}):(\d{2})(?::\d{2})?/
        );
        return match && match[1] === "09" && match[2] === "15";
    });
    if (!latest915) {
        throw new Error("Cannot build payload: no historical 09:15 candle found");
    }
    const combinedByDatetime = new Map();
    for (const row of [...latestFive, latest915]) {
        combinedByDatetime.set(String(row.datetime), row);
    }
    return [...combinedByDatetime.values()].sort((a, b) =>
        String(a.datetime).localeCompare(String(b.datetime))
    );
}

function getLastStartTimeForSession(session) {
    return session ? session.closeMinutes - PREDICTION_INTERVAL_MINUTES : null;
}

function isPredictionTradingCandle(row, maxToDateStr = null) {
    const datetime = row?.datetime;
    const datePart = getDatePart(datetime);
    const timePart = getTimePart(datetime);
    if (!datePart || !timePart) return false;
    if (maxToDateStr && String(datetime) > `${maxToDateStr}:00`) return false;

    const session = getNseSessionForDate(datePart);
    if (!session) return false;

    const minute = timeToMinutes(timePart);
    const lastStartMinute = getLastStartTimeForSession(session);
    return minute >= session.openMinutes && minute <= lastStartMinute;
}

function filterPredictionTradingCandles(rows = [], maxToDateStr = null) {
    const filtered = [];
    let skipped = 0;

    for (const row of rows) {
        if (isPredictionTradingCandle(row, maxToDateStr)) {
            filtered.push(row);
        } else {
            skipped++;
        }
    }

    return { filtered, skipped };
}

function getPayloadBoundary(payload = []) {
    const first = payload[0] || null;
    const last = payload[payload.length - 1] || null;
    return {
        firstDateTime: first?.datetime || null,
        firstTime: getTimePart(first?.datetime),
        lastDateTime: last?.datetime || null,
        lastTime: getTimePart(last?.datetime),
    };
}

function validateTargetPayload(symbol, targetPayload, targetDateStr) {

    // We expect 5 recent candles + possibly 1 separate 09:15 candle.
    if (targetPayload.length < 5 || targetPayload.length > 6) {
        throw new Error(
            `Payload validation failed for ${symbol}: expected 5 or 6 unique candles, got ${targetPayload.length}`
        );
    }

    const { firstDateTime, lastDateTime } = getPayloadBoundary(targetPayload);

    // Confirm that the special 09:15 candle is present.
    const latest915 = targetPayload.find(row => {
        const match = String(row?.datetime || '').match(
            /[T\s](\d{2}):(\d{2})(?::\d{2})?/
        );

        return match && match[1] === '09' && match[2] === '15';
    });

    if (!latest915) {
        throw new Error(
            `Payload validation failed for ${symbol}: latest 09:15 candle is missing`
        );
    }

    // Body915_Avg must have been calculated from full historical data.
    if (
        latest915.Body915_Avg == null ||
        latest915.Body915_Avg === "NaN"
    ) {
        throw new Error(
            `Payload validation failed for ${symbol}: Body915_Avg is missing on ${latest915.datetime}`
        );
    }

    // Confirm that the latest candle is still the expected final candle.
    const lastSession = getNseSessionForDate(targetDateStr);
    const lastStartMinutes =
        lastSession.closeMinutes - PREDICTION_INTERVAL_MINUTES;

    const lastExpected =
        `${targetDateStr} ${minutesToHHMM(lastStartMinutes)}:00`;

    if (lastDateTime !== lastExpected) {
        throw new Error(
            `Payload validation failed for ${symbol}: last=${lastDateTime}, expected ${lastExpected}`
        );
    }

    // Check 5-minute continuity only among the latest 5 candles.
    // Do NOT check the separate 09:15 candle against this window:
    // it may be from an earlier trading day.
    const recentFive = targetPayload.slice(-5);

    for (let i = 1; i < recentFive.length; i++) {

        const prev = new Date(recentFive[i - 1].datetime);
        const cur = new Date(recentFive[i].datetime);

        if (isNaN(prev.getTime()) || isNaN(cur.getTime())) {
            throw new Error(
                `Payload validation failed for ${symbol}: invalid datetime at index ${i}`
            );
        }

        const prevDate = String(recentFive[i - 1].datetime).slice(0, 10);
        const curDate = String(recentFive[i].datetime).slice(0, 10);

        if (prevDate === curDate) {

            const diffMinutes =
                (cur.getTime() - prev.getTime()) / 60000;

            if (diffMinutes !== PREDICTION_INTERVAL_MINUTES) {
                throw new Error(
                    `Payload validation failed for ${symbol}: gap between ${recentFive[i - 1].datetime} and ${recentFive[i].datetime} is ${diffMinutes}min, expected ${PREDICTION_INTERVAL_MINUTES}min`
                );
            }
        }
    }

    console.log(
        `[Payload] ${symbol}: total=${targetPayload.length}, latest915=${latest915.datetime}, recent5=${recentFive[0].datetime} -> ${lastDateTime}; overall=${firstDateTime} -> ${lastDateTime}`
    );
}

function emptyFolder(folderPath) {
    if (fs.existsSync(folderPath)) {
        fs.readdirSync(folderPath).forEach(file => {
            const curPath = path.join(folderPath, file);
            if (!fs.lstatSync(curPath).isDirectory()) {
                fs.unlinkSync(curPath);
            }
        });
        console.log(`[CLEANUP] Emptied folder: ${folderPath}`);
    }
}

async function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

async function fetchWithRetry(symbol, token, interval, fromDateStr, toDateStr, retries = 3) {
    for (let i = 0; i < retries; i++) {
        try {
            const hist = await smartApi.getCandleData({
                symbol,
                token,
                exchange: "NSE",
                interval: interval || "FIVE_MINUTE",
                fromDate: fromDateStr,
                toDate: toDateStr
            });
            if (hist && (hist.data || Array.isArray(hist))) {
                return { status: true, data: Array.isArray(hist) ? hist : hist.data };
            }
        } catch (e) {
            console.log(`[Attempt ${i + 1}/${retries}] Failed to fetch ${symbol}: ${e.message}`);
            if (i < retries - 1) {
                console.log(`Waiting 5 seconds before retry...`);
                await sleep(5000);
            }
        }
    }
    return null;
}

async function getRawDataFromDB(symbol) {
    const pool = db.getDB();
    const res = await pool.query("SELECT to_char(timestamp, 'YYYY-MM-DD HH24:MI:SS') AS datetime, open, high, low, close, volume FROM historical_candles5m WHERE symbol = $1 ORDER BY datetime ASC", [symbol]);
    return res.rows.map(r => ({
        datetime: String(r.datetime),
        exchange_code: "NSE",
        stock_code: symbol,
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: Number(r.volume || 0),
    }));
}

async function fillGapForSymbol(symbol, rawData, toDateStr) {
    if (rawData.length === 0) return rawData;
    const lastRow = rawData[rawData.length - 1];
    let lastDt = lastRow.datetime;

    const d = new Date(lastDt);
    if (isNaN(d.getTime())) return rawData;

    const pad = n => String(n).padStart(2, '0');
    const fromDateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

    if (fromDateStr >= toDateStr) return rawData;

    try {
        const token = store.symbolToTokenMaster?.[symbol] || (store.stocks || []).find(s => s.name === symbol)?.token;
        if (!token) return rawData;

        // Robust Fetcher with Retries
        const hist = await fetchWithRetry(symbol, token, "FIVE_MINUTE", fromDateStr, toDateStr);

        if (hist && hist.data) {
            const pool = db.getDB();
            let inserted = 0;
            for (const candle of hist.data) {
                const candleDate = new Date(candle[0]);
                const candleDtStr = `${candleDate.getFullYear()}-${pad(candleDate.getMonth() + 1)}-${pad(candleDate.getDate())} ${pad(candleDate.getHours())}:${pad(candleDate.getMinutes())}:00`;
                if (candleDate > d) {
                    const newRow = {
                        datetime: candleDtStr,
                        exchange_code: "NSE",
                        stock_code: symbol,
                        open: parseFloat(candle[1]),
                        high: parseFloat(candle[2]),
                        low: parseFloat(candle[3]),
                        close: parseFloat(candle[4]),
                        volume: parseInt(candle[5], 10),
                    };
                    if (!Number.isFinite(newRow.volume) || newRow.volume < 0) {
                        continue;
                    }
                    if (!isPredictionTradingCandle(newRow, toDateStr)) {
                        continue;
                    }
                    rawData.push(newRow);

                    await pool.query(`
                  INSERT INTO historical_candles5m (symbol, timestamp, open, high, low, close, volume) 
                  VALUES ($1, $2, $3, $4, $5, $6, $7)
                  ON CONFLICT(symbol, timestamp) DO UPDATE SET
                    open = EXCLUDED.open,
                    high = EXCLUDED.high,
                    low = EXCLUDED.low,
                    close = EXCLUDED.close,
                    volume = EXCLUDED.volume
                `, [symbol, candleDtStr, newRow.open, newRow.high, newRow.low, newRow.close, newRow.volume]);
                    inserted++;
                }
            }
            if (inserted > 0) {
                console.log(`Filled gaps for ${symbol}: inserted ${inserted} new candles up to ${toDateStr}`);
            }
        }
    } catch (e) {
        console.warn(`Could not fill gap for ${symbol}:`, e.message);
    }

    return rawData;
}

async function processSymbol(symbol, targetDateStr) {
    try {
        let rawData = await getRawDataFromDB(symbol);

        // Define exact max bound
        // BEFORE
        //const maxToDateStr = `${targetDateStr} 15:25`;
        // AFTER
        const maxToDateSession = getNseSessionForDate(targetDateStr);
        const maxToDateLastStart = maxToDateSession.closeMinutes - PREDICTION_INTERVAL_MINUTES;
        const maxToDateStr = `${targetDateStr} ${minutesToHHMM(maxToDateLastStart)}`;

        rawData = await fillGapForSymbol(symbol, rawData, maxToDateStr);

        const filterResult = filterPredictionTradingCandles(rawData, maxToDateStr);
        rawData = filterResult.filtered;
        if (filterResult.skipped > 0) {
            console.log(`[PayloadFilter] ${symbol}: skipped ${filterResult.skipped} non-trading/out-of-window candles before payload generation`);
        }

        // Deep scan and calculation using existing calculate_parameters.js
        const processed = await generate_payload(rawData);

        // Select the latest 5 candles + the latest available 09:15 candle.
        const targetPayload = buildSixCandlePayload(processed);
        validateTargetPayload(symbol, targetPayload, targetDateStr);
        const boundary = getPayloadBoundary(targetPayload);

        // Save the latest 5 rows as JSON to DB symbol_payloads
        const pool = db.getDB();
        await pool.query(`
          INSERT INTO symbol_payloads (symbol, historic_data, updated_at) 
          VALUES ($1, $2, CURRENT_TIMESTAMP)
          ON CONFLICT(symbol) DO UPDATE SET historic_data = EXCLUDED.historic_data, updated_at = CURRENT_TIMESTAMP
        `, [symbol, JSON.stringify({ historic_data: targetPayload })]);

        console.log(
            `Processed ${symbol}: Payload has exactly ${targetPayload.length} candles from ${boundary.firstDateTime} to ${boundary.lastDateTime}`
        );
    } catch (e) {
        console.error(`Error processing ${symbol}:`, e.message || e);
    }
}

async function updateHistoricalCandles(symbols, targetDateStr) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const maxToDateSession = getNseSessionForDate(targetDateStr);
    if (!maxToDateSession) {
        console.log(`[PHASE 1] Target date ${targetDateStr} is a non-trading day (Weekend / Holiday). Skipping historical candle update.`);
        return;
    }
    const maxToDateLastStart = maxToDateSession.closeMinutes - PREDICTION_INTERVAL_MINUTES;
    const maxToDateStr = `${targetDateStr} ${minutesToHHMM(maxToDateLastStart)}`;

    console.log(`\n[PHASE 1] Updating historical_candles5m for ALL ${symbols.length} symbols up to ${maxToDateStr}...`);

    for (const symbol of symbols) {
        try {
            let rawData = await getRawDataFromDB(symbol);
            await fillGapForSymbol(symbol, rawData, maxToDateStr);
        } catch (e) {
            console.error(`[PHASE 1] Error updating historical_candles5m for ${symbol}:`, e.message);
        }
        await sleep(1500); // Respect API rate limits
    }

    console.log(`[PHASE 1] historical_candles5m update complete for all symbols.`);
}

async function performCalculations() {
    const pool = db.getDB();
    const res = await pool.query('SELECT DISTINCT symbol FROM historical_candles5m');
    const symbols = res.rows.map(r => r.symbol);

    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const targetDateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    // const targetDateStr = "2026-07-31";

    if (!isNseTradingDate(targetDateStr)) {
        console.log(`[Post-Market Engine] Today (${targetDateStr}) is an NSE non-trading day. Skipping post-market calculations.`);
        return;
    }

    // PHASE 1: Always update historical_candles5m for ALL symbols first
    await updateHistoricalCandles(symbols, targetDateStr);

    // PHASE 2: Always generate payloads after fetching the full day's data
    console.log(`\n[PHASE 2] Generating fresh 5-candle payloads for all ${symbols.length} symbols...`);

    const BATCH_SIZE = 5;
    for (let i = 0; i < symbols.length; i += BATCH_SIZE) {
        const batch = symbols.slice(i, i + BATCH_SIZE);
        for (const symbol of batch) {
            await processSymbol(symbol, targetDateStr);
            await sleep(1500);
        }
    }

    console.log(`\n=================================================`);
    console.log(`[DEEP SCAN COMPLETE] symbol_payloads has been fully updated for today!`);
    console.log(`=================================================\n`);
}

async function loop() {
    const LAST_RUN_FILE = path.join(__dirname, 'last_calculated_date.txt');
    let lastProcessedDate = null;
    if (fs.existsSync(LAST_RUN_FILE)) {
        lastProcessedDate = fs.readFileSync(LAST_RUN_FILE, 'utf8').trim();
    }

    console.log("Starting Post-Market Calculation Engine. Waiting for 15:45 every day...");

    while (true) {
        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const currentDateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

        const isPastTriggerTime = now.getHours() > 15 || (now.getHours() === 15 && now.getMinutes() >= 45);
        const alreadyProcessedToday = (lastProcessedDate === currentDateStr);

        if (isPastTriggerTime && !alreadyProcessedToday) {
            if (!isNseTradingDate(currentDateStr)) {
                console.log(`[Post-Market Engine] Today (${currentDateStr}) is a non-trading day (Weekend / Holiday). Post-market calculations skipped.`);
                lastProcessedDate = currentDateStr;
                try { fs.writeFileSync(LAST_RUN_FILE, currentDateStr); } catch (e) { }
            } else {
                console.log(`\n=================================================`);
                console.log(`[${now.toLocaleTimeString()}] Triggering Post-Market Calculations!`);
                console.log(`=================================================`);

                try {
                    await performCalculations();
                    lastProcessedDate = currentDateStr; // Mark as done for today in memory
                    fs.writeFileSync(LAST_RUN_FILE, currentDateStr); // Save it so restarts don't re-trigger
                } catch (err) {
                    console.error("Error during calculations:", err);
                }
            }
        }

        // Check time every 60 seconds
        await new Promise(r => setTimeout(r, 60000));
    }
}

module.exports = {
    startPostMarketCalculations: loop,
    performCalculations
};
