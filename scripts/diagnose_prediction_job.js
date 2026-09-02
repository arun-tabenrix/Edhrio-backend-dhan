const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const symbols = require("../services/prediction_engine/symbols");
const { getDB, closeDB } = require("../services/prediction_engine/db");
const { AiTradeLog } = require("../models");
const { Op } = require("sequelize");

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const TARGET_HOUR = boundedEnvNumber("PREDICTION_TARGET_HOUR", 9, 0, 23);
const TARGET_MINUTE = boundedEnvNumber("PREDICTION_TARGET_MINUTE", 15, 0, 59);

function boundedEnvNumber(name, fallback, min, max) {
  const raw = process.env[name];
  const parsed = raw == null || raw === "" ? fallback : Number(raw);
  const value = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(value, min), max);
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function getIstDateStr(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const lookup = {};
  parts.forEach((part) => {
    if (part.type !== "literal") lookup[part.type] = part.value;
  });
  return `${lookup.year}-${lookup.month}-${lookup.day}`;
}

function targetTimestamp(dateStr) {
  return `${dateStr} ${pad(TARGET_HOUR)}:${pad(TARGET_MINUTE)}:00`;
}

function targetLabel() {
  return `${pad(TARGET_HOUR)}:${pad(TARGET_MINUTE)}`;
}

function targetUtcIso(dateStr) {
  const [year, month, day] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, TARGET_HOUR, TARGET_MINUTE, 0) - IST_OFFSET_MS).toISOString();
}

async function safeQuery(pool, label, sql, params) {
  try {
    return await pool.query(sql, params);
  } catch (err) {
    if (err.code === "42P01") {
      console.log(`${label}: table missing`);
      return { rows: [], rowCount: 0 };
    }
    throw err;
  }
}

function validRows(rows) {
  return rows.filter((row) => {
    const volume = Number(row.volume);
    return Number.isFinite(volume) && volume > 1;
  });
}

async function main() {
  const dateStr = process.argv[2] || getIstDateStr();
  const expectedSymbols = Object.keys(symbols);
  const expectedSet = new Set(expectedSymbols);
  const pool = getDB();
  const istTarget = targetTimestamp(dateStr);
  const utcTarget = targetUtcIso(dateStr);

  console.log(`Prediction diagnostic for ${dateStr}`);
  console.log(`Expected symbols: ${expectedSymbols.length}`);
  console.log(`Target candle: ${istTarget} IST (${utcTarget})`);

  const payloadSummary = await safeQuery(
    pool,
    "symbol_payloads",
    `
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE historic_data IS NULL)::int AS null_count,
        COUNT(*) FILTER (
          WHERE jsonb_typeof(historic_data) = 'array'
            AND jsonb_array_length(historic_data) = 0
        )::int AS empty_array_count,
        COUNT(*) FILTER (
          WHERE jsonb_typeof(historic_data) = 'object'
            AND jsonb_typeof(historic_data->'historic_data') = 'array'
            AND jsonb_array_length(historic_data->'historic_data') = 0
        )::int AS empty_nested_array_count,
        MIN(updated_at) AS oldest_payload_update,
        MAX(updated_at) AS newest_payload_update
      FROM symbol_payloads
      WHERE symbol = ANY($1)
    `,
    [expectedSymbols],
  );
  console.log("symbol_payloads summary:", payloadSummary.rows[0] || {});

  const payloadSymbolsRes = await safeQuery(
    pool,
    "symbol_payloads",
    "SELECT symbol FROM symbol_payloads WHERE symbol = ANY($1)",
    [expectedSymbols],
  );
  const payloadSymbols = new Set(payloadSymbolsRes.rows.map((row) => row.symbol));
  const missingPayloadSymbols = expectedSymbols.filter((symbol) => !payloadSymbols.has(symbol));
  console.log(`Missing symbol_payloads: ${missingPayloadSymbols.length}`);
  if (missingPayloadSymbols.length > 0) {
    console.log("Missing payload sample:", missingPayloadSymbols.slice(0, 25).join(", "));
  }

  const candlesRes = await safeQuery(
    pool,
    '"Candles"',
    `
      SELECT symbol, "timestamp", volume
      FROM "Candles"
      WHERE symbol = ANY($1)
        AND exchange = 'NSE'
        AND interval = 'FIVE_MINUTE'
        AND (
          "timestamp" = $2::timestamp
          OR "timestamp" = $3::timestamptz
          OR ("timestamp" AT TIME ZONE 'Asia/Kolkata') = $2::timestamp
        )
    `,
    [expectedSymbols, istTarget, utcTarget],
  );

  const historicalRes = await safeQuery(
    pool,
    "historical_candles5m",
    `
      SELECT symbol, datetime AS "timestamp", volume
      FROM historical_candles5m
      WHERE symbol = ANY($1)
        AND datetime = $2::timestamp
    `,
    [expectedSymbols, istTarget],
  );

  const candles5mRes = await safeQuery(
    pool,
    "historical_candles5m",
    `
      SELECT symbol, timestamp, volume
      FROM historical_candles5m
      WHERE symbol = ANY($1)
        AND timestamp = $2::timestamp
    `,
    [expectedSymbols, istTarget],
  );

  const readiness = new Map();
  [
    ["Candles", validRows(candlesRes.rows)],
    ["historical_candles5m", validRows(historicalRes.rows)],
    ["historical_candles5m", validRows(candles5mRes.rows)],
  ].forEach(([source, rows]) => {
    rows.forEach((row) => {
      if (expectedSet.has(row.symbol) && !readiness.has(row.symbol)) {
        readiness.set(row.symbol, source);
      }
    });
    console.log(`${source} valid ${targetLabel()} rows: ${new Set(rows.map((row) => row.symbol)).size}`);
  });

  const missingCandleSymbols = expectedSymbols.filter((symbol) => !readiness.has(symbol));
  console.log(`Ready ${targetLabel()} candles across all sources: ${readiness.size}/${expectedSymbols.length}`);
  console.log(`Missing ${targetLabel()} candles: ${missingCandleSymbols.length}`);
  if (missingCandleSymbols.length > 0) {
    console.log("Missing candle sample:", missingCandleSymbols.slice(0, 40).join(", "));
  }

  const latestBucketsRes = await safeQuery(
    pool,
    '"Candles" latest buckets',
    `
      SELECT "timestamp", COUNT(DISTINCT symbol)::int AS symbol_count
      FROM "Candles"
      WHERE exchange = 'NSE'
        AND interval = 'FIVE_MINUTE'
        AND symbol = ANY($1)
        AND "timestamp" >= $2::date
        AND "timestamp" < ($2::date + INTERVAL '1 day')
      GROUP BY "timestamp"
      ORDER BY "timestamp" DESC
      LIMIT 12
    `,
    [expectedSymbols, dateStr],
  );
  console.log("Latest Candles buckets today:", latestBucketsRes.rows);

  const dayStart = new Date(`${dateStr}T00:00:00+05:30`);
  const tradeWhere = {
    created_at: {
      [Op.gte]: dayStart,
    },
  };
  const tradeCount = await AiTradeLog.count({ where: tradeWhere });
  const trades = await AiTradeLog.findAll({
    where: tradeWhere,
    order: [["created_at", "DESC"]],
    limit: 10,
    raw: true,
  });
  console.log(`AI trade logs today: ${tradeCount} (showing latest ${trades.length})`);
  if (trades.length > 0) {
    console.table(
      trades.map((trade) => ({
        symbol: trade.symbol,
        signal: trade.signal,
        trade_type: trade.trade_type,
        entry_time: trade.entry_time,
        created_at: trade.created_at,
      })),
    );
  }
}

main()
  .catch((err) => {
    console.error("Diagnostic failed:", err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await closeDB();
    } catch (_) {}
    process.exit();
  });
