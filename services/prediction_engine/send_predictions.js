const fs = require("fs");
const path = require("path");
const axios = require("axios");
const cron = require("node-cron");
const postgresDb = require("./db");
const symbolsList = require("./symbols.js");
const { AiTradeLog } = require("../../models");
const { getIO } = require("../socket");
const store = require("../marketStore");
const { getRecentAggregatedLiveCandles } = require("../liveCandleUtils");
const { getNseSessionForDate, isNseTradingDate, minutesToHHMM } = require("../marketCalendar");
const EVENTS = require("../../constants/socketEvents");

// THIS IS FOR SHUBAM BACKEND PYTHON INSTANCE.
const PREDICT_URL = process.env.PREDICT_URL;

let LOG_FILE;
let PAYLOAD_LOG;
let logStream;
let payloadLogStream;
let tickLogStream;
let predictionResultsSnapshot = null;

function boundedEnvNumber(name, fallback, min = -Infinity, max = Infinity) {
  const raw = process.env[name];
  const parsed = raw == null || raw === "" ? fallback : Number(raw);
  const value = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(value, min), max);
}

const DEFAULT_TARGET_HOUR = 9;
const DEFAULT_TARGET_MINUTE = 15;
let activeTargetHour = DEFAULT_TARGET_HOUR;
let activeTargetMinute = DEFAULT_TARGET_MINUTE;
const PREDICTION_RUN_HOUR = boundedEnvNumber("PREDICTION_RUN_HOUR", 9, 0, 23);
const PREDICTION_RUN_MINUTE = boundedEnvNumber("PREDICTION_RUN_MINUTE", 22, 0, 59);
const PREDICTION_LOCK_HOUR = boundedEnvNumber("PREDICTION_LOCK_HOUR", 9, 0, 23);
const PREDICTION_LOCK_MINUTE = boundedEnvNumber("PREDICTION_LOCK_MINUTE", 23, 0, 59);
const IST_TIME_ZONE = "Asia/Kolkata";
const PREDICTION_CRON_EXPRESSION = "* * * * *";
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const PREDICTION_TEST_RUN_GRACE_MS = boundedEnvNumber(
  "PREDICTION_TEST_RUN_GRACE_MS",
  10 * MS_PER_MINUTE,
  MS_PER_MINUTE,
  60 * MS_PER_MINUTE,
);
const DB_TICK_MAX_WAIT_MS = boundedEnvNumber(
  "PREDICTION_DB_TICK_MAX_WAIT_MS",
  15000,
  5000,
  2 * MS_PER_MINUTE,
);
const DB_TICK_RETRY_INTERVAL_MS = boundedEnvNumber(
  "PREDICTION_DB_TICK_RETRY_INTERVAL_MS",
  5000,
  1000,
  30000,
);
const PREDICTION_ALLOW_PARTIAL_DB_TICKS =
  String(process.env.PREDICTION_ALLOW_PARTIAL_DB_TICKS || "false").toLowerCase() === "true";
const PREDICTION_STRICT_WAIT_UNTIL_ALL_TICKS =
  String(process.env.PREDICTION_STRICT_WAIT_UNTIL_ALL_TICKS || "true").toLowerCase() !== "false";
const PREDICTION_REPAIR_MISSING_915_CANDLES =
  String(process.env.PREDICTION_REPAIR_MISSING_915_CANDLES || "true").toLowerCase() !== "false";
const PREDICTION_REPAIR_DISPATCH_LAST =
  String(process.env.PREDICTION_REPAIR_DISPATCH_LAST || "true").toLowerCase() !== "false";
const PREDICTION_REPAIR_START_AFTER_LOCK =
  String(process.env.PREDICTION_REPAIR_START_AFTER_LOCK || "true").toLowerCase() !== "false";
const PREDICTION_REPAIR_MAX_SYMBOLS = boundedEnvNumber(
  "PREDICTION_REPAIR_MAX_SYMBOLS",
  206,
  0,
  206,
);
const PREDICTION_REPAIR_FETCH_DELAY_MS = boundedEnvNumber(
  "PREDICTION_REPAIR_FETCH_DELAY_MS",
  0,
  0,
  5000,
);
const PREDICTION_REPAIR_SYMBOL_TIMEOUT_MS = boundedEnvNumber(
  "PREDICTION_REPAIR_SYMBOL_TIMEOUT_MS",
  20000,
  5000,
  30000,
);
const PREDICTION_REPAIR_MAX_TOTAL_MS = boundedEnvNumber(
  "PREDICTION_REPAIR_MAX_TOTAL_MS",
  30 * MS_PER_MINUTE,
  30 * 1000,
  2 * 60 * MS_PER_MINUTE,
);
const PREDICTION_REPAIR_TO_MINUTES = boundedEnvNumber(
  "PREDICTION_REPAIR_TO_MINUTES",
  10,
  5,
  30,
);
const PREDICTION_SCHEDULER_HEARTBEAT_MINUTES = boundedEnvNumber(
  "PREDICTION_SCHEDULER_HEARTBEAT_MINUTES",
  5,
  1,
  60,
);
const PREDICTION_API_CONCURRENCY = boundedEnvNumber(
  "PREDICTION_API_CONCURRENCY",
  4,
  1,
  20,
);
const PREDICTION_API_TIMEOUT_MS = boundedEnvNumber(
  "PREDICTION_API_TIMEOUT_MS",
  60000,
  1000,
  120000,
);
const PREDICTION_API_MAX_RETRIES = boundedEnvNumber(
  "PREDICTION_API_MAX_RETRIES",
  3,
  1,
  5,
);
const PREDICTION_API_RETRY_DELAY_MS = boundedEnvNumber(
  "PREDICTION_API_RETRY_DELAY_MS",
  1000,
  0,
  5000,
);
const PREDICTION_ENFORCE_FRESH_SYMBOL_PAYLOADS =
  String(process.env.PREDICTION_ENFORCE_FRESH_SYMBOL_PAYLOADS || "true").toLowerCase() !== "false";
const LAST_PREDICTION_RUN_FILE = path.join(__dirname, "last_prediction_run_date.txt");
const PREDICTION_STATUS_FILE = path.join(__dirname, "latest_prediction_status.json");
const PREDICTION_SCHEDULE_STATUS_FILE = path.join(__dirname, "latest_prediction_schedule_status.json");
const PREDICTION_RESULTS_FILE = path.join(__dirname, "latest_prediction_results.json");
const PREDICTION_RUNTIME_CONFIG_FILE = path.join(__dirname, "..", "..", "data", "prediction_runtime_config.json");
const PREDICTION_STATUS_REPLAY_RUNNING_TTL_MS = boundedEnvNumber(
  "PREDICTION_STATUS_REPLAY_RUNNING_TTL_MS",
  5 * MS_PER_MINUTE,
  MS_PER_MINUTE,
  60 * MS_PER_MINUTE,
);
const PREDICTION_EMIT_SCHEDULE_STATUS = process.env.PREDICTION_EMIT_SCHEDULE_STATUS === "true";

const TICK_SOURCE_PRIORITY = {
  historical_candles5m: 0,
  historical_candles5m: 1,
  candles_table: 2,
  angel_one_ws: 3,
  angel_one_rest: 4,
  database: 5,
};

function getIstParts(date = new Date()) {
  const formattedParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: IST_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const parts = formattedParts.reduce((acc, part) => {
    if (part.type !== "literal") acc[part.type] = part.value;
    return acc;
  }, {});

  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

function formatIstDateTime(dateValue) {
  const parts = getIstParts(new Date(dateValue));
  return `${parts.dateStr} ${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}:${String(parts.second).padStart(2, "0")}`;
}

function getIstWallClockUtcMs(dateStr, hour, minute) {
  const [year, month, day] = dateStr.split("-").map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, 0) - IST_OFFSET_MS;
}

function isValidHourMinute(hour, minute) {
  return (
    Number.isInteger(hour) &&
    Number.isInteger(minute) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59
  );
}

function formatHourMinute(hour, minute) {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function isValidDateStr(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ""))) return false;

  const [year, month, day] = String(dateStr).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function getFirstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function parseHourMinuteInput(value, fieldName) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 59) {
    throw new Error(`${fieldName} must be an integer between 0 and 59.`);
  }
  return parsed;
}

function parseHourInput(value, fieldName) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) {
    throw new Error(`${fieldName} must be an integer between 0 and 23.`);
  }
  return parsed;
}

function readPredictionRuntimeConfigFromDisk() {
  try {
    if (!fs.existsSync(PREDICTION_RUNTIME_CONFIG_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(PREDICTION_RUNTIME_CONFIG_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    console.warn("[Prediction Runtime Config] Could not read config:", err.message);
    return null;
  }
}

function writePredictionRuntimeConfig(config) {
  try {
    fs.mkdirSync(path.dirname(PREDICTION_RUNTIME_CONFIG_FILE), { recursive: true });
    fs.writeFileSync(PREDICTION_RUNTIME_CONFIG_FILE, JSON.stringify(config, null, 2), "utf8");
  } catch (err) {
    console.warn("[Prediction Runtime Config] Could not persist config:", err.message);
  }
  return config;
}

let predictionRuntimeConfigLoaded = false;
let predictionRuntimeConfig = null;

function getPredictionRuntimeConfig({ reload = false } = {}) {
  if (!predictionRuntimeConfigLoaded || reload) {
    predictionRuntimeConfig = readPredictionRuntimeConfigFromDisk();
    predictionRuntimeConfigLoaded = true;
  }
  return predictionRuntimeConfig;
}

function normalizePredictionRuntimeSchedule(input = {}) {
  const enabledInput = getFirstDefined(input.enabled, input.isEnabled, true);
  const enabled = !(enabledInput === false || String(enabledInput).toLowerCase() === "false");
  const updatedAt = new Date().toISOString();

  if (!enabled) {
    return {
      enabled: false,
      updated_at: updatedAt,
      source: "runtime_api",
    };
  }

  const testRunDate = String(getFirstDefined(
    input.testRunDate,
    input.test_run_date,
    input.PREDICTION_TEST_RUN_DATE,
  ) || "").trim();
  if (!isValidDateStr(testRunDate)) {
    throw new Error("testRunDate must be in YYYY-MM-DD format.");
  }

  const testRunHour = parseHourInput(getFirstDefined(
    input.testRunHour,
    input.test_run_hour,
    input.PREDICTION_TEST_RUN_HOUR,
  ), "testRunHour");
  const testRunMinute = parseHourMinuteInput(getFirstDefined(
    input.testRunMinute,
    input.test_run_minute,
    input.PREDICTION_TEST_RUN_MINUTE,
  ), "testRunMinute");

  const targetHour = parseHourInput(getFirstDefined(
    input.targetHour,
    input.target_hour,
    input.PREDICTION_TARGET_HOUR,
    DEFAULT_TARGET_HOUR,
  ), "targetHour");
  const targetMinute = parseHourMinuteInput(getFirstDefined(
    input.targetMinute,
    input.target_minute,
    input.PREDICTION_TARGET_MINUTE,
    DEFAULT_TARGET_MINUTE,
  ), "targetMinute");

  return {
    enabled: true,
    testRunDate,
    testRunHour,
    testRunMinute,
    targetHour,
    targetMinute,
    source: "runtime_api",
    runId: `${testRunDate}|${formatHourMinute(testRunHour, testRunMinute)}|${Date.now()}`,
    updated_at: updatedAt,
  };
}

function getRuntimeTestScheduleForDate(dateStr) {
  const config = getPredictionRuntimeConfig();
  if (
    config?.enabled &&
    config.testRunDate === dateStr &&
    isValidHourMinute(config.testRunHour, config.testRunMinute)
  ) {
    return {
      hour: config.testRunHour,
      minute: config.testRunMinute,
      source: "runtime_test_override",
      runId: config.runId,
      target: isValidHourMinute(config.targetHour, config.targetMinute)
        ? {
          hour: config.targetHour,
          minute: config.targetMinute,
          source: "runtime_api_target",
          is_test_target_override: true,
        }
        : null,
    };
  }
  return null;
}

function setPredictionRuntimeSchedule(input = {}) {
  const config = normalizePredictionRuntimeSchedule(input);
  predictionRuntimeConfig = writePredictionRuntimeConfig(config);
  predictionRuntimeConfigLoaded = true;
  lastMissedRunKey = null;
  emitNextPredictionScheduleStatus("runtime_test_schedule_update");
  return getPredictionRuntimeScheduleStatus();
}

function clearPredictionRuntimeSchedule() {
  predictionRuntimeConfig = writePredictionRuntimeConfig({
    enabled: false,
    updated_at: new Date().toISOString(),
    source: "runtime_api",
  });
  predictionRuntimeConfigLoaded = true;
  lastMissedRunKey = null;
  emitNextPredictionScheduleStatus("runtime_test_schedule_clear");
  return getPredictionRuntimeScheduleStatus();
}

function getPredictionRunScheduleForDate(dateStr) {
  const runtimeSchedule = getRuntimeTestScheduleForDate(dateStr);
  if (runtimeSchedule) return runtimeSchedule;

  return {
    hour: PREDICTION_RUN_HOUR,
    minute: PREDICTION_RUN_MINUTE,
    source: "default",
  };
}

function getPredictionRunKey(dateStr, schedule = getPredictionRunScheduleForDate(dateStr)) {
  if (isOneTimeTestOverride(schedule)) {
    return [
      dateStr,
      schedule.source,
      `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`,
      schedule.runId || "runtime",
    ].join("|");
  }

  return dateStr;
}

function isOneTimeTestOverride(schedule) {
  return ["one_time_test_override", "runtime_test_override"].includes(schedule?.source);
}

function getDefaultPredictionTarget() {
  return {
    hour: DEFAULT_TARGET_HOUR,
    minute: DEFAULT_TARGET_MINUTE,
    source: "default_915",
    is_test_target_override: false,
  };
}

function getPredictionTargetForSchedule(schedule, { allowManualOverride = false } = {}) {
  if ((allowManualOverride || isOneTimeTestOverride(schedule)) && schedule?.target) {
    return schedule.target;
  }

  return getDefaultPredictionTarget();
}

function setActivePredictionTarget(target = getDefaultPredictionTarget()) {
  activeTargetHour = target.hour;
  activeTargetMinute = target.minute;
  return target;
}

function isPastOneTimeTestWindow(dateStr, schedule, nowMs = Date.now()) {
  if (!isOneTimeTestOverride(schedule)) return false;
  const scheduledMs = getIstWallClockUtcMs(dateStr, schedule.hour, schedule.minute);
  return nowMs >= scheduledMs + PREDICTION_TEST_RUN_GRACE_MS;
}

function hasCompletedRunForSchedule(lastRunKey, dateStr, schedule) {
  if (!lastRunKey) return false;
  const currentRunKey = getPredictionRunKey(dateStr, schedule);

  if (isOneTimeTestOverride(schedule)) {
    return lastRunKey === currentRunKey;
  }

  return lastRunKey === dateStr || lastRunKey.startsWith(`${dateStr}|`);
}

function getIstDateStrOffset(dateStr, dayOffset) {
  const [year, month, day] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + dayOffset));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function getPreviousNseTradingDate(dateStr) {
  for (let dayOffset = -1; dayOffset >= -14; dayOffset -= 1) {
    const candidate = getIstDateStrOffset(dateStr, dayOffset);
    if (getNseSessionForDate(candidate)) return candidate;
  }
  throw new Error(`Could not find previous NSE trading day before ${dateStr}.`);
}

function getExpectedPayloadLastDateTime(predictionDateStr) {
  const payloadDateStr = getPreviousNseTradingDate(predictionDateStr);
  const session = getNseSessionForDate(payloadDateStr);
  const lastStartMinutes = session.closeMinutes - 5;
  return {
    payloadDateStr,
    lastDateTime: `${payloadDateStr} ${minutesToHHMM(lastStartMinutes)}:00`,
  };
}

function getIstTargetUtcMs(date = new Date(), hour, minute) {
  const dateStr = getIstParts(date).dateStr;
  const schedule = isValidHourMinute(hour, minute)
    ? { hour, minute }
    : getPredictionRunScheduleForDate(dateStr);
  return getIstWallClockUtcMs(dateStr, schedule.hour, schedule.minute);
}

function getIstWallClockDateTime(dateStr, hour = activeTargetHour, minute = activeTargetMinute) {
  return `${dateStr} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
}

function getIstWallClockMinute(dateStr, hour = activeTargetHour, minute = activeTargetMinute) {
  return `${dateStr} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function addMinutesToIstWallClock(dateStr, hour, minute, minutesToAdd) {
  const utcMs = getIstWallClockUtcMs(dateStr, hour, minute) + minutesToAdd * MS_PER_MINUTE;
  return formatIstDateTime(new Date(utcMs)).slice(0, 16);
}

function getTargetCandleLabel(target = { hour: activeTargetHour, minute: activeTargetMinute }) {
  return formatHourMinute(target.hour, target.minute);
}

function getTargetCandleRangeLabel(dateStr, target = { hour: activeTargetHour, minute: activeTargetMinute }) {
  const from = getIstWallClockMinute(dateStr, target.hour, target.minute).slice(11);
  const to = addMinutesToIstWallClock(dateStr, target.hour, target.minute, 5).slice(11);
  return `${from}-${to}`;
}

function getPredictionLockLabel() {
  return formatHourMinute(PREDICTION_LOCK_HOUR, PREDICTION_LOCK_MINUTE);
}

function getPredictionLockDeadlineMs(dateStr) {
  return getIstWallClockUtcMs(dateStr, PREDICTION_LOCK_HOUR, PREDICTION_LOCK_MINUTE);
}

function getTickReadinessDeadlineMs(dateStr, startedAtMs = Date.now()) {
  const lockDeadlineMs = getPredictionLockDeadlineMs(dateStr);
  const repairBudgetMs = PREDICTION_REPAIR_MISSING_915_CANDLES
    ? PREDICTION_REPAIR_MAX_TOTAL_MS
    : 0;
  const repairDeadlineMs = startedAtMs + DB_TICK_MAX_WAIT_MS + repairBudgetMs;

  return Math.max(lockDeadlineMs, repairDeadlineMs);
}

function getDeadlineRemainingMs(deadlineMs) {
  if (!Number.isFinite(deadlineMs)) return Infinity;
  return Math.max(0, deadlineMs - Date.now());
}

function getIstWallClockUtcIso(dateStr, hour = activeTargetHour, minute = activeTargetMinute) {
  return new Date(getIstWallClockUtcMs(dateStr, hour, minute)).toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, message) {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

async function asyncPool(concurrency, items, iteratorFn) {
  const ret = [];
  const executing = new Set();
  for (const item of items) {
    const p = Promise.resolve().then(() => iteratorFn(item));
    ret.push(p);
    executing.add(p);
    const clean = () => executing.delete(p);
    p.then(clean).catch(clean);
    if (executing.size >= concurrency) await Promise.race(executing);
  }
  return Promise.all(ret);
}

function logPayload(msg) {
  if (payloadLogStream) {
    const timestamp = new Date().toISOString();
    payloadLogStream.write(`[${timestamp}] ${msg}\n`);
  }
}

function writePredictionStatus(payload) {
  const statusDate = payload?.date || getIstParts().dateStr;
  const status = {
    updated_at: new Date().toISOString(),
    target_candle_time: getTargetCandleLabel(),
    target_candle_range: getTargetCandleRangeLabel(statusDate),
    ...payload,
  };

  try {
    fs.writeFileSync(PREDICTION_STATUS_FILE, JSON.stringify(status, null, 2), "utf8");
  } catch (err) {
    console.warn("[Prediction Status] Could not persist status:", err.message);
  }

  return status;
}

function readLatestPredictionStatus() {
  try {
    if (!fs.existsSync(PREDICTION_STATUS_FILE)) return null;
    return JSON.parse(fs.readFileSync(PREDICTION_STATUS_FILE, "utf8"));
  } catch (err) {
    console.warn("[Prediction Status] Could not read status:", err.message);
    return null;
  }
}

function getPredictionStatusUpdatedMs(status) {
  const ms = new Date(status?.updated_at || status?.updatedAt || 0).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function isPredictionStatusTerminal(status) {
  return ["done", "error", "skipped"].includes(String(status?.status || "").toLowerCase());
}

function isPredictionStatusReplayable(status, nowMs = Date.now()) {
  if (!status) return false;

  const state = String(status.status || "").toLowerCase();
  if (state === "scheduled") return false;
  if (isPredictionStatusTerminal(status)) return true;
  if (state !== "running") return false;
  if (predictionRunInProgress) return true;

  const updatedMs = getPredictionStatusUpdatedMs(status);
  return updatedMs > 0 && nowMs - updatedMs <= PREDICTION_STATUS_REPLAY_RUNNING_TTL_MS;
}

function readReplayablePredictionStatus() {
  const status = readLatestPredictionStatus();
  return isPredictionStatusReplayable(status) ? status : null;
}

function writePredictionScheduleStatus(payload) {
  const status = {
    updated_at: new Date().toISOString(),
    ...payload,
  };

  try {
    fs.writeFileSync(PREDICTION_SCHEDULE_STATUS_FILE, JSON.stringify(status, null, 2), "utf8");
  } catch (err) {
    console.warn("[Prediction Schedule] Could not persist schedule status:", err.message);
  }

  return status;
}

function readLatestPredictionScheduleStatus() {
  try {
    if (!fs.existsSync(PREDICTION_SCHEDULE_STATUS_FILE)) return null;
    return JSON.parse(fs.readFileSync(PREDICTION_SCHEDULE_STATUS_FILE, "utf8"));
  } catch (err) {
    console.warn("[Prediction Schedule] Could not read schedule status:", err.message);
    return null;
  }
}

function writePredictionResultsSnapshot(snapshot) {
  const normalized = {
    updated_at: new Date().toISOString(),
    ...snapshot,
    results: Array.isArray(snapshot?.results) ? snapshot.results : [],
  };

  predictionResultsSnapshot = normalized;

  try {
    fs.writeFileSync(PREDICTION_RESULTS_FILE, JSON.stringify(normalized, null, 2), "utf8");
  } catch (err) {
    console.warn("[Prediction Results] Could not persist results snapshot:", err.message);
  }

  return normalized;
}

function resetPredictionResultsSnapshot(payload = {}) {
  const date = payload.date || getIstParts().dateStr;
  return writePredictionResultsSnapshot({
    date,
    run_key: payload.run_key || date,
    target_candle_time: payload.target_candle_time || getTargetCandleLabel(),
    target_candle_range: payload.target_candle_range || getTargetCandleRangeLabel(date),
    status: "running",
    results: [],
  });
}

function readLatestPredictionResults() {
  if (predictionResultsSnapshot) return predictionResultsSnapshot;

  try {
    if (!fs.existsSync(PREDICTION_RESULTS_FILE)) return null;
    predictionResultsSnapshot = JSON.parse(fs.readFileSync(PREDICTION_RESULTS_FILE, "utf8"));
    return predictionResultsSnapshot;
  } catch (err) {
    console.warn("[Prediction Results] Could not read results snapshot:", err.message);
    return null;
  }
}

function isPredictionResultsReplayable(snapshot, nowMs = Date.now()) {
  if (!snapshot || !Array.isArray(snapshot.results) || snapshot.results.length === 0) return false;

  const snapshotDate = snapshot.date || snapshot.run_date;
  const today = getIstParts(new Date(nowMs)).dateStr;
  if (snapshotDate && snapshotDate !== today) return false;

  const updatedMs = getPredictionStatusUpdatedMs(snapshot);
  return updatedMs > 0 && nowMs - updatedMs <= MS_PER_DAY;
}

function readReplayablePredictionResults() {
  const snapshot = readLatestPredictionResults();
  return isPredictionResultsReplayable(snapshot) ? snapshot : null;
}

function appendPredictionResultSnapshot(payload) {
  const date = payload?.date || getIstParts().dateStr;
  const runKey = payload?.run_key || date;
  const current = readLatestPredictionResults();
  if (
    current &&
    (current.date || current.run_date) === date &&
    (!payload?.run_key || (current.run_key || date) === runKey) &&
    isPredictionStatusTerminal(current)
  ) {
    console.warn(
      `[Prediction Results] Ignoring late result for locked run ${runKey} (${payload?.symbol || "unknown"}).`,
    );
    return current;
  }

  const base =
    current && (current.date || current.run_date) === date
      ? current
      : { date, run_key: runKey, status: "running", results: [] };
  const results = Array.isArray(base.results) ? [...base.results] : [];
  const symbol = String(payload?.symbol || "").toUpperCase();
  const existingIndex = symbol
    ? results.findIndex((result) => String(result?.symbol || "").toUpperCase() === symbol)
    : -1;

  if (existingIndex >= 0) {
    results[existingIndex] = payload;
  } else {
    results.push(payload);
  }

  return writePredictionResultsSnapshot({
    ...base,
    date,
    run_key: base.run_key || runKey,
    status: "running",
    results,
  });
}

function markPredictionResultsSnapshotStatus(status, payload = {}) {
  const current = readLatestPredictionResults();
  if (!current) return null;

  return writePredictionResultsSnapshot({
    ...current,
    ...payload,
    status,
    results: Array.isArray(current.results) ? current.results : [],
  });
}

function emitPredictionStatus(io, payload) {
  const status = writePredictionStatus(payload);

  const eventName = EVENTS.AI_PREDICTION_STATUS;
  const phase = status.phase || "unknown";
  const state = status.status || "unknown";
  const runKey = status.run_key || status.run_date || "n/a";

  if (!io) {
    console.warn(
      `[Prediction Status] ${eventName} not emitted: Socket.io is unavailable. phase=${phase}, status=${state}, run_key=${runKey}. Latest status was persisted for replay.`
    );
    return status;
  }

  const clientCount = io.sockets?.sockets?.size ?? io.engine?.clientsCount ?? 0;

  try {
    io.emit(eventName, status);
    if (clientCount === 0) {
      console.warn(
        `[Prediction Status] ${eventName} emitted with 0 connected clients. phase=${phase}, status=${state}, run_key=${runKey}. It will replay on next socket connection.`
      );
    } else {
      console.log(
        `[Prediction Status] Emitted ${eventName}. phase=${phase}, status=${state}, run_key=${runKey}, clients=${clientCount}`
      );
    }
  } catch (err) {
    console.error(
      `[Prediction Status] Failed to emit ${eventName}. phase=${phase}, status=${state}, run_key=${runKey}: ${err.message}`
    );
  }

  return status;
}

function getPredictionStatusIo() {
  try {
    return getIO();
  } catch (_) {
    return null;
  }
}

function emitSchedulerStatus(payload) {
  return emitPredictionStatus(getPredictionStatusIo(), {
    timezone: IST_TIME_ZONE,
    ...payload,
  });
}

function isMissingTableError(err) {
  return err?.code === "42P01";
}

function normalizeTickSource(source) {
  const normalized = String(source || "").toLowerCase();
  if (normalized === "angel_one_ws") return "angel_one_ws";
  if (normalized.includes("angel")) return "angel_one_rest";
  if (normalized === "candles" || normalized === "candles_table") return "candles_table";
  if (normalized === "historical_candles5m") return "historical_candles5m";
  if (normalized === "historical_candles5m") return "historical_candles5m";
  return normalized || "database";
}

function getTickSourcePriority(source) {
  const normalized = normalizeTickSource(source);
  return TICK_SOURCE_PRIORITY[normalized] ?? TICK_SOURCE_PRIORITY.database;
}

function isRepairTickResult(result) {
  return (
    normalizeTickSource(result?.source) === "angel_one_rest" ||
    normalizeTickSource(result?.recoveredBy) === "angel_one_rest"
  );
}

function parseTickTimeMs(tick, dateStr) {
  const raw = tick?.timestamp || tick?.datetime || tick?.time || tick?.tickTime;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (Number.isFinite(ms)) return ms;
  }

  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric > 10000000000 ? numeric : numeric * 1000;
  }

  const parsed = new Date(raw).getTime();
  if (Number.isFinite(parsed)) return parsed;

  return getIstWallClockUtcMs(dateStr, activeTargetHour, activeTargetMinute);
}

function buildTickReadinessResult({
  symbol,
  tick,
  dateStr,
  fetchTimeMs,
  source,
  fetchedAtMs = Date.now(),
  sourceDetail,
  recoveredBy,
}) {
  const normalizedSource = normalizeTickSource(source);
  return {
    symbol,
    success: true,
    tick,
    dateStr,
    fetchTimeMs,
    source: normalizedSource,
    sourceDetail: sourceDetail || source,
    recoveredBy,
    fetchedAtMs,
    receivedAt: new Date(fetchedAtMs).toISOString(),
    tickTimeMs: parseTickTimeMs(tick, dateStr),
    sourcePriority: getTickSourcePriority(normalizedSource),
  };
}

function normalizeDbTick(row, source, dateStr, fetchTimeMs) {
  const tick = {
    timestamp: getIstWallClockDateTime(dateStr),
    datetime: getIstWallClockDateTime(dateStr),
    open: parseFloat(row.open),
    high: parseFloat(row.high),
    low: parseFloat(row.low),
    close: parseFloat(row.close),
    volume: parseInt(row.volume, 10),
  };

  if (
    !Number.isFinite(tick.open) ||
    !Number.isFinite(tick.high) ||
    !Number.isFinite(tick.low) ||
    !Number.isFinite(tick.close) ||
    !Number.isFinite(tick.volume) ||
    tick.volume < 0
  ) {
    return null;
  }

  return buildTickReadinessResult({
    symbol: row.symbol,
    tick,
    dateStr,
    fetchTimeMs,
    source,
  });
}

function normalizeLiveTick(symbol, candle, dateStr, fetchTimeMs) {
  const tick = {
    timestamp: getIstWallClockDateTime(dateStr),
    datetime: getIstWallClockDateTime(dateStr),
    open: parseFloat(candle.open),
    high: parseFloat(candle.high),
    low: parseFloat(candle.low),
    close: parseFloat(candle.close),
    volume: parseInt(candle.volume, 10),
  };

  if (
    !Number.isFinite(tick.open) ||
    !Number.isFinite(tick.high) ||
    !Number.isFinite(tick.low) ||
    !Number.isFinite(tick.close) ||
    !Number.isFinite(tick.volume) ||
    tick.volume < 0
  ) {
    return null;
  }

  return buildTickReadinessResult({
    symbol,
    tick,
    dateStr,
    fetchTimeMs,
    source: "angel_one_ws",
    sourceDetail: "liveMinuteHistory",
  });
}

async function fetchTicksFromLiveStore(symbols, dateStr) {
  const startedAt = Date.now();
  const targetStartMs = getIstWallClockUtcMs(dateStr, activeTargetHour, activeTargetMinute);
  const targetCompleteMs = targetStartMs + 5 * MS_PER_MINUTE;
  const results = new Map();

  if (Date.now() < targetCompleteMs) {
    return results;
  }

  for (const symbol of symbols) {
    const token = symbolsList[symbol];
    if (!token) continue;

    const cleanSymbol = String(symbol || "").toUpperCase();
    const tokenKey = String(token || "").replace(/\"/g, "").trim();
    const latestMarketData =
      store.latestMarketData?.[`${cleanSymbol}:NSE`] ||
      store.latestMarketData?.[cleanSymbol] ||
      null;

    const recentLiveCandles = getRecentAggregatedLiveCandles({
      token: tokenKey,
      symbol: cleanSymbol,
      exchange: "NSE",
      interval: "FIVE_MINUTE",
      latestMarketData,
      buckets: 6,
    });

    const targetCandle = recentLiveCandles.find((candle) => {
      const candleMs = Number(candle.minute || (Number(candle.time) * 1000));
      return Number.isFinite(candleMs) && candleMs === targetStartMs;
    });

    if (!targetCandle) continue;

    const normalized = normalizeLiveTick(cleanSymbol, targetCandle, dateStr, Date.now() - startedAt);
    if (normalized) results.set(cleanSymbol, normalized);
  }

  return results;
}

async function fetchTicksFromCandlesTable(pool, symbols, dateStr) {
  const startedAt = Date.now();
  const istDateTime = getIstWallClockDateTime(dateStr);
  const utcIso = getIstWallClockUtcIso(dateStr);

  try {
    const res = await pool.query(
      `
        SELECT symbol, "timestamp", open, high, low, close, volume
        FROM candles
        WHERE symbol = ANY($1)
          AND exchange = 'NSE'
          AND interval = 'FIVE_MINUTE'
          AND (
            "timestamp" = $2::timestamp
            OR "timestamp" = $3::timestamptz
            OR ("timestamp" AT TIME ZONE 'Asia/Kolkata') = $2::timestamp
          )
      `,
      [symbols, istDateTime, utcIso],
    );

    const fetchTimeMs = Date.now() - startedAt;
    return res.rows.reduce((acc, row) => {
      const normalized = normalizeDbTick(row, "candles_table", dateStr, fetchTimeMs);
      if (normalized && !acc.has(row.symbol)) acc.set(row.symbol, normalized);
      return acc;
    }, new Map());
  } catch (err) {
    if (isMissingTableError(err)) return new Map();
    throw err;
  }
}

// async function fetchTicksFromHistoricalCandlesTable(pool, symbols, dateStr) {
//   const startedAt = Date.now();
//   const istDateTime = getIstWallClockDateTime(dateStr);

//   try {
//     const res = await pool.query(
//       `
//         SELECT symbol, timestamp AS datetime, open, high, low, close, volume
//         FROM historical_candles5m
//         WHERE symbol = ANY($1)
//           AND timestamp = $2::timestamp
//       `,
//       [symbols, istDateTime],
//     );

//     const fetchTimeMs = Date.now() - startedAt;
//     return res.rows.reduce((acc, row) => {
//       const normalized = normalizeDbTick(row, "historical_candles5m", dateStr, fetchTimeMs);
//       if (normalized && !acc.has(row.symbol)) acc.set(row.symbol, normalized);
//       return acc;
//     }, new Map());
//   } catch (err) {
//     if (isMissingTableError(err)) return new Map();
//     throw err;
//   }
// }

async function fetchTicksFromCandles5mTable(pool, symbols, dateStr) {
  const startedAt = Date.now();
  const istDateTime = getIstWallClockDateTime(dateStr);

  try {
    const res = await pool.query(
      `
        SELECT symbol, timestamp, open, high, low, close, volume
        FROM historical_candles5m
        WHERE symbol = ANY($1)
          AND timestamp = $2::timestamp
      `,
      [symbols, istDateTime],
    );

    const fetchTimeMs = Date.now() - startedAt;
    return res.rows.reduce((acc, row) => {
      const normalized = normalizeDbTick(row, "historical_candles5m", dateStr, fetchTimeMs);
      if (normalized && !acc.has(row.symbol)) acc.set(row.symbol, normalized);
      return acc;
    }, new Map());
  } catch (err) {
    if (isMissingTableError(err)) return new Map();
    throw err;
  }
}

async function fetchDbTicksForSymbols(pool, symbols, dateStr) {
  const tickResults = new Map();
  const sources = [
    fetchTicksFromCandles5mTable,
    // fetchTicksFromHistoricalCandlesTable,
    fetchTicksFromCandlesTable,

  ];

  for (const fetchFromSource of sources) {
    const missingSymbols = symbols.filter((symbol) => !tickResults.has(symbol));
    if (missingSymbols.length === 0) break;

    const sourceResults = await fetchFromSource(pool, missingSymbols, dateStr);
    sourceResults.forEach((value, key) => {
      if (!tickResults.has(key)) tickResults.set(key, value);
    });
  }

  return tickResults;
}

async function fetchPredictionTicksForSymbols(pool, symbols, dateStr) {
  const tickResults = await fetchDbTicksForSymbols(pool, symbols, dateStr);
  const missingAfterDb = symbols.filter((symbol) => !tickResults.has(symbol));
  if (missingAfterDb.length === 0) return tickResults;

  const liveResults = await fetchTicksFromLiveStore(missingAfterDb, dateStr);
  liveResults.forEach((value, key) => {
    if (!tickResults.has(key)) tickResults.set(key, value);
  });

  return tickResults;
}

function getTickSourceCounts(tickResults) {
  const values = tickResults instanceof Map ? Array.from(tickResults.values()) : Object.values(tickResults || {});
  return values.reduce((acc, result) => {
    if (!result?.success) return acc;
    const source = normalizeTickSource(result.source);
    acc[source] = (acc[source] || 0) + 1;
    return acc;
  }, {});
}

async function repairMissing915CandlesFromAngel(pool, missingSymbols, dateStr, io, options = {}) {
  if (!PREDICTION_REPAIR_MISSING_915_CANDLES || missingSymbols.length === 0) {
    return new Map();
  }

  const onReadyTicks = typeof options.onReadyTicks === "function" ? options.onReadyTicks : null;
  const progressivePrediction = Boolean(onReadyTicks) || Boolean(options.progressivePrediction);
  const targetLabel = getTargetCandleLabel();
  const symbolsToRepair = missingSymbols.slice(0, PREDICTION_REPAIR_MAX_SYMBOLS);
  if (symbolsToRepair.length === 0) return new Map();

  const remainingUntilDeadlineMs = options.deadlineMs
    ? getDeadlineRemainingMs(options.deadlineMs)
    : PREDICTION_REPAIR_MAX_TOTAL_MS;
  const repairTimeBudgetMs = Math.min(PREDICTION_REPAIR_MAX_TOTAL_MS, remainingUntilDeadlineMs);
  if (repairTimeBudgetMs <= 0) {
    console.warn(`[Prediction DB Repair] Skipping Angel repair: ${getPredictionLockLabel()} lock deadline has been reached.`);
    return new Map();
  }

  let getCandlesWithCache;
  try {
    ({ getCandlesWithCache } = require("../dbService"));
  } catch (err) {
    console.warn("[Prediction DB Repair] Could not load dbService repair path:", err.message);
    return new Map();
  }

  const repairedTicks = new Map();
  const failedRepairs = [];
  const repairStartedAt = Date.now();
  const totalSymbols = Number(options.totalSymbols || missingSymbols.length);
  const readyBeforeRepair = Math.max(
    0,
    Number(options.readyBeforeRepair ?? Math.max(0, totalSymbols - missingSymbols.length)),
  );
  const repairRound = Math.max(1, Number(options.repairRound || 1));
  let attemptedRepairs = 0;
  let repairStoppedReason = null;
  const fromDate = getIstWallClockMinute(dateStr);
  const toDate = addMinutesToIstWallClock(
    dateStr,
    activeTargetHour,
    activeTargetMinute,
    PREDICTION_REPAIR_TO_MINUTES,
  );

  console.warn(
    `[Prediction DB Repair] Fetching missing ${targetLabel} candles from Angel historical API for ` +
    `${symbolsToRepair.length}/${missingSymbols.length} missing symbol(s). Range=${fromDate} -> ${toDate}.`,
  );

  function emitRepairProgress(processed, lastSymbol = null) {
    if (!io) return;

    const fetched = Math.min(totalSymbols, readyBeforeRepair + repairedTicks.size);
    const pending = Math.max(0, totalSymbols - fetched);
    const remainingMissingSymbols = missingSymbols.filter((symbol) => !repairedTicks.has(symbol));

    emitPredictionStatus(io, {
      status: "running",
      phase: "repairing_missing_915_candles",
      date: dateStr,
      total: totalSymbols,
      fetched,
      pending,
      repair_round: repairRound,
      repair_total: symbolsToRepair.length,
      repair_processed: processed,
      repair_success: repairedTicks.size,
      repair_failed: failedRepairs.length,
      repair_symbol_timeout_ms: PREDICTION_REPAIR_SYMBOL_TIMEOUT_MS,
      repair_time_budget_ms: repairTimeBudgetMs,
      repair_elapsed_ms: Date.now() - repairStartedAt,
      last_repair_symbol: lastSymbol || undefined,
      last_repair_error: lastSymbol && failedRepairs[failedRepairs.length - 1]?.symbol === lastSymbol
        ? failedRepairs[failedRepairs.length - 1].error
        : undefined,
      missing_symbols: remainingMissingSymbols.slice(0, 50),
      partial: false,
      progressive_prediction: progressivePrediction,
      blocked_prediction_api: progressivePrediction ? fetched === 0 : pending > 0,
      progress: Math.round((fetched / totalSymbols) * 100),
    });
  }

  emitRepairProgress(0);

  for (let index = 0; index < symbolsToRepair.length; index += 1) {
    const symbol = symbolsToRepair[index];
    const token = symbolsList[symbol];
    const elapsedMs = Date.now() - repairStartedAt;
    const remainingMs = repairTimeBudgetMs - elapsedMs;

    if (remainingMs <= 0) {
      repairStoppedReason = `Angel repair total time budget reached after ${Math.round(elapsedMs / 1000)}s`;
      console.warn(`[Prediction DB Repair] ${repairStoppedReason}. Returning control to the strict readiness loop.`);
      break;
    }

    attemptedRepairs = index + 1;

    try {
      if (!token) {
        throw new Error("No NSE token configured for symbol");
      }

      const symbolTimeoutMs = Math.min(PREDICTION_REPAIR_SYMBOL_TIMEOUT_MS, remainingMs);
      await withTimeout(
        getCandlesWithCache(symbol, token, "NSE", "FIVE_MINUTE", fromDate, toDate, null, true),
        symbolTimeoutMs,
        `Angel repair timed out after ${Math.round(symbolTimeoutMs / 1000)}s`,
      );
      const repaired = await fetchDbTicksForSymbols(pool, [symbol], dateStr);
      const repairedTick = repaired.get(symbol);

      if (!repairedTick?.success) {
        throw new Error(`Angel repair completed but DB still has no valid ${targetLabel} candle`);
      }

      repairedTicks.set(symbol, {
        ...repairedTick,
        source: "angel_one_rest",
        sourceDetail: repairedTick.source || "database_after_angel_repair",
        recoveredBy: "angel_one_rest",
        sourcePriority: getTickSourcePriority("angel_one_rest"),
      });
      if (onReadyTicks) {
        try {
          await Promise.resolve(onReadyTicks(new Map([[symbol, repairedTicks.get(symbol)]]), {
            phase: "repairing_missing_915_candles",
            repairRound,
            processed: index + 1,
            lastSymbol: symbol,
          }));
        } catch (callbackErr) {
          console.warn(`[Prediction DB Repair] Ready-tick dispatch callback failed for ${symbol}: ${callbackErr.message}`);
        }
      }
      console.log(`[Prediction DB Repair] Repaired ${symbol} ${dateStr} ${targetLabel} candle.`);
    } catch (err) {
      failedRepairs.push({ symbol, error: err.message });
      console.warn(`[Prediction DB Repair] Failed ${symbol}: ${err.message}`);
    }

    emitRepairProgress(index + 1, symbol);

    if (PREDICTION_REPAIR_FETCH_DELAY_MS > 0 && index < symbolsToRepair.length - 1) {
      const remainingAfterAttemptMs = repairTimeBudgetMs - (Date.now() - repairStartedAt);
      if (remainingAfterAttemptMs <= 0) {
        repairStoppedReason = `Angel repair total time budget reached after ${Math.round((Date.now() - repairStartedAt) / 1000)}s`;
        console.warn(`[Prediction DB Repair] ${repairStoppedReason}. Returning control to the strict readiness loop.`);
        break;
      }
      await sleep(Math.min(PREDICTION_REPAIR_FETCH_DELAY_MS, remainingAfterAttemptMs));
    }
  }

  console.warn(
    `[Prediction DB Repair] Completed. repaired=${repairedTicks.size}, failed=${failedRepairs.length}, ` +
    `not_attempted=${Math.max(0, missingSymbols.length - attemptedRepairs)}, ` +
    `elapsed_ms=${Date.now() - repairStartedAt}` +
    `${repairStoppedReason ? `, stopped_reason=${repairStoppedReason}` : ""}.`,
  );

  return repairedTicks;
}

async function waitForAllDbTicks(pool, symbols, dateStr, io, options = {}) {
  const targetLabel = getTargetCandleLabel();
  let attempt = 1;
  const waitStartedAt = Date.now();
  const lockDeadlineMs = options.lockDeadlineMs || getPredictionLockDeadlineMs(dateStr);
  const readinessDeadlineMs = options.readinessDeadlineMs || getTickReadinessDeadlineMs(dateStr, waitStartedAt);
  const lockDeadlineIst = formatIstDateTime(new Date(lockDeadlineMs));
  const readinessDeadlineIst = formatIstDateTime(new Date(readinessDeadlineMs));
  const onReadyTicks = typeof options.onReadyTicks === "function" ? options.onReadyTicks : null;
  const onBeforeRepair = typeof options.onBeforeRepair === "function" ? options.onBeforeRepair : null;
  const progressivePrediction = Boolean(onReadyTicks);
  let repairedCount = 0;
  let repairRound = 0;
  const repairedTickOverrides = new Map();

  async function publishReadyTicks(tickResults, context = {}) {
    if (!onReadyTicks) return;
    try {
      await Promise.resolve(onReadyTicks(tickResults, {
        dateStr,
        targetLabel,
        totalSymbols: symbols.length,
        lockDeadlineIst,
        ...context,
      }));
    } catch (err) {
      console.warn(`[Prediction Tick] Ready-tick dispatch callback failed: ${err.message}`);
    }
  }

  while (true) {
    const tickResults = await fetchPredictionTicksForSymbols(pool, symbols, dateStr);
    repairedTickOverrides.forEach((value, key) => {
      if (!tickResults.has(key)) tickResults.set(key, value);
    });
    let missingSymbols = symbols.filter((symbol) => !tickResults.has(symbol));
    let fetchedCount = symbols.length - missingSymbols.length;
    let sourceCounts = getTickSourceCounts(tickResults);
    const lockRemainingMs = getDeadlineRemainingMs(lockDeadlineMs);
    const readinessRemainingMs = getDeadlineRemainingMs(readinessDeadlineMs);

    await publishReadyTicks(tickResults, {
      phase: "collecting_915_candles",
      attempt,
      fetched: fetchedCount,
      pending: missingSymbols.length,
      missingSymbols,
      sourceCounts,
      repairedMissingCandles: repairedCount,
    });

    emitPredictionStatus(io, {
      status: "running",
      phase: "collecting_915_candles",
      date: dateStr,
      total: symbols.length,
      fetched: fetchedCount,
      pending: missingSymbols.length,
      missing_symbols: missingSymbols.slice(0, 50),
      source_counts: sourceCounts,
      attempt,
      repair_round: repairRound,
      lock_deadline_ist: lockDeadlineIst,
      lock_deadline_time: getPredictionLockLabel(),
      deadline_ms_remaining: lockRemainingMs,
      repair_deadline_ist: readinessDeadlineIst,
      repair_deadline_ms_remaining: readinessRemainingMs,
      partial: false,
      progressive_prediction: progressivePrediction,
      blocked_prediction_api: progressivePrediction ? fetchedCount === 0 : missingSymbols.length > 0,
      strict_wait_until_all_ticks: PREDICTION_STRICT_WAIT_UNTIL_ALL_TICKS,
      progress: Math.round((fetchedCount / symbols.length) * 100),
    });

    if (missingSymbols.length === 0) {
      console.log(
        `[Prediction Tick] All ${symbols.length} symbols have ${dateStr} ${targetLabel} candle ` +
        `before ${getPredictionLockLabel()} lock. sources=${JSON.stringify(sourceCounts)}.`,
      );
      return {
        tickResults: Object.fromEntries(tickResults.entries()),
        missingSymbols: [],
        partial: false,
        repaired: repairedCount,
        sourceCounts,
        lockedAt: new Date().toISOString(),
        lockDeadlineIst,
      };
    }

    console.log(
      `[Prediction Tick] Attempt ${attempt}: ${fetchedCount}/${symbols.length} ` +
      `${targetLabel} candles ready for ${dateStr}. Missing ${missingSymbols.length}. ` +
      `sources=${JSON.stringify(sourceCounts)} lock=${lockDeadlineIst} IST repair_deadline=${readinessDeadlineIst} IST.`,
    );
    console.log(`[Prediction Tick] Missing sample: ${missingSymbols.slice(0, 20).join(", ")}`);
    console.log(
      PREDICTION_REPAIR_MISSING_915_CANDLES
        ? `[Prediction Tick] WS-first -> DB-second active; Angel REST repair is last fallback for remaining missing ${targetLabel} candles.`
        : `[Prediction Tick] WS-first -> DB-second active; Angel REST repair is disabled.`,
    );

    const nowMs = Date.now();
    const waitedMs = nowMs - waitStartedAt;
    const lockDeadlineReached = nowMs >= lockDeadlineMs;
    const readinessDeadlineReached = nowMs >= readinessDeadlineMs;
    const repairWindowOpen = PREDICTION_REPAIR_START_AFTER_LOCK
      ? lockDeadlineReached
      : waitedMs >= DB_TICK_MAX_WAIT_MS;

    if (
      PREDICTION_REPAIR_MISSING_915_CANDLES &&
      repairWindowOpen &&
      missingSymbols.length > 0 &&
      (!readinessDeadlineReached || PREDICTION_STRICT_WAIT_UNTIL_ALL_TICKS)
    ) {
      repairRound += 1;
      if (onBeforeRepair) {
        console.log(
          `[Prediction Tick] Waiting for already-ready ${targetLabel} predictions to drain before repair round ${repairRound}.`,
        );
        try {
          await Promise.resolve(onBeforeRepair({
            dateStr,
            targetLabel,
            attempt,
            repairRound,
            fetched: fetchedCount,
            pending: missingSymbols.length,
            missingSymbols,
            sourceCounts,
          }));
        } catch (err) {
          console.warn(`[Prediction Tick] onBeforeRepair callback failed: ${err.message}`);
        }
      }
      const repairedTicks = await repairMissing915CandlesFromAngel(pool, missingSymbols, dateStr, io, {
        deadlineMs: readinessDeadlineReached ? Date.now() + PREDICTION_REPAIR_MAX_TOTAL_MS : readinessDeadlineMs,
        totalSymbols: symbols.length,
        readyBeforeRepair: fetchedCount,
        repairRound,
        progressivePrediction,
      });
      if (repairedTicks.size > 0) {
        repairedTicks.forEach((value, key) => {
          repairedTickOverrides.set(key, value);
          if (!tickResults.has(key)) tickResults.set(key, value);
        });
        repairedCount += repairedTicks.size;
        missingSymbols = symbols.filter((symbol) => !tickResults.has(symbol));
        fetchedCount = symbols.length - missingSymbols.length;
        sourceCounts = getTickSourceCounts(tickResults);
        await publishReadyTicks(tickResults, {
          phase: "after_angel_repair",
          attempt,
          repairRound,
          fetched: fetchedCount,
          pending: missingSymbols.length,
          missingSymbols,
          sourceCounts,
          repairedMissingCandles: repairedCount,
        });

        if (missingSymbols.length === 0) {
          console.log(
            `[Prediction Tick] All ${symbols.length} symbols have ${dateStr} ${targetLabel} candle after Angel REST repair.`,
          );
          emitPredictionStatus(io, {
            status: "running",
            phase: "all_915_candles_ready_after_repair",
            date: dateStr,
            total: symbols.length,
            fetched: fetchedCount,
            pending: 0,
            missing_symbols: [],
            source_counts: sourceCounts,
            repaired_missing_candles: repairedCount,
            repair_round: repairRound,
            lock_deadline_ist: lockDeadlineIst,
            lock_deadline_time: getPredictionLockLabel(),
            partial: false,
            progressive_prediction: progressivePrediction,
            blocked_prediction_api: false,
            progress: 100,
          });
          return {
            tickResults: Object.fromEntries(tickResults.entries()),
            missingSymbols: [],
            partial: false,
            repaired: repairedCount,
            sourceCounts,
            lockedAt: new Date().toISOString(),
            lockDeadlineIst,
          };
        }
      }
    }

    const remainingAfterRepairMs = getDeadlineRemainingMs(readinessDeadlineMs);
    if (readinessDeadlineReached || remainingAfterRepairMs <= 0) {
      const waitSeconds = Math.round((Date.now() - waitStartedAt) / 1000);
      if (!PREDICTION_ALLOW_PARTIAL_DB_TICKS && PREDICTION_STRICT_WAIT_UNTIL_ALL_TICKS) {
        console.warn(
          `[Prediction Tick] Strict wait active after ${waitSeconds}s: ${fetchedCount}/${symbols.length} ready. ` +
          `Prediction API remains blocked until every ${targetLabel} candle is ready. ` +
          `Missing: ${missingSymbols.slice(0, 20).join(", ")}`,
        );
        emitPredictionStatus(io, {
          status: "running",
          phase: "waiting_for_all_915_candles",
          date: dateStr,
          total: symbols.length,
          fetched: fetchedCount,
          pending: missingSymbols.length,
          missing_symbols: missingSymbols.slice(0, 50),
          source_counts: sourceCounts,
          repaired_missing_candles: repairedCount,
          repair_round: repairRound,
          lock_deadline_ist: lockDeadlineIst,
          lock_deadline_time: getPredictionLockLabel(),
          strict_wait_until_all_ticks: true,
          partial: false,
          progressive_prediction: progressivePrediction,
          blocked_prediction_api: progressivePrediction ? fetchedCount === 0 : true,
          progress: Math.round((fetchedCount / symbols.length) * 100),
          message: progressivePrediction
            ? `Prediction API is sending ready ${targetLabel} candles while waiting for the remaining symbols.`
            : `Waiting for all ${symbols.length}/${symbols.length} ${targetLabel} candles before prediction API starts.`,
        });
        await sleep(DB_TICK_RETRY_INTERVAL_MS);
        attempt++;
        continue;
      }

      if (PREDICTION_ALLOW_PARTIAL_DB_TICKS && fetchedCount > 0) {
        console.warn(
          `[Prediction Tick] ${getPredictionLockLabel()} lock reached after ${waitSeconds}s. ` +
          `${fetchedCount}/${symbols.length} ready. Prediction API will run for ready symbols; ` +
          `${missingSymbols.length} missing symbols will be skipped for this run. ` +
          `Missing: ${missingSymbols.slice(0, 20).join(", ")}`,
        );
        emitPredictionStatus(io, {
          status: "running",
          phase: "partial_915_candles_ready",
          date: dateStr,
          total: symbols.length,
          fetched: fetchedCount,
          pending: 0,
          skipped_missing_candles: missingSymbols.length,
          missing_symbols: missingSymbols.slice(0, 50),
          source_counts: sourceCounts,
          repaired_missing_candles: repairedCount,
          lock_deadline_ist: lockDeadlineIst,
          lock_deadline_time: getPredictionLockLabel(),
          locked_at: new Date().toISOString(),
          partial: true,
          progressive_prediction: progressivePrediction,
          blocked_prediction_api: false,
          progress: Math.round((fetchedCount / symbols.length) * 100),
          message: `${getPredictionLockLabel()} lock reached; prediction API released for ready symbols and missing ${targetLabel} candles are skipped for this run.`,
        });
        return {
          tickResults: Object.fromEntries(tickResults.entries()),
          missingSymbols,
          partial: true,
          repaired: repairedCount,
          sourceCounts,
          lockedAt: new Date().toISOString(),
          lockDeadlineIst,
        };
      }

      if (PREDICTION_ALLOW_PARTIAL_DB_TICKS) {
        throw new Error(
          `Prediction API blocked: no ${targetLabel} candles were ready by ${getPredictionLockLabel()} lock for ${dateStr}. ` +
          `Missing all ${symbols.length} symbols.`,
        );
      }

      console.warn(
        `[Prediction Tick] Strict ${getPredictionLockLabel()} lock reached after ${waitSeconds}s. ` +
        `${fetchedCount}/${symbols.length} ready. Prediction API will fail this run instead of waiting forever. ` +
        `Missing: ${missingSymbols.slice(0, 20).join(", ")}`,
      );
      emitPredictionStatus(io, {
        status: "error",
        phase: "missing_915_candles_timeout",
        date: dateStr,
        total: symbols.length,
        fetched: fetchedCount,
        pending: missingSymbols.length,
        missing_symbols: missingSymbols.slice(0, 50),
        source_counts: sourceCounts,
        repaired_missing_candles: repairedCount,
        lock_deadline_ist: lockDeadlineIst,
        lock_deadline_time: getPredictionLockLabel(),
        partial: false,
        progressive_prediction: progressivePrediction,
        blocked_prediction_api: progressivePrediction ? fetchedCount === 0 : true,
        progress: Math.round((fetchedCount / symbols.length) * 100),
        message: "Strict mode hit the lock deadline; prediction API failed this run instead of waiting forever.",
      });
      throw new Error(
        `Prediction API blocked: ${targetLabel} ticks ready for ${fetchedCount}/${symbols.length} by ${getPredictionLockLabel()} lock. ` +
        `Missing: ${missingSymbols.slice(0, 20).join(", ")}`,
      );
    }

    const sleepRemainingMs = lockDeadlineReached
      ? remainingAfterRepairMs
      : Math.min(getDeadlineRemainingMs(lockDeadlineMs), remainingAfterRepairMs);
    await sleep(Math.min(DB_TICK_RETRY_INTERVAL_MS, sleepRemainingMs));
    attempt++;
  }
}

function assertAllDbTicksReady(symbols, tickResults) {
  const targetLabel = getTargetCandleLabel();
  const missingSymbols = symbols.filter((symbol) => !tickResults?.[symbol]?.success);
  if (missingSymbols.length > 0) {
    throw new Error(
      `Prediction API blocked: DB ${targetLabel} ticks ready for ` +
      `${symbols.length - missingSymbols.length}/${symbols.length}. Missing: ` +
      `${missingSymbols.slice(0, 20).join(", ")}`,
    );
  }
}

function getHistoricDataFromRecord(record) {
  const historicData = record?.historic_data;
  if (!historicData) return [];

  const rows = Array.isArray(historicData?.historic_data)
    ? historicData.historic_data
    : historicData;

  return Array.isArray(rows) ? rows : [];
}

function assertAllHistoricDataReady(symbols, payloadRecordBySymbol) {
  const missingSymbols = symbols.filter((symbol) => {
    const rows = getHistoricDataFromRecord(payloadRecordBySymbol.get(symbol));
    return rows.length === 0;
  });

  if (missingSymbols.length > 0) {
    throw new Error(
      `Prediction API blocked: symbol_payloads historic_data ready for ` +
      `${symbols.length - missingSymbols.length}/${symbols.length}. Missing/empty: ` +
      `${missingSymbols.slice(0, 20).join(", ")}`,
    );
  }
}

function buildHistoricDataCache(symbols, payloadRecordBySymbol, predictionDateStr) {
  const historicDataBySymbol = new Map();
  const missingSymbols = [];
  const staleSymbols = [];
  const expectedPayload = getExpectedPayloadLastDateTime(predictionDateStr);
  let oldestUpdatedAt = null;
  let newestUpdatedAt = null;

  for (const symbol of symbols) {
    const record = payloadRecordBySymbol.get(symbol);
    const rows = getHistoricDataFromRecord(record);
    if (rows.length === 0) {
      missingSymbols.push(symbol);
      continue;
    }

    const updatedAtMs = new Date(record?.updated_at || 0).getTime();
    if (Number.isFinite(updatedAtMs) && updatedAtMs > 0) {
      if (!oldestUpdatedAt || updatedAtMs < oldestUpdatedAt) oldestUpdatedAt = updatedAtMs;
      if (!newestUpdatedAt || updatedAtMs > newestUpdatedAt) newestUpdatedAt = updatedAtMs;
    }

    const lastRow = rows[rows.length - 1];
    const lastDateTime = String(lastRow?.datetime || "");
    if (PREDICTION_ENFORCE_FRESH_SYMBOL_PAYLOADS && lastDateTime !== expectedPayload.lastDateTime) {
      staleSymbols.push({
        symbol,
        lastDateTime: lastDateTime || "missing",
        updatedAt: record?.updated_at || null,
      });
      continue;
    }

    historicDataBySymbol.set(symbol, rows);
  }

  if (missingSymbols.length > 0) {
    throw new Error(
      `Prediction API blocked: symbol_payloads historic_data ready for ` +
      `${symbols.length - missingSymbols.length}/${symbols.length}. Missing/empty: ` +
      `${missingSymbols.slice(0, 20).join(", ")}`,
    );
  }

  if (staleSymbols.length > 0) {
    throw new Error(
      `Prediction API blocked: stale symbol_payloads for ${staleSymbols.length}/${symbols.length} symbols. ` +
      `Expected payload last candle ${expectedPayload.lastDateTime} (previous NSE trading day for ${predictionDateStr}). ` +
      `Sample: ${staleSymbols.slice(0, 20).map((row) => `${row.symbol}:${row.lastDateTime}`).join(", ")}`,
    );
  }

  console.log(
    `[Prediction Payload] Fresh symbol_payloads verified for ${historicDataBySymbol.size}/${symbols.length}. ` +
    `expected_last_candle=${expectedPayload.lastDateTime}, ` +
    `oldest_updated_at=${oldestUpdatedAt ? new Date(oldestUpdatedAt).toISOString() : "n/a"}, ` +
    `newest_updated_at=${newestUpdatedAt ? new Date(newestUpdatedAt).toISOString() : "n/a"}.`,
  );

  return historicDataBySymbol;
}

function emitPredictionResult(io, payload) {
  const date = payload?.date || getIstParts().dateStr;
  const normalizedPayload = {
    target_candle_time: getTargetCandleLabel(),
    target_candle_range: getTargetCandleRangeLabel(date),
    ...payload,
  };

  appendPredictionResultSnapshot(normalizedPayload);

  if (!io) return;

  try {
    io.emit(EVENTS.AI_PREDICTION_RESULT, normalizedPayload);
  } catch (err) {
    console.error(
      `[Prediction Result] Failed to emit ${EVENTS.AI_PREDICTION_RESULT} for ${normalizedPayload?.symbol || "unknown"}: ${err.message}`,
    );
  }
}

function emitSkippedPredictionResults(io, symbols, reason, dateStr, runKey = dateStr) {
  if (!Array.isArray(symbols) || symbols.length === 0) return;

  const timestamp = new Date().toISOString();
  for (const symbol of symbols) {
    emitPredictionResult(io, {
      success: false,
      skipped: true,
      symbol,
      date: dateStr,
      run_key: runKey,
      reason,
      error: reason,
      has_trade_signal: false,
      timestamp,
    });
  }
}

function compareTickReadiness(a, b) {
  const aTickMs = Number(a?.tickTimeMs || 0);
  const bTickMs = Number(b?.tickTimeMs || 0);
  if (aTickMs !== bTickMs) return aTickMs - bTickMs;

  const aSource = Number(a?.sourcePriority ?? getTickSourcePriority(a?.source));
  const bSource = Number(b?.sourcePriority ?? getTickSourcePriority(b?.source));
  if (aSource !== bSource) return aSource - bSource;

  const aFetched = Number(a?.fetchedAtMs || 0);
  const bFetched = Number(b?.fetchedAtMs || 0);
  if (aFetched !== bFetched) return aFetched - bFetched;

  return String(a?.symbol || "").localeCompare(String(b?.symbol || ""));
}

function lockChronologicalTickOrder(tickResults, symbols, dateStr, runKey) {
  const entries = symbols
    .map((symbol) => tickResults?.[symbol])
    .filter((result) => result?.success)
    .sort(compareTickReadiness);

  entries.forEach((entry, index) => {
    entry.sequenceNo = index + 1;
    entry.chronologyKey = [
      dateStr,
      String(entry.tickTimeMs || 0),
      String(entry.sourcePriority ?? getTickSourcePriority(entry.source)),
      String(entry.fetchedAtMs || 0),
      entry.symbol,
    ].join("|");
    entry.runKey = runKey;
  });

  return entries;
}

function writeChronologicalTickLog(entries, { dateStr, runKey, targetLabel, lockDeadlineIst }) {
  if (!tickLogStream || !Array.isArray(entries)) return;

  const lockedAt = new Date().toISOString();
  for (const entry of entries) {
    const msg = {
      sequenceNo: entry.sequenceNo,
      run_key: runKey,
      date: dateStr,
      target_candle_time: targetLabel,
      target_candle_range: getTargetCandleRangeLabel(dateStr),
      lock_deadline_ist: lockDeadlineIst,
      locked_at: lockedAt,
      symbol: entry.symbol,
      tickTimeMs: entry.tickTimeMs,
      tickTime: new Date(entry.tickTimeMs).toISOString(),
      receivedAt: entry.receivedAt,
      fetchTimeMs: entry.fetchTimeMs,
      source: normalizeTickSource(entry.source),
      sourceDetail: entry.sourceDetail,
      recoveredBy: entry.recoveredBy,
      chronologyKey: entry.chronologyKey,
      tick: entry.tick,
    };
    tickLogStream.write(`${JSON.stringify(msg)}\n`);
  }
}

function assignProgressiveTickSequence(entry, { dateStr, runKey, sequenceNo }) {
  entry.sequenceNo = sequenceNo;
  entry.chronologyKey = [
    dateStr,
    String(entry.tickTimeMs || 0),
    String(entry.sourcePriority ?? getTickSourcePriority(entry.source)),
    String(entry.fetchedAtMs || 0),
    entry.symbol,
  ].join("|");
  entry.runKey = runKey;
  return entry;
}

function writeProgressiveTickLogEntry(entry, { dateStr, runKey, targetLabel, lockDeadlineIst }) {
  if (!tickLogStream || !entry?.success) return;

  const msg = {
    sequenceNo: entry.sequenceNo,
    run_key: runKey,
    date: dateStr,
    target_candle_time: targetLabel,
    target_candle_range: getTargetCandleRangeLabel(dateStr),
    lock_deadline_ist: lockDeadlineIst,
    locked_at: new Date().toISOString(),
    progressive_prediction: true,
    symbol: entry.symbol,
    tickTimeMs: entry.tickTimeMs,
    tickTime: new Date(entry.tickTimeMs).toISOString(),
    receivedAt: entry.receivedAt,
    fetchTimeMs: entry.fetchTimeMs,
    source: normalizeTickSource(entry.source),
    sourceDetail: entry.sourceDetail,
    recoveredBy: entry.recoveredBy,
    chronologyKey: entry.chronologyKey,
    tick: entry.tick,
  };
  tickLogStream.write(`${JSON.stringify(msg)}\n`);
}

function createProgressivePredictionDispatcher({
  io,
  payloadRecordBySymbol,
  allTickResults,
  metrics,
  shouldInsertToDB,
  concurrency,
  dateStr,
  runKey,
  targetLabel,
  targetRangeLabel,
  totalSymbols,
  lockDeadlineIst,
  tickLogFile,
  historicDataBySymbol,
}) {
  const queuedSymbols = new Set();
  const completedSymbols = new Set();
  const readyQueuedRecords = [];
  const repairQueuedRecords = [];
  const idleResolvers = [];
  let activeCount = 0;
  let processedCount = 0;
  let sequenceNo = 0;
  let latestReadinessContext = {
    missingSymbols: [],
    sourceCounts: {},
    repairedMissingCandles: 0,
  };

  function normalizeTickEntries(tickResults) {
    const entries = tickResults instanceof Map
      ? Array.from(tickResults.entries())
      : Object.entries(tickResults || {});

    return entries
      .map(([symbol, result]) => [String(result?.symbol || symbol || "").toUpperCase(), result])
      .filter(([symbol, result]) => symbol && result?.success)
      .sort((a, b) => compareTickReadiness(a[1], b[1]));
  }

  function getPendingQueueSize() {
    return readyQueuedRecords.length + repairQueuedRecords.length;
  }

  function shiftNextQueuedRecord() {
    if (readyQueuedRecords.length > 0) return readyQueuedRecords.shift();
    return repairQueuedRecords.shift();
  }

  function resolveIdleIfNeeded() {
    if (activeCount > 0 || getPendingQueueSize() > 0) return;
    while (idleResolvers.length > 0) {
      const resolve = idleResolvers.shift();
      resolve();
    }
  }

  function emitProgress(symbol, predictionResult) {
    const pendingPredictions = activeCount + getPendingQueueSize();
    const missingSymbols = latestReadinessContext.missingSymbols || [];
    const sourceCounts = latestReadinessContext.sourceCounts || getTickSourceCounts(allTickResults);
    emitPredictionStatus(io, {
      status: "running",
      phase: "predicting_progressive",
      date: dateStr,
      run_key: runKey,
      total: totalSymbols,
      eligible_for_prediction: queuedSymbols.size,
      processed: processedCount,
      pending: Math.max(0, totalSymbols - processedCount),
      pending_predictions: pendingPredictions,
      pending_ready_predictions: readyQueuedRecords.length,
      pending_repair_predictions: repairQueuedRecords.length,
      pending_candles: Math.max(0, totalSymbols - queuedSymbols.size),
      api_success: metrics.successCount,
      api_failed: metrics.failCount,
      trades_found: metrics.signalsFound || 0,
      trades_logged: metrics.tradesLogged || 0,
      last_processed_symbol: symbol,
      last_prediction_success: Boolean(predictionResult?.success),
      last_prediction_error: predictionResult?.success === false ? predictionResult.error : undefined,
      source_counts: sourceCounts,
      repaired_missing_candles: latestReadinessContext.repairedMissingCandles || 0,
      missing_symbols: missingSymbols.slice(0, 50),
      lock_deadline_ist: lockDeadlineIst,
      lock_deadline_time: getPredictionLockLabel(),
      tick_log_file: tickLogFile,
      partial: missingSymbols.length > 0,
      progressive_prediction: true,
      blocked_prediction_api: false,
      progress: Math.round((processedCount / totalSymbols) * 100),
      message: "Prediction API is sending each symbol as soon as its target candle is ready.",
    });
  }

  function pump() {
    while (activeCount < concurrency && getPendingQueueSize() > 0) {
      const record = shiftNextQueuedRecord();
      const symbol = record.symbol;
      const latestTickResult = allTickResults[symbol];
      const historicData = historicDataBySymbol?.get(symbol) || getHistoricDataFromRecord(record);
      activeCount += 1;

      Promise.resolve()
        .then(async () => {
          if (latestTickResult?.success) {
            if (latestTickResult.fetchTimeMs > metrics.maxTime) metrics.maxTime = latestTickResult.fetchTimeMs;
            if (latestTickResult.fetchTimeMs < metrics.minTime) metrics.minTime = latestTickResult.fetchTimeMs;
          }

          const predictionResult = await processSymbol(
            symbol,
            historicData,
            latestTickResult,
            metrics,
            shouldInsertToDB,
            io,
          );

          processedCount += 1;
          completedSymbols.add(symbol);
          emitProgress(symbol, predictionResult);
        })
        .catch((err) => {
          processedCount += 1;
          completedSymbols.add(symbol);
          metrics.failCount += 1;
          console.error(`[Prediction Progressive] Unhandled dispatch error for ${symbol}:`, err.message);
          emitProgress(symbol, { success: false, error: err.message });
        })
        .finally(() => {
          activeCount -= 1;
          pump();
          resolveIdleIfNeeded();
        });
    }
  }

  function enqueueFromTickResults(tickResults, context = {}) {
    latestReadinessContext = {
      ...latestReadinessContext,
      ...context,
      missingSymbols: context.missingSymbols || latestReadinessContext.missingSymbols || [],
      sourceCounts: context.sourceCounts || latestReadinessContext.sourceCounts || getTickSourceCounts(tickResults),
    };

    let enqueuedNow = 0;
    for (const [symbol, result] of normalizeTickEntries(tickResults)) {
      if (queuedSymbols.has(symbol) || completedSymbols.has(symbol)) continue;

      const record = payloadRecordBySymbol.get(symbol);
      if (!record) {
        console.warn(`[Prediction Progressive] ${symbol} has a ready tick but no symbol_payloads record. Skipping dispatch.`);
        continue;
      }

      sequenceNo += 1;
      const sequencedResult = assignProgressiveTickSequence(
        {
          ...result,
          symbol,
        },
        {
          dateStr,
          runKey,
          sequenceNo,
        },
      );
      allTickResults[symbol] = sequencedResult;
      writeProgressiveTickLogEntry(sequencedResult, {
        dateStr,
        runKey,
        targetLabel,
        lockDeadlineIst,
      });
      queuedSymbols.add(symbol);
      if (PREDICTION_REPAIR_DISPATCH_LAST && isRepairTickResult(sequencedResult)) {
        repairQueuedRecords.push(record);
      } else {
        readyQueuedRecords.push(record);
      }
      enqueuedNow += 1;
    }

    if (enqueuedNow > 0) {
      console.log(
        `[Prediction Progressive] Queued ${enqueuedNow} newly ready ${targetLabel} candle(s). ` +
        `queued_total=${queuedSymbols.size}/${totalSymbols}, processed=${processedCount}, ` +
        `ready_queue=${readyQueuedRecords.length}, repair_queue=${repairQueuedRecords.length}.`,
      );
      emitPredictionStatus(io, {
        status: "running",
        phase: "prediction_queueing_progressive",
        date: dateStr,
        run_key: runKey,
        total: totalSymbols,
        eligible_for_prediction: queuedSymbols.size,
        processed: processedCount,
        pending: Math.max(0, totalSymbols - processedCount),
        pending_predictions: activeCount + getPendingQueueSize(),
        pending_ready_predictions: readyQueuedRecords.length,
        pending_repair_predictions: repairQueuedRecords.length,
        pending_candles: Math.max(0, totalSymbols - queuedSymbols.size),
        source_counts: latestReadinessContext.sourceCounts || getTickSourceCounts(allTickResults),
        missing_symbols: (latestReadinessContext.missingSymbols || []).slice(0, 50),
        lock_deadline_ist: lockDeadlineIst,
        lock_deadline_time: getPredictionLockLabel(),
        tick_log_file: tickLogFile,
        partial: queuedSymbols.size < totalSymbols,
        progressive_prediction: true,
        blocked_prediction_api: false,
        progress: Math.round((processedCount / totalSymbols) * 100),
        message: PREDICTION_REPAIR_DISPATCH_LAST
          ? "Ready DB/live candles are being sent first; repaired candles stay in the last queue."
          : "Ready candles are being sent to prediction API continuously.",
      });
    }

    pump();
  }

  function waitForIdle() {
    if (activeCount === 0 && getPendingQueueSize() === 0) return Promise.resolve();
    return new Promise((resolve) => idleResolvers.push(resolve));
  }

  function getStats() {
    return {
      queued: queuedSymbols.size,
      processed: processedCount,
      active: activeCount,
      pendingPredictions: activeCount + getPendingQueueSize(),
      pendingReadyPredictions: readyQueuedRecords.length,
      pendingRepairPredictions: repairQueuedRecords.length,
      completedSymbols: Array.from(completedSymbols),
      queuedSymbols: Array.from(queuedSymbols),
      missingSymbols: latestReadinessContext.missingSymbols || [],
      sourceCounts: latestReadinessContext.sourceCounts || getTickSourceCounts(allTickResults),
      repairedMissingCandles: latestReadinessContext.repairedMissingCandles || 0,
    };
  }

  return {
    enqueueFromTickResults,
    waitForIdle,
    getStats,
  };
}

function sortRecordsByTickChronology(records, tickResults) {
  return [...records].sort((a, b) => compareTickReadiness(tickResults?.[a.symbol], tickResults?.[b.symbol]));
}

async function processSymbol(symbol, historicData, latestTickResult, metrics, shouldInsertToDB, io) {
  try {
    if (!historicData || historicData.length === 0) {
      throw new Error("symbol_payloads historic_data is empty");
    }

    const clippedHistoricData = historicData.length > 300 ? historicData.slice(-300) : historicData;

    if (!latestTickResult?.success) {
      throw new Error(`Missing DB ${getTargetCandleLabel()} candle for ${symbol}; prediction not sent.`);
    }

    const latestTick = latestTickResult.tick;
    const tickObj = {
      datetime: latestTick.datetime || formatIstDateTime(latestTick.timestamp),
      open: latestTick.open,
      high: latestTick.high,
      low: latestTick.low,
      close: latestTick.close,
      volume: latestTick.volume,
    };

    const tickLogMsg = {
      time_written: new Date().toISOString(),
      sequenceNo: latestTickResult.sequenceNo,
      chronologyKey: latestTickResult.chronologyKey,
      symbol,
      date: latestTickResult.dateStr,
      tick: latestTick,
      fetchTimeMs: latestTickResult.fetchTimeMs,
      source: latestTickResult.source || "database",
      sourceDetail: latestTickResult.sourceDetail,
      recoveredBy: latestTickResult.recoveredBy,
    };
    logPayload(`[TICK FETCH] ${JSON.stringify(tickLogMsg)}`);

    const payload = {
      historic_data: [...clippedHistoricData, tickObj],
      tick: tickObj,
    };

    logPayload(`[${symbol}] Retrieved tick: ${JSON.stringify(tickObj)}`);
    logPayload(`[${symbol}] Full payload being sent: ${JSON.stringify(payload)}`);

    const maxRetries = PREDICTION_API_MAX_RETRIES;
    let response = null;
    let attempt = 0;
    while (attempt < maxRetries) {
      try {
        response = await axios.post(PREDICT_URL, payload, {
          headers: { "Content-Type": "application/json" },
          timeout: PREDICTION_API_TIMEOUT_MS,
        });
        break;
      } catch (err) {
        attempt++;
        const errorMsg = err.response ? JSON.stringify(err.response.data) : err.message;
        if (attempt >= maxRetries) {
          throw new Error(`Failed after ${maxRetries} attempts: ${errorMsg}`);
        }
        console.warn(
          `  [${symbol}] Error sending payload (${errorMsg}), retrying attempt ${attempt}/${maxRetries}...`,
        );
        await sleep(PREDICTION_API_RETRY_DELAY_MS);
      }
    }

    const logMsg = `[${symbol}] Payload sent. Tick: ${JSON.stringify(tickObj)} Response: ${JSON.stringify(response.data)}\n`;
    if (logStream) logStream.write(logMsg);

    const rawSignal = response?.data?.signal;
    const isSignalValid =
      response?.data &&
      rawSignal != null &&
      rawSignal !== "" &&
      String(rawSignal).toLowerCase() !== "none" &&
      String(rawSignal).toLowerCase() !== "hold";
    const data = response.data || {};
    const emittedAt = new Date().toISOString();
    const predictionResultPayload = {
      success: true,
      symbol,
      date: latestTickResult.dateStr,
      run_key: latestTickResult.runKey || latestTickResult.dateStr,
      entry_time: data.entry_time || null,
      type: data.type || "UNKNOWN",
      trade_type: data.type || "UNKNOWN",
      signal: data.signal ?? null,
      trend: data.trend || null,
      status: data.status || null,
      strategy_version: data.strategy_version || null,
      entry_price: data.entry_price != null ? parseFloat(data.entry_price) : null,
      rsi: data.rsi != null ? parseFloat(data.rsi) : null,
      candle_open: tickObj.open != null ? parseFloat(tickObj.open) : null,
      candle_high: tickObj.high != null ? parseFloat(tickObj.high) : null,
      candle_low: tickObj.low != null ? parseFloat(tickObj.low) : null,
      candle_close: tickObj.close != null ? parseFloat(tickObj.close) : null,
      candle_volume: tickObj.volume != null ? parseInt(tickObj.volume, 10) : null,
      tick_sequence_no: latestTickResult.sequenceNo,
      tick_source: latestTickResult.source || "database",
      tick_chronology_key: latestTickResult.chronologyKey,
      has_trade_signal: isSignalValid,
      python_response: data,
      timestamp: emittedAt,
    };

    emitPredictionResult(io, predictionResultPayload);

    if (isSignalValid) {
      metrics.signalsFound = (metrics.signalsFound || 0) + 1;
      const tradeSignalPayload = {
        symbol,
        entry_time: data.entry_time,
        type: data.type || "UNKNOWN",
        trade_type: data.type || "UNKNOWN",
        signal: data.signal,
        trend: data.trend || null,
        status: data.status || null,
        strategy_version: data.strategy_version || null,
        entry_price: data.entry_price != null ? parseFloat(data.entry_price) : null,
        rsi: data.rsi != null ? parseFloat(data.rsi) : null,
        timestamp: emittedAt,
      };

      if (io) {
        io.emit(EVENTS.AI_TRADE_SIGNAL, tradeSignalPayload);
      }
    }

    if (shouldInsertToDB && isSignalValid) {
      try {
        await AiTradeLog.create({
          symbol,
          entry_time: data.entry_time ? new Date(data.entry_time) : new Date(),
          trade_type: data.type || "UNKNOWN",
          signal: data.signal,
          trend: data.trend || null,
          status: data.status || null,
          strategy_version: data.strategy_version || null,
          entry_price: data.entry_price != null ? parseFloat(data.entry_price) : null,
          rsi: data.rsi != null ? parseFloat(data.rsi) : null,
          candle_open: tickObj.open != null ? parseFloat(tickObj.open) : null,
          candle_high: tickObj.high != null ? parseFloat(tickObj.high) : null,
          candle_low: tickObj.low != null ? parseFloat(tickObj.low) : null,
          candle_close: tickObj.close != null ? parseFloat(tickObj.close) : null,
          candle_volume: tickObj.volume != null ? parseInt(tickObj.volume, 10) : null,
        });
        console.log(`  [DB] Logged trade for ${symbol} (signal: ${data.signal})`);
        metrics.tradesLogged = (metrics.tradesLogged || 0) + 1;
      } catch (dbErr) {
        console.error(`  [DB] Failed to insert ai_trade_log for ${symbol}:`, dbErr.message);
      }
    }

    metrics.successCount++;
    console.log(`  Success [${symbol}]. Signal: ${JSON.stringify(response.data)}`);
    return predictionResultPayload;
  } catch (err) {
    metrics.failCount++;
    const errorMsg = err.response ? JSON.stringify(err.response.data) : err.message;
    const logErr = `[${symbol}] Error sending payload: ${errorMsg}\n`;
    if (logStream) logStream.write(logErr);
    console.error(`  Error [${symbol}]: ${errorMsg}`);
    const errorPayload = {
      success: false,
      symbol,
      date: latestTickResult?.dateStr || getIstParts().dateStr,
      run_key: latestTickResult?.runKey || latestTickResult?.dateStr || getIstParts().dateStr,
      error: errorMsg,
      has_trade_signal: false,
      timestamp: new Date().toISOString(),
    };
    emitPredictionResult(io, errorPayload);
    return errorPayload;
  }
}

async function main(options = {}) {
  const target = setActivePredictionTarget(
    options.target || getPredictionTargetForSchedule(options.runSchedule, {
      allowManualOverride: !options.runSchedule,
    }),
  );
  const now = getIstParts();
  const timeStr = `${String(now.hour).padStart(2, "0")}${String(now.minute).padStart(2, "0")}`;
  const runKey = options.runKey || now.dateStr;

  const logDir = path.join(__dirname, "prediction logs");
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

  LOG_FILE = path.join(logDir, `prediction${timeStr}.log`);
  PAYLOAD_LOG = path.join(logDir, `prediction_payloads${timeStr}.log`);
  const TICK_LOG = path.join(logDir, `${target.hour}_${target.minute}_ticks.log`);

  logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
  payloadLogStream = fs.createWriteStream(PAYLOAD_LOG, { flags: "a" });
  tickLogStream = fs.createWriteStream(TICK_LOG, { flags: "w" });

  console.log("Starting prediction job...");
  const targetLabel = getTargetCandleLabel();
  const targetRangeLabel = getTargetCandleRangeLabel(now.dateStr);
  const startTime = Date.now();
  const lockDeadlineMs = getPredictionLockDeadlineMs(now.dateStr);
  const readinessDeadlineMs = getTickReadinessDeadlineMs(now.dateStr, startTime);
  const lockDeadlineIst = formatIstDateTime(new Date(lockDeadlineMs));
  const readinessDeadlineIst = formatIstDateTime(new Date(readinessDeadlineMs));
  console.log(
    `[Prediction Config] Target candle: ${targetRangeLabel} IST (${targetLabel} candle start). ` +
    `target_source=${target.source}. Data lock=${lockDeadlineIst} IST, repair deadline=${readinessDeadlineIst} IST.`,
  );
  resetPredictionResultsSnapshot({
    date: now.dateStr,
    run_key: runKey,
    target_candle_time: targetLabel,
    target_candle_range: targetRangeLabel,
  });

  try {
    const pool = postgresDb.getDB();
    const res = await pool.query("SELECT symbol, historic_data, updated_at FROM symbol_payloads");
    const payloadRecordBySymbol = new Map(res.rows.map((record) => [record.symbol, record]));
    const expectedSymbols = Object.keys(symbolsList);
    const missingPayloadSymbols = expectedSymbols.filter((symbol) => !payloadRecordBySymbol.has(symbol));

    if (missingPayloadSymbols.length > 0) {
      throw new Error(
        `symbol_payloads is missing ${missingPayloadSymbols.length}/${expectedSymbols.length} symbols: ` +
        `${missingPayloadSymbols.slice(0, 20).join(", ")}`,
      );
    }

    const historicDataBySymbol = buildHistoricDataCache(expectedSymbols, payloadRecordBySymbol, now.dateStr);

    const payloadRecords = expectedSymbols.map((symbol) => payloadRecordBySymbol.get(symbol));
    console.log(`Found ${payloadRecords.length} payload records in DB. Preloaded ${historicDataBySymbol.size} historic payloads in memory.`);
    logStream.write(`--- Prediction Run at ${new Date().toISOString()} ---\n`);

    const metrics = {
      successCount: 0,
      failCount: 0,
      maxTime: 0,
      minTime: Infinity,
      signalsFound: 0,
      tradesLogged: 0,
    };

    const CONCURRENCY = PREDICTION_API_CONCURRENCY;
    const shouldInsertToDB = true;
    const allTickResults = {};

    let io = null;
    try {
      io = getIO();
    } catch (err) {
      console.log("Socket.io not initialized, continuing without socket emission.");
    }

    const dispatcher = createProgressivePredictionDispatcher({
      io,
      payloadRecordBySymbol,
      allTickResults,
      metrics,
      shouldInsertToDB,
      concurrency: CONCURRENCY,
      dateStr: now.dateStr,
      runKey,
      targetLabel,
      targetRangeLabel,
      totalSymbols: payloadRecords.length,
      lockDeadlineIst,
      tickLogFile: TICK_LOG,
      historicDataBySymbol,
    });

    emitPredictionStatus(io, {
      status: "running",
      phase: "starting",
      date: now.dateStr,
      run_key: runKey,
      total: payloadRecords.length,
      lock_deadline_ist: lockDeadlineIst,
      lock_deadline_time: getPredictionLockLabel(),
      repair_deadline_ist: readinessDeadlineIst,
      tick_log_file: TICK_LOG,
      progressive_prediction: true,
      blocked_prediction_api: false,
      progress: 0,
      message: "Prediction API will dispatch every symbol as soon as its target candle is ready.",
    });

    console.log(
      `\n--- Phase 1+2: Progressive ${targetLabel} readiness and prediction dispatch until all symbols are handled ---`,
    );
    const tickReadiness = await waitForAllDbTicks(pool, expectedSymbols, now.dateStr, io, {
      lockDeadlineMs,
      readinessDeadlineMs,
      onBeforeRepair: () => dispatcher.waitForIdle(),
      onReadyTicks: (tickResults, context = {}) => {
        dispatcher.enqueueFromTickResults(tickResults, {
          missingSymbols: context.missingSymbols || [],
          sourceCounts: context.sourceCounts,
          repairedMissingCandles: context.repairedMissingCandles || 0,
        });
      },
    });

    dispatcher.enqueueFromTickResults(tickReadiness.tickResults, {
      missingSymbols: tickReadiness.missingSymbols || [],
      sourceCounts: tickReadiness.sourceCounts || getTickSourceCounts(tickReadiness.tickResults),
      repairedMissingCandles: tickReadiness.repaired || 0,
    });
    await dispatcher.waitForIdle();

    const dispatchStats = dispatcher.getStats();
    const missingTickSymbols = tickReadiness.missingSymbols || dispatchStats.missingSymbols || [];
    const skippedMissingCandles = missingTickSymbols.length;
    const repairedMissingCandles = tickReadiness.repaired || dispatchStats.repairedMissingCandles || 0;
    const tickSourceCounts = tickReadiness.sourceCounts || dispatchStats.sourceCounts || getTickSourceCounts(allTickResults);
    const readyPredictionCount = dispatchStats.queued;
    const processedCount = dispatchStats.processed;
    const isPartialRun = Boolean(tickReadiness.partial || skippedMissingCandles > 0);

    if (readyPredictionCount === 0) {
      throw new Error(
        `Prediction API blocked: no ${targetLabel} ticks are ready for ${now.dateStr}. Missing all ${expectedSymbols.length} symbols.`,
      );
    }

    if (skippedMissingCandles > 0) {
      emitSkippedPredictionResults(
        io,
        missingTickSymbols,
        `missing_${targetLabel.replace(":", "")}_candle`,
        now.dateStr,
        runKey,
      );
    }

    emitPredictionStatus(io, {
      status: "done",
      phase: "complete",
      date: now.dateStr,
      run_key: runKey,
      trades_found: metrics.signalsFound || 0,
      trades_logged: metrics.tradesLogged || 0,
      total: payloadRecords.length,
      eligible_for_prediction: readyPredictionCount,
      processed: processedCount,
      api_success: metrics.successCount,
      api_failed: metrics.failCount,
      source_counts: tickSourceCounts,
      repaired_missing_candles: repairedMissingCandles,
      skipped_missing_candles: skippedMissingCandles,
      missing_symbols: missingTickSymbols.slice(0, 50),
      lock_deadline_ist: lockDeadlineIst,
      lock_deadline_time: getPredictionLockLabel(),
      repair_deadline_ist: readinessDeadlineIst,
      locked_at: tickReadiness.lockedAt || new Date().toISOString(),
      tick_log_file: TICK_LOG,
      partial: isPartialRun,
      progressive_prediction: true,
      blocked_prediction_api: false,
      progress: 100,
    });
    markPredictionResultsSnapshotStatus("done", {
      date: now.dateStr,
      run_key: runKey,
      partial: isPartialRun,
      total: payloadRecords.length,
      eligible_for_prediction: readyPredictionCount,
      processed: processedCount,
      api_success: metrics.successCount,
      api_failed: metrics.failCount,
      trades_found: metrics.signalsFound || 0,
      trades_logged: metrics.tradesLogged || 0,
      source_counts: tickSourceCounts,
      repaired_missing_candles: repairedMissingCandles,
      skipped_missing_candles: skippedMissingCandles,
      missing_symbols: missingTickSymbols.slice(0, 50),
      lock_deadline_ist: lockDeadlineIst,
      lock_deadline_time: getPredictionLockLabel(),
      repair_deadline_ist: readinessDeadlineIst,
      locked_at: tickReadiness.lockedAt || new Date().toISOString(),
      tick_log_file: TICK_LOG,
    });

    const totalTimeTaken = Date.now() - startTime;
    const rps = (readyPredictionCount / (totalTimeTaken / 1000)).toFixed(2);

    console.log("\n--- PREDICTION PIPELINE METRICS ---");
    console.log(`Total Execution Time: ${totalTimeTaken} ms`);
    console.log(`Requests Per Second (RPS): ${rps}`);
    console.log(`Success Count: ${metrics.successCount} / ${readyPredictionCount}`);
    console.log(`Failed Count: ${metrics.failCount} / ${readyPredictionCount}`);
    console.log(`Repaired Missing ${targetLabel} Candles: ${repairedMissingCandles}`);
    console.log(`Skipped Missing ${targetLabel} Candles: ${skippedMissingCandles}`);
    console.log(`Signals Found: ${metrics.signalsFound || 0}`);
    console.log(`Trades Logged: ${metrics.tradesLogged || 0}`);
    if (metrics.minTime !== Infinity) {
      console.log(`Fastest DB Fetch: ${metrics.minTime} ms`);
      console.log(`Slowest DB Fetch: ${metrics.maxTime} ms`);
    }

    logStream.write(`Finished prediction job iteration in ${totalTimeTaken} ms.\n`);
  } finally {
    if (logStream) logStream.end();
    if (payloadLogStream) payloadLogStream.end();
    if (tickLogStream) tickLogStream.end();
  }
}

let lastRunKey = null;
let schedulerStarted = false;
let schedulerCronTask = null;
let startupRecoveryTimer = null;
let lastMissedRunKey = null;
let lastSchedulerHeartbeatKey = null;
let predictionRunInProgress = false;

function readLastPredictionRunDate() {
  try {
    if (!fs.existsSync(LAST_PREDICTION_RUN_FILE)) return null;
    return fs.readFileSync(LAST_PREDICTION_RUN_FILE, "utf8").trim() || null;
  } catch (err) {
    console.warn("[Prediction Scheduler] Could not read last run date:", err.message);
    return null;
  }
}

function markPredictionRunComplete(runKey) {
  lastRunKey = runKey;
  try {
    fs.writeFileSync(LAST_PREDICTION_RUN_FILE, runKey, "utf8");
  } catch (err) {
    console.error("[Prediction Scheduler] Could not persist last run date:", err.message);
  }
}

function syncPersistedRunKey() {
  const persistedRunKey = readLastPredictionRunDate();
  if (persistedRunKey && persistedRunKey !== lastRunKey) lastRunKey = persistedRunKey;
  return lastRunKey;
}

function getNextPredictionRunInfo(now = new Date()) {
  const nowMs = now.getTime();
  const istDateStr = getIstParts(now).dateStr;
  const todaySchedule = getPredictionRunScheduleForDate(istDateStr);
  const todayRunMs = getIstWallClockUtcMs(istDateStr, todaySchedule.hour, todaySchedule.minute);
  syncPersistedRunKey();

  if (
    !hasCompletedRunForSchedule(lastRunKey, istDateStr, todaySchedule) &&
    !isPastOneTimeTestWindow(istDateStr, todaySchedule, nowMs)
  ) {
    return {
      dateStr: istDateStr,
      schedule: todaySchedule,
      scheduledMs: todayRunMs,
      runKey: getPredictionRunKey(istDateStr, todaySchedule),
      due: nowMs >= todayRunMs,
    };
  }

  const nextDateStr = getIstDateStrOffset(istDateStr, 1);
  const nextSchedule = getPredictionRunScheduleForDate(nextDateStr);
  const nextRunMs = getIstWallClockUtcMs(nextDateStr, nextSchedule.hour, nextSchedule.minute);

  return {
    dateStr: nextDateStr,
    schedule: nextSchedule,
    scheduledMs: nextRunMs,
    runKey: getPredictionRunKey(nextDateStr, nextSchedule),
    due: false,
  };
}

function getLatestPredictionRunSummary() {
  const latestStatus = readLatestPredictionStatus();
  const latestResults = readLatestPredictionResults();
  const rows = Array.isArray(latestResults?.results) ? latestResults.results : [];
  if (!latestStatus && !latestResults && rows.length === 0) return null;

  const tradedCount = rows.filter((row) => String(row?.status || "").toUpperCase() === "TRADED").length;
  const errorCount = rows.filter((row) => row?.error || String(row?.status || "").toLowerCase() === "error").length;
  const updatedAt = [latestStatus?.updated_at, latestResults?.updated_at]
    .map((value) => ({ value, ms: new Date(value || 0).getTime() }))
    .filter((entry) => Number.isFinite(entry.ms))
    .sort((a, b) => b.ms - a.ms)[0]?.value || null;

  return {
    status: latestStatus?.status || latestResults?.status || null,
    phase: latestStatus?.phase || latestResults?.phase || null,
    date: latestStatus?.date || latestResults?.date || null,
    run_key: latestStatus?.run_key || latestResults?.run_key || null,
    target_candle_time: latestStatus?.target_candle_time || latestResults?.target_candle_time || null,
    target_candle_range: latestStatus?.target_candle_range || latestResults?.target_candle_range || null,
    total: latestStatus?.total ?? latestResults?.total ?? rows.length,
    processed: latestStatus?.processed ?? latestResults?.processed ?? rows.length,
    result_count: rows.length,
    traded_count: tradedCount,
    error_count: errorCount,
    updated_at: updatedAt,
  };
}

function getPredictionRuntimeScheduleStatus(now = new Date()) {
  const runtimeConfig = getPredictionRuntimeConfig();
  const nextRun = getNextPredictionRunInfo(now);
  const nextTarget = getPredictionTargetForSchedule(nextRun.schedule);

  return {
    runtime_config: runtimeConfig || { enabled: false },
    next_run: {
      date: nextRun.dateStr,
      scheduled_for: getIstWallClockDateTime(
        nextRun.dateStr,
        nextRun.schedule.hour,
        nextRun.schedule.minute,
      ),
      next_run_at_ist: formatIstDateTime(new Date(nextRun.scheduledMs)),
      schedule_source: nextRun.schedule.source,
      run_key: nextRun.runKey,
      due_now: nextRun.due,
      target_candle_time: getTargetCandleLabel(nextTarget),
      target_candle_range: getTargetCandleRangeLabel(nextRun.dateStr, nextTarget),
      target_source: nextTarget.source,
    },
    latest_run: getLatestPredictionRunSummary(),
    timezone: IST_TIME_ZONE,
    now_ist: formatIstDateTime(now),
  };
}

function emitNextPredictionScheduleStatus(triggerSource = "scheduler") {
  const now = new Date();
  const nextRun = getNextPredictionRunInfo(now);
  const nextTarget = getPredictionTargetForSchedule(nextRun.schedule);
  const scheduledFor = getIstWallClockDateTime(
    nextRun.dateStr,
    nextRun.schedule.hour,
    nextRun.schedule.minute,
  );
  const nextRunAtIst = formatIstDateTime(new Date(nextRun.scheduledMs));

  console.log(
    `[Prediction Scheduler] Cron armed: expression="${PREDICTION_CRON_EXPRESSION}", timezone=${IST_TIME_ZONE}, ` +
    `next run at ${nextRunAtIst} IST${nextRun.due ? " (due now)" : ""}.`,
  );

  const scheduleStatusPayload = {
    status: "scheduled",
    phase: "waiting_for_schedule",
    is_live_run: false,
    should_reset_ui: false,
    scheduler: "node-cron",
    trigger_source: triggerSource,
    cron_expression: PREDICTION_CRON_EXPRESSION,
    date: nextRun.dateStr,
    scheduled_for: scheduledFor,
    next_run_at_ist: nextRunAtIst,
    schedule_source: nextRun.schedule.source,
    run_key: nextRun.runKey,
    target_candle_time: getTargetCandleLabel(nextTarget),
    target_candle_range: getTargetCandleRangeLabel(nextRun.dateStr, nextTarget),
    target_source: nextTarget.source,
    lock_deadline_time: getPredictionLockLabel(),
    lock_deadline_ist: formatIstDateTime(new Date(getPredictionLockDeadlineMs(nextRun.dateStr))),
    due_now: nextRun.due,
    now_ist: formatIstDateTime(now),
  };

  if (PREDICTION_EMIT_SCHEDULE_STATUS) {
    emitSchedulerStatus(scheduleStatusPayload);
  } else {
    writePredictionScheduleStatus({
      timezone: IST_TIME_ZONE,
      ...scheduleStatusPayload,
      emitted: false,
      emit_suppressed_reason: "waiting_for_schedule_status",
    });
  }
}

function maybeLogSchedulerHeartbeat(now, triggerSource) {
  const istNow = getIstParts(now);
  if (istNow.minute % PREDICTION_SCHEDULER_HEARTBEAT_MINUTES !== 0) return;

  const heartbeatKey = `${istNow.dateStr} ${formatHourMinute(istNow.hour, istNow.minute)}`;
  if (heartbeatKey === lastSchedulerHeartbeatKey) return;
  lastSchedulerHeartbeatKey = heartbeatKey;

  const nextRun = getNextPredictionRunInfo(now);
  console.log(
    `[Prediction Scheduler] Heartbeat: trigger=${triggerSource}, now=${formatIstDateTime(now)} IST, ` +
    `next=${formatIstDateTime(new Date(nextRun.scheduledMs))} IST, source=${nextRun.schedule.source}, ` +
    `run_key=${nextRun.runKey}, due=${nextRun.due}, last_run=${lastRunKey || "none"}.`,
  );
}

async function runDailyPredictionCycle(triggerSource = "scheduler") {
  const now = new Date();
  const istNow = getIstParts(now);
  const runSchedule = getPredictionRunScheduleForDate(istNow.dateStr);
  const runKey = getPredictionRunKey(istNow.dateStr, runSchedule);
  syncPersistedRunKey();

  if (predictionRunInProgress) {
    console.log("[Prediction Scheduler] Prediction cycle already in progress. Skipping overlapping trigger.");
    return;
  }

  if (hasCompletedRunForSchedule(lastRunKey, istNow.dateStr, runSchedule)) {
    console.log(`[Prediction Scheduler] Prediction cycle already completed for ${istNow.dateStr} IST (${runKey}).`);
    return;
  }

  if (isPastOneTimeTestWindow(istNow.dateStr, runSchedule, now.getTime())) {
    console.warn(
      `[Prediction Scheduler] Skipping missed one-time test run for ${getIstWallClockDateTime(istNow.dateStr, runSchedule.hour, runSchedule.minute)} IST. ` +
      "Restart happened after the allowed test window.",
    );
    emitSchedulerStatus({
      status: "skipped",
      phase: "missed_test_window",
      scheduler: "node-cron",
      trigger_source: triggerSource,
      cron_expression: PREDICTION_CRON_EXPRESSION,
      date: istNow.dateStr,
      scheduled_for: getIstWallClockDateTime(istNow.dateStr, runSchedule.hour, runSchedule.minute),
      schedule_source: runSchedule.source,
      run_key: runKey,
      now_ist: formatIstDateTime(now),
      message: "One-time test schedule was missed after the allowed grace window.",
    });
    return;
  }

  const target = getPredictionTargetForSchedule(runSchedule);
  predictionRunInProgress = true;
  console.log(
    `Time is ${String(istNow.hour).padStart(2, "0")}:${String(istNow.minute).padStart(2, "0")} IST. ` +
    `Running daily prediction cycle for ${getTargetCandleRangeLabel(istNow.dateStr, target)} candle! ` +
    `target_source=${target.source}.`,
  );

  try {
    emitSchedulerStatus({
      status: "running",
      phase: "started",
      is_live_run: true,
      should_reset_ui: true,
      scheduler: "node-cron",
      trigger_source: triggerSource,
      cron_expression: PREDICTION_CRON_EXPRESSION,
      date: istNow.dateStr,
      scheduled_for: getIstWallClockDateTime(istNow.dateStr, runSchedule.hour, runSchedule.minute),
      schedule_source: runSchedule.source,
      run_key: runKey,
      target_candle_time: getTargetCandleLabel(target),
      target_candle_range: getTargetCandleRangeLabel(istNow.dateStr, target),
      target_source: target.source,
      lock_deadline_time: getPredictionLockLabel(),
      lock_deadline_ist: formatIstDateTime(new Date(getPredictionLockDeadlineMs(istNow.dateStr))),
      started_at_ist: formatIstDateTime(now),
    });
    await main({ runSchedule, runKey, target });
    markPredictionRunComplete(runKey);
    console.log("Daily prediction cycle finished successfully.");
  } catch (err) {
    console.error("Error in prediction cycle:", err);
    markPredictionResultsSnapshotStatus("error", {
      date: istNow.dateStr,
      target_candle_time: getTargetCandleLabel(target),
      target_candle_range: getTargetCandleRangeLabel(istNow.dateStr, target),
      error: err.message,
    });
    let io = null;
    try {
      io = getIO();
    } catch (_) { }
    emitPredictionStatus(io, {
      status: "error",
      phase: "failed",
      scheduler: "node-cron",
      trigger_source: triggerSource,
      cron_expression: PREDICTION_CRON_EXPRESSION,
      date: istNow.dateStr,
      scheduled_for: getIstWallClockDateTime(istNow.dateStr, runSchedule.hour, runSchedule.minute),
      schedule_source: runSchedule.source,
      run_key: runKey,
      target_candle_time: getTargetCandleLabel(target),
      target_candle_range: getTargetCandleRangeLabel(istNow.dateStr, target),
      error: err.message,
    });
  } finally {
    predictionRunInProgress = false;
  }
}

async function evaluatePredictionSchedule(triggerSource = "cron_tick") {
  const now = new Date();
  const nowMs = now.getTime();
  const istNow = getIstParts(now);
  const runSchedule = getPredictionRunScheduleForDate(istNow.dateStr);
  const runKey = getPredictionRunKey(istNow.dateStr, runSchedule);
  const scheduledMs = getIstWallClockUtcMs(istNow.dateStr, runSchedule.hour, runSchedule.minute);
  const scheduledFor = getIstWallClockDateTime(istNow.dateStr, runSchedule.hour, runSchedule.minute);

  syncPersistedRunKey();
  maybeLogSchedulerHeartbeat(now, triggerSource);

  if (!isNseTradingDate(istNow.dateStr)) return false;

  if (hasCompletedRunForSchedule(lastRunKey, istNow.dateStr, runSchedule)) return false;
  if (nowMs < scheduledMs) return false;

  if (predictionRunInProgress) {
    console.log(
      `[Prediction Scheduler] ${triggerSource} matched ${scheduledFor} IST, but prediction cycle is already in progress.`,
    );
    return false;
  }

  if (isPastOneTimeTestWindow(istNow.dateStr, runSchedule, nowMs)) {
    if (lastMissedRunKey !== runKey) {
      lastMissedRunKey = runKey;
      console.warn(
        `[Prediction Scheduler] ${triggerSource} skipped missed one-time test run for ${scheduledFor} IST. ` +
        `Current time is ${formatIstDateTime(now)} IST and grace is ${Math.round(PREDICTION_TEST_RUN_GRACE_MS / MS_PER_MINUTE)} minute(s).`,
      );
      emitSchedulerStatus({
        status: "skipped",
        phase: "missed_test_window",
        scheduler: "node-cron",
        trigger_source: triggerSource,
        cron_expression: PREDICTION_CRON_EXPRESSION,
        date: istNow.dateStr,
        scheduled_for: scheduledFor,
        schedule_source: runSchedule.source,
        run_key: runKey,
        now_ist: formatIstDateTime(now),
        message: "One-time test schedule was missed after the allowed grace window.",
      });
      emitNextPredictionScheduleStatus("missed_test_window");
    }
    return false;
  }

  console.log(
    `[Prediction Scheduler] ${triggerSource} matched ${scheduledFor} IST. ` +
    `Triggering prediction cycle at ${formatIstDateTime(now)} IST.`,
  );
  await runDailyPredictionCycle(triggerSource);
  emitNextPredictionScheduleStatus("post_run");
  return true;
}

function startPredictionCronScheduler() {
  if (schedulerCronTask) return;

  if (!cron.validate(PREDICTION_CRON_EXPRESSION)) {
    throw new Error(`Invalid prediction cron expression: ${PREDICTION_CRON_EXPRESSION}`);
  }

  schedulerCronTask = cron.schedule(
    PREDICTION_CRON_EXPRESSION,
    async () => {
      try {
        await evaluatePredictionSchedule("cron_tick");
      } catch (err) {
        console.error("[Prediction Scheduler] Cron tick failed:", err);
        emitSchedulerStatus({
          status: "error",
          phase: "cron_tick_failed",
          scheduler: "node-cron",
          trigger_source: "cron_tick",
          cron_expression: PREDICTION_CRON_EXPRESSION,
          error: err.message,
          now_ist: formatIstDateTime(new Date()),
        });
      }
    },
    {
      timezone: IST_TIME_ZONE,
      name: "prediction-engine-cron",
      noOverlap: true,
      suppressMissedWarning: false,
    },
  );

  schedulerCronTask.on("execution:missed", (context) => {
    console.warn(
      `[Prediction Scheduler] node-cron missed an execution. scheduled_at=${context?.dateLocalIso || "unknown"}, timezone=${IST_TIME_ZONE}`,
    );
  });

  schedulerCronTask.on("execution:failed", (context) => {
    const err = context?.execution?.error;
    console.error("[Prediction Scheduler] node-cron execution failed:", err?.message || err || "unknown error");
  });
}

function startPredictionEngine() {
  if (schedulerStarted) {
    console.log("[Prediction Scheduler] Already started. Skipping duplicate start.");
    return;
  }

  schedulerStarted = true;
  lastRunKey = readLastPredictionRunDate();
  const runtimeConfig = getPredictionRuntimeConfig();
  const testScheduleLabel =
    runtimeConfig?.enabled && isValidHourMinute(runtimeConfig.testRunHour, runtimeConfig.testRunMinute)
      ? `${runtimeConfig.testRunDate} ${formatHourMinute(runtimeConfig.testRunHour, runtimeConfig.testRunMinute)} IST`
      : "disabled";
  console.log("Starting Background Prediction Engine...");
  console.log(
    `[Prediction Scheduler] Timezone: ${IST_TIME_ZONE}. Server TZ: ${process.env.TZ || "system-default"}. ` +
    `Cron expression: ${PREDICTION_CRON_EXPRESSION}.`,
  );
  console.log(
    `[Prediction Scheduler] Schedule config: default=${formatHourMinute(PREDICTION_RUN_HOUR, PREDICTION_RUN_MINUTE)} IST, ` +
    `lock=${getPredictionLockLabel()} IST, test=${testScheduleLabel}, ` +
    `test_grace=${Math.round(PREDICTION_TEST_RUN_GRACE_MS / MS_PER_MINUTE)} minute(s).`,
  );
  startPredictionCronScheduler();
  emitNextPredictionScheduleStatus("startup");

  startupRecoveryTimer = setTimeout(() => {
    evaluatePredictionSchedule("startup_recovery").catch((err) => {
      console.error("[Prediction Scheduler] Startup recovery check failed:", err);
      emitSchedulerStatus({
        status: "error",
        phase: "startup_recovery_failed",
        scheduler: "node-cron",
        trigger_source: "startup_recovery",
        cron_expression: PREDICTION_CRON_EXPRESSION,
        error: err.message,
        now_ist: formatIstDateTime(new Date()),
      });
    });
  }, 1000);

  if (typeof startupRecoveryTimer.unref === "function") startupRecoveryTimer.unref();
}

module.exports = {
  startPredictionEngine,
  main,
  readLatestPredictionStatus,
  readReplayablePredictionStatus,
  readLatestPredictionScheduleStatus,
  getPredictionRuntimeScheduleStatus,
  setPredictionRuntimeSchedule,
  clearPredictionRuntimeSchedule,
  evaluatePredictionSchedule,
  readLatestPredictionResults,
  readReplayablePredictionResults,
  isPredictionStatusReplayable,
  repairMissing915CandlesFromAngel,
};

if (require.main === module) {
  if (process.argv.includes("--once")) {
    main()
      .then(() => postgresDb.closeDB())
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(err);
        postgresDb.closeDB().finally(() => process.exit(1));
      });
  } else {
    startPredictionEngine();
  }
}
