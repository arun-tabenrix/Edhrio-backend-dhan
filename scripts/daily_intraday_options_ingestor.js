/**
 * scripts/daily_intraday_options_ingestor.js
 * 
 * Production Daily 1-Minute Intraday Options Ingestor for DhanHQ.
 * 
 * Key Architecture & Features:
 * - Runs daily at 4:00 PM IST (post-market close at 15:30) via scheduler or CLI.
 * - Ingests 1-minute candle data via POST https://api.dhan.co/v2/charts/intraday
 * - Strictly tracks the 206 F&O stocks dynamically loaded from services/prediction_engine/symbols.js.
 * - Daily Morning Scrip Master Sync: Streams and caches https://images.dhan.co/api-data/api-scrip-master.csv.
 * - Spot Price Resolution: At 4:00 PM, resolves the official day's closing spot price for each stock.
 * - ATM ±10 Strikes Slicing: Locates ATM strike for nearest active expiry and slices exactly 21 strikes
 *   (10 below ATM, 1 ATM, 10 above ATM) x 2 (CALL & PUT) = up to 42 contracts per stock.
 * - Option Type Naming: Strictly uses 'CALL' and 'PUT' (mapped from Dhan CE / PE).
 * - Target Table: public.intraday_options with ON CONFLICT (symbol, expiry, strike, option_type, timestamp) DO UPDATE.
 * - Dhan Rate-Limit Compliance: Throttled worker pool (concurrency = 5, 100ms pacing) with 429 exponential backoff.
 * - Crash Resilient & Idempotent: Daily checkpointing (data/intraday_options_checkpoint_<DATE>.json) allows resumption.
 * - Singleton Process Guard: OS-level lockfile (.intraday_options_ingestor.lock) prevents duplicate runs.
 * 
 * Usage:
 *   node scripts/daily_intraday_options_ingestor.js                                  # Ingest today's 1m data for all 206 stocks
 *   node scripts/daily_intraday_options_ingestor.js --symbols=ABB,POWERINDIA         # Ingest for specific symbols
 *   node scripts/daily_intraday_options_ingestor.js --date=2026-11-25                # Ingest specific date
 *   node scripts/daily_intraday_options_ingestor.js --refresh-scrip                  # Force fresh Scrip Master download
 *   node scripts/daily_intraday_options_ingestor.js --skip-holiday-check             # Skip holiday calendar check
 *   node scripts/daily_intraday_options_ingestor.js --cron                           # Start in background 4:00 PM scheduler mode
 */

'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const csv = require('csv-parser');
const cron = require('node-cron');
const { sequelize } = require('../models');
const symbolsMap = require('../services/prediction_engine/symbols');
const { isNseTradingDate, getIstPartsFromMs } = require('../services/marketCalendar');

// Configuration
const DHAN_BASE_URL = process.env.DHAN_API_BASE_URL || 'https://api.dhan.co/v2';
const CLIENT_ID = process.env.DHAN_CLIENT_ID;
const ACCESS_TOKEN = process.env.DHAN_ACCESS_TOKEN;
const SCRIP_MASTER_URL = 'https://images.dhan.co/api-data/api-scrip-master.csv';
const SCRIP_CACHE_PATH = path.join(__dirname, '../data/scrip_master_cache.json');
const LOCK_FILE_PATH = path.join(__dirname, '../.intraday_options_ingestor.lock');
const CHECKPOINT_DIR = path.join(__dirname, '../data');

const DEFAULT_CONCURRENCY = 2;
const REQUEST_PACING_MS = 800;
const BATCH_FLUSH_SIZE = 1500;

// -----------------------------------------------------------------------------
// Ensure table public.intraday_options exists
// -----------------------------------------------------------------------------
async function ensureIntradayOptionsTable() {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS public.intraday_options (
        timestamp TIMESTAMP WITHOUT TIME ZONE NOT NULL,
        symbol VARCHAR(50) NOT NULL,
        expiry DATE NOT NULL,
        strike NUMERIC(12, 2) NOT NULL,
        option_type VARCHAR(10) NOT NULL,
        open NUMERIC(12, 2) DEFAULT 0,
        high NUMERIC(12, 2) DEFAULT 0,
        low NUMERIC(12, 2) DEFAULT 0,
        close NUMERIC(12, 2) DEFAULT 0,
        volume BIGINT DEFAULT 0,
        oi BIGINT DEFAULT 0,
        iv NUMERIC(8, 4) DEFAULT 0,
        strike_atm VARCHAR(20) NOT NULL,
        exchange VARCHAR(20) DEFAULT 'NSE_FNO',
        security_id VARCHAR(50),
        created_at TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITHOUT TIME ZONE DEFAULT NOW(),
        CONSTRAINT uq_intraday_options_record UNIQUE (symbol, expiry, strike, option_type, timestamp)
    );
    CREATE INDEX IF NOT EXISTS idx_intraday_options_lookup ON public.intraday_options (symbol, expiry, strike_atm, timestamp);
    CREATE INDEX IF NOT EXISTS idx_intraday_options_sym_exp ON public.intraday_options (symbol, expiry);
    CREATE INDEX IF NOT EXISTS idx_intraday_options_timestamp ON public.intraday_options (timestamp);
  `);
}

const dhanHeaders = {
  'access-token': ACCESS_TOKEN,
  'client-id': CLIENT_ID,
  'Content-Type': 'application/json'
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getTodayIST() {
  const parts = getIstPartsFromMs(Date.now());
  return parts.dateStr;
}

// -----------------------------------------------------------------------------
// 1. Process Lock Guard (Singleton Execution)
// -----------------------------------------------------------------------------
function acquireProcessLock() {
  if (fs.existsSync(LOCK_FILE_PATH)) {
    try {
      const raw = fs.readFileSync(LOCK_FILE_PATH, 'utf8');
      const lockData = JSON.parse(raw);
      const pid = lockData.pid;

      let isAlive = false;
      try {
        process.kill(pid, 0);
        isAlive = true;
      } catch (e) {
        isAlive = false;
      }

      if (isAlive) {
        console.warn(`[Lock Guard] Ingestor is already running (PID: ${pid}, Started: ${lockData.startedAt}).`);
        console.warn(`[Lock Guard] Exiting to avoid concurrent API collisions.`);
        return false;
      } else {
        console.warn(`[Lock Guard] Cleaning up stale lockfile from terminated PID ${pid}.`);
      }
    } catch (e) {
      // Malformed lockfile, ignore and overwrite
    }
  }

  fs.writeFileSync(LOCK_FILE_PATH, JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString()
  }), 'utf8');

  const cleanup = () => {
    try {
      if (fs.existsSync(LOCK_FILE_PATH)) {
        const raw = fs.readFileSync(LOCK_FILE_PATH, 'utf8');
        const lockData = JSON.parse(raw);
        if (lockData.pid === process.pid) {
          fs.unlinkSync(LOCK_FILE_PATH);
        }
      }
    } catch (e) { }
  };

  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('uncaughtException', (err) => {
    console.error('[Lock Guard] Uncaught Exception:', err);
    cleanup();
    process.exit(1);
  });

  return true;
}

function releaseProcessLock() {
  try {
    if (fs.existsSync(LOCK_FILE_PATH)) {
      const raw = fs.readFileSync(LOCK_FILE_PATH, 'utf8');
      const lockData = JSON.parse(raw);
      if (lockData.pid === process.pid) {
        fs.unlinkSync(LOCK_FILE_PATH);
      }
    }
  } catch (e) { }
}

// -----------------------------------------------------------------------------
// 2. Daily Morning Scrip Master Downloader & In-Memory Indexer
// -----------------------------------------------------------------------------
async function downloadScripMaster() {
  console.log(`[ScripMaster] Downloading latest Scrip Master from ${SCRIP_MASTER_URL}...`);
  const response = await axios({
    method: 'get',
    url: SCRIP_MASTER_URL,
    responseType: 'stream',
    timeout: 30000
  });

  return new Promise((resolve, reject) => {
    const scrips = [];
    response.data
      .pipe(csv())
      .on('data', (row) => {
        scrips.push({
          token: row.SEM_SMST_SECURITY_ID,
          exch_seg: row.SEM_EXM_EXCH_ID,
          symbol: row.SEM_TRADING_SYMBOL,
          segment: row.SEM_SEGMENT,
          instrumenttype: row.SEM_INSTRUMENT_NAME,
          expiry: row.SEM_EXPIRY_DATE ? row.SEM_EXPIRY_DATE.trim() : null,
          name: row.SEM_CUSTOM_SYMBOL || row.SEM_TRADING_SYMBOL
        });
      })
      .on('end', () => {
        console.log(`[ScripMaster] Parsed ${scrips.length} instruments. Writing to ${SCRIP_CACHE_PATH}...`);
        fs.writeFileSync(SCRIP_CACHE_PATH, JSON.stringify(scrips), 'utf8');
        console.log(`[ScripMaster] Cache successfully updated.`);
        resolve(scrips);
      })
      .on('error', (err) => {
        reject(err);
      });
  });
}

async function ensureScripMasterFresh(force = false) {
  if (!fs.existsSync(SCRIP_CACHE_PATH) || force) {
    return await downloadScripMaster();
  }

  try {
    const stats = fs.statSync(SCRIP_CACHE_PATH);
    const ageHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
    // If older than 14 hours (e.g. downloaded yesterday morning), refresh it
    if (ageHours > 14) {
      console.log(`[ScripMaster] Cache is ${ageHours.toFixed(1)} hours old. Refreshing...`);
      return await downloadScripMaster();
    }
    console.log(`[ScripMaster] Using local cache (${ageHours.toFixed(1)} hours old, ${stats.size} bytes).`);
    const raw = fs.readFileSync(SCRIP_CACHE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[ScripMaster] Error reading cache (${err.message}). Downloading fresh copy...`);
    return await downloadScripMaster();
  }
}

// -----------------------------------------------------------------------------
// 3. Checkpoint Manager (Resumption on Failure)
// -----------------------------------------------------------------------------
function getCheckpointFilePath(dateStr) {
  return path.join(CHECKPOINT_DIR, `intraday_options_checkpoint_${dateStr}.json`);
}

function loadCheckpoint(dateStr) {
  const cpFile = getCheckpointFilePath(dateStr);
  if (fs.existsSync(cpFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(cpFile, 'utf8'));
      return new Set(data.completedTokens || []);
    } catch (e) {
      return new Set();
    }
  }
  return new Set();
}

function saveCheckpoint(dateStr, completedSet) {
  const cpFile = getCheckpointFilePath(dateStr);
  try {
    fs.writeFileSync(cpFile, JSON.stringify({
      date: dateStr,
      updatedAt: new Date().toISOString(),
      completedTokens: Array.from(completedSet)
    }), 'utf8');
  } catch (e) { }
}

// -----------------------------------------------------------------------------
// 4. Spot Price Resolver (Closing Price at 4:00 PM)
// -----------------------------------------------------------------------------
async function fetchBatchSpotPrices(targetSymbols) {
  const tokenMap = {};
  const tokens = [];

  for (const sym of targetSymbols) {
    const tok = symbolsMap[sym];
    if (tok) {
      const numTok = Number(tok);
      tokens.push(numTok);
      tokenMap[numTok] = sym;
    }
  }

  const prices = {};
  const chunkSize = 100;

  for (let i = 0; i < tokens.length; i += chunkSize) {
    const chunk = tokens.slice(i, i + chunkSize);
    try {
      const res = await axios.post(`${DHAN_BASE_URL}/marketfeed/ltp`, {
        NSE_EQ: chunk
      }, {
        headers: dhanHeaders,
        timeout: 15000
      });

      const nseEq = res.data?.data?.NSE_EQ || {};
      for (const [tokStr, data] of Object.entries(nseEq)) {
        const sym = tokenMap[Number(tokStr)];
        if (sym && data && data.last_price > 0) {
          prices[sym] = Number(data.last_price);
        }
      }
    } catch (err) {
      console.warn(`[BatchLTP] Error fetching batch ${i}-${i + chunkSize}:`, err.response?.data || err.message);
    }

    if (i + chunkSize < tokens.length) {
      await sleep(400);
    }
  }

  return prices;
}

async function fetchSingleSpotPriceWithRetry(symbol, eqToken, dateStr, maxRetries = 2) {
  let attempt = 0;
  while (attempt <= maxRetries) {
    try {
      const res = await axios.post(`${DHAN_BASE_URL}/charts/intraday`, {
        securityId: String(eqToken),
        exchangeSegment: 'NSE_EQ',
        instrument: 'EQUITY',
        interval: '1',
        fromDate: dateStr,
        toDate: dateStr
      }, {
        headers: dhanHeaders,
        timeout: 10000
      });

      if (res.data && Array.isArray(res.data.close) && res.data.close.length > 0) {
        const closePrices = res.data.close;
        return closePrices[closePrices.length - 1];
      }
      return null;
    } catch (err) {
      const status = err.response ? err.response.status : null;
      if (status === 429 && attempt < maxRetries) {
        attempt++;
        await sleep(2500 * attempt);
      } else {
        break;
      }
    }
  }

  // Fallback 1: Check database candles table
  try {
    const [rows] = await sequelize.query(`
      SELECT close FROM candles 
      WHERE symbol = :symbol AND timestamp::date = :dateStr::date 
      ORDER BY timestamp DESC LIMIT 1
    `, { replacements: { symbol, dateStr } });
    if (rows && rows.length > 0 && Number(rows[0].close) > 0) {
      return Number(rows[0].close);
    }
  } catch (e) { }

  // Fallback 2: Check historical_candles5m table
  try {
    const [rows] = await sequelize.query(`
      SELECT close FROM historical_candles5m 
      WHERE symbol = :symbol AND timestamp::date = :dateStr::date 
      ORDER BY timestamp DESC LIMIT 1
    `, { replacements: { symbol, dateStr } });
    if (rows && rows.length > 0 && Number(rows[0].close) > 0) {
      return Number(rows[0].close);
    }
  } catch (e) { }

  return null;
}

// -----------------------------------------------------------------------------
// 5. ATM ±10 Strikes Slicer & Contract Resolver
// -----------------------------------------------------------------------------
function resolveAtmContractsForStock(symbol, spotPrice, targetDateStr, allScrips) {
  // Filter for NSE OPTSTK for this stock symbol
  const stockOptions = allScrips.filter(s =>
    s.exch_seg === 'NSE' &&
    s.instrumenttype === 'OPTSTK' &&
    s.symbol && s.symbol.startsWith(`${symbol}-`)
  );

  if (stockOptions.length === 0) {
    return { isCashEquityOnly: true, error: `No active NSE OPTSTK contracts found in scrip master for ${symbol}` };
  }

  // Find nearest active expiry (expiry >= targetDateStr)
  const validExpiries = [...new Set(stockOptions.map(o => o.expiry ? o.expiry.split(' ')[0] : null))]
    .filter(Boolean)
    .filter(exp => exp >= targetDateStr)
    .sort();

  if (validExpiries.length === 0) {
    return { error: `No active expiry >= ${targetDateStr} for ${symbol}` };
  }

  const nearestExpiry = validExpiries[0];
  const expiryContracts = stockOptions.filter(o => o.expiry && o.expiry.startsWith(nearestExpiry));

  // Group strikes and map CE / PE
  const strikeMap = new Map(); // strike -> { CE: contract, PE: contract }
  expiryContracts.forEach(c => {
    const parts = c.symbol.split('-');
    if (parts.length >= 3) {
      const strike = parseFloat(parts[parts.length - 2]);
      const type = parts[parts.length - 1].toUpperCase(); // CE or PE
      if (!isNaN(strike) && (type === 'CE' || type === 'PE')) {
        if (!strikeMap.has(strike)) {
          strikeMap.set(strike, {});
        }
        strikeMap.get(strike)[type] = c;
      }
    }
  });

  const sortedStrikes = Array.from(strikeMap.keys()).sort((a, b) => a - b);
  if (sortedStrikes.length === 0) {
    return { error: `Could not parse strikes for ${symbol} expiry ${nearestExpiry}` };
  }

  // Find ATM strike (closest to spotPrice)
  let closestDist = Infinity;
  let atmIdx = 0;
  sortedStrikes.forEach((strike, idx) => {
    const dist = Math.abs(strike - spotPrice);
    if (dist < closestDist) {
      closestDist = dist;
      atmIdx = idx;
    }
  });

  const atmStrike = sortedStrikes[atmIdx];

  // Slice ATM ± 10 strikes (up to 21 strikes total)
  const startIdx = Math.max(0, atmIdx - 10);
  const endIdx = Math.min(sortedStrikes.length - 1, atmIdx + 10);
  const targetStrikes = sortedStrikes.slice(startIdx, endIdx + 1);

  const contracts = [];
  targetStrikes.forEach(strike => {
    const strikeIdx = sortedStrikes.indexOf(strike);
    const diff = strikeIdx - atmIdx;
    let atmTag = 'ATM';
    if (diff > 0) atmTag = `ATM+${diff}`;
    else if (diff < 0) atmTag = `ATM-${Math.abs(diff)}`;

    const pair = strikeMap.get(strike) || {};

    if (pair.CE) {
      contracts.push({
        symbol,
        expiry: nearestExpiry,
        strike,
        option_type: 'CALL', // Standardized CALL
        strike_atm: atmTag,
        security_id: String(pair.CE.token),
        trading_symbol: pair.CE.symbol
      });
    }

    if (pair.PE) {
      contracts.push({
        symbol,
        expiry: nearestExpiry,
        strike,
        option_type: 'PUT', // Standardized PUT
        strike_atm: atmTag,
        security_id: String(pair.PE.token),
        trading_symbol: pair.PE.symbol
      });
    }
  });

  return {
    symbol,
    spotPrice,
    expiry: nearestExpiry,
    atmStrike,
    totalAvailableStrikes: sortedStrikes.length,
    selectedStrikesCount: targetStrikes.length,
    contracts
  };
}

// -----------------------------------------------------------------------------
// 6. Intraday 1-Minute Candle Ingestion (Throttled Worker Pool)
// -----------------------------------------------------------------------------
async function fetchIntradayCandlesWithRetry(securityId, dateStr, maxRetries = 3) {
  let attempt = 0;
  while (attempt <= maxRetries) {
    try {
      const res = await axios.post(`${DHAN_BASE_URL}/charts/intraday`, {
        securityId: String(securityId),
        exchangeSegment: 'NSE_FNO',
        instrument: 'OPTSTK',
        interval: '1',
        fromDate: dateStr,
        toDate: dateStr
      }, {
        headers: dhanHeaders,
        timeout: 12000
      });

      return res.data;
    } catch (err) {
      const status = err.response ? err.response.status : null;
      if (status === 429 && attempt < maxRetries) {
        attempt++;
        const backoffMs = attempt * 3000;
        console.warn(`[429 Throttled] Dhan Rate Limit hit on securityId ${securityId}. Backing off ${backoffMs}ms (Attempt ${attempt}/${maxRetries})...`);
        await sleep(backoffMs);
      } else {
        throw err;
      }
    }
  }
}

// -----------------------------------------------------------------------------
// 7. Bulk Database Upsert into public.intraday_options
// -----------------------------------------------------------------------------
async function flushCandlesToDatabase(candleRows) {
  if (!candleRows || candleRows.length === 0) return 0;

  const chunkSize = 1000;
  let totalSaved = 0;

  for (let i = 0; i < candleRows.length; i += chunkSize) {
    const chunk = candleRows.slice(i, i + chunkSize);
    const placeholders = [];
    const replacements = {};

    chunk.forEach((row, idx) => {
      const prefix = `c${idx}_`;
      placeholders.push(`(
        :${prefix}timestamp, :${prefix}symbol, :${prefix}expiry, :${prefix}strike, :${prefix}option_type,
        :${prefix}open, :${prefix}high, :${prefix}low, :${prefix}close,
        :${prefix}volume, :${prefix}oi, :${prefix}iv, :${prefix}strike_atm, :${prefix}exchange, :${prefix}security_id,
        NOW(), NOW()
      )`);

      replacements[`${prefix}timestamp`] = row.timestamp;
      replacements[`${prefix}symbol`] = row.symbol;
      replacements[`${prefix}expiry`] = row.expiry;
      replacements[`${prefix}strike`] = row.strike;
      replacements[`${prefix}option_type`] = row.option_type;
      replacements[`${prefix}open`] = row.open;
      replacements[`${prefix}high`] = row.high;
      replacements[`${prefix}low`] = row.low;
      replacements[`${prefix}close`] = row.close;
      replacements[`${prefix}volume`] = row.volume || 0;
      replacements[`${prefix}oi`] = row.oi || 0;
      replacements[`${prefix}iv`] = row.iv || 0;
      replacements[`${prefix}strike_atm`] = row.strike_atm;
      replacements[`${prefix}exchange`] = row.exchange || 'NSE_FNO';
      replacements[`${prefix}security_id`] = row.security_id;
    });

    const sql = `
      INSERT INTO intraday_options (
        timestamp, symbol, expiry, strike, option_type,
        open, high, low, close, volume, oi, iv, strike_atm, exchange, security_id,
        created_at, updated_at
      ) VALUES ${placeholders.join(', ')}
      ON CONFLICT (symbol, expiry, strike, option_type, timestamp) DO UPDATE SET
        open = EXCLUDED.open,
        high = EXCLUDED.high,
        low = EXCLUDED.low,
        close = EXCLUDED.close,
        volume = EXCLUDED.volume,
        oi = EXCLUDED.oi,
        iv = EXCLUDED.iv,
        strike_atm = EXCLUDED.strike_atm,
        exchange = EXCLUDED.exchange,
        security_id = EXCLUDED.security_id,
        updated_at = NOW();
    `;

    await sequelize.query(sql, { replacements });
    totalSaved += chunk.length;
  }

  return totalSaved;
}

// -----------------------------------------------------------------------------
// 8. Core Daily Ingestion Pipeline
// -----------------------------------------------------------------------------
async function runDailyIntradayOptionsIngestion(options = {}) {
  const targetDateStr = options.date || getTodayIST();
  const skipHolidayCheck = options.skipHolidayCheck || false;
  const customSymbols = options.symbols || null;
  const concurrency = options.concurrency || DEFAULT_CONCURRENCY;
  const pacing = options.pacing || REQUEST_PACING_MS;

  console.log(`\n================================================================================`);
  console.log(`[IntradayOptions] Starting Daily 1-Minute Ingestion for Date: ${targetDateStr}`);
  console.log(`[IntradayOptions] Concurrency: ${concurrency} | Pacing: ${pacing}ms`);
  console.log(`================================================================================\n`);

  // Holiday Check
  if (!skipHolidayCheck && !isNseTradingDate(targetDateStr)) {
    console.log(`[IntradayOptions Guard] ${targetDateStr} is a Weekend or NSE Holiday. Skipping.`);
    return { success: true, skipped: true, reason: 'HOLIDAY' };
  }

  const startTime = Date.now();

  // 0. Ensure database table exists
  await ensureIntradayOptionsTable();

  // 1. Ensure Scrip Master is fresh
  const allScrips = await ensureScripMasterFresh(options.refreshScrip || false);

  // 2. Determine target stock list (Strictly from prediction_engine/symbols.js)
  let targetSymbols = Object.keys(symbolsMap);
  if (customSymbols && customSymbols.length > 0) {
    targetSymbols = customSymbols.filter(s => symbolsMap[s]);
    console.log(`[IntradayOptions] Filtered to ${targetSymbols.length} custom symbols: ${targetSymbols.join(', ')}`);
  } else {
    console.log(`[IntradayOptions] Processing all ${targetSymbols.length} F&O stocks from symbols.js.`);
  }

  // 3. Resolve Spot Prices & ATM ±10 Contracts
  console.log(`\n[IntradayOptions] Step 1: Resolving closing spot prices via Dhan Batch LTP...`);
  const batchSpotPrices = await fetchBatchSpotPrices(targetSymbols);
  console.log(`[IntradayOptions] Resolved ${Object.keys(batchSpotPrices).length} / ${targetSymbols.length} closing spot prices.`);

  const allContractsToFetch = [];
  let skippedSymbols = 0;

  for (let i = 0; i < targetSymbols.length; i++) {
    const sym = targetSymbols[i];
    const eqToken = symbolsMap[sym];

    let spotPrice = batchSpotPrices[sym];
    if (!spotPrice || spotPrice <= 0) {
      spotPrice = await fetchSingleSpotPriceWithRetry(sym, eqToken, targetDateStr);
    }

    if (!spotPrice || spotPrice <= 0) {
      console.warn(`[SpotPrice] ⚠️ Could not determine closing spot price for ${sym}. Skipping.`);
      skippedSymbols++;
      continue;
    }

    const resolution = resolveAtmContractsForStock(sym, spotPrice, targetDateStr, allScrips);
    if (resolution.isCashEquityOnly) {
      console.log(`[StrikeSlice] ℹ️ ${sym}: Cash equity only (no active NSE OPTSTK contracts). Skipping.`);
      skippedSymbols++;
      continue;
    } else if (resolution.error) {
      console.warn(`[StrikeSlice] ⚠️ ${sym}: ${resolution.error}`);
      skippedSymbols++;
      continue;
    }

    allContractsToFetch.push(...resolution.contracts);
  }

  console.log(`\n[IntradayOptions] Step 1 Complete: Queued ${allContractsToFetch.length} contracts across ${targetSymbols.length - skippedSymbols} active F&O stocks.`);

  // 4. Load Checkpoint
  const completedTokens = loadCheckpoint(targetDateStr);
  console.log(`[Checkpoint] ${completedTokens.size} contracts already completed previously for ${targetDateStr}.`);

  const pendingContracts = allContractsToFetch.filter(c => !completedTokens.has(c.security_id));
  console.log(`[IntradayOptions] Contracts to process now: ${pendingContracts.length} / ${allContractsToFetch.length}`);

  if (pendingContracts.length === 0) {
    console.log(`[IntradayOptions] All contracts already ingested for ${targetDateStr}. Nothing to do!`);
    return { success: true, contractsCount: 0, candlesCount: 0 };
  }

  // 5. Worker Pool for Ingestion
  let totalCandlesSaved = 0;
  let activeBuffer = [];
  let processedContracts = 0;
  let emptyContracts = 0;
  let failedContracts = 0;
  let isFlushing = false;

  async function safeFlush() {
    if (isFlushing || activeBuffer.length === 0) return;
    isFlushing = true;
    try {
      const rowsToFlush = activeBuffer;
      activeBuffer = [];
      const saved = await flushCandlesToDatabase(rowsToFlush);
      totalCandlesSaved += saved;
      saveCheckpoint(targetDateStr, completedTokens);
    } catch (err) {
      console.error('[Database Flush Error]:', err.message);
    } finally {
      isFlushing = false;
    }
  }

  let contractIndex = 0;

  async function worker(workerId) {
    while (contractIndex < pendingContracts.length) {
      const currentIdx = contractIndex++;
      const contract = pendingContracts[currentIdx];

      try {
        const chartData = await fetchIntradayCandlesWithRetry(contract.security_id, targetDateStr);

        if (chartData && Array.isArray(chartData.open) && chartData.open.length > 0) {
          const count = chartData.open.length;
          for (let j = 0; j < count; j++) {
            const rawTs = chartData.timestamp[j];
            // Dhan returns unix timestamp in seconds
            const candleDate = new Date(rawTs * 1000);

            activeBuffer.push({
              timestamp: candleDate,
              symbol: contract.symbol,
              expiry: contract.expiry,
              strike: contract.strike,
              option_type: contract.option_type,
              open: chartData.open[j],
              high: chartData.high[j],
              low: chartData.low[j],
              close: chartData.close[j],
              volume: chartData.volume ? chartData.volume[j] : 0,
              oi: chartData.oi ? chartData.oi[j] : 0,
              iv: chartData.iv ? chartData.iv[j] : 0,
              strike_atm: contract.strike_atm,
              exchange: 'NSE_FNO',
              security_id: contract.security_id
            });
          }
        } else {
          emptyContracts++;
        }

        completedTokens.add(contract.security_id);
        processedContracts++;

        // Flush buffer if threshold reached
        if (activeBuffer.length >= BATCH_FLUSH_SIZE) {
          await safeFlush();
        }

      } catch (err) {
        failedContracts++;
        console.error(`[Worker ${workerId}] Error on ${contract.symbol} ${contract.strike_atm} ${contract.option_type} (${contract.security_id}):`, err.response?.data || err.message);
      }

      // Progress reporting
      if (processedContracts % 100 === 0 || currentIdx === pendingContracts.length - 1) {
        const percent = ((processedContracts / pendingContracts.length) * 100).toFixed(1);
        console.log(`[Ingestor] Progress: ${processedContracts}/${pendingContracts.length} (${percent}%) | Saved Candles: ${totalCandlesSaved + activeBuffer.length} | Empty: ${emptyContracts} | Failed: ${failedContracts}`);
      }

      // Respect rate limit pacing
      await sleep(pacing);
    }
  }

  console.log(`\n[IntradayOptions] Step 2: Spawning ${concurrency} parallel workers...`);
  const workers = [];
  for (let w = 0; w < concurrency; w++) {
    workers.push(worker(w + 1));
  }
  await Promise.all(workers);

  // Flush any remaining candles in buffer
  await safeFlush();

  saveCheckpoint(targetDateStr, completedTokens);

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

  console.log(`\n================================================================================`);
  console.log(`[IntradayOptions COMPLETED] Date: ${targetDateStr}`);
  console.log(`- Stocks Processed   : ${targetSymbols.length - skippedSymbols} / ${targetSymbols.length}`);
  console.log(`- Total Contracts    : ${allContractsToFetch.length}`);
  console.log(`- Contracts Fetched  : ${processedContracts}`);
  console.log(`- Empty (No Trades)  : ${emptyContracts}`);
  console.log(`- Failed             : ${failedContracts}`);
  console.log(`- 1m Candles Saved   : ${totalCandlesSaved} into public.intraday_options`);
  console.log(`- Elapsed Duration   : ${durationSec} seconds (~${(durationSec / 60).toFixed(1)} mins)`);
  console.log(`================================================================================\n`);

  return {
    success: true,
    targetDate: targetDateStr,
    totalContracts: allContractsToFetch.length,
    processedContracts,
    totalCandlesSaved,
    durationSec
  };
}

// -----------------------------------------------------------------------------
// 9. Scheduler Mode (Daily at 4:00 PM IST)
// -----------------------------------------------------------------------------
function startDailyIntradayOptionsScheduler() {
  console.log('[Scheduler] Arming 4:00 PM IST Daily Intraday Options Ingestor...');

  // 1. Morning Scrip Master Download (8:30 AM IST, Mon-Fri)
  cron.schedule('30 8 * * 1-5', async () => {
    console.log('[Scheduler] 8:30 AM IST: Fetching fresh Scrip Master from Dhan...');
    try {
      await downloadScripMaster();
    } catch (err) {
      console.error('[Scheduler] Morning Scrip Master download failed:', err.message);
    }
  }, {
    scheduled: true,
    timezone: 'Asia/Kolkata'
  });
  console.log('[Scheduler] Armed: 8:30 AM IST (Mon-Fri) Scrip Master Download.');

  // 2. Post-Market Intraday Options Ingestor (4:00 PM IST, Mon-Fri)
  cron.schedule('0 16 * * 1-5', async () => {
    console.log('[Scheduler] 4:00 PM IST: Triggering Daily Intraday Options Ingestion...');
    if (!acquireProcessLock()) return;
    try {
      await runDailyIntradayOptionsIngestion();
    } catch (err) {
      console.error('[Scheduler] 4:00 PM Ingestion failed:', err);
    } finally {
      releaseProcessLock();
    }
  }, {
    scheduled: true,
    timezone: 'Asia/Kolkata'
  });
  console.log('[Scheduler] Armed: 4:00 PM IST (Mon-Fri) 1-Minute Intraday Options Ingestion.');
}

// -----------------------------------------------------------------------------
// 10. CLI Execution Entrypoint
// -----------------------------------------------------------------------------
if (require.main === module) {
  const args = process.argv.slice(2);
  const isCronMode = args.includes('--cron');
  const skipHolidayCheck = args.includes('--skip-holiday-check');
  const refreshScrip = args.includes('--refresh-scrip');

  const dateArg = args.find(a => a.startsWith('--date='));
  const targetDate = dateArg ? dateArg.split('=')[1].trim() : getTodayIST();

  const symArg = args.find(a => a.startsWith('--symbols='));
  const customSymbols = symArg ? symArg.split('=')[1].split(',').map(s => s.trim().toUpperCase()) : null;

  const concArg = args.find(a => a.startsWith('--concurrency='));
  const concurrency = concArg ? parseInt(concArg.split('=')[1], 10) : DEFAULT_CONCURRENCY;

  const pacingArg = args.find(a => a.startsWith('--pacing='));
  const pacing = pacingArg ? parseInt(pacingArg.split('=')[1], 10) : REQUEST_PACING_MS;

  if (isCronMode) {
    startDailyIntradayOptionsScheduler();
  } else {
    if (!acquireProcessLock()) {
      process.exit(1);
    }

    runDailyIntradayOptionsIngestion({
      date: targetDate,
      symbols: customSymbols,
      concurrency,
      pacing,
      skipHolidayCheck,
      refreshScrip
    }).then(() => {
      releaseProcessLock();
      process.exit(0);
    }).catch(err => {
      console.error('[Fatal Error]', err);
      releaseProcessLock();
      process.exit(1);
    });
  }
}

module.exports = {
  runDailyIntradayOptionsIngestion,
  startDailyIntradayOptionsScheduler,
  downloadScripMaster,
  ensureScripMasterFresh,
  resolveAtmContractsForStock
};
