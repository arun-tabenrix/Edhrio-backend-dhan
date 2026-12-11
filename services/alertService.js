'use strict';

const crypto = require('crypto');
const store = require('./marketStore');
const indicatorTree = require('./indicatorTree');
const indicatorRegistry = require('./indicatorTree/registry');
const EVENTS = require('../constants/socketEvents');
const { INDICES } = require('../constants/stockSymbols');
const { isExchangeOpenNow } = require('./marketCalendar');
const {
  getCandleTimeMs,
  getIndicatorIntervalMs,
  mergeCurrentTickIntoIndicatorCandles,
  parseExchangeTimeToMs,
} = require('./liveCandleUtils');
const {
  CHANNEL_ALERT_OPERATORS,
  MAX_ALERT_HISTORY,
  MAX_ALERT_INDICATORS,
  MAX_STOCK_ALERTS,
  MAX_STOCK_ALERT_INDICATORS,
  MOVING_ALERT_OPERATORS,
  extractWatchlistSymbols,
  normalizeAlertInterval,
  normalizeAlertOperator,
  normalizeTriggerMode,
  normalizeWatchlistSymbol,
} = require('../utils/userConfigSchema');

const ENABLE_ALERT_DEBUG_LOGS = process.env.ENABLE_ALERT_DEBUG_LOGS === 'true';
const ALERT_EVAL_THROTTLE_MS = Number(process.env.ALERT_EVAL_THROTTLE_MS || 1000);
const ALERT_FALLBACK_SCAN_MS = Number(process.env.ALERT_FALLBACK_SCAN_MS || 10000);
const CANDLE_CACHE_MAX_ENTRIES = 200;

const TOP_STOCKS_TOKEN_MAP = {
  TCS: '11536',
  RELIANCE: '2885',
  HDFCBANK: '1333',
  ICICIBANK: '4963',
  INFY: '1594',
  SBIN: '3045',
  BHARTIARTL: '10604',
  HINDUNILVR: '1330',
  ITC: '1660',
  AXISBANK: '5900',
  KOTAKBANK: '1922',
  LT: '11483',
  BAJFINANCE: '317',
  MARUTI: '10999',
  SUNPHARMA: '3351',
  TITAN: '3506',
  ADANIENT: '25',
  ADANIPORTS: '15083',
  TATAMOTORS: '3456',
  TATASTEEL: '3499',
  GOLD: '234454',
  SILVER: '234455',
};

function formatIstDateTime(dateObj, timePart = null) {
  const ist = new Date(dateObj.getTime() + 5.5 * 60 * 60 * 1000);
  const yyyy = ist.getUTCFullYear();
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  if (timePart) {
    return `${yyyy}-${mm}-${dd} ${timePart}`;
  }
  return `${yyyy}-${mm}-${dd}`;
}

function getWarmupDaysForAlert(interval, indicator) {
  const upperInd = String(indicator || '').toUpperCase();
  if (upperInd === 'SMA_RIBBON_DISTANCE') {
    if (interval === 'ONE_DAY') return 365;
    if (interval === 'ONE_HOUR') return 45;
    return 15;
  }
  if (interval === 'ONE_DAY') return 180;
  if (interval === 'ONE_HOUR' || interval === 'THIRTY_MINUTE') return 20;
  if (interval === 'FIFTEEN_MINUTE' || interval === 'TEN_MINUTE') return 10;
  return 5;
}

function getDhanExchangeSegmentCode(exchange) {
  switch (String(exchange || 'NSE').toUpperCase()) {
    case 'IDX_I':
      return 0;
    case 'NSE':
      return 1;
    case 'NFO':
      return 2;
    case 'BSE':
      return 4;
    case 'MCX':
      return 5;
    case 'BFO':
      return 8;
    default:
      return 1;
  }
}

class AlertService {
  constructor() {
    this.io = null;
    this.alertsByToken = new Map(); // token -> AlertEntry[]
    this.alertsBySymbol = new Map(); // SYMBOL -> AlertEntry[]
    this.alertsByUser = new Map(); // userId -> AlertEntry[]
    this.candleCache = new Map(); // cacheKey -> { bucketStartMs, candles, fetchedAt }
    this.candleInFlight = new Map(); // cacheKey -> Promise
    this.evalState = new Map(); // `${userId}:${symbol}:${indicatorConfigId}` -> { prevValue, lastBarTime, lastEvalAt, inFlight }
    this.persistChains = new Map(); // userId -> Promise
    this.fallbackTimer = null;
    this.fallbackInFlight = false;
    this.initialized = false;
  }

  init(io) {
    this.io = io;
    if (!this.fallbackTimer) {
      this.fallbackTimer = setInterval(() => {
        this.runFallbackEvaluation().catch((err) => {
          console.error('[AlertService] Fallback scan error:', err.message);
        });
      }, ALERT_FALLBACK_SCAN_MS);
      if (typeof this.fallbackTimer.unref === 'function') {
        this.fallbackTimer.unref();
      }
    }
    this.initialized = true;
    console.log('[AlertService] Initialized (watchlist-wide users_config.alerts engine ready).');
  }

  stop() {
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  getAlertStateKey(userId, alertType, stockAlertId, symbol, indicatorConfigId) {
    if (alertType === 'stock') {
      return `${userId}:stock:${stockAlertId || 'default'}:${symbol}:${indicatorConfigId}`;
    }
    return `${userId}:watchlist:${symbol}:${indicatorConfigId}`;
  }

  resolveAlertAsset(rawSymbol, exchangeHint = null) {
    const symbol = normalizeWatchlistSymbol(rawSymbol);
    const isCommodity = symbol === 'GOLD' || symbol === 'SILVER';
    const exchange = String(exchangeHint || (isCommodity ? 'MCX' : 'NSE')).trim().toUpperCase();

    const indexCfg = INDICES.find((idx) => idx.name === symbol);
    if (indexCfg) {
      return {
        symbol: indexCfg.name,
        token: String(indexCfg.dhanToken || indexCfg.token),
        exchange: 'IDX_I',
      };
    }

    const stockMatch = (store.stocks || []).find(
      (s) => normalizeWatchlistSymbol(s.name) === symbol && (!exchangeHint || s.segment === exchange)
    ) || (store.stocks || []).find((s) => normalizeWatchlistSymbol(s.name) === symbol);

    if (stockMatch) {
      return {
        symbol,
        token: String(stockMatch.token),
        exchange: String(stockMatch.segment || exchange).toUpperCase(),
      };
    }

    const masterToken =
      store.symbolToTokenMaster?.[`${symbol}:${exchange}`] ||
      store.symbolToTokenMaster?.[symbol] ||
      TOP_STOCKS_TOKEN_MAP[symbol] ||
      null;

    if (masterToken) {
      return {
        symbol,
        token: String(masterToken),
        exchange: store.tokenToExchange?.[masterToken] || exchange,
      };
    }

    const nfoMatch = (store.nfoMasterData || []).find(
      (s) => String(s.symbol || '').toUpperCase() === symbol || String(s.tradingSymbol || '').toUpperCase() === symbol
    );
    if (nfoMatch) {
      return {
        symbol,
        token: String(nfoMatch.token),
        exchange: nfoMatch.exch_seg || 'NFO',
      };
    }

    return { symbol, token: null, exchange };
  }

  async ensureDhanSubscription(token, exchange) {
    const cleanToken = String(token || '').trim();
    if (!cleanToken || !store.wsConnected || !store.wsClient) return false;
    if (!isExchangeOpenNow(exchange)) return false;
    if (store.subscribedTokens?.has(cleanToken)) return true;

    try {
      const { Quote } = require('dhanhq');
      const segCode = getDhanExchangeSegmentCode(exchange);
      await store.wsClient.subscribeSymbols(Quote, [[segCode, cleanToken]]);
      if (!store.subscribedTokens) store.subscribedTokens = new Set();
      store.subscribedTokens.add(cleanToken);
      return true;
    } catch (err) {
      console.warn(`[AlertService] Failed to subscribe token ${cleanToken} (${exchange}):`, err.message);
      return false;
    }
  }

  _rebuildLookupIndexes() {
    this.alertsByToken.clear();
    this.alertsBySymbol.clear();

    for (const entries of this.alertsByUser.values()) {
      for (const entry of entries) {
        if (entry.token) {
          const tKey = String(entry.token).trim();
          if (!this.alertsByToken.has(tKey)) this.alertsByToken.set(tKey, []);
          this.alertsByToken.get(tKey).push(entry);
        }
        const sKey = normalizeWatchlistSymbol(entry.symbol);
        if (sKey) {
          if (!this.alertsBySymbol.has(sKey)) this.alertsBySymbol.set(sKey, []);
          this.alertsBySymbol.get(sKey).push(entry);
        }
      }
    }
  }

  _resolveEffectiveExpiresAt(topExpiresAt, itemExpiresAt) {
    const candidates = [topExpiresAt, itemExpiresAt]
      .filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => Date.parse(v))
      .filter((ms) => Number.isFinite(ms));

    if (candidates.length === 0) return null;
    return new Date(Math.min(...candidates)).toISOString();
  }

  isAlertExpired(alert, nowMs = Date.now()) {
    if (!alert || !alert.expiresAt) return false;
    const expMs = Date.parse(alert.expiresAt);
    return Number.isFinite(expMs) && nowMs >= expMs;
  }

  _buildEvaluationBinding({
    uid,
    alertType,
    stockAlertId = null,
    watchlistId = null,
    watchlistName = null,
    resolved,
    indCfg,
    indicatorsConfig,
    effectiveExpiresAt,
    runtimeState,
  }) {
    const runtimeKey = alertType === 'stock'
      ? `stock:${stockAlertId}:${resolved.symbol}:${indCfg.id}`
      : `${resolved.symbol}:${indCfg.id}`;
    const rt = runtimeState[runtimeKey] || {};
    if (rt.stopped === true) return null;

    const indicatorDef = indicatorRegistry.get(indCfg.indicator);
    const upperInd = String(indCfg.indicator || '').toUpperCase();
    const canonicalIndicator = (upperInd === 'PRICE' || upperInd === 'LTP')
      ? 'PRICE'
      : (indicatorDef?.id || upperInd);

    let mergedParams = { ...(indicatorDef?.defaultParams || {}) };
    if (indCfg.indicatorId && indicatorsConfig?.indicatorConfigs?.[indCfg.indicatorId]) {
      mergedParams = { ...mergedParams, ...indicatorsConfig.indicatorConfigs[indCfg.indicatorId] };
    }
    if (indCfg.params && typeof indCfg.params === 'object') {
      mergedParams = { ...mergedParams, ...indCfg.params };
    }

    const triggerMode = normalizeTriggerMode(indCfg.triggerMode || indCfg.triggerType) || 'once_per_bar';
    const operator = normalizeAlertOperator(indCfg.operator || indCfg.condition) || indCfg.operator;
    const isChannel = CHANNEL_ALERT_OPERATORS.has(operator);
    const isMoving = MOVING_ALERT_OPERATORS.has(operator);
    const lowerValue = isChannel && indCfg.lowerValue !== undefined && indCfg.lowerValue !== null ? Number(indCfg.lowerValue) : null;
    const upperValue = isChannel && indCfg.upperValue !== undefined && indCfg.upperValue !== null ? Number(indCfg.upperValue) : null;
    const numericValue = !isChannel && indCfg.value !== undefined && indCfg.value !== null ? Number(indCfg.value) : null;
    const lookbackBars = isMoving && Number.isInteger(Number(indCfg.lookbackBars)) && Number(indCfg.lookbackBars) >= 1
      ? Number(indCfg.lookbackBars)
      : 1;

    return {
      id: indCfg.id,
      indicatorConfigId: indCfg.id,
      alertType,
      stockAlertId,
      runtimeKey,
      userId: uid,
      watchlist_id: watchlistId,
      watchlist_name: watchlistName,
      symbol: resolved.symbol,
      token: resolved.token ? String(resolved.token).trim() : null,
      exchange: resolved.exchange || 'NSE',
      interval: normalizeAlertInterval(indCfg.interval || 'FIVE_MINUTE'),
      indicatorId: indCfg.indicatorId || null,
      indicator: canonicalIndicator,
      params: mergedParams,
      outputKey: indCfg.outputKey || indicatorDef?.primaryValueKey || 'value',
      operator,
      value: numericValue,
      lowerValue,
      upperValue,
      lookbackBars,
      triggerMode,
      expiresAt: effectiveExpiresAt,
      enabled: true,
      status: 'active',
      name: indCfg.name || `${resolved.symbol} ${canonicalIndicator} ${operator} ${isChannel ? `[${lowerValue}, ${upperValue}]` : numericValue}`,
      createdAt: indCfg.createdAt || null,
      lastValue: rt.lastValue ?? null,
      lastEvaluatedAt: rt.lastEvaluatedAt ?? null,
      lastTriggeredAt: rt.lastTriggeredAt ?? null,
      lastTriggeredBarTime: rt.lastTriggeredBarTime ?? null,
      triggerCount: Number(rt.triggerCount || 0),
    };
  }

  _registerBinding(entry, activeEntries, activeStateKeys) {
    if (entry.token) {
      this.ensureDhanSubscription(entry.token, entry.exchange).catch(() => {});
    }

    activeEntries.push(entry);
    const stateKey = this.getAlertStateKey(entry.userId, entry.alertType, entry.stockAlertId, entry.symbol, entry.id);
    activeStateKeys.add(stateKey);

    if (!this.evalState.has(stateKey)) {
      this.evalState.set(stateKey, {
        prevValue: Number.isFinite(Number(entry.lastValue)) ? Number(entry.lastValue) : null,
        lastBarTime: entry.lastTriggeredBarTime || null,
        lastClosedBarTime: entry.triggerMode === 'once_per_bar_close' ? (entry.lastTriggeredBarTime || null) : null,
        lastEvalAt: 0,
        inFlight: false,
      });
    }
  }

  /**
   * Indexes both Type 1 (watchlist-wide: N stocks x <=5 indicators) and
   * Type 2 (stock-specific: 1 stock x multiple indicators) for a user.
   */
  syncUserAlerts(userId, alertsConfig = {}, watchlistConfig = {}, indicatorsConfig = null, options = {}) {
    const uid = String(userId || '').trim();
    if (!uid) return [];

    const nowMs = options.now instanceof Date
      ? options.now.getTime()
      : (Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now());

    const activeEntries = [];
    const activeStateKeys = new Set();
    const expiredIndicatorIds = new Set();
    const expiredStockAlertIds = new Set();
    const expiredStockIndicatorPairs = [];

    const runtimeState = (alertsConfig?.runtimeState && typeof alertsConfig.runtimeState === 'object')
      ? alertsConfig.runtimeState
      : {};

    // --- TYPE 1: WATCHLIST-WIDE ALERTS (N stocks x up to 5 indicators) ---
    const alertsEnabled = alertsConfig?.enabled !== false && alertsConfig?.status !== 'stopped' && alertsConfig?.status !== 'expired';
    const topExpiresAt = alertsConfig?.expiresAt ?? null;
    const isTopExpired = Boolean(topExpiresAt && Number.isFinite(Date.parse(topExpiresAt)) && nowMs >= Date.parse(topExpiresAt));

    const indicatorConfigs = Array.isArray(alertsConfig?.alerts_indicator_config)
      ? alertsConfig.alerts_indicator_config.slice(0, MAX_ALERT_INDICATORS)
      : [];
    const targetWatchlistId = alertsConfig?.watchlist_id || alertsConfig?.watclist_id || watchlistConfig?.watchlist_id || null;
    const watchlistName = alertsConfig?.watchlist_name || watchlistConfig?.watchlist_name || 'Default Watchlist';
    const watchlistSymbols = Array.from(extractWatchlistSymbols(watchlistConfig, targetWatchlistId));

    if (alertsEnabled && !isTopExpired && indicatorConfigs.length > 0 && watchlistSymbols.length > 0) {
      for (const indCfg of indicatorConfigs) {
        if (!indCfg || indCfg.enabled === false || indCfg.status === 'stopped' || indCfg.status === 'expired') continue;

        const effectiveExpiresAt = this._resolveEffectiveExpiresAt(topExpiresAt, indCfg.expiresAt ?? null);
        if (effectiveExpiresAt && nowMs >= Date.parse(effectiveExpiresAt)) {
          expiredIndicatorIds.add(indCfg.id);
          continue;
        }

        for (const symbol of watchlistSymbols) {
          const resolved = this.resolveAlertAsset(symbol);
          const entry = this._buildEvaluationBinding({
            uid,
            alertType: 'watchlist',
            watchlistId: targetWatchlistId,
            watchlistName,
            resolved,
            indCfg,
            indicatorsConfig,
            effectiveExpiresAt,
            runtimeState,
          });
          if (entry) this._registerBinding(entry, activeEntries, activeStateKeys);
        }
      }
    }

    // --- TYPE 2: STOCK-SPECIFIC ALERTS (1 stock x multiple indicators, independent of watchlist) ---
    const stockAlerts = Array.isArray(alertsConfig?.stock_alerts)
      ? alertsConfig.stock_alerts.slice(0, MAX_STOCK_ALERTS)
      : [];

    for (const stkAlert of stockAlerts) {
      if (!stkAlert || stkAlert.enabled === false || stkAlert.status === 'stopped' || stkAlert.status === 'expired') continue;

      const stkExpiresAt = stkAlert.expiresAt ?? null;
      if (stkExpiresAt && Number.isFinite(Date.parse(stkExpiresAt)) && nowMs >= Date.parse(stkExpiresAt)) {
        expiredStockAlertIds.add(stkAlert.id);
        continue;
      }

      const resolved = this.resolveAlertAsset(stkAlert.symbol, stkAlert.exchange);
      if (stkAlert.token && !resolved.token) resolved.token = String(stkAlert.token).trim();
      if (stkAlert.exchange) resolved.exchange = String(stkAlert.exchange).toUpperCase();

      const stkIndConfigs = Array.isArray(stkAlert.alerts_indicator_config)
        ? stkAlert.alerts_indicator_config.slice(0, MAX_STOCK_ALERT_INDICATORS)
        : [];

      for (const indCfg of stkIndConfigs) {
        if (!indCfg || indCfg.enabled === false || indCfg.status === 'stopped' || indCfg.status === 'expired') continue;

        const effectiveExpiresAt = this._resolveEffectiveExpiresAt(stkExpiresAt, indCfg.expiresAt ?? null);
        if (effectiveExpiresAt && nowMs >= Date.parse(effectiveExpiresAt)) {
          expiredStockIndicatorPairs.push({ stockAlertId: stkAlert.id, indicatorConfigId: indCfg.id });
          continue;
        }

        const entry = this._buildEvaluationBinding({
          uid,
          alertType: 'stock',
          stockAlertId: stkAlert.id,
          resolved,
          indCfg,
          indicatorsConfig,
          effectiveExpiresAt,
          runtimeState,
        });
        if (entry) this._registerBinding(entry, activeEntries, activeStateKeys);
      }
    }

    if (
      (alertsEnabled && isTopExpired) ||
      expiredIndicatorIds.size > 0 ||
      expiredStockAlertIds.size > 0 ||
      expiredStockIndicatorPairs.length > 0
    ) {
      this._markExpiredInDb(uid, {
        expireTopLevel: alertsEnabled && isTopExpired,
        expiredIndicatorIds: Array.from(expiredIndicatorIds),
        expiredStockAlertIds: Array.from(expiredStockAlertIds),
        expiredStockIndicatorPairs,
      });
    }

    for (const key of this.evalState.keys()) {
      if (key.startsWith(`${uid}:`) && !activeStateKeys.has(key)) {
        this.evalState.delete(key);
      }
    }

    if (activeEntries.length > 0) {
      this.alertsByUser.set(uid, activeEntries);
    } else {
      this.alertsByUser.delete(uid);
    }

    this._rebuildLookupIndexes();

    if (ENABLE_ALERT_DEBUG_LOGS) {
      console.log(
        `[AlertService] Synced user ${uid}: watchlist(${watchlistSymbols.length}x${indicatorConfigs.length}) + stockAlerts(${stockAlerts.length}) => ${activeEntries.length} active evaluation binding(s).`
      );
    }

    return activeEntries;
  }

  async reloadUser(userId) {
    const uid = String(userId || '').trim();
    if (!uid) return [];
    const { UserConfig } = require('../models');
    const row = await UserConfig.findOne({
      where: { userId: uid },
      attributes: ['userId', 'watchlist', 'alerts', 'indicators_config'],
    });
    if (!row) {
      this.alertsByUser.delete(uid);
      this._rebuildLookupIndexes();
      return [];
    }
    return this.syncUserAlerts(uid, row.alerts, row.watchlist, row.indicators_config);
  }

  async loadAllFromUserConfigs() {
    try {
      const { UserConfig } = require('../models');
      const rows = await UserConfig.findAll({
        attributes: ['userId', 'watchlist', 'alerts', 'indicators_config'],
      });

      this.alertsByUser.clear();
      this.evalState.clear();
      let totalBindings = 0;

      for (const row of rows) {
        const entries = this.syncUserAlerts(row.userId, row.alerts, row.watchlist, row.indicators_config);
        totalBindings += entries.length;
      }

      console.log(`[AlertService] Loaded ${totalBindings} active evaluation binding(s) across ${this.alertsByUser.size} user(s) from users_config.`);
      return totalBindings;
    } catch (err) {
      console.error('[AlertService] Failed loading alerts from users_config:', err.message);
      return 0;
    }
  }

  async loadAlerts() {
    return this.loadAllFromUserConfigs();
  }

  isMarketOpenForAlert(exchange = 'NSE', now = new Date()) {
    const normExchange = String(exchange || 'NSE').toUpperCase();
    const effectiveExchange = normExchange === 'IDX_I' ? 'NSE' : normExchange;
    return isExchangeOpenNow(effectiveExchange, now instanceof Date ? now : new Date(now));
  }

  async getHistoricalCandlesForAlert(alert, nowMs = Date.now()) {
    const intervalMs = getIndicatorIntervalMs(alert.interval);
    const currentBucketStartMs = Math.floor(nowMs / intervalMs) * intervalMs;
    const baseKey = `${alert.symbol}|${alert.exchange}|${alert.interval}`;
    const cacheKey = `${baseKey}|${currentBucketStartMs}`;

    const cached = this.candleCache.get(cacheKey);
    if (cached && Array.isArray(cached.candles) && cached.candles.length > 0) {
      return cached.candles;
    }

    if (this.candleInFlight.has(cacheKey)) {
      return this.candleInFlight.get(cacheKey);
    }

    const fetchPromise = (async () => {
      const { fetchManualHistoricalData } = require('./historicalService');
      const nowDate = new Date(nowMs);
      const warmupDays = getWarmupDaysForAlert(alert.interval, alert.indicator);
      const fromDateObj = new Date(nowMs - warmupDays * 24 * 60 * 60 * 1000);
      const isDay = alert.interval === 'ONE_DAY';
      const isCommodity = alert.exchange === 'MCX';

      const fromDate = formatIstDateTime(fromDateObj, isDay ? null : (isCommodity ? '09:00' : '09:15'));
      const toDate = formatIstDateTime(nowDate, isDay ? null : (isCommodity ? '23:55' : '15:15'));

      const response = await fetchManualHistoricalData({
        symbol: alert.symbol,
        interval: alert.interval,
        fromDate,
        toDate,
        exchange: alert.exchange,
        skipInlineRepair: true,
      });

      const candles = Array.isArray(response?.data) ? response.data : [];

      for (const existingKey of this.candleCache.keys()) {
        if (existingKey.startsWith(`${baseKey}|`) && existingKey !== cacheKey) {
          this.candleCache.delete(existingKey);
        }
      }
      if (this.candleCache.size >= CANDLE_CACHE_MAX_ENTRIES) {
        const oldestKey = this.candleCache.keys().next().value;
        this.candleCache.delete(oldestKey);
      }

      if (candles.length > 0) {
        this.candleCache.set(cacheKey, {
          bucketStartMs: currentBucketStartMs,
          candles,
          fetchedAt: Date.now(),
        });
      }

      return candles;
    })();

    this.candleInFlight.set(cacheKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      this.candleInFlight.delete(cacheKey);
    }
  }

  extractIndicatorValue(row, alert, indicatorDef = null) {
    if (row === null || row === undefined) return null;
    if (typeof row === 'number') return Number.isFinite(row) ? row : null;
    if (typeof row !== 'object') return null;

    const candidates = [
      alert.outputKey,
      indicatorDef?.primaryValueKey,
      ...(Array.isArray(indicatorDef?.outputKeys) ? indicatorDef.outputKeys : []),
      String(alert.indicator || '').toLowerCase(),
      'value',
    ].filter(Boolean);

    for (const key of candidates) {
      const val = Number(row[key]);
      if (row[key] !== null && row[key] !== undefined && Number.isFinite(val)) {
        return val;
      }
    }

    const skipKeys = new Set(['time', 'timestamp', 'datetime', 'isoDate', 'status', 'open', 'high', 'low', 'close', 'volume']);
    for (const [key, raw] of Object.entries(row)) {
      if (skipKeys.has(key) || raw === null || raw === undefined || typeof raw === 'boolean') continue;
      const val = Number(raw);
      if (Number.isFinite(val)) return val;
    }

    return null;
  }

  evaluateCondition(operator, prevValue, currentValue, threshold, bounds = {}) {
    if (!Number.isFinite(currentValue)) return false;
    const op = normalizeAlertOperator(operator) || String(operator || '').trim();

    if (CHANNEL_ALERT_OPERATORS.has(op)) {
      const lower = Number(bounds?.lowerValue);
      const upper = Number(bounds?.upperValue);
      if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower > upper) return false;
      const isInside = (v) => v >= lower && v <= upper;

      switch (op) {
        case 'insideChannel':
          return isInside(currentValue);
        case 'outsideChannel':
          return !isInside(currentValue);
        case 'enteringChannel':
          return Number.isFinite(prevValue) && !isInside(prevValue) && isInside(currentValue);
        case 'exitingChannel':
          return Number.isFinite(prevValue) && isInside(prevValue) && !isInside(currentValue);
        default:
          return false;
      }
    }

    if (!Number.isFinite(threshold)) return false;

    switch (op) {
      case '>':
      case 'greaterThan':
        return currentValue > threshold;
      case '<':
      case 'lessThan':
        return currentValue < threshold;
      case '>=':
        return currentValue >= threshold;
      case '<=':
        return currentValue <= threshold;
      case 'crosses':
        if (!Number.isFinite(prevValue)) return false;
        return (prevValue <= threshold && currentValue > threshold) ||
               (prevValue >= threshold && currentValue < threshold);
      case 'crosses_up':
      case 'crossesAbove':
        if (!Number.isFinite(prevValue)) return false;
        return prevValue <= threshold && currentValue > threshold;
      case 'crosses_down':
      case 'crossesBelow':
        if (!Number.isFinite(prevValue)) return false;
        return prevValue >= threshold && currentValue < threshold;
      case 'movingUp':
        return Number.isFinite(prevValue) && (currentValue - prevValue) >= threshold;
      case 'movingDown':
        return Number.isFinite(prevValue) && (prevValue - currentValue) >= threshold;
      case 'movingUpPercent':
        return Number.isFinite(prevValue) && prevValue !== 0 && (((currentValue - prevValue) / Math.abs(prevValue)) * 100) >= threshold;
      case 'movingDownPercent':
        return Number.isFinite(prevValue) && prevValue !== 0 && (((prevValue - currentValue) / Math.abs(prevValue)) * 100) >= threshold;
      default:
        return false;
    }
  }

  _matchingAlertsForTick(tick) {
    const cleanToken = tick?.token ? String(tick.token).replace(/\"/g, '').trim() : null;
    const cleanSymbol = tick?.symbol ? normalizeWatchlistSymbol(tick.symbol) : null;

    const matched = new Map();
    if (cleanToken && this.alertsByToken.has(cleanToken)) {
      for (const a of this.alertsByToken.get(cleanToken)) {
        matched.set(this.getAlertStateKey(a.userId, a.alertType, a.stockAlertId, a.symbol, a.id), a);
      }
    }
    if (cleanSymbol && this.alertsBySymbol.has(cleanSymbol)) {
      for (const a of this.alertsBySymbol.get(cleanSymbol)) {
        matched.set(this.getAlertStateKey(a.userId, a.alertType, a.stockAlertId, a.symbol, a.id), a);
      }
    }
    return Array.from(matched.values());
  }

  async checkAlerts(tick, options = {}) {
    if (!tick || this.alertsByUser.size === 0) return [];

    const relevantAlerts = this._matchingAlertsForTick(tick);
    if (relevantAlerts.length === 0) return [];

    const nowMs = options.now instanceof Date
      ? options.now.getTime()
      : (Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now());
    const tickTimeMs = parseExchangeTimeToMs(
      tick.exchange_timestamp || tick.exchangeTimestamp || tick.tickTime || tick.last_update_time || nowMs
    );

    const indicatorPassCache = new Map();
    const triggeredEvents = [];
    const expiredEntries = [];

    for (const alert of relevantAlerts) {
      if (!alert.enabled || alert.status === 'stopped' || alert.status === 'expired') continue;

      if (this.isAlertExpired(alert, nowMs)) {
        alert.enabled = false;
        alert.status = 'expired';
        expiredEntries.push(alert);
        continue;
      }

      if (!this.isMarketOpenForAlert(alert.exchange, nowMs) || !this.isMarketOpenForAlert(alert.exchange, tickTimeMs)) {
        continue;
      }

      const stateKey = this.getAlertStateKey(alert.userId, alert.alertType, alert.stockAlertId, alert.symbol, alert.id);
      const state = this.evalState.get(stateKey) || {
        prevValue: null,
        lastBarTime: null,
        lastClosedBarTime: null,
        lastEvalAt: 0,
        inFlight: false,
      };

      if (state.inFlight) continue;
      if (!options.skipThrottle && state.lastEvalAt && nowMs - state.lastEvalAt < ALERT_EVAL_THROTTLE_MS) {
        continue;
      }

      state.inFlight = true;
      this.evalState.set(stateKey, state);

      try {
        const result = await this._evaluateSingleAlert(alert, tick, state, {
          nowMs,
          tickTimeMs,
          indicatorPassCache,
        });
        if (result) {
          triggeredEvents.push(result);
        }
      } catch (err) {
        console.error(`[AlertService] Eval error for ${alert.symbol} (${alert.indicator}, user ${alert.userId}):`, err.message);
      } finally {
        state.inFlight = false;
        state.lastEvalAt = nowMs;
      }
    }

    if (expiredEntries.length > 0) {
      const byUser = new Map();
      for (const entry of expiredEntries) {
        if (!byUser.has(entry.userId)) {
          byUser.set(entry.userId, { watchlistIds: new Set(), stockPairs: [], expiredRefs: new Set() });
        }
        const bucket = byUser.get(entry.userId);
        bucket.expiredRefs.add(entry);
        if (entry.alertType === 'stock') {
          bucket.stockPairs.push({ stockAlertId: entry.stockAlertId, indicatorConfigId: entry.id });
        } else {
          bucket.watchlistIds.add(entry.id);
        }
      }
      for (const [uid, info] of byUser.entries()) {
        const entries = this.alertsByUser.get(uid) || [];
        const remaining = entries.filter((e) => {
          if (e.alertType === 'stock') {
            return !info.stockPairs.some((p) => p.stockAlertId === e.stockAlertId && p.indicatorConfigId === e.id);
          }
          return !info.watchlistIds.has(e.id);
        });
        if (remaining.length > 0) this.alertsByUser.set(uid, remaining);
        else this.alertsByUser.delete(uid);

        this._markExpiredInDb(uid, {
          expiredIndicatorIds: Array.from(info.watchlistIds),
          expiredStockIndicatorPairs: info.stockPairs,
        });
      }
      this._rebuildLookupIndexes();
    }

    return triggeredEvents;
  }

  _extractCandleRowTimeSec(row, fallbackCandle = null) {
    const numericTime = Number(row?.time);
    if (Number.isFinite(numericTime) && numericTime > 0) {
      return numericTime > 10000000000 ? Math.floor(numericTime / 1000) : Math.floor(numericTime);
    }
    const ms = getCandleTimeMs(row) || getCandleTimeMs(fallbackCandle);
    return ms ? Math.floor(ms / 1000) : null;
  }

  async _evaluateSingleAlert(alert, tick, state, { nowMs, tickTimeMs, indicatorPassCache }) {
    const ltp = Number(tick.last_traded_price ?? tick.ltp ?? tick.close);
    if (!Number.isFinite(ltp) || ltp <= 0) return null;

    const intervalMs = getIndicatorIntervalMs(alert.interval);
    const barTimeSec = Math.floor((Math.floor(tickTimeMs / intervalMs) * intervalMs) / 1000);
    const mode = alert.triggerMode || 'once_per_bar';

    let candlesForSeries = null;
    let indicatorData = null;

    if (alert.indicator !== 'PRICE' || mode === 'once_per_bar_close') {
      const calcKey = alert.indicator === 'PRICE'
        ? `${alert.symbol}|${alert.exchange}|${alert.interval}|PRICE`
        : `${alert.symbol}|${alert.exchange}|${alert.interval}|${alert.indicator}|${JSON.stringify(alert.params || {})}`;
      const cached = indicatorPassCache.get(calcKey);

      if (cached) {
        candlesForSeries = cached.candles;
        indicatorData = cached.indicatorData;
      } else {
        const historicalCandles = await this.getHistoricalCandlesForAlert(alert, nowMs);
        if (!Array.isArray(historicalCandles) || historicalCandles.length === 0) {
          return null;
        }
        candlesForSeries = mergeCurrentTickIntoIndicatorCandles(historicalCandles, tick, {
          symbol: alert.symbol,
          token: alert.token,
          exchange: alert.exchange,
          interval: alert.interval,
        });
        if (alert.indicator === 'PRICE') {
          indicatorData = candlesForSeries.map((c) => ({
            time: this._extractCandleRowTimeSec(c),
            price: Number(c.close),
          }));
        } else {
          indicatorData = await indicatorTree.calculate(alert.indicator, candlesForSeries, alert.params || {});
        }
        if (!Array.isArray(indicatorData) || indicatorData.length < 2) {
          return null;
        }
        indicatorPassCache.set(calcKey, { candles: candlesForSeries, indicatorData });
      }
    }

    const indicatorDef = alert.indicator === 'PRICE'
      ? { primaryValueKey: 'price', outputKeys: ['price'] }
      : indicatorRegistry.get(alert.indicator);

    if (mode === 'once_per_bar_close') {
      // Evaluate strictly on the most recently CLOSED candle (bar timestamp < current active bar)
      let closedIdx = -1;
      for (let i = indicatorData.length - 1; i >= 0; i--) {
        const rowSec = this._extractCandleRowTimeSec(indicatorData[i], candlesForSeries?.[i]);
        if (rowSec !== null && rowSec < barTimeSec) {
          closedIdx = i;
          break;
        }
      }
      if (closedIdx < 1) return null;

      const lookbackOffset = MOVING_ALERT_OPERATORS.has(alert.operator) && Number(alert.lookbackBars) > 1
        ? Number(alert.lookbackBars)
        : 1;
      const prevIdx = Math.max(0, closedIdx - lookbackOffset);
      const closedRow = indicatorData[closedIdx];
      const prevClosedRow = indicatorData[prevIdx];
      const closedBarTimeSec = this._extractCandleRowTimeSec(closedRow, candlesForSeries?.[closedIdx]);
      if (!closedBarTimeSec) return null;

      const closedValue = this.extractIndicatorValue(closedRow, alert, indicatorDef);
      const prevClosedValue = this.extractIndicatorValue(prevClosedRow, alert, indicatorDef);
      if (!Number.isFinite(closedValue)) return null;

      const closedBarEndMs = (closedBarTimeSec * 1000) + intervalMs;
      const alertCreatedMs = alert.createdAt ? Date.parse(alert.createdAt) : 0;
      const isNewClosedBar = closedBarTimeSec !== state.lastClosedBarTime;
      const closedAfterAlertCreated = !Number.isFinite(alertCreatedMs) || alertCreatedMs <= 0 || closedBarEndMs > alertCreatedMs;

      let triggerEvent = null;
      if (
        isNewClosedBar &&
        closedAfterAlertCreated &&
        Number(alert.lastTriggeredBarTime) !== Number(closedBarTimeSec)
      ) {
        const isSatisfied = this.evaluateCondition(alert.operator, prevClosedValue, closedValue, alert.value, {
          lowerValue: alert.lowerValue,
          upperValue: alert.upperValue,
        });
        if (isSatisfied) {
          triggerEvent = await this._processTrigger(alert, {
            prevValue: prevClosedValue,
            currentValue: closedValue,
            ltp: Number(candlesForSeries?.[closedIdx]?.close ?? ltp),
            barTimeSec: closedBarTimeSec,
            nowMs,
          });
        }
      }

      state.lastClosedBarTime = closedBarTimeSec;
      state.prevValue = closedValue;
      state.lastBarTime = barTimeSec;
      alert.lastValue = Number(closedValue.toFixed(4));
      alert.lastEvaluatedAt = new Date(nowMs).toISOString();
      return triggerEvent;
    }

    // Active-candle modes: 'once', 'once_per_bar', 'once_per_minute'
    let currentValue = null;
    let prevBarValue = null;

    if (alert.indicator === 'PRICE') {
      currentValue = ltp;
      prevBarValue = state.prevValue;
    } else {
      const latestIdx = indicatorData.length - 1;
      const lookbackOffset = MOVING_ALERT_OPERATORS.has(alert.operator) && Number(alert.lookbackBars) > 1
        ? Number(alert.lookbackBars)
        : 1;
      const prevIdx = Math.max(0, latestIdx - lookbackOffset);
      const latestRow = indicatorData[latestIdx];
      const prevRow = indicatorData[prevIdx];
      currentValue = this.extractIndicatorValue(latestRow, alert, indicatorDef);
      prevBarValue = this.extractIndicatorValue(prevRow, alert, indicatorDef);
    }

    if (!Number.isFinite(currentValue)) return null;

    const useLookbackBar = MOVING_ALERT_OPERATORS.has(alert.operator) && Number(alert.lookbackBars) > 1 && Number.isFinite(prevBarValue);
    const prevValue = useLookbackBar
      ? prevBarValue
      : ((state.prevValue === null || state.lastBarTime !== barTimeSec)
          ? (Number.isFinite(prevBarValue) ? prevBarValue : currentValue)
          : state.prevValue);

    const isSatisfied = this.evaluateCondition(alert.operator, prevValue, currentValue, alert.value, {
      lowerValue: alert.lowerValue,
      upperValue: alert.upperValue,
    });

    if (ENABLE_ALERT_DEBUG_LOGS) {
      console.log(
        `[AlertScan] user=${alert.userId} ${alert.symbol} ${alert.indicator} (${alert.interval}, ${mode}): prev=${Number(prevValue).toFixed(2)}, curr=${currentValue.toFixed(2)}, op=${alert.operator} ${alert.value} | LTP=${ltp}`
      );
    }

    let triggerEvent = null;
    if (isSatisfied) {
      triggerEvent = await this._processTrigger(alert, {
        prevValue,
        currentValue,
        ltp,
        barTimeSec,
        nowMs,
      });
    }

    state.prevValue = currentValue;
    state.lastBarTime = barTimeSec;
    alert.lastValue = Number(currentValue.toFixed(4));
    alert.lastEvaluatedAt = new Date(nowMs).toISOString();

    return triggerEvent;
  }

  async _processTrigger(alert, { prevValue, currentValue, ltp, barTimeSec, nowMs }) {
    const mode = alert.triggerMode || 'once_per_bar';

    if (mode === 'once' && (!alert.enabled || alert.status === 'stopped' || Number(alert.triggerCount || 0) >= 1)) {
      return null;
    }
    if ((mode === 'once_per_bar' || mode === 'once_per_bar_close') && Number(alert.lastTriggeredBarTime) === Number(barTimeSec)) {
      return null;
    }
    if (mode === 'once_per_minute' && alert.lastTriggeredAt) {
      const lastMs = Date.parse(alert.lastTriggeredAt);
      if (Number.isFinite(lastMs) && (nowMs - lastMs) < 60000) {
        return null;
      }
    }

    const triggeredAtIso = new Date(nowMs).toISOString();
    const roundedCurr = Number(currentValue.toFixed(4));
    const roundedPrev = Number.isFinite(prevValue) ? Number(prevValue.toFixed(4)) : null;

    alert.lastTriggeredAt = triggeredAtIso;
    alert.lastTriggeredBarTime = barTimeSec;
    alert.triggerCount = Number(alert.triggerCount || 0) + 1;
    alert.lastValue = roundedCurr;

    let stoppedThisPair = false;
    if (mode === 'once') {
      stoppedThisPair = true;
      alert.enabled = false;
      alert.status = 'stopped';
      this._rebuildLookupIndexes();
    }

    const triggerPayload = {
      eventId: `evt_${crypto.randomUUID().slice(0, 8)}`,
      alertType: alert.alertType || 'watchlist',
      alertId: alert.id,
      indicatorConfigId: alert.indicatorConfigId || alert.id,
      stockAlertId: alert.stockAlertId || null,
      userId: alert.userId,
      watchlist_id: alert.watchlist_id || null,
      watchlist_name: alert.watchlist_name || null,
      symbol: alert.symbol,
      token: alert.token,
      exchange: alert.exchange,
      interval: alert.interval,
      indicator: alert.indicator,
      indicatorId: alert.indicatorId || null,
      outputKey: alert.outputKey,
      operator: alert.operator,
      threshold: alert.value,
      ...(alert.lowerValue !== null && alert.lowerValue !== undefined ? { lowerValue: alert.lowerValue } : {}),
      ...(alert.upperValue !== null && alert.upperValue !== undefined ? { upperValue: alert.upperValue } : {}),
      ...(MOVING_ALERT_OPERATORS.has(alert.operator) ? { lookbackBars: alert.lookbackBars || 1 } : {}),
      previousValue: roundedPrev,
      currentValue: roundedCurr,
      ltp,
      barTime: barTimeSec,
      triggerMode: mode,
      triggerCount: alert.triggerCount,
      triggeredAt: triggeredAtIso,
      seen: false,
      isReplay: false,
    };

    console.log(
      `[ALERT TRIGGERED] type=${triggerPayload.alertType} user=${alert.userId} ${alert.alertType === 'stock' ? `stk=${alert.stockAlertId}` : `wl=${alert.watchlist_id || 'default'}`} ${alert.symbol} ${alert.indicator} ${alert.operator} ${alert.value} | curr=${roundedCurr} | LTP=${ltp}`
    );

    if (this.io) {
      this.io.to(String(alert.userId)).emit(EVENTS.ALERT_TRIGGERED, triggerPayload);
    }

    await this._persistTriggerToDb(alert.userId, alert, triggerPayload, stoppedThisPair);

    return triggerPayload;
  }

  _persistTriggerToDb(userId, alertSnapshot, triggerEvent, stoppedThisPair = false) {
    const uid = String(userId);
    const prevChain = this.persistChains.get(uid) || Promise.resolve();

    const nextChain = prevChain
      .catch(() => {})
      .then(async () => {
        const { UserConfig, sequelize } = require('../models');
        await sequelize.transaction(async (transaction) => {
          const config = await UserConfig.findOne({
            where: { userId: uid },
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!config) return;

          const currentAlerts = config.alerts && typeof config.alerts === 'object'
            ? { ...config.alerts }
            : {
                maxIndicators: MAX_ALERT_INDICATORS,
                watchlist_id: alertSnapshot.watchlist_id || null,
                watchlist_name: alertSnapshot.watchlist_name || 'Default Watchlist',
                enabled: true,
                status: 'active',
                alerts_indicator_config: [],
                runtimeState: {},
                history: [],
              };

          const runtimeState = (currentAlerts.runtimeState && typeof currentAlerts.runtimeState === 'object')
            ? { ...currentAlerts.runtimeState }
            : {};

          runtimeState[alertSnapshot.runtimeKey] = {
            ...(runtimeState[alertSnapshot.runtimeKey] || {}),
            alertType: alertSnapshot.alertType || 'watchlist',
            stockAlertId: alertSnapshot.stockAlertId || null,
            symbol: alertSnapshot.symbol,
            indicatorConfigId: alertSnapshot.id,
            indicator: alertSnapshot.indicator,
            lastValue: alertSnapshot.lastValue,
            lastEvaluatedAt: alertSnapshot.lastEvaluatedAt,
            lastTriggeredAt: alertSnapshot.lastTriggeredAt,
            lastTriggeredBarTime: alertSnapshot.lastTriggeredBarTime,
            triggerCount: alertSnapshot.triggerCount,
            stopped: stoppedThisPair,
          };

          const history = Array.isArray(currentAlerts.history) ? [...currentAlerts.history] : [];
          history.unshift({ ...triggerEvent, seen: false });

          config.set('alerts', {
            ...currentAlerts,
            maxIndicators: MAX_ALERT_INDICATORS,
            runtimeState,
            history: history.slice(0, MAX_ALERT_HISTORY),
          });
          config.changed('alerts', true);
          await config.save({ transaction });
        });
      })
      .catch((err) => {
        console.error(`[AlertService] Failed persisting trigger for user ${uid}:`, err.message);
      });

    this.persistChains.set(uid, nextChain);
    return nextChain;
  }

  _markExpiredInDb(userId, {
    expireTopLevel = false,
    expiredIndicatorIds = [],
    expiredStockAlertIds = [],
    expiredStockIndicatorPairs = [],
  } = {}) {
    const uid = String(userId);
    const idSet = new Set(expiredIndicatorIds);
    const stockIdSet = new Set(expiredStockAlertIds);
    const stockPairLookup = new Map();
    for (const p of expiredStockIndicatorPairs) {
      if (!p || !p.stockAlertId || !p.indicatorConfigId) continue;
      if (!stockPairLookup.has(p.stockAlertId)) stockPairLookup.set(p.stockAlertId, new Set());
      stockPairLookup.get(p.stockAlertId).add(p.indicatorConfigId);
    }

    if (!expireTopLevel && idSet.size === 0 && stockIdSet.size === 0 && stockPairLookup.size === 0) {
      return Promise.resolve();
    }

    const prevChain = this.persistChains.get(uid) || Promise.resolve();
    const nextChain = prevChain
      .catch(() => {})
      .then(async () => {
        const { UserConfig, sequelize } = require('../models');
        await sequelize.transaction(async (transaction) => {
          const config = await UserConfig.findOne({
            where: { userId: uid },
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!config || !config.alerts || typeof config.alerts !== 'object') return;

          const currentAlerts = { ...config.alerts };
          let changed = false;

          if (expireTopLevel && (currentAlerts.enabled !== false || currentAlerts.status !== 'expired')) {
            currentAlerts.enabled = false;
            currentAlerts.status = 'expired';
            changed = true;
          }

          if (idSet.size > 0 && Array.isArray(currentAlerts.alerts_indicator_config)) {
            currentAlerts.alerts_indicator_config = currentAlerts.alerts_indicator_config.map((item) => {
              if (item && idSet.has(item.id) && (item.enabled !== false || item.status !== 'expired')) {
                changed = true;
                return {
                  ...item,
                  enabled: false,
                  status: 'expired',
                  updatedAt: new Date().toISOString(),
                };
              }
              return item;
            });
          }

          if ((stockIdSet.size > 0 || stockPairLookup.size > 0) && Array.isArray(currentAlerts.stock_alerts)) {
            currentAlerts.stock_alerts = currentAlerts.stock_alerts.map((stk) => {
              if (!stk) return stk;
              let stkCopy = stk;

              if (stockIdSet.has(stk.id) && (stk.enabled !== false || stk.status !== 'expired')) {
                changed = true;
                stkCopy = {
                  ...stkCopy,
                  enabled: false,
                  status: 'expired',
                  updatedAt: new Date().toISOString(),
                };
              }

              const pairIds = stockPairLookup.get(stk.id);
              if (pairIds && Array.isArray(stkCopy.alerts_indicator_config)) {
                const updatedCfgs = stkCopy.alerts_indicator_config.map((item) => {
                  if (item && pairIds.has(item.id) && (item.enabled !== false || item.status !== 'expired')) {
                    changed = true;
                    return {
                      ...item,
                      enabled: false,
                      status: 'expired',
                      updatedAt: new Date().toISOString(),
                    };
                  }
                  return item;
                });
                stkCopy = { ...stkCopy, alerts_indicator_config: updatedCfgs };
              }

              return stkCopy;
            });
          }

          if (changed) {
            config.set('alerts', currentAlerts);
            config.changed('alerts', true);
            await config.save({ transaction });
          }
        });
      })
      .catch((err) => {
        console.error(`[AlertService] Failed marking expired alerts for user ${uid}:`, err.message);
      });

    this.persistChains.set(uid, nextChain);
    return nextChain;
  }

  async runFallbackEvaluation() {
    if (this.fallbackInFlight || this.alertsByUser.size === 0) return;
    this.fallbackInFlight = true;

    try {
      const nowMs = Date.now();
      const dispatchedTargets = new Set();

      for (const entries of this.alertsByUser.values()) {
        for (const alert of entries) {
          if (!alert.enabled || alert.status === 'stopped' || alert.status === 'expired') continue;
          if (this.isAlertExpired(alert, nowMs)) {
            await this.checkAlerts({
              symbol: alert.symbol,
              token: alert.token,
              exchange: alert.exchange,
              last_traded_price: 1,
              exchange_timestamp: nowMs,
            }, { now: nowMs, skipThrottle: true });
            continue;
          }
          if (!this.isMarketOpenForAlert(alert.exchange, nowMs)) continue;

          const targetKey = `${alert.symbol}:${alert.exchange}`;
          if (dispatchedTargets.has(targetKey)) continue;

          const stateKey = this.getAlertStateKey(alert.userId, alert.alertType, alert.stockAlertId, alert.symbol, alert.id);
          const state = this.evalState.get(stateKey);
          if (state && nowMs - state.lastEvalAt < ALERT_FALLBACK_SCAN_MS - 1000) {
            continue;
          }

          const latest =
            store.latestMarketData?.[`${alert.symbol}:${alert.exchange}`] ||
            store.latestMarketData?.[alert.symbol];
          const liveCandle = alert.token ? store.liveCandles?.[alert.token] : null;
          const ltp = Number(latest?.last_traded_price ?? latest?.ltp ?? liveCandle?.close);
          if (!Number.isFinite(ltp) || ltp <= 0) continue;

          dispatchedTargets.add(targetKey);
          await this.checkAlerts({
            ...(latest || {}),
            symbol: alert.symbol,
            token: alert.token,
            exchange: alert.exchange,
            last_traded_price: ltp,
            exchange_timestamp: latest?.exchange_timestamp || liveCandle?.tickTime || nowMs,
          }, { now: nowMs });
        }
      }
    } finally {
      this.fallbackInFlight = false;
    }
  }

  async getUnseenAlertsForUser(userId) {
    const uid = String(userId || '').trim();
    if (!uid || uid === 'anonymous') return [];
    try {
      const { UserConfig } = require('../models');
      const row = await UserConfig.findOne({
        where: { userId: uid },
        attributes: ['alerts'],
      });
      const history = Array.isArray(row?.alerts?.history) ? row.alerts.history : [];
      return history.filter((evt) => evt && evt.seen === false);
    } catch (err) {
      console.error(`[AlertService] Failed loading unseen alerts for user ${uid}:`, err.message);
      return [];
    }
  }

  getStatus() {
    const users = {};
    for (const [uid, entries] of this.alertsByUser.entries()) {
      const wlEntries = entries.filter((e) => e.alertType !== 'stock');
      const stkEntries = entries.filter((e) => e.alertType === 'stock');
      const wlSymbols = new Set(wlEntries.map((e) => e.symbol));
      const wlIndicators = new Set(wlEntries.map((e) => e.id));
      const stkAlertIds = new Set(stkEntries.map((e) => e.stockAlertId));

      users[uid] = {
        watchlist_id: wlEntries[0]?.watchlist_id || null,
        watchlist_name: wlEntries[0]?.watchlist_name || null,
        watchedSymbolsCount: wlSymbols.size,
        watchedSymbols: Array.from(wlSymbols),
        activeIndicatorConfigsCount: wlIndicators.size,
        activeStockAlertsCount: stkAlertIds.size,
        activeStockBindingsCount: stkEntries.length,
        totalBindingsCount: entries.length,
        bindings: entries.map((e) => ({
          alertType: e.alertType || 'watchlist',
          stockAlertId: e.stockAlertId || null,
          indicatorConfigId: e.id,
          symbol: e.symbol,
          token: e.token,
          exchange: e.exchange,
          interval: e.interval,
          indicator: e.indicator,
          outputKey: e.outputKey,
          operator: e.operator,
          value: e.value,
          ...(e.lowerValue !== null && e.lowerValue !== undefined ? { lowerValue: e.lowerValue } : {}),
          ...(e.upperValue !== null && e.upperValue !== undefined ? { upperValue: e.upperValue } : {}),
          ...(MOVING_ALERT_OPERATORS.has(e.operator) ? { lookbackBars: e.lookbackBars || 1 } : {}),
          triggerMode: e.triggerMode,
          expiresAt: e.expiresAt ?? null,
          lastValue: e.lastValue ?? null,
          lastEvaluatedAt: e.lastEvaluatedAt ?? null,
          lastTriggeredAt: e.lastTriggeredAt ?? null,
          triggerCount: e.triggerCount || 0,
        })),
      };
    }

    return {
      initialized: this.initialized,
      marketOpen: {
        NSE: this.isMarketOpenForAlert('NSE'),
        MCX: this.isMarketOpenForAlert('MCX'),
      },
      activeUsersCount: this.alertsByUser.size,
      activeBindingsCount: Array.from(this.alertsByUser.values()).reduce((sum, arr) => sum + arr.length, 0),
      cachedCandleBuckets: this.candleCache.size,
      users,
    };
  }
}

module.exports = new AlertService();
