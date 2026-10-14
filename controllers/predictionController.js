const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), override: true });

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs");
const csv = require("csv-parser");
const { generate_payload } = require("../services/prediction_engine/calculate_parameters.js");
const db = require("../services/prediction_engine/db");
const tickCollector = require("../services/prediction_engine/tick-collector");
const store = require("../services/marketStore");
const symbols = require("../services/prediction_engine/symbols.js");
const smartApi = require("../services/smartApi");
const {
  startPredictionEngine,
  readLatestPredictionStatus,
  readLatestPredictionScheduleStatus,
  getPredictionRuntimeScheduleStatus,
  setPredictionRuntimeSchedule,
  clearPredictionRuntimeSchedule,
  evaluatePredictionSchedule,
  readLatestPredictionResults,
} = require("../services/prediction_engine/send_predictions.js");
const { startPostMarketCalculations } = require("../services/prediction_engine/process_calculations.js");
const {
  getDbBusyPayload,
  isDbConnectionError,
  retryTransientDbOperation,
} = require("../services/dbResilience");
const { getNseSessionForDate, timeToMinutes } = require("../services/marketCalendar");

const ANGELONE_LOG = path.join(__dirname, 'angelone_ticks.log');
const DB_LOG = path.join(__dirname, 'db_ticks.log');
const IST_TIME_ZONE = "Asia/Kolkata";

function getIstParts(date = new Date()) {
  const formattedParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: IST_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const parts = formattedParts.reduce((acc, part) => {
    if (part.type !== "literal") {
      acc[part.type] = part.value;
    }
    return acc;
  }, {});

  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function logToFile(file, msg) {
  const timestamp = new Date().toISOString();
  fs.appendFile(file, `[${timestamp}] ${msg}\n`, (err) => {
    if (err) console.error("Log error:", err);
  });
}

const router = express.Router();
const PREDICT_URL = process.env.PREDICT_URL;

const tokenCache = {};
const ohlcvCache = {};
let predictionServicesStarted = false;
let latestPredictResultCache = null;
let globalTickCooldownUntil = 0;
let consecutiveGlobalTickFailures = 0;
let lastGlobalTickCooldownLogAt = 0;
const GLOBAL_TICK_REST_AUTH_PAUSE_MS = Math.max(
  Number(process.env.GLOBAL_TICK_REST_AUTH_PAUSE_MS || 5 * 60 * 1000),
  60 * 1000,
);
const GLOBAL_TICK_REST_FAILURES_BEFORE_LONG_PAUSE = Math.max(
  Number(process.env.GLOBAL_TICK_REST_FAILURES_BEFORE_LONG_PAUSE || 3),
  1,
);
const GLOBAL_TICK_REST_FALLBACK_ENABLED = process.env.GLOBAL_TICK_REST_FALLBACK_ENABLED === "true";
const PREDICTION_GAP_FILLER_ENABLED = process.env.PREDICTION_GAP_FILLER_ENABLED !== "false";
const PREDICTION_GAP_FILLER_DURING_MARKET_ENABLED = process.env.PREDICTION_GAP_FILLER_DURING_MARKET_ENABLED === "true";

function padDate(n) {
  return String(n).padStart(2, "0");
}

function formatTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return String(date);
  return `${d.getFullYear()}-${padDate(d.getMonth() + 1)}-${padDate(d.getDate())} ${padDate(d.getHours())}:${padDate(d.getMinutes())}:${padDate(d.getSeconds())}`;
}

function getFiveMinuteBucketStart(date) {
  const d = new Date(date);
  const mins = Math.floor(d.getMinutes() / 5) * 5;
  d.setMinutes(mins, 0, 0);
  d.setMilliseconds(0);
  return d;
}

function isNseMarketOpenForGapFiller() {
  const now = getIstParts();
  const minutes = now.hour * 60 + now.minute;
  return minutes >= (9 * 60 + 15) && minutes <= (15 * 60 + 30);
}

function isDhanPermissionOrThrottleError(err) {
  const status = err?.response?.status ?? err?.status;
  const data = err?.response?.data ?? err?.data ?? {};
  const text = `${err?.message || ""} ${JSON.stringify(data || {})}`;

  return String(status) === "403" ||
    String(status) === "429" ||
    text.includes("403") ||
    text.includes("429") ||
    text.includes("AB1004") ||
    text.includes("AG8003") ||
    /invalid token/i.test(text) ||
    /token missing/i.test(text) ||
    /access denied/i.test(text) ||
    /rate/i.test(text);
}

const DIAG_SYMBOLS_14 = ['APOLLOHOSP', 'ASHOKLEY', 'ASIANPAINT', 'AUROPHARMA', 'BAJFINANCE', 'BAJAJHLDNG', 'BEL', 'BHARATFORG', 'BRITANNIA', 'CAMS', 'HDFCLIFE', 'IEX', 'MAZDOCK', 'TIINDIA'];

function getStoreLiveTick(symbol, token) {
  const sym = String(symbol || "").toUpperCase();
  const tokenKey = String(token || "").replace(/\"/g, "").trim();
  const raw =
    store.latestMarketData?.[`${sym}:NSE`] ||
    store.latestMarketData?.[sym] ||
    null;
  const live = (tokenKey && store.liveCandles?.[tokenKey]) || store.liveCandles?.[sym] || null;

  const price = Number(raw?.last_traded_price || raw?.ltp || raw?.close || live?.close);
  if (!Number.isFinite(price) || price <= 0) {
    // [DIAG] Log why getStoreLiveTick returns null for the 14 symbols
    if (!global.__diagGetStoreLogged) global.__diagGetStoreLogged = {};
    if (!global.__diagGetStoreLogged[sym] && DIAG_SYMBOLS_14.includes(sym)) {
      global.__diagGetStoreLogged[sym] = true;
      const matchingKeys = Object.keys(store.latestMarketData || {}).filter(k => k.includes(sym));
      console.warn(`[DIAG-getStore] ${sym} returns null | raw=${!!raw} live=${!!live} price=${price} latestMarketDataKeys=[${matchingKeys.join(';') || 'NONE'}] tokenKey=${tokenKey}`);
      if (!raw && !matchingKeys.length) console.warn(`[DIAG-getStore] ${sym} CAUSE: NOT in latestMarketData at all`);
      else if (!raw) console.warn(`[DIAG-getStore] ${sym} CAUSE: not at "${sym}:NSE" key, but found at: ${matchingKeys.join(';')}`);
    }
    return null;
  }

  const volume = parseInt(
    live?.volume ||
    raw?.lastTradeQty ||
    raw?.last_traded_quantity ||
    raw?.last_trade_quantity ||
    raw?.volume ||
    raw?.total_traded_quantity ||
    0,
    10,
  ) || 0;

  // [DIAG] Log first successful tick for each of the 14
  if (!global.__diagGetStoreOk) global.__diagGetStoreOk = {};
  if (!global.__diagGetStoreOk[sym] && DIAG_SYMBOLS_14.includes(sym)) {
    global.__diagGetStoreOk[sym] = true;
    console.log(`[DIAG-getStore] ${sym} OK | price=${price} vol=${volume} rawPriceFields={ltp:${raw?.ltp},last_traded_price:${raw?.last_traded_price},close:${raw?.close}} volFields={liveVol:${live?.volume},ltq:${raw?.last_traded_quantity},v:${raw?.v}}`);
  }

  return { price, volume };
}

function processGlobalTickForOhlcv(sym, price, vol, currentBucketTime) {
  if (price == null || isNaN(price)) return;

  global.liveTicksCache = global.liveTicksCache || {};
  const lastT = global.liveTicksCache[sym];
  if (!lastT || lastT.price !== price || lastT.volume !== vol) {
    global.liveTicksCache[sym] = { price, volume: vol };
    // db.insertTick disabled to prevent disk full and database connection crash
    // await db.insertTick(sym, price, price, price, price, vol, formatTimestamp(new Date()));
  }

  // Initialize or update the cache
  // if (!ohlcvCache[sym] || ohlcvCache[sym].bucketTime !== currentBucketTime) {
  //   if (ohlcvCache[sym]) {
  //     // A 5-minute bucket has just closed. Write it directly to CSV.
  //     const oldBucket = ohlcvCache[sym];
  //     // DB query replaces csvPath
  //     if (fs.existsSync(csvPath)) {
  //       const lastWritten = global.lastWrittenTimestamp[sym] || "";
  //       if (oldBucket.datetime > lastWritten) {
  //         const timePart = oldBucket.datetime.split(' ')[1];
  //         if (timePart >= "09:15:00" && timePart <= "15:25:00" && Number(oldBucket.volume) > 1) {
  //           const csvLine = `${oldBucket.datetime},${oldBucket.open},${oldBucket.high},${oldBucket.low},${oldBucket.close},${oldBucket.volume},0,0,0,0,0\n`;
  //           fs.appendFileSync(csvPath, csvLine);
  //           global.lastWrittenTimestamp[sym] = oldBucket.datetime;

  //           // Save finalized 5m candle to DB (Run non-blocking to prevent event-loop delays)
  //           db.upsertCandle(sym, oldBucket.open, oldBucket.high, oldBucket.low, oldBucket.close, oldBucket.volume, oldBucket.datetime).catch(err => {
  //             console.warn(`[GlobalTickCollector] Failed to save closed candle for ${sym}:`, err.message);
  //           });
  //         }
  //       }
  //     }
  //   }

  if (!ohlcvCache[sym] || ohlcvCache[sym].bucketTime !== currentBucketTime) {
    if (ohlcvCache[sym]) {
      const oldBucket = ohlcvCache[sym];

      // Write to historical_candles5m — independent of CSV logic
      // if (Number(oldBucket.volume) > 1) {
      //   // [DIAG] Log finalized candle upsert for 14 symbols
      //   if (DIAG_SYMBOLS_14.includes(sym) && (!global.__diagUpsertLog || global.__diagUpsertLog[sym] !== oldBucket.datetime)) {
      //     global.__diagUpsertLog = global.__diagUpsertLog || {};
      //     global.__diagUpsertLog[sym] = oldBucket.datetime;
      //     console.log(`[DIAG-Candle] ${sym} UPSERTING vol=${oldBucket.volume} o=${oldBucket.open} h=${oldBucket.high} l=${oldBucket.low} c=${oldBucket.close} t=${oldBucket.datetime}`);
      //   }
      //   db.upsertCandle(sym, oldBucket.open, oldBucket.high, oldBucket.low, oldBucket.close, oldBucket.volume, oldBucket.datetime).catch(err => {
      //     console.warn(`[GlobalTickCollector] Failed to save candle for ${sym}:`, err.message);
      //   });
      // } else if (DIAG_SYMBOLS_14.includes(sym) && !global.__diagVolSkipLogged) {
      //   global.__diagVolSkipLogged = global.__diagVolSkipLogged || {};
      //   if (!global.__diagVolSkipLogged[sym]) {
      //     global.__diagVolSkipLogged[sym] = true;
      //     console.warn(`[DIAG-Candle] ${sym} VOLUME SKIP (<=1) | vol=${oldBucket.volume} o=${oldBucket.open} h=${oldBucket.high} l=${oldBucket.low} c=${oldBucket.close} t=${oldBucket.datetime}`);
      //   }
      // }
      // CSV write deprecated & removed
    }

    ohlcvCache[sym] = {
      bucketTime: currentBucketTime,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: vol,
      datetime: formatTimestamp(new Date(currentBucketTime))
    };
  } else {
    const c = ohlcvCache[sym];
    c.high = Math.max(c.high, price);
    c.low = Math.min(c.low, price);
    c.close = price;
    c.volume += vol;

    // [DIAG] Log volume accumulation for 14 symbols (throttled)
    if (DIAG_SYMBOLS_14.includes(sym) && !global.__diagVolAccum) {
      global.__diagVolAccum = global.__diagVolAccum || {};
      if (!global.__diagVolAccum[sym] || global.__diagVolAccum[sym] < Math.floor(c.volume / 100) * 100) {
        global.__diagVolAccum[sym] = Math.floor(c.volume / 100) * 100;
        console.log(`[DIAG-Accum] ${sym} vol=${c.volume} price=${price} tickVol=${vol}`);
      }
    }
  }
}

function readCSV(filePath, stock_code) {
  return new Promise((resolve, reject) => {
    const data = [];
    fs.createReadStream(filePath)
      .pipe(csv())
      .on("data", (row) => {
        data.push({
          datetime: row.datetime,
          exchange_code: "NSE",
          stock_code: stock_code,
          open: Number(row.open),
          high: Number(row.high),
          low: Number(row.low),
          close: Number(row.close),
          volume: Number(row.volume || 0),
        });
      })
      .on("end", () => resolve(data))
      .on("error", reject);
  });
}

// Option 2: On-demand gap fill and predict endpoint
router.all("/predict-ondemand", async (req, res) => {
  try {
    const symbol = (req.query.symbol || (req.body && req.body.symbol) || "BOSCHLTD").toUpperCase();
    // DB query replaces HIST_FOLDER
    const csvPath = path.join(HIST_FOLDER, `${symbol}.csv`);

    if (!fs.existsSync(csvPath)) {
      return res.status(404).json({ success: false, error: `CSV for ${symbol} not found.` });
    }

    let rawData = await readCSV(csvPath, symbol);

    if (rawData.length > 0) {
      const lastRow = rawData[rawData.length - 1];
      const d = new Date(lastRow.datetime);
      if (!isNaN(d.getTime())) {
        const pad = n => String(n).padStart(2, "0");
        const fromDateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${d.getHours()}:${pad(d.getMinutes())}`;

        const now = new Date();
        const toDateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${now.getHours()}:${pad(now.getMinutes())}`;

        if (fromDateStr < toDateStr) {
          try {
            const token = symbols[symbol];
            if (token) {
              const hist = await smartApi.getCandleData({
                exchange: "NSE",
                symboltoken: token,
                interval: "FIVE_MINUTE",
                fromdate: fromDateStr,
                todate: toDateStr,
                symbol: symbol
              });
              // angelone.fetchHistoricalCandles(symbol, token, "FIVE_MINUTE", fromDateStr, toDateStr);
              if (hist && hist.data) {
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
                    rawData.push(newRow);
                    const csvLine = `${candleDtStr},${newRow.open},${newRow.high},${newRow.low},${newRow.close},${newRow.volume},0,0,0,0,0\n`;
                    fs.appendFileSync(csvPath, csvLine);
                  }
                }
              }
            }
          } catch (e) {
            console.warn(`[OnDemand] Gap fetch failed for ${symbol}:`, e.message);
          }
        }
      }
    }

    const processed = await generate_payload(rawData);
    const last300 = processed.slice(-300);
    const tick = last300[last300.length - 1];

    const payload = {
      historic_data: last300,
      tick: {
        datetime: tick.datetime,
        open: tick.open,
        high: tick.high,
        low: tick.low,
        close: tick.close,
      }
    };

    const targetUrl = req.query.url || (req.body && req.body.url) || PREDICT_URL;
    const response = await axios.post(targetUrl, payload, { timeout: 15000 });

    return res.json({
      success: true,
      symbol: symbol,
      latest_candle: tick.datetime,
      python_response: response.data
    });

  } catch (err) {
    console.error("[PredictOnDemand] Error:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});
// Predict result endpoint
router.get("/predictResult", async (req, res) => {
  try {
    const { AiTradeLog } = require("../models");
    const { Op } = require("sequelize");

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const results = await retryTransientDbOperation(
      () => AiTradeLog.findAll({
        where: {
          created_at: {
            [Op.gte]: today
          }
        },
        order: [['created_at', 'DESC']]
      }),
      {
        label: "/predictResult AiTradeLog.findAll",
        retries: 2,
        delayMs: 500,
        maxDelayMs: 1500,
      }
    );

    latestPredictResultCache = {
      data: results,
      cachedAt: new Date().toISOString(),
    };

    return res.json({
      success: true,
      data: results,
      source: 'DB',
    });
  } catch (err) {
    if (isDbConnectionError(err) && latestPredictResultCache) {
      console.warn("Error in /predictResult, serving cached result:", err.message);
      return res.json({
        success: true,
        data: latestPredictResultCache.data,
        source: 'DB_CACHE',
        stale: true,
        cachedAt: latestPredictResultCache.cachedAt,
        warning: 'Database is temporarily busy. Showing last cached prediction result.',
      });
    }

    console.error("Error in /predictResult:", err);
    if (isDbConnectionError(err)) {
      return res.status(503).json(getDbBusyPayload(err));
    }
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Health check
router.get("/health", (req, res) => {
  res.json({
    status: "ok",
    collectors: tickCollector.getActiveCollectors(),
    uptime: process.uptime(),
  });
});

// Status endpoint
router.get("/status", (req, res) => {
  res.json({
    success: true,
    collectors: tickCollector.getActiveCollectors(),
    tokenCache: Object.keys(tokenCache),
  });
});

router.get("/prediction/test-schedule", (req, res) => {
  res.json({
    success: true,
    ...getPredictionRuntimeScheduleStatus(),
  });
});

router.post("/prediction/test-schedule", (req, res) => {
  try {
    const status = setPredictionRuntimeSchedule(req.body || {});
    evaluatePredictionSchedule("runtime_test_schedule_api")
      .then((triggered) => {
        if (triggered) {
          console.log("[Prediction Test Schedule] Runtime schedule was due and started immediately.");
        }
      })
      .catch((err) => {
        console.error("[Prediction Test Schedule] Immediate schedule evaluation failed:", err.message);
      });

    res.json({
      success: true,
      message: "Prediction test schedule updated without restarting the server. Scheduler self-check queued.",
      scheduler_check_queued: true,
      ...status,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message,
      expected_body: {
        testRunDate: "YYYY-MM-DD",
        testRunHour: 11,
        testRunMinute: 36,
        targetHour: 9,
        targetMinute: 15,
      },
    });
  }
});

router.delete("/prediction/test-schedule", (req, res) => {
  const status = clearPredictionRuntimeSchedule();
  res.json({
    success: true,
    message: "Prediction test schedule disabled without restarting the server.",
    ...status,
  });
});

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("\n[Server] Shutting down...");
  tickCollector.stopAllCollectors();
  await db.closeDB();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  console.log("\n[Server] Shutting down...");
  tickCollector.stopAllCollectors();
  await db.closeDB();
  process.exit(0);
});

// Start server
async function start() {
  try {
    // Arm time-critical jobs first; DB/tick collectors can finish warming up in parallel.
    startPredictionEngine();
    startPostMarketCalculations();

    db.initDB()
      .then(() => {
        console.log("[Server] DB initialized");
        startGlobalTickCollector();
      })
      .catch((err) => {
        console.error("[Prediction Engine] DB initialization failed:", err);
      });

    // Ticks database cleanup disabled to optimize performance (no ticks written anymore)
    /*
    setInterval(() => {
      db.cleanOldTicks(1).catch((err) =>
        console.error("Error cleaning old ticks:", err)
      );
    }, 30 * 60 * 1000);
    */

    let lastPredictionLogClearDate = null;

    // Regular interval check to clear prediction logs at exactly 15:45 IST (3:45 PM)
    setInterval(() => {
      const now = getIstParts();
      if (
        now.hour === 15 &&
        now.minute === 45 &&
        lastPredictionLogClearDate !== now.dateStr
      ) {
        try {
          const logsDir = path.join(__dirname, "..", "services", "prediction_engine", "prediction logs");
          if (fs.existsSync(logsDir)) {
            const files = fs.readdirSync(logsDir);
            let cleared = false;
            for (const file of files) {
              if (file.endsWith(".log") && file !== "predictions_response.log") {
                fs.unlinkSync(path.join(logsDir, file));
                cleared = true;
              }
            }
            lastPredictionLogClearDate = now.dateStr;
            if (cleared) console.log("[Server] Cleared prediction logs at 3:45 PM IST.");
          }
        } catch (err) {
          console.error("[Server] Error clearing prediction logs:", err);
        }
      }
    }, 60 * 1000);

    // app.listen has been removed since the main index.js server handles listening.
  } catch (err) {
    console.error("[Prediction Engine] Failed to start:", err);
  }
}

async function startGlobalTickCollector() {
  console.log("[GlobalTickCollector] Initializing tokens for all symbols...");
  const validSymbols = [];

  for (const sym of Object.keys(symbols)) {
    try {
      let token = tokenCache[sym] || tokenCache[`${sym}:NSE`];
      if (!token) {
        token = symbols[sym];
        if (token) {
          tokenCache[sym] = token;
          tokenCache[`${sym}:NSE`] = token;
        }
      }
      if (token) {
        validSymbols.push({ symbol: sym, token });
      }
    } catch (e) {
      console.warn(`[GlobalTickCollector] Failed to get token for ${sym}: ${e.message}`);
    }
    // Small delay to prevent rate limiting during initialization
    await new Promise(r => setTimeout(r, 100));
  }

  const CHUNK_SIZE = 50;
  const chunks = [];
  for (let i = 0; i < validSymbols.length; i += CHUNK_SIZE) {
    chunks.push(validSymbols.slice(i, i + CHUNK_SIZE));
  }

  // [DIAG] Check 14 specific symbols in validSymbols
  const validNames = validSymbols.map(v => v.symbol);
  DIAG_SYMBOLS_14.forEach(sym => {
    const found = validNames.includes(sym);
    const tok = symbols[sym];
    console.log(`[DIAG-TC-init] ${sym} token=${tok} inValidSymbols=${found}`);
  });

  // Global cache to prevent duplicate timestamp entries in CSV
  global.lastWrittenTimestamp = global.lastWrittenTimestamp || {};

  // DIAG: Check subscription/availability of known problematic symbols
  const diagSymbols = ['APOLLOHOSP', 'ASHOKLEY', 'ASIANPAINT', 'AUROPHARMA', 'BAJFINANCE', 'BAJAJHLDNG', 'BEL', 'BHARATFORG', 'BRITANNIA', 'CAMS', 'HDFCLIFE', 'IEX', 'MAZDOCK', 'TIINDIA'];
  console.log(`[DIAG-GTC] Checking ${diagSymbols.length} known symbols (total validSymbols=${validSymbols.length})...`);
  const stocksNames = (store.stocks || []).map(s => s.name);
  const stocksInfo = (store.stocks || []).map(s => ({ name: s.name, token: s.token, seg: s.segment }));
  diagSymbols.forEach(sym => {
    const tok = symbols[sym];
    const inStocks = stocksNames.includes(sym);
    const entry = stocksInfo.find(s => s.name === sym);
    const lmdKey = `${sym}:NSE`;
    const hasLMD = !!(store.latestMarketData || {})[lmdKey];
    const liveTick = getStoreLiveTick(sym, tok);
    console.log(`[DIAG-GTC] ${sym}: token=${tok} inStocks=${inStocks} seg=${entry?.seg || 'N/A'} subTokens=${entry?.token ? (store.subscribedTokens || new Set()).has(entry.token) : 'N/A'} hasLMD=${hasLMD} liveTick=${!!liveTick}`);
    if (!hasLMD && store.latestMarketData) {
      const matchingKeys = Object.keys(store.latestMarketData).filter(k => k.includes(sym));
      if (matchingKeys.length > 0) {
        console.log(`[DIAG-GTC] ${sym} found in latestMarketData under keys: ${matchingKeys.join(', ')}`);
      }
    }
  });
  // DIAG: Also log all keys in latestMarketData that contain these symbols
  if (store.latestMarketData) {
    const diagKeys = Object.keys(store.latestMarketData).filter(k => diagSymbols.some(s => k.includes(s)));
    if (diagKeys.length > 0) {
      console.log(`[DIAG-GTC] Found ${diagKeys.length} latestMarketData keys matching diag symbols: ${diagKeys.join(', ')}`);
    }
  }

  // console.log(`[GlobalTickCollector] Starting batched polling for ${validSymbols.length} symbols in ${chunks.length} chunks...`);

  // Run infinite loop
  (async function loop() {
    while (true) {
      const now = new Date();
      const timeStr = `${padDate(now.getHours())}:${padDate(now.getMinutes())}:${padDate(now.getSeconds())}`;

      // Don't collect before market opens at 09:15
      if (timeStr < "09:15:00") {
        const msUntilOpen = new Date().setHours(9, 15, 0, 0) - Date.now();
        const waitMs = msUntilOpen > 0 ? msUntilOpen : 60000;
        console.log(`[GlobalTickCollector] Market not open yet (${timeStr}). Waiting until 09:15...`);
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      // BEFORE //if (timeStr > "15:30:00") {
      if (timeStr > "15:15:00") {
        console.log("[GlobalTickCollector] Market closed (after 15:30). Sleeping for 1 minute...");
        await new Promise(r => setTimeout(r, 60000));
        continue;
      }

      const restCooldownMs = globalTickCooldownUntil - Date.now();
      const restCooldownActive = restCooldownMs > 0;
      if (restCooldownActive && Date.now() - lastGlobalTickCooldownLogAt > 30000) {
        lastGlobalTickCooldownLogAt = Date.now();
        console.log(
          `[GlobalTickCollector] DhanHQ REST cooldown active (${Math.ceil(restCooldownMs / 1000)}s left). ` +
          "Continuing with websocket/live-store ticks."
        );
      }

      const currentBucketTime = getFiveMinuteBucketStart(Date.now()).getTime();

      for (const chunk of chunks) {
        try {
          const missingForRest = [];
          for (const item of chunk) {
            const liveTick = getStoreLiveTick(item.symbol, item.token);
            if (liveTick) {
              processGlobalTickForOhlcv(item.symbol, liveTick.price, liveTick.volume, currentBucketTime);
            } else {
              // [DIAG] Log first time one of the 14 goes to REST fallback
              if (!global.__diagMissingRest) global.__diagMissingRest = {};
              if (DIAG_SYMBOLS_14.includes(item.symbol) && !global.__diagMissingRest[item.symbol]) {
                global.__diagMissingRest[item.symbol] = Date.now();
                const sym = item.symbol.toUpperCase();
                const raw = store.latestMarketData?.[`${sym}:NSE`] || store.latestMarketData?.[sym];
                const live = store.liveCandles?.[String(item.token).replace(/\"/g, '').trim()];
                const matchingKeys = Object.keys(store.latestMarketData || {}).filter(k => k.includes(sym));
                console.warn(`[DIAG-TC-loop] ${item.symbol} → missingForRest | raw=${!!raw} live=${!!live} lmdKeys=${matchingKeys.join(';') || 'NONE'}`);
              }
              missingForRest.push(item);
            }
          }

          if (missingForRest.length === 0) {
            continue;
          }
          // One-time diagnostic: log which symbols have no live data on first pass
          if (!global.__tickCollectorDiagLogged) {
            global.__tickCollectorDiagLogged = true;
            const allMissing = chunks.flat().filter(item => !getStoreLiveTick(item.symbol, item.token));
            const missing14 = allMissing.filter(m => DIAG_SYMBOLS_14.includes(m.symbol));
            if (allMissing.length > 0) {
              console.warn(`[GlobalTickCollector] DIAG: ${allMissing.length}/${chunks.flat().length} symbols missing on first pass. Missing 14: ${missing14.map(m => m.symbol).join(',') || 'NONE'} | All: ${allMissing.map(m => m.symbol).join(', ')}`);
            } else {
              console.log(`[GlobalTickCollector] DIAG: All ${chunks.flat().length} symbols have live data on first pass.`);
            }
          }

          if (!GLOBAL_TICK_REST_FALLBACK_ENABLED || restCooldownActive) {
            continue;
          }

          const tokens = missingForRest.map(item => item.token);
          // const response = await angelone.fetchMarketDataBatch(tokens);
          // Call DhanHQ market quote API via smartApi
          const response = await smartApi.marketData({
            exchangeTokens: {
              NSE: tokens
            }
          });
          consecutiveGlobalTickFailures = 0;

          if (response && response.status && response.data && response.data.fetched) {
            for (const item of response.data.fetched) {
              const symbolObj = missingForRest.find(c => String(c.token) === String(item.symbolToken || item.token));
              if (!symbolObj) continue;
              const sym = symbolObj.symbol;

              // const price = item.ltp;
              // const vol = parseInt(item.lastTradeQty, 10) || 0;
              const price = Number(item.ltp || item.last_price || 0);
              const vol = parseInt(item.lastTradeQty || item.volume || 0, 10) || 0;
              processGlobalTickForOhlcv(sym, price, vol, currentBucketTime);
            }
          }
        } catch (e) {
          if (isDhanPermissionOrThrottleError(e)) {
            consecutiveGlobalTickFailures += 1;
            const cooldownMs = consecutiveGlobalTickFailures >= GLOBAL_TICK_REST_FAILURES_BEFORE_LONG_PAUSE
              ? GLOBAL_TICK_REST_AUTH_PAUSE_MS
              : Math.min(60000, 5000 * consecutiveGlobalTickFailures);
            globalTickCooldownUntil = Date.now() + cooldownMs;
            const status = e?.response?.status ?? e?.status ?? "n/a";
            console.warn(
              `[GlobalTickCollector] DhanHQ REST quote rejected missing-symbol batch (status=${status}). ` +
              `Using websocket ticks where available; cooling REST polling ${Math.ceil(cooldownMs / 1000)}s before retry.`
            );
            break;
          }

          console.warn(`[GlobalTickCollector] Error fetching batch:`, e.message);
        }

        // Wait 1000ms between batch requests to reduce Angel One load
        await new Promise(r => setTimeout(r, 1000));
      }
      // Wait 15 seconds before the next full cycle of all chunks
      await new Promise(r => setTimeout(r, 15000));
    }
  })();
}

function startPredictionServices() {
  if (predictionServicesStarted) {
    console.log("[Prediction Services] Already started. Skipping duplicate start.");
    return;
  }

  predictionServicesStarted = true;
  start();
  if (PREDICTION_GAP_FILLER_ENABLED) {
    startBackgroundGapFiller();
  } else {
    console.log("[BackgroundGapFiller] Disabled by PREDICTION_GAP_FILLER_ENABLED=false.");
  }
}

async function startBackgroundGapFiller() {
  console.log("[BackgroundGapFiller] Initializing Startup Run...");
  // DB query replaces HIST_FOLDER

  async function runGapFillerCycle() {
    console.log(`[BackgroundGapFiller] Starting gap fill cycle at ${new Date().toLocaleTimeString()}`);
    try {
      if (!fs.existsSync(HIST_FOLDER)) {
        console.warn("[BackgroundGapFiller] historical_csv folder not found!");
        return;
      }

      const files = fs.readdirSync(HIST_FOLDER).filter(f => f.endsWith('.csv'));
      let addedCount = 0;

      for (const file of files) {
        const symbol = path.basename(file, '.csv');
        const csvPath = path.join(HIST_FOLDER, file);

        try {
          let rawData = await readCSV(csvPath, symbol);
          if (rawData.length > 0) {
            const lastRow = rawData[rawData.length - 1];

            // Initialize duplicate protection without DOWNGRADING it
            if (!global.lastWrittenTimestamp) global.lastWrittenTimestamp = {};
            if (!global.lastWrittenTimestamp[symbol] || lastRow.datetime > global.lastWrittenTimestamp[symbol]) {
              global.lastWrittenTimestamp[symbol] = lastRow.datetime;
            }

            // Use the safest maximum known timestamp
            const safeLastTime = global.lastWrittenTimestamp[symbol];
            const d = new Date(safeLastTime);
            if (!isNaN(d.getTime())) {
              const pad = n => String(n).padStart(2, "0");
              const fromDateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
              const now = new Date();
              const toDateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

              if (fromDateStr < toDateStr) {
                const token = symbols[symbol];
                if (token) {
                  const hist = await smartApi.getCandleData({
                    exchange: "NSE",
                    symboltoken: token,
                    interval: "FIVE_MINUTE",
                    fromdate: fromDateStr,
                    todate: toDateStr,
                    symbol: symbol
                  });
                  // angelone.fetchHistoricalCandles(symbol, token, "FIVE_MINUTE", fromDateStr, toDateStr);
                  if (hist && hist.data) {
                    for (const candle of hist.data) {
                      const candleDate = new Date(candle[0]);
                      const candleDtStr = `${candleDate.getFullYear()}-${pad(candleDate.getMonth() + 1)}-${pad(candleDate.getDate())} ${pad(candleDate.getHours())}:${pad(candleDate.getMinutes())}:00`;

                      if (candleDate > d) {
                        const timePart = candleDtStr.split(' ')[1];
                        const sess = getNseSessionForDate(candleDtStr.split(' ')[0]);
                        const tMin = timeToMinutes(timePart);
                        if (sess && tMin >= sess.openMinutes && tMin <= sess.closeMinutes - 5) {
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
                          const csvLine = `${candleDtStr},${newRow.open},${newRow.high},${newRow.low},${newRow.close},${newRow.volume},0,0,0,0,0\n`;
                          fs.appendFileSync(csvPath, csvLine);
                          global.lastWrittenTimestamp[symbol] = candleDtStr;
                          addedCount++;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        } catch (e) {
          console.warn(`[BackgroundGapFiller] Error processing ${symbol}:`, e.message);
          if (e.message.includes("403") || e.message.includes("429") || (e.response && (e.response.status === 403 || e.response.status === 429))) {
            console.log("[BackgroundGapFiller] API Limit Hit! Sleeping for 5 seconds to cool down...");
            await new Promise(r => setTimeout(r, 5000));
          }
        }

        // Wait 2500ms (2.5 seconds) between stocks to strictly respect Angel One's minute-level limits
        await new Promise(r => setTimeout(r, 2500));
      }

      console.log(`[BackgroundGapFiller] Cycle completed. Appended ${addedCount} total candles.`);
    } catch (err) {
      console.error(`[BackgroundGapFiller] Cycle error:`, err.message);
    }
  }

  // Run continuously in the background as a safety net to ensure NO entries are missed
  (async function loop() {
    while (true) {
      if (!PREDICTION_GAP_FILLER_DURING_MARKET_ENABLED && isNseMarketOpenForGapFiller()) {
        console.log("[BackgroundGapFiller] Market is open. Skipping historical gap fill to protect DhanHQ live feed limits.");
        await new Promise(r => setTimeout(r, 15 * 60 * 1000));
        continue;
      }

      await runGapFillerCycle();

      console.log("[BackgroundGapFiller] Cycle finished. Sleeping for 60 minutes before checking again...");
      // Wait exactly 60 minutes before the next cycle
      await new Promise(r => setTimeout(r, 60 * 60 * 1000));
    }
  })();
}

module.exports = { predictionRouter: router, startPredictionServices };
