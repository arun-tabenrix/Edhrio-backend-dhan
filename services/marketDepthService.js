'use strict';

const WebSocket = require('ws');
const { MarketDepthSnapshot } = require('../models');
const store = require('./marketStore');
const EVENTS = require('../constants/socketEvents');

/**
 * Configuration & Tuning Parameters
 */
const DHAN_CLIENT_ID = process.env.DHAN_CLIENT_ID;
const DHAN_ACCESS_TOKEN = process.env.DHAN_ACCESS_TOKEN;
const WS_ENDPOINT_200 = process.env.DHAN_200_DEPTH_URL || 'wss://full-depth-api.dhan.co/twohundreddepth';

// DB Ingestion Tuning
const BATCH_FLUSH_INTERVAL_MS = Number(process.env.DEPTH_DB_FLUSH_INTERVAL_MS || 1000);
const SYMBOL_DB_THROTTLE_MS = Number(process.env.DEPTH_DB_THROTTLE_MS || 1000); // 1 snapshot/sec/symbol in DB
const IDLE_TEARDOWN_GRACE_MS = Number(process.env.DEPTH_IDLE_TEARDOWN_GRACE_MS || 30000); // 30s grace before closing Dhan socket

// In-Memory Hot State
const latestDepthCache = new Map();       // securityId -> Full Order Book Snapshot
const lastDbPersistTime = new Map();      // securityId -> timestamp ms of last DB write
const activeUpstreamSockets = new Map();   // securityId -> { ws, isAlive, symbol, exchangeSegment }
const subscribersBySecurity = new Map();   // securityId -> Set<socketId>
const securityBySocket = new Map();        // socketId -> Set<securityId>
const idleTeardownTimers = new Map();      // securityId -> NodeJS.Timeout

// Write Queue for Micro-Batching
let writeQueue = [];
let flushTimer = null;
let isFlushing = false;

/**
 * -------------------------------------------------------------
 * 1. HIGH-SPEED BINARY PACKET PARSER
 * -------------------------------------------------------------
 */
function parse200DepthBuffer(buffer) {
  const packets = [];
  let cursor = 0;

  while (cursor + 12 <= buffer.length) {
    const packetLength = buffer.readInt16LE(cursor);
    if (packetLength <= 0 || cursor + packetLength > buffer.length) break;

    const feedCode = buffer.readUInt8(cursor + 2); // 41 = Buy (Bid), 51 = Sell (Ask)
    const exchangeSegment = buffer.readUInt8(cursor + 3);
    const securityId = buffer.readInt32LE(cursor + 4);
    const noOfRows = buffer.readUInt32LE(cursor + 8);

    const levels = [];
    const depthLevelSize = 16;
    const headerSize = 12;
    const maxTiers = Math.min(noOfRows || 200, 200);

    for (let i = 0; i < maxTiers; i++) {
      const offset = cursor + headerSize + (i * depthLevelSize);
      if (offset + depthLevelSize > cursor + packetLength) break;

      const price = buffer.readDoubleLE(offset);
      const quantity = buffer.readUInt32LE(offset + 8);
      const orders = buffer.readUInt32LE(offset + 12);

      if (price > 0 || quantity > 0) {
        levels.push({
          level: i + 1,
          price: Number(price.toFixed(2)),
          quantity,
          orders
        });
      }
    }

    packets.push({
      feedCode,
      exchangeSegment,
      securityId: String(securityId),
      levels
    });

    cursor += packetLength;
  }

  return packets;
}

/**
 * -------------------------------------------------------------
 * 2. UNIFIED ORDER BOOK & FRONTEND BROADCAST
 * -------------------------------------------------------------
 */
function updateOrderBook(parsedPacket, metadata = {}) {
  const securityId = String(parsedPacket.securityId);
  let book = latestDepthCache.get(securityId);

  if (!book) {
    book = {
      securityId,
      symbol: metadata.symbol || store.tokenToName?.[securityId] || securityId,
      exchangeSegment: metadata.exchangeSegment || 'NSE_EQ',
      timestamp: Date.now(),
      bestBid: null,
      bestAsk: null,
      spread: null,
      totalBuyQty: 0,
      totalSellQty: 0,
      bids: [],
      asks: []
    };
    latestDepthCache.set(securityId, book);
  }

  book.timestamp = Date.now();

  if (parsedPacket.feedCode === 41) {
    // Buy Side (Bids)
    book.bids = parsedPacket.levels;
    book.bestBid = parsedPacket.levels[0]?.price || null;
    book.totalBuyQty = parsedPacket.levels.reduce((sum, lvl) => sum + lvl.quantity, 0);
  } else if (parsedPacket.feedCode === 51) {
    // Sell Side (Asks)
    book.asks = parsedPacket.levels;
    book.bestAsk = parsedPacket.levels[0]?.price || null;
    book.totalSellQty = parsedPacket.levels.reduce((sum, lvl) => sum + lvl.quantity, 0);
  }

  if (book.bestBid && book.bestAsk) {
    book.spread = Number((book.bestAsk - book.bestBid).toFixed(2));
  }

  // 1. Live Real-Time Push to Frontend Socket.io Room
  if (global.socketIoInstance) {
    const roomName = `depth_200_${securityId}`;
    global.socketIoInstance.to(roomName).emit(EVENTS.DEPTH_200_UPDATE, book);
  }

  // 2. Queue for Controlled DB Persistence
  queueForDbPersistence(book);

  return book;
}

/**
 * -------------------------------------------------------------
 * 3. HIGH-EFFICIENCY DB WRITE BUFFER (MICRO-BATCHING)
 * -------------------------------------------------------------
 */
function queueForDbPersistence(book) {
  const now = Date.now();
  const lastPersist = lastDbPersistTime.get(book.securityId) || 0;

  // Throttle: max 1 snapshot per SYMBOL_DB_THROTTLE_MS per symbol
  if (now - lastPersist < SYMBOL_DB_THROTTLE_MS) {
    return;
  }

  if (book.bids.length === 0 && book.asks.length === 0) {
    return;
  }

  lastDbPersistTime.set(book.securityId, now);

  writeQueue.push({
    security_id: book.securityId,
    symbol: book.symbol,
    exchange_segment: book.exchangeSegment,
    exchange_timestamp: book.timestamp,
    snapshot_time: new Date(book.timestamp),
    best_bid: book.bestBid,
    best_ask: book.bestAsk,
    spread: book.spread,
    total_buy_qty: book.totalBuyQty,
    total_sell_qty: book.totalSellQty,
    bids: book.bids,
    asks: book.asks
  });

  if (!flushTimer) {
    flushTimer = setInterval(flushWriteQueue, BATCH_FLUSH_INTERVAL_MS);
  }
}

async function flushWriteQueue() {
  if (isFlushing || writeQueue.length === 0) return;

  isFlushing = true;
  const batch = writeQueue;
  writeQueue = [];

  try {
    await MarketDepthSnapshot.bulkCreate(batch, {
      returning: false,
      validate: false
    });
  } catch (err) {
    console.error('[MarketDepthService] DB Bulk Insert Error:', err.message);
  } finally {
    isFlushing = false;
    if (writeQueue.length === 0 && flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  }
}

/**
 * -------------------------------------------------------------
 * 4. UPSTREAM DHAN 200-DEPTH CONNECTION POOL
 * -------------------------------------------------------------
 */
function subscribe200Depth(securityId, exchangeSegment = 'NSE_EQ', symbol = null) {
  const secIdStr = String(securityId);

  // If socket already active, reuse it
  if (activeUpstreamSockets.has(secIdStr)) {
    const existing = activeUpstreamSockets.get(secIdStr);
    if (existing.ws && existing.ws.readyState === WebSocket.OPEN) {
      return existing;
    }
  }

  const token = process.env.DHAN_ACCESS_TOKEN || DHAN_ACCESS_TOKEN;
  const clientId = process.env.DHAN_CLIENT_ID || DHAN_CLIENT_ID;

  if (!token || !clientId) {
    throw new Error('Dhan credentials missing in environment.');
  }

  const wsUrl = `${WS_ENDPOINT_200}?token=${encodeURIComponent(token)}&clientId=${encodeURIComponent(clientId)}&authType=2`;
  const ws = new WebSocket(wsUrl);

  const socketMeta = {
    ws,
    securityId: secIdStr,
    exchangeSegment,
    symbol: symbol || store.tokenToName?.[secIdStr] || secIdStr
  };

  activeUpstreamSockets.set(secIdStr, socketMeta);

  ws.on('open', () => {
    console.log(`[MarketDepthService] Upstream Dhan 200-depth OPEN for ${socketMeta.symbol} (${secIdStr})`);

    // FLAT JSON subscription format required for 200-depth
    const payload = {
      RequestCode: 23,
      ExchangeSegment: exchangeSegment,
      SecurityId: secIdStr
    };
    ws.send(JSON.stringify(payload));
  });

  ws.on('message', (data, isBinary) => {
    if (!isBinary) return;
    const buffer = Buffer.from(data);
    const parsedPackets = parse200DepthBuffer(buffer);

    for (const pkt of parsedPackets) {
      updateOrderBook(pkt, socketMeta);
    }
  });

  ws.on('error', (err) => {
    console.error(`[MarketDepthService] Upstream WS Error (${secIdStr}):`, err.message);
  });

  ws.on('close', (code) => {
    console.log(`[MarketDepthService] Upstream WS Closed (${secIdStr}, Code: ${code})`);
    activeUpstreamSockets.delete(secIdStr);
  });

  return socketMeta;
}

function unsubscribe200Depth(securityId) {
  const secIdStr = String(securityId);
  const existing = activeUpstreamSockets.get(secIdStr);

  if (existing && existing.ws) {
    try {
      console.log(`[MarketDepthService] Closing upstream socket for ${secIdStr} (0 active viewers)`);
      existing.ws.close();
    } catch (_) {}
    activeUpstreamSockets.delete(secIdStr);
  }
}

/**
 * -------------------------------------------------------------
 * 5. ON-DEMAND FRONTEND SUBSCRIBER LIFECYCLE MANAGEMENT
 * -------------------------------------------------------------
 */
function addDepthSubscriber(securityId, socketId, exchangeSegment = 'NSE_EQ', symbol = null) {
  const secIdStr = String(securityId);

  // 1. Cancel any pending idle teardown timer
  if (idleTeardownTimers.has(secIdStr)) {
    clearTimeout(idleTeardownTimers.get(secIdStr));
    idleTeardownTimers.delete(secIdStr);
  }

  // 2. Register socket mapping
  if (!subscribersBySecurity.has(secIdStr)) {
    subscribersBySecurity.set(secIdStr, new Set());
  }
  subscribersBySecurity.get(secIdStr).add(socketId);

  if (!securityBySocket.has(socketId)) {
    securityBySocket.set(socketId, new Set());
  }
  securityBySocket.get(socketId).add(secIdStr);

  // 3. Connect to Dhan upstream if this is the first viewer
  subscribe200Depth(secIdStr, exchangeSegment, symbol);
}

function removeDepthSubscriber(securityId, socketId) {
  const secIdStr = String(securityId);

  if (subscribersBySecurity.has(secIdStr)) {
    const subs = subscribersBySecurity.get(secIdStr);
    subs.delete(socketId);

    // If 0 active viewers remain, schedule graceful teardown
    if (subs.size === 0) {
      subscribersBySecurity.delete(secIdStr);
      scheduleTeardown(secIdStr);
    }
  }

  if (securityBySocket.has(socketId)) {
    securityBySocket.get(socketId).delete(secIdStr);
  }
}

function scheduleTeardown(securityId) {
  const secIdStr = String(securityId);
  if (idleTeardownTimers.has(secIdStr)) return;

  const timer = setTimeout(() => {
    idleTeardownTimers.delete(secIdStr);
    const currentSubs = subscribersBySecurity.get(secIdStr);
    if (!currentSubs || currentSubs.size === 0) {
      unsubscribe200Depth(secIdStr);
    }
  }, IDLE_TEARDOWN_GRACE_MS);

  idleTeardownTimers.set(secIdStr, timer);
}

function handleClientDisconnect(socketId) {
  const securities = securityBySocket.get(socketId);
  if (!securities) return;

  for (const secId of securities) {
    removeDepthSubscriber(secId, socketId);
  }
  securityBySocket.delete(socketId);
}

/**
 * -------------------------------------------------------------
 * 6. HIGH-SPEED RETRIEVAL API
 * -------------------------------------------------------------
 */
async function getLatestDepth(securityId) {
  const secIdStr = String(securityId);

  // L1 RAM Lookup (0ms)
  if (latestDepthCache.has(secIdStr)) {
    return latestDepthCache.get(secIdStr);
  }

  // L2 Database Fallback (Indexed lookup)
  const dbRecord = await MarketDepthSnapshot.findOne({
    where: { security_id: secIdStr },
    order: [['snapshot_time', 'DESC']],
    raw: true
  });

  if (dbRecord) {
    const snapshot = {
      securityId: dbRecord.security_id,
      symbol: dbRecord.symbol,
      exchangeSegment: dbRecord.exchange_segment,
      timestamp: new Date(dbRecord.snapshot_time).getTime(),
      bestBid: dbRecord.best_bid,
      bestAsk: dbRecord.best_ask,
      spread: dbRecord.spread,
      totalBuyQty: dbRecord.total_buy_qty,
      totalSellQty: dbRecord.total_sell_qty,
      bids: dbRecord.bids,
      asks: dbRecord.asks
    };
    latestDepthCache.set(secIdStr, snapshot);
    return snapshot;
  }

  return null;
}

async function getHistoricalDepth(securityId, options = {}) {
  const { limit = 50, startTime, endTime } = options;
  const where = { security_id: String(securityId) };

  if (startTime || endTime) {
    const { Op } = require('sequelize');
    where.snapshot_time = {};
    if (startTime) where.snapshot_time[Op.gte] = new Date(startTime);
    if (endTime) where.snapshot_time[Op.lte] = new Date(endTime);
  }

  return await MarketDepthSnapshot.findAll({
    where,
    order: [['snapshot_time', 'DESC']],
    limit: Math.min(Number(limit) || 50, 500),
    raw: true
  });
}

module.exports = {
  subscribe200Depth,
  unsubscribe200Depth,
  addDepthSubscriber,
  removeDepthSubscriber,
  handleClientDisconnect,
  getLatestDepth,
  getHistoricalDepth,
  updateOrderBook,
  flushWriteQueue
};
