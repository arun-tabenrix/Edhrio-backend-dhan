/**
 * scripts/daily_depth_200_ingestor.js
 *
 * Daily Post-Market 200-Level Market Depth Snapshot Ingestor for DhanHQ.
 *
 * Captures the closing/last 200-level Bid & Ask order book snapshot for all 206
 * stocks defined in services/prediction_engine/symbols.js and upserts them into
 * PostgreSQL table `public.daily_market_depth_200`.
 *
 * Scheduled via cron at 4:30 PM IST (Mon-Fri) or runnable on-demand via CLI.
 *
 * Usage:
 *   node scripts/daily_depth_200_ingestor.js                         # Run immediately for all 206 stocks
 *   node scripts/daily_depth_200_ingestor.js --cron                    # Run 4:30 PM IST daily scheduler
 *   node scripts/daily_depth_200_ingestor.js --symbols=ABB,RELIANCE    # Run for specific symbols
 *   node scripts/daily_depth_200_ingestor.js --date=2026-12-02         # Override trade_date (YYYY-MM-DD)
 *   node scripts/daily_depth_200_ingestor.js --skip-holiday-check      # Bypass NSE trading-day check
 *   node scripts/daily_depth_200_ingestor.js --concurrency=1           # Concurrent WS workers (1..3, default 1)
 */

'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const cron = require('node-cron');
const { sequelize } = require('../models');
const symbolsMap = require('../services/prediction_engine/symbols');
const { isNseTradingDate, getIstPartsFromMs } = require('../services/marketCalendar');

const WS_ENDPOINT_200 = process.env.DHAN_200_DEPTH_URL || 'wss://full-depth-api.dhan.co/twohundreddepth';
const LOCK_FILE_PATH = path.join(__dirname, '../.daily_depth_200_ingestor.lock');

const DEFAULT_CONCURRENCY = 1; // Dhan allows max 5 concurrent 200-depth WS connections per clientId
const MAX_CONCURRENCY = 3;
const DEFAULT_PACING_MS = 80;
const DEFAULT_STOCK_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RETRIES = 2;
const BATCH_FLUSH_SIZE = 25;

let isCronScheduled = false;
let isJobRunning = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getTodayIST() {
  return getIstPartsFromMs(Date.now()).dateStr;
}

/**
 * ---------------------------------------------------------------------------
 * 1. Database Table Initialization & Bulk Upsert
 * ---------------------------------------------------------------------------
 */
async function ensureDailyMarketDepth200Table() {
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS public.daily_market_depth_200 (
      id BIGSERIAL PRIMARY KEY,
      trade_date DATE NOT NULL,
      symbol VARCHAR(50) NOT NULL,
      security_id VARCHAR(50) NOT NULL,
      exchange_segment VARCHAR(20) NOT NULL DEFAULT 'NSE_EQ',
      total_buy_tiers INTEGER NOT NULL DEFAULT 0,
      total_sell_tiers INTEGER NOT NULL DEFAULT 0,
      best_bid NUMERIC(12, 2),
      best_ask NUMERIC(12, 2),
      spread NUMERIC(12, 2),
      total_buy_qty BIGINT NOT NULL DEFAULT 0,
      total_sell_qty BIGINT NOT NULL DEFAULT 0,
      total_buy_orders BIGINT NOT NULL DEFAULT 0,
      total_sell_orders BIGINT NOT NULL DEFAULT 0,
      bids JSONB NOT NULL DEFAULT '[]'::jsonb,
      asks JSONB NOT NULL DEFAULT '[]'::jsonb,
      captured_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT uq_daily_depth_200_date_security UNIQUE (trade_date, security_id)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_depth_200_symbol_date
      ON public.daily_market_depth_200 (symbol, trade_date DESC);
    CREATE INDEX IF NOT EXISTS idx_daily_depth_200_trade_date
      ON public.daily_market_depth_200 (trade_date DESC);
  `);
}

async function bulkUpsertDepthRows(rows, chunkSize = BATCH_FLUSH_SIZE) {
  if (!rows || rows.length === 0) return 0;

  let affected = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const placeholders = [];
    const replacements = {};

    chunk.forEach((row, idx) => {
      const k = `${i}_${idx}`;
      placeholders.push(
        `(:trade_date_${k}, :symbol_${k}, :security_id_${k}, :exchange_segment_${k}, ` +
        `:total_buy_tiers_${k}, :total_sell_tiers_${k}, :best_bid_${k}, :best_ask_${k}, :spread_${k}, ` +
        `:total_buy_qty_${k}, :total_sell_qty_${k}, :total_buy_orders_${k}, :total_sell_orders_${k}, ` +
        `CAST(:bids_${k} AS jsonb), CAST(:asks_${k} AS jsonb), :captured_at_${k}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      );

      replacements[`trade_date_${k}`] = row.trade_date;
      replacements[`symbol_${k}`] = row.symbol;
      replacements[`security_id_${k}`] = row.security_id;
      replacements[`exchange_segment_${k}`] = row.exchange_segment;
      replacements[`total_buy_tiers_${k}`] = row.total_buy_tiers;
      replacements[`total_sell_tiers_${k}`] = row.total_sell_tiers;
      replacements[`best_bid_${k}`] = row.best_bid;
      replacements[`best_ask_${k}`] = row.best_ask;
      replacements[`spread_${k}`] = row.spread;
      replacements[`total_buy_qty_${k}`] = row.total_buy_qty;
      replacements[`total_sell_qty_${k}`] = row.total_sell_qty;
      replacements[`total_buy_orders_${k}`] = row.total_buy_orders;
      replacements[`total_sell_orders_${k}`] = row.total_sell_orders;
      replacements[`bids_${k}`] = JSON.stringify(row.bids);
      replacements[`asks_${k}`] = JSON.stringify(row.asks);
      replacements[`captured_at_${k}`] = row.captured_at;
    });

    await sequelize.query(
      `
      INSERT INTO public.daily_market_depth_200 (
        trade_date, symbol, security_id, exchange_segment,
        total_buy_tiers, total_sell_tiers, best_bid, best_ask, spread,
        total_buy_qty, total_sell_qty, total_buy_orders, total_sell_orders,
        bids, asks, captured_at, created_at, updated_at
      )
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (trade_date, security_id) DO UPDATE SET
        symbol = EXCLUDED.symbol,
        exchange_segment = EXCLUDED.exchange_segment,
        total_buy_tiers = EXCLUDED.total_buy_tiers,
        total_sell_tiers = EXCLUDED.total_sell_tiers,
        best_bid = EXCLUDED.best_bid,
        best_ask = EXCLUDED.best_ask,
        spread = EXCLUDED.spread,
        total_buy_qty = EXCLUDED.total_buy_qty,
        total_sell_qty = EXCLUDED.total_sell_qty,
        total_buy_orders = EXCLUDED.total_buy_orders,
        total_sell_orders = EXCLUDED.total_sell_orders,
        bids = EXCLUDED.bids,
        asks = EXCLUDED.asks,
        captured_at = EXCLUDED.captured_at,
        updated_at = CURRENT_TIMESTAMP;
      `,
      { replacements }
    );

    affected += chunk.length;
  }

  return affected;
}

/**
 * ---------------------------------------------------------------------------
 * 2. Singleton Process Lock Guard
 * ---------------------------------------------------------------------------
 */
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
      } catch (_) {
        isAlive = false;
      }

      if (isAlive) {
        console.warn(`[Depth200 Lock] Ingestor already running (PID: ${pid}, Started: ${lockData.startedAt}). Skipping.`);
        return false;
      }
      console.warn(`[Depth200 Lock] Cleaning up stale lockfile from PID ${pid}.`);
    } catch (_) {
      // Malformed lockfile; overwrite
    }
  }

  fs.writeFileSync(
    LOCK_FILE_PATH,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    'utf8'
  );

  return true;
}

function releaseProcessLock() {
  try {
    if (!fs.existsSync(LOCK_FILE_PATH)) return;
    const raw = fs.readFileSync(LOCK_FILE_PATH, 'utf8');
    const lockData = JSON.parse(raw);
    if (lockData.pid === process.pid) {
      fs.unlinkSync(LOCK_FILE_PATH);
    }
  } catch (_) {}
}

/**
 * ---------------------------------------------------------------------------
 * 3. Binary 200-Depth Buffer Parser (mirrors scratch/test_dhan_200_depth.js)
 * ---------------------------------------------------------------------------
 */
function parse200DepthBuffer(buffer) {
  const packets = [];
  let cursor = 0;
  const headerSize = 12;
  const depthLevelSize = 16;

  while (cursor + headerSize <= buffer.length) {
    const packetLength = buffer.readInt16LE(cursor);
    if (packetLength <= 0 || cursor + packetLength > buffer.length) break;

    const feedCode = buffer.readUInt8(cursor + 2); // 41 = Buy (Bid), 51 = Sell (Ask)
    const exchangeSegment = buffer.readUInt8(cursor + 3);
    const securityId = String(buffer.readInt32LE(cursor + 4));
    const noOfRows = buffer.readUInt32LE(cursor + 8);

    const levels = [];
    const maxTiers = Math.min(noOfRows || 200, 200);

    for (let i = 0; i < maxTiers; i++) {
      const offset = cursor + headerSize + i * depthLevelSize;
      if (offset + depthLevelSize > cursor + packetLength) break;

      const price = buffer.readDoubleLE(offset);
      const quantity = buffer.readUInt32LE(offset + 8);
      const orders = buffer.readUInt32LE(offset + 12);

      if (price > 0 || quantity > 0) {
        levels.push({
          level: i + 1,
          price: Number(price.toFixed(2)),
          quantity,
          orders,
        });
      }
    }

    packets.push({
      feedCode,
      exchangeSegment,
      securityId,
      noOfRows,
      levels,
    });

    cursor += packetLength;
  }

  return packets;
}

function summarizeSide(levels) {
  let totalQty = 0;
  let totalOrders = 0;
  for (const lvl of levels) {
    totalQty += Number(lvl.quantity || 0);
    totalOrders += Number(lvl.orders || 0);
  }
  return { totalQty, totalOrders };
}

function buildSnapshotRow(stock, tradeDate, bidLevels, askLevels) {
  const bids = Array.isArray(bidLevels) ? bidLevels : [];
  const asks = Array.isArray(askLevels) ? askLevels : [];
  const bestBid = bids.length > 0 ? bids[0].price : null;
  const bestAsk = asks.length > 0 ? asks[0].price : null;
  const spread = bestBid !== null && bestAsk !== null
    ? Number((bestAsk - bestBid).toFixed(2))
    : null;

  const buyStats = summarizeSide(bids);
  const sellStats = summarizeSide(asks);

  return {
    trade_date: tradeDate,
    symbol: stock.symbol,
    security_id: stock.securityId,
    exchange_segment: stock.exchangeSegment,
    total_buy_tiers: bids.length,
    total_sell_tiers: asks.length,
    best_bid: bestBid,
    best_ask: bestAsk,
    spread,
    total_buy_qty: buyStats.totalQty,
    total_sell_qty: sellStats.totalQty,
    total_buy_orders: buyStats.totalOrders,
    total_sell_orders: sellStats.totalOrders,
    bids,
    asks,
    captured_at: new Date(),
  };
}

/**
 * ---------------------------------------------------------------------------
 * 4. Resilient Dhan 200-Depth WebSocket Session Client
 * ---------------------------------------------------------------------------
 */
class Dhan200DepthClient {
  constructor(clientId, accessToken) {
    this.clientId = clientId;
    this.accessToken = accessToken;
    this.ws = null;
    this.pendingRequest = null;
  }

  async ensureConnected(connectTimeoutMs = 10000) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    await this.close();

    const wsUrl =
      `${WS_ENDPOINT_200}?token=${encodeURIComponent(this.accessToken)}` +
      `&clientId=${encodeURIComponent(this.clientId)}&authType=2`;

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.terminate(); } catch (_) {}
        reject(new Error('Dhan 200-depth WebSocket handshake timed out'));
      }, connectTimeoutMs);

      ws.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });

      ws.once('error', (err) => {
        if (settled) {
          this.failPending(err);
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      ws.on('message', (data, isBinary) => this.handleMessage(data, isBinary));

      ws.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Dhan 200-depth WebSocket closed during connect (code=${code})`));
          return;
        }
        if (this.ws === ws) {
          this.ws = null;
        }
        this.failPending(new Error(`WebSocket closed unexpectedly (code=${code})`));
      });
    });
  }

  handleMessage(data, isBinary) {
    if (!this.pendingRequest) return;

    if (!isBinary) {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      if (text.toLowerCase().includes('error') || text.toLowerCase().includes('limit')) {
        this.failPending(new Error(`Upstream text frame: ${text}`));
      }
      return;
    }

    const req = this.pendingRequest;
    const buf = Buffer.from(data);
    const packets = parse200DepthBuffer(buf);

    for (const pkt of packets) {
      if (pkt.securityId !== req.securityId) continue;
      if (pkt.feedCode === 41 && !req.bidReceived) {
        req.bidReceived = true;
        req.bids = pkt.levels;
      } else if (pkt.feedCode === 51 && !req.askReceived) {
        req.askReceived = true;
        req.asks = pkt.levels;
      }
    }

    if (req.bidReceived && req.askReceived) {
      this.completePending({
        bids: req.bids,
        asks: req.asks,
        partial: false,
      });
    }
  }

  completePending(result) {
    const req = this.pendingRequest;
    if (!req) return;
    this.pendingRequest = null;
    clearTimeout(req.timer);
    req.resolve(result);
  }

  failPending(err) {
    const req = this.pendingRequest;
    if (!req) return;
    this.pendingRequest = null;
    clearTimeout(req.timer);
    req.reject(err);
  }

  async fetchSnapshot(stock, timeoutMs = DEFAULT_STOCK_TIMEOUT_MS) {
    await this.ensureConnected();

    return new Promise((resolve, reject) => {
      const req = {
        securityId: String(stock.securityId),
        bidReceived: false,
        askReceived: false,
        bids: [],
        asks: [],
        resolve,
        reject,
        timer: null,
      };

      req.timer = setTimeout(() => {
        if (this.pendingRequest !== req) return;
        // If one side arrived (e.g., upper/lower circuit or empty side), persist what arrived
        if (req.bidReceived || req.askReceived) {
          this.completePending({
            bids: req.bids,
            asks: req.asks,
            partial: true,
          });
          return;
        }
        this.failPending(new Error(`Snapshot timeout (${timeoutMs}ms) for ${stock.symbol} (${stock.securityId})`));
      }, timeoutMs);

      this.pendingRequest = req;

      const payload = {
        RequestCode: 23,
        ExchangeSegment: stock.exchangeSegment,
        SecurityId: String(stock.securityId),
      };

      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.failPending(err);
      }
    });
  }

  async close() {
    this.failPending(new Error('WebSocket client closed'));
    if (this.ws) {
      const wsToClose = this.ws;
      this.ws = null;
      try {
        wsToClose.removeAllListeners();
        if (wsToClose.readyState === WebSocket.OPEN || wsToClose.readyState === WebSocket.CONNECTING) {
          wsToClose.close();
        }
      } catch (_) {}
    }
  }
}

/**
 * ---------------------------------------------------------------------------
 * 5. Main Ingestion Orchestrator (All 206 Stocks)
 * ---------------------------------------------------------------------------
 */
function buildTargetStockList(filterSymbols = null) {
  const allEntries = Object.entries(symbolsMap).map(([symbol, securityId]) => ({
    symbol: String(symbol).trim().toUpperCase(),
    securityId: String(securityId).trim(),
    exchangeSegment: 'NSE_EQ',
  }));

  if (!Array.isArray(filterSymbols) || filterSymbols.length === 0) {
    return allEntries;
  }

  const wanted = new Set(filterSymbols.map((s) => s.trim().toUpperCase()).filter(Boolean));
  return allEntries.filter((entry) => wanted.has(entry.symbol));
}

async function runDailyDepth200Ingestion(options = {}) {
  if (isJobRunning) {
    console.warn('[Depth200] Ingestion job already in flight. Skipping overlapping trigger.');
    return { skipped: true, reason: 'already_running' };
  }

  isJobRunning = true;
  const startedAt = Date.now();

  try {
    // Reload .env in case DHAN_ACCESS_TOKEN was refreshed before cron execution
    require('dotenv').config({ override: true });

    const clientId = process.env.DHAN_CLIENT_ID;
    const accessToken = process.env.DHAN_ACCESS_TOKEN;

    if (!clientId || !accessToken) {
      throw new Error('Missing DHAN_CLIENT_ID or DHAN_ACCESS_TOKEN in environment.');
    }

    const tradeDate = options.date || getTodayIST();
    const skipHolidayCheck = Boolean(options.skipHolidayCheck);

    if (!skipHolidayCheck && !isNseTradingDate(tradeDate)) {
      console.log(`[Depth200] ${tradeDate} is an NSE holiday/weekend. Skipping 200-depth ingestion.`);
      return { skipped: true, reason: 'market_closed', tradeDate };
    }

    const stocks = buildTargetStockList(options.symbols);
    if (stocks.length === 0) {
      throw new Error('No matching stocks resolved from services/prediction_engine/symbols.js.');
    }

    const concurrency = Math.max(1, Math.min(Number(options.concurrency) || DEFAULT_CONCURRENCY, MAX_CONCURRENCY));
    const timeoutMs = Number(options.timeoutMs) || DEFAULT_STOCK_TIMEOUT_MS;
    const pacingMs = Number(options.pacingMs) >= 0 ? Number(options.pacingMs) : DEFAULT_PACING_MS;
    const maxRetries = Number(options.maxRetries) >= 0 ? Number(options.maxRetries) : DEFAULT_MAX_RETRIES;

    await ensureDailyMarketDepth200Table();

    console.log('\n================================================================================');
    console.log('[Depth200] Starting Post-Market 200-Level Order Book Snapshot Ingestion');
    console.log(`- Trade Date  : ${tradeDate}`);
    console.log(`- Stocks      : ${stocks.length}`);
    console.log(`- Concurrency : ${concurrency} WS worker(s)`);
    console.log(`- Target DB   : public.daily_market_depth_200`);
    console.log('================================================================================');

    let nextIndex = 0;
    let savedCount = 0;
    let partialCount = 0;
    const failedStocks = [];
    const pendingDbRows = [];
    let flushChain = Promise.resolve();

    function enqueueFlush(force = false) {
      if (pendingDbRows.length === 0) return flushChain;
      if (!force && pendingDbRows.length < BATCH_FLUSH_SIZE) return flushChain;

      const batch = pendingDbRows.splice(0, pendingDbRows.length);
      flushChain = flushChain.then(async () => {
        const upserted = await bulkUpsertDepthRows(batch);
        savedCount += upserted;
      });
      return flushChain;
    }

    async function worker(workerId) {
      const client = new Dhan200DepthClient(clientId, accessToken);

      try {
        while (true) {
          const idx = nextIndex++;
          if (idx >= stocks.length) break;

          const stock = stocks[idx];
          let captured = null;
          let lastError = null;

          for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
              captured = await client.fetchSnapshot(stock, timeoutMs);
              break;
            } catch (err) {
              lastError = err;
              await client.close();
              if (attempt < maxRetries) {
                const backoffMs = 500 * Math.pow(2, attempt);
                await sleep(backoffMs);
              }
            }
          }

          if (captured) {
            if (captured.partial) {
              partialCount++;
              console.warn(
                `[Depth200 W${workerId}] Partial snapshot for ${stock.symbol} (${stock.securityId}) ` +
                `- bids=${captured.bids.length}, asks=${captured.asks.length}`
              );
            }

            pendingDbRows.push(buildSnapshotRow(stock, tradeDate, captured.bids, captured.asks));
            await enqueueFlush(false);
          } else {
            failedStocks.push({
              symbol: stock.symbol,
              securityId: stock.securityId,
              error: lastError?.message || 'Unknown failure',
            });
            console.error(
              `[Depth200 W${workerId}] Failed ${stock.symbol} (${stock.securityId}): ${lastError?.message}`
            );
          }

          if ((idx + 1) % 25 === 0 || idx + 1 === stocks.length) {
            console.log(`[Depth200] Progress: ${idx + 1}/${stocks.length} processed (buffered/saved=${savedCount + pendingDbRows.length}, failed=${failedStocks.length})`);
          }

          if (pacingMs > 0) {
            await sleep(pacingMs);
          }
        }
      } finally {
        await client.close();
      }
    }

    await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i + 1)));
    await enqueueFlush(true);

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log('\n================================================================================');
    console.log('[Depth200] Snapshot Ingestion Complete');
    console.log(`- Trade Date       : ${tradeDate}`);
    console.log(`- Total Target     : ${stocks.length}`);
    console.log(`- Saved / Upserted : ${savedCount}`);
    console.log(`- Partial Sides    : ${partialCount}`);
    console.log(`- Failed           : ${failedStocks.length}`);
    console.log(`- Elapsed Time     : ${elapsedSec}s`);
    console.log('================================================================================\n');

    return {
      success: failedStocks.length === 0,
      tradeDate,
      total: stocks.length,
      savedCount,
      partialCount,
      failedCount: failedStocks.length,
      failedStocks,
      elapsedSec: Number(elapsedSec),
    };
  } finally {
    isJobRunning = false;
  }
}

/**
 * ---------------------------------------------------------------------------
 * 6. Cron Scheduler (4:30 PM IST, Monday - Friday)
 * ---------------------------------------------------------------------------
 */
function startDailyDepth200Scheduler() {
  if (isCronScheduled) {
    return null;
  }

  isCronScheduled = true;
  console.log('[Depth200 Scheduler] Arming 4:30 PM IST (Mon-Fri) 200-level market depth snapshot job...');

  const task = cron.schedule(
    '30 16 * * 1-5',
    async () => {
      console.log('\n[Depth200 Scheduler] 4:30 PM IST Trigger: Capturing closing 200-level depth snapshots...');
      if (!acquireProcessLock()) return;
      try {
        await runDailyDepth200Ingestion();
      } catch (err) {
        console.error('[Depth200 Scheduler] 4:30 PM job failed:', err);
      } finally {
        releaseProcessLock();
      }
    },
    {
      scheduled: true,
      timezone: 'Asia/Kolkata',
    }
  );

  console.log('[Depth200 Scheduler] Armed: 4:30 PM IST (30 16 * * 1-5, Asia/Kolkata).');
  return task;
}

/**
 * ---------------------------------------------------------------------------
 * 7. CLI Entrypoint
 * ---------------------------------------------------------------------------
 */
if (require.main === module) {
  const args = process.argv.slice(2);
  const isCronMode = args.includes('--cron');
  const skipHolidayCheck = args.includes('--skip-holiday-check');

  const dateArg = args.find((a) => a.startsWith('--date='));
  const targetDate = dateArg ? dateArg.split('=')[1].trim() : getTodayIST();

  const symArg = args.find((a) => a.startsWith('--symbols='));
  const customSymbols = symArg
    ? symArg.split('=')[1].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : null;

  const concArg = args.find((a) => a.startsWith('--concurrency='));
  const concurrency = concArg ? parseInt(concArg.split('=')[1], 10) : DEFAULT_CONCURRENCY;

  const timeoutArg = args.find((a) => a.startsWith('--timeout='));
  const timeoutMs = timeoutArg ? parseInt(timeoutArg.split('=')[1], 10) : DEFAULT_STOCK_TIMEOUT_MS;

  const pacingArg = args.find((a) => a.startsWith('--pacing='));
  const pacingMs = pacingArg ? parseInt(pacingArg.split('=')[1], 10) : DEFAULT_PACING_MS;

  process.on('SIGINT', () => {
    releaseProcessLock();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    releaseProcessLock();
    process.exit(0);
  });

  if (isCronMode) {
    startDailyDepth200Scheduler();
  } else {
    if (!acquireProcessLock()) {
      process.exit(1);
    }

    runDailyDepth200Ingestion({
      date: targetDate,
      symbols: customSymbols,
      concurrency,
      timeoutMs,
      pacingMs,
      skipHolidayCheck,
    })
      .then((res) => {
        releaseProcessLock();
        process.exit(res && res.failedCount > 0 ? 1 : 0);
      })
      .catch((err) => {
        console.error('[Depth200 Fatal Error]', err);
        releaseProcessLock();
        process.exit(1);
      });
  }
}

module.exports = {
  ensureDailyMarketDepth200Table,
  bulkUpsertDepthRows,
  parse200DepthBuffer,
  buildTargetStockList,
  runDailyDepth200Ingestion,
  startDailyDepth200Scheduler,
};
