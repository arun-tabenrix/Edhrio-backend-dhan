'use strict';

const { User, UserConfig, sequelize } = require('../models');
const alertService = require('../services/alertService');
const {
  MAX_ALERT_HISTORY,
  MAX_ALERT_INDICATORS,
  MAX_STOCK_ALERTS,
  MAX_STOCK_ALERT_INDICATORS,
  createDefaultUserConfig,
  extractWatchlistSymbols,
  normalizeAlertIndicatorConfigItem,
  normalizeStockAlertItem,
  normalizeWatchlistPayload,
  normalizeWatchlistSymbol,
  parseExpiresAt,
  validateAlerts,
  validateIndicatorConfigList,
  validateStockAlerts,
} = require('../utils/userConfigSchema');

function resolveUserId(req) {
  const raw = req.user?.id;
  return typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
}

function getSafeAlertsColumn(rawAlerts, watchlist = null) {
  const defaults = createDefaultUserConfig().alerts;
  const wl = watchlist ? normalizeWatchlistPayload(watchlist) : null;
  const src = rawAlerts && typeof rawAlerts === 'object' ? rawAlerts : {};

  return {
    maxIndicators: MAX_ALERT_INDICATORS,
    watchlist_id: src.watchlist_id || src.watclist_id || wl?.watchlist_id || defaults.watchlist_id,
    watchlist_name: src.watchlist_name || wl?.watchlist_name || defaults.watchlist_name,
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : true,
    status: src.status || (src.enabled === false ? 'stopped' : 'active'),
    expiresAt: src.expiresAt ?? null,
    alerts_indicator_config: Array.isArray(src.alerts_indicator_config) ? src.alerts_indicator_config : [],
    stock_alerts: Array.isArray(src.stock_alerts) ? src.stock_alerts : [],
    runtimeState: src.runtimeState && typeof src.runtimeState === 'object' ? src.runtimeState : {},
    history: Array.isArray(src.history) ? src.history : [],
  };
}

const getAlerts = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const user = await User.findByPk(userId, { attributes: ['id'] });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const [config] = await UserConfig.findOrCreate({
      where: { userId },
      defaults: { userId, ...createDefaultUserConfig() },
    });

    const normalizedWatchlist = normalizeWatchlistPayload(config.watchlist);
    const alerts = getSafeAlertsColumn(config.alerts, normalizedWatchlist);
    const watchlistSymbols = Array.from(extractWatchlistSymbols(normalizedWatchlist, alerts.watchlist_id));
    const activeIndicatorCount = alerts.alerts_indicator_config.filter(
      (item) => item && item.enabled !== false && item.status !== 'stopped' && item.status !== 'expired'
    ).length;
    const unseenCount = alerts.history.filter((evt) => evt && evt.seen === false).length;

    const activeStockAlertsCount = alerts.stock_alerts.filter(
      (s) => s && s.enabled !== false && s.status !== 'stopped' && s.status !== 'expired'
    ).length;

    return res.json({
      success: true,
      data: {
        userId,
        maxIndicators: MAX_ALERT_INDICATORS,
        watchlist_id: alerts.watchlist_id,
        watchlist_name: alerts.watchlist_name,
        watchlistSymbolsCount: watchlistSymbols.length,
        watchlistSymbols,
        indicatorCount: alerts.alerts_indicator_config.length,
        activeIndicatorCount,
        stockAlertsCount: alerts.stock_alerts.length,
        activeStockAlertsCount,
        enabled: alerts.enabled,
        status: alerts.status,
        expiresAt: alerts.expiresAt,
        unseenCount,
        marketOpen: {
          NSE: alertService.isMarketOpenForAlert('NSE'),
          MCX: alertService.isMarketOpenForAlert('MCX'),
        },
        alerts_indicator_config: alerts.alerts_indicator_config,
        stock_alerts: alerts.stock_alerts,
        runtimeState: alerts.runtimeState,
        history: alerts.history,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

/**
 * POST /alerts
 * Accepts EITHER:
 *   1. Full watchlist alert payload: { watchlist_id?, watchlist_name?, enabled?, alerts_indicator_config: [...] } (up to 5 indicators)
 *   2. Single indicator rule payload: { watchlist_id?, indicator, interval, operator, value, ... } (appended to alerts_indicator_config up to 5)
 */
const createAlert = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const body = { ...(req.body || {}) };
    delete body.userId;

    const isBatchPayload = Array.isArray(body.alerts_indicator_config);

    const result = await sequelize.transaction(async (transaction) => {
      const user = await User.findByPk(userId, { attributes: ['id'], transaction });
      if (!user) return { notFound: true };

      let config = await UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!config) {
        config = await UserConfig.create({ userId, ...createDefaultUserConfig() }, { transaction });
      }

      const normalizedWatchlist = normalizeWatchlistPayload(config.watchlist);
      const currentAlerts = getSafeAlertsColumn(config.alerts, normalizedWatchlist);
      const targetWatchlistId = body.watchlist_id || body.watclist_id || currentAlerts.watchlist_id || normalizedWatchlist.watchlist_id;
      const targetWatchlistName = body.watchlist_name || currentAlerts.watchlist_name || normalizedWatchlist.watchlist_name;
      const watchlistSymbols = extractWatchlistSymbols(normalizedWatchlist, targetWatchlistId);

      if (watchlistSymbols.size === 0) {
        return {
          validationError: 'Your watchlist has no stocks. Add at least one stock to your watchlist before creating alerts.',
        };
      }

      const rawTopExpiresAt = body.expiresAt !== undefined
        ? body.expiresAt
        : (body.expiry !== undefined ? body.expiry : undefined);

      let candidateAlerts;
      if (isBatchPayload) {
        candidateAlerts = {
          maxIndicators: MAX_ALERT_INDICATORS,
          watchlist_id: targetWatchlistId,
          watchlist_name: targetWatchlistName,
          enabled: body.enabled !== undefined ? body.enabled : true,
          status: body.status || (body.enabled === false ? 'stopped' : 'active'),
          expiresAt: rawTopExpiresAt !== undefined ? rawTopExpiresAt : null,
          alerts_indicator_config: body.alerts_indicator_config,
        };
      } else {
        if (currentAlerts.alerts_indicator_config.length >= MAX_ALERT_INDICATORS) {
          return {
            validationError: `Maximum ${MAX_ALERT_INDICATORS} indicators are allowed in alerts_indicator_config. Delete or replace an existing indicator first.`,
          };
        }
        candidateAlerts = {
          maxIndicators: MAX_ALERT_INDICATORS,
          watchlist_id: targetWatchlistId,
          watchlist_name: targetWatchlistName,
          enabled: currentAlerts.enabled,
          status: currentAlerts.status,
          expiresAt: currentAlerts.expiresAt ?? null,
          alerts_indicator_config: [body],
        };
      }

      const validationError = validateAlerts(candidateAlerts, {
        watchlistSymbols,
        requireNonEmptyWatchlist: true,
      });
      if (validationError) {
        return { validationError };
      }

      const { value: normalizedTopExpiresAt } = parseExpiresAt(candidateAlerts.expiresAt);

      const existingById = new Map(currentAlerts.alerts_indicator_config.map((c) => [c.id, c]));
      const normalizedNewConfigs = candidateAlerts.alerts_indicator_config.map((item) =>
        normalizeAlertIndicatorConfigItem(item, {
          existingItem: item?.id ? existingById.get(item.id) : null,
          indicatorsConfig: config.indicators_config,
        })
      );

      const nextConfigs = isBatchPayload
        ? normalizedNewConfigs
        : [...currentAlerts.alerts_indicator_config, ...normalizedNewConfigs];

      if (nextConfigs.length > MAX_ALERT_INDICATORS) {
        return {
          validationError: `Maximum ${MAX_ALERT_INDICATORS} indicators are allowed in alerts_indicator_config.`,
        };
      }

      const activeConfigIds = new Set(nextConfigs.map((c) => c.id));
      const nextRuntimeState = {};
      for (const [rtKey, rtVal] of Object.entries(currentAlerts.runtimeState || {})) {
        if (!rtVal) continue;
        if (rtVal.alertType === 'stock' || activeConfigIds.has(rtVal.indicatorConfigId)) {
          nextRuntimeState[rtKey] = rtVal;
        }
      }

      const nextAlerts = {
        maxIndicators: MAX_ALERT_INDICATORS,
        watchlist_id: targetWatchlistId,
        watchlist_name: targetWatchlistName,
        enabled: candidateAlerts.enabled !== undefined ? Boolean(candidateAlerts.enabled) : true,
        status: candidateAlerts.status || 'active',
        expiresAt: normalizedTopExpiresAt,
        alerts_indicator_config: nextConfigs,
        stock_alerts: currentAlerts.stock_alerts,
        runtimeState: nextRuntimeState,
        history: currentAlerts.history.slice(0, MAX_ALERT_HISTORY),
      };

      config.set('alerts', nextAlerts);
      config.changed('alerts', true);
      await config.save({ transaction });

      return {
        config,
        watchlistSymbols: Array.from(watchlistSymbols),
        createdItems: normalizedNewConfigs,
      };
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }
    if (result.validationError) {
      return res.status(400).json({ success: false, message: result.validationError });
    }

    alertService.syncUserAlerts(
      userId,
      result.config.alerts,
      result.config.watchlist,
      result.config.indicators_config
    );

    return res.status(201).json({
      success: true,
      message: `Watchlist alert configured across ${result.watchlistSymbols.length} stock(s) with ${result.config.alerts.alerts_indicator_config.length} indicator(s).`,
      data: {
        watchlist_id: result.config.alerts.watchlist_id,
        watchlist_name: result.config.alerts.watchlist_name,
        watchlistSymbols: result.watchlistSymbols,
        alerts_indicator_config: result.config.alerts.alerts_indicator_config,
        added: result.createdItems,
      },
      alerts: result.config.alerts,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

const deleteAlert = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    const indicatorConfigId = req.params?.id ? String(req.params.id).trim() : null;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const result = await sequelize.transaction(async (transaction) => {
      const config = await UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!config) return { notFound: true };

      const currentAlerts = getSafeAlertsColumn(config.alerts, config.watchlist);

      let nextConfigs = [];
      const nextRuntimeState = {};

      if (indicatorConfigId) {
        const exists = currentAlerts.alerts_indicator_config.some((item) => item && item.id === indicatorConfigId);
        if (!exists) return { alertNotFound: true };

        nextConfigs = currentAlerts.alerts_indicator_config.filter((item) => item && item.id !== indicatorConfigId);
        for (const [rtKey, rtVal] of Object.entries(currentAlerts.runtimeState || {})) {
          if (!rtVal) continue;
          if (rtVal.alertType === 'stock' || rtVal.indicatorConfigId !== indicatorConfigId) {
            nextRuntimeState[rtKey] = rtVal;
          }
        }
      } else {
        for (const [rtKey, rtVal] of Object.entries(currentAlerts.runtimeState || {})) {
          if (rtVal && rtVal.alertType === 'stock') {
            nextRuntimeState[rtKey] = rtVal;
          }
        }
      }

      const nextAlerts = {
        ...currentAlerts,
        alerts_indicator_config: nextConfigs,
        runtimeState: nextRuntimeState,
      };

      config.set('alerts', nextAlerts);
      config.changed('alerts', true);
      await config.save({ transaction });
      return { config };
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, message: 'User config not found.' });
    }
    if (result.alertNotFound) {
      return res.status(404).json({ success: false, message: 'Indicator alert config not found.' });
    }

    alertService.syncUserAlerts(
      userId,
      result.config.alerts,
      result.config.watchlist,
      result.config.indicators_config
    );
    return res.json({
      success: true,
      message: indicatorConfigId ? 'Indicator config removed from watchlist alert.' : 'All watchlist indicator alerts cleared.',
      data: result.config.alerts,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

async function setAlertEnabledState(req, res, forcedEnabled = null) {
  try {
    const userId = resolveUserId(req);
    const indicatorConfigId = req.params?.id ? String(req.params.id).trim() : null;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const result = await sequelize.transaction(async (transaction) => {
      const config = await UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!config) return { notFound: true };

      const currentAlerts = getSafeAlertsColumn(config.alerts, config.watchlist);
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const incomingExpiresRaw = req.body?.expiresAt !== undefined ? req.body.expiresAt : req.body?.expiry;

      let updatedTarget = null;
      let nextAlerts = null;

      if (indicatorConfigId) {
        const idx = currentAlerts.alerts_indicator_config.findIndex((item) => item && item.id === indicatorConfigId);
        if (idx === -1) return { alertNotFound: true };

        const existing = currentAlerts.alerts_indicator_config[idx];
        const nextEnabled = forcedEnabled !== null ? Boolean(forcedEnabled) : !existing.enabled;

        let nextExpiresAt = existing.expiresAt ?? null;
        if (incomingExpiresRaw !== undefined) {
          const parsed = parseExpiresAt(incomingExpiresRaw);
          if (parsed.error) return { validationError: parsed.error };
          nextExpiresAt = parsed.value;
        }

        if (nextEnabled && nextExpiresAt && Date.parse(nextExpiresAt) <= nowMs) {
          return {
            validationError: `Alert expired at ${nextExpiresAt}. Provide a future expiresAt or set expiresAt to null to restart.`,
          };
        }

        updatedTarget = {
          ...existing,
          enabled: nextEnabled,
          status: nextEnabled ? 'active' : (existing.status === 'expired' && !nextEnabled ? 'expired' : 'stopped'),
          expiresAt: nextExpiresAt,
          updatedAt: nowIso,
        };

        const nextConfigs = [...currentAlerts.alerts_indicator_config];
        nextConfigs[idx] = updatedTarget;

        // If restarting an indicator config, clear per-stock `stopped` flags from `once` triggers
        const nextRuntimeState = { ...(currentAlerts.runtimeState || {}) };
        if (nextEnabled) {
          for (const [rtKey, rtVal] of Object.entries(nextRuntimeState)) {
            if (rtVal && rtVal.indicatorConfigId === indicatorConfigId && rtVal.stopped) {
              nextRuntimeState[rtKey] = { ...rtVal, stopped: false, triggerCount: 0 };
            }
          }
        }

        nextAlerts = {
          ...currentAlerts,
          alerts_indicator_config: nextConfigs,
          runtimeState: nextRuntimeState,
        };
      } else {
        const nextEnabled = forcedEnabled !== null ? Boolean(forcedEnabled) : !currentAlerts.enabled;

        let nextExpiresAt = currentAlerts.expiresAt ?? null;
        if (incomingExpiresRaw !== undefined) {
          const parsed = parseExpiresAt(incomingExpiresRaw);
          if (parsed.error) return { validationError: parsed.error };
          nextExpiresAt = parsed.value;
        }

        if (nextEnabled && nextExpiresAt && Date.parse(nextExpiresAt) <= nowMs) {
          return {
            validationError: `Watchlist alert expired at ${nextExpiresAt}. Provide a future expiresAt or set expiresAt to null to restart.`,
          };
        }

        const nextRuntimeState = { ...(currentAlerts.runtimeState || {}) };
        if (nextEnabled) {
          for (const [rtKey, rtVal] of Object.entries(nextRuntimeState)) {
            if (rtVal && rtVal.stopped) {
              nextRuntimeState[rtKey] = { ...rtVal, stopped: false, triggerCount: 0 };
            }
          }
        }
        nextAlerts = {
          ...currentAlerts,
          enabled: nextEnabled,
          status: nextEnabled ? 'active' : (currentAlerts.status === 'expired' && !nextEnabled ? 'expired' : 'stopped'),
          expiresAt: nextExpiresAt,
          runtimeState: nextRuntimeState,
        };
        updatedTarget = {
          watchlist_id: nextAlerts.watchlist_id,
          watchlist_name: nextAlerts.watchlist_name,
          enabled: nextAlerts.enabled,
          status: nextAlerts.status,
          expiresAt: nextAlerts.expiresAt,
        };
      }

      config.set('alerts', nextAlerts);
      config.changed('alerts', true);
      await config.save({ transaction });

      return { updatedTarget, config };
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, message: 'User config not found.' });
    }
    if (result.alertNotFound) {
      return res.status(404).json({ success: false, message: 'Indicator alert config not found.' });
    }
    if (result.validationError) {
      return res.status(400).json({ success: false, message: result.validationError });
    }

    alertService.syncUserAlerts(
      userId,
      result.config.alerts,
      result.config.watchlist,
      result.config.indicators_config
    );
    return res.json({ success: true, data: result.updatedTarget, alerts: result.config.alerts });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

const toggleAlert = (req, res) => setAlertEnabledState(req, res, null);
const stopAlert = (req, res) => setAlertEnabledState(req, res, false);
const startAlert = (req, res) => setAlertEnabledState(req, res, true);

const acknowledgeAlertHistory = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const eventIds = Array.isArray(req.body?.eventIds) ? new Set(req.body.eventIds.map(String)) : null;

    const result = await sequelize.transaction(async (transaction) => {
      const config = await UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!config) return { notFound: true };

      const currentAlerts = getSafeAlertsColumn(config.alerts, config.watchlist);
      const nextHistory = currentAlerts.history.map((evt) => {
        if (!evt) return evt;
        if (!eventIds || eventIds.has(String(evt.eventId))) {
          return { ...evt, seen: true };
        }
        return evt;
      });

      const nextAlerts = { ...currentAlerts, history: nextHistory };
      config.set('alerts', nextAlerts);
      config.changed('alerts', true);
      await config.save({ transaction });
      return { nextAlerts };
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, message: 'User config not found.' });
    }

    return res.json({ success: true, data: result.nextAlerts });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

const getEngineStatus = (req, res) => {
  return res.json({ success: true, data: alertService.getStatus() });
};

// =========================================================================
// TYPE 2: STOCK-SPECIFIC ALERTS (1 specific stock x multiple indicators)
// Completely independent of Type 1 watchlist-wide alerts.
// =========================================================================

const getStockAlerts = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const user = await User.findByPk(userId, { attributes: ['id'] });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const [config] = await UserConfig.findOrCreate({
      where: { userId },
      defaults: { userId, ...createDefaultUserConfig() },
    });

    const alerts = getSafeAlertsColumn(config.alerts, config.watchlist);
    const activeStockAlertsCount = alerts.stock_alerts.filter(
      (s) => s && s.enabled !== false && s.status !== 'stopped' && s.status !== 'expired'
    ).length;

    const stockRuntimeState = {};
    for (const [k, v] of Object.entries(alerts.runtimeState || {})) {
      if (v && v.alertType === 'stock') stockRuntimeState[k] = v;
    }
    const stockHistory = (alerts.history || []).filter((evt) => evt && evt.alertType === 'stock');

    return res.json({
      success: true,
      data: {
        userId,
        maxStockAlerts: MAX_STOCK_ALERTS,
        maxIndicatorsPerStockAlert: MAX_STOCK_ALERT_INDICATORS,
        stockAlertsCount: alerts.stock_alerts.length,
        activeStockAlertsCount,
        stock_alerts: alerts.stock_alerts,
        runtimeState: stockRuntimeState,
        history: stockHistory,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

const createStockAlert = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const body = { ...(req.body || {}) };
    delete body.userId;

    const symbol = normalizeWatchlistSymbol(body.symbol);
    if (!symbol) {
      return res.status(400).json({ success: false, message: 'symbol is required for a stock-specific alert.' });
    }

    const resolvedAsset = alertService.resolveAlertAsset(symbol, body.exchange);
    if (!resolvedAsset.token && !body.token) {
      return res.status(400).json({ success: false, message: `Unable to resolve market token for symbol "${symbol}".` });
    }

    const rawIndicatorConfigs = Array.isArray(body.alerts_indicator_config)
      ? body.alerts_indicator_config
      : [body];

    const result = await sequelize.transaction(async (transaction) => {
      const user = await User.findByPk(userId, { attributes: ['id'], transaction });
      if (!user) return { notFound: true };

      let config = await UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!config) {
        config = await UserConfig.create({ userId, ...createDefaultUserConfig() }, { transaction });
      }

      const currentAlerts = getSafeAlertsColumn(config.alerts, config.watchlist);
      const targetStockAlertId = body.stockAlertId || body.id || null;
      const existingIdx = targetStockAlertId
        ? currentAlerts.stock_alerts.findIndex((s) => s && s.id === targetStockAlertId)
        : -1;

      if (existingIdx === -1 && currentAlerts.stock_alerts.length >= MAX_STOCK_ALERTS) {
        return {
          validationError: `Maximum ${MAX_STOCK_ALERTS} stock alerts are allowed per user.`,
        };
      }

      const rawExpiresAt = body.expiresAt !== undefined
        ? body.expiresAt
        : (body.expiry !== undefined ? body.expiry : undefined);

      const candidateStockAlert = {
        ...(existingIdx !== -1 ? currentAlerts.stock_alerts[existingIdx] : {}),
        symbol: resolvedAsset.symbol,
        token: body.token ? String(body.token).trim() : resolvedAsset.token,
        exchange: body.exchange ? String(body.exchange).trim().toUpperCase() : resolvedAsset.exchange,
        enabled: body.enabled !== undefined ? body.enabled : (existingIdx !== -1 ? currentAlerts.stock_alerts[existingIdx].enabled : true),
        status: body.status || (body.enabled === false ? 'stopped' : 'active'),
        expiresAt: rawExpiresAt !== undefined ? rawExpiresAt : (existingIdx !== -1 ? currentAlerts.stock_alerts[existingIdx].expiresAt : null),
        ...(body.name !== undefined ? { name: body.name } : {}),
        alerts_indicator_config: rawIndicatorConfigs,
      };

      const validationError = validateStockAlerts([candidateStockAlert]);
      if (validationError) {
        return { validationError };
      }

      const normalizedStockAlert = normalizeStockAlertItem(candidateStockAlert, {
        existingItem: existingIdx !== -1 ? currentAlerts.stock_alerts[existingIdx] : null,
        indicatorsConfig: config.indicators_config,
      });

      const nextStockAlerts = [...currentAlerts.stock_alerts];
      if (existingIdx !== -1) {
        nextStockAlerts[existingIdx] = normalizedStockAlert;
      } else {
        nextStockAlerts.push(normalizedStockAlert);
      }

      const nextRuntimeState = { ...(currentAlerts.runtimeState || {}) };
      if (existingIdx !== -1) {
        const activeIds = new Set(normalizedStockAlert.alerts_indicator_config.map((c) => c.id));
        for (const [rtKey, rtVal] of Object.entries(nextRuntimeState)) {
          if (rtVal && rtVal.alertType === 'stock' && rtVal.stockAlertId === normalizedStockAlert.id && !activeIds.has(rtVal.indicatorConfigId)) {
            delete nextRuntimeState[rtKey];
          }
        }
      }

      const nextAlerts = {
        ...currentAlerts,
        stock_alerts: nextStockAlerts,
        runtimeState: nextRuntimeState,
      };

      config.set('alerts', nextAlerts);
      config.changed('alerts', true);
      await config.save({ transaction });

      return { stockAlert: normalizedStockAlert, config };
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }
    if (result.validationError) {
      return res.status(400).json({ success: false, message: result.validationError });
    }

    alertService.syncUserAlerts(
      userId,
      result.config.alerts,
      result.config.watchlist,
      result.config.indicators_config
    );

    return res.status(201).json({
      success: true,
      message: `Stock alert configured for ${result.stockAlert.symbol} with ${result.stockAlert.alerts_indicator_config.length} indicator(s).`,
      data: result.stockAlert,
      stock_alerts: result.config.alerts.stock_alerts,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

const updateStockAlert = async (req, res) => {
  req.body = { ...(req.body || {}), stockAlertId: req.params?.stockAlertId };
  return createStockAlert(req, res);
};

async function setStockAlertEnabledState(req, res, forcedEnabled = null) {
  try {
    const userId = resolveUserId(req);
    const stockAlertId = String(req.params?.stockAlertId || '').trim();
    const indicatorConfigId = req.params?.id ? String(req.params.id).trim() : null;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }
    if (!stockAlertId) {
      return res.status(400).json({ success: false, message: 'stockAlertId is required.' });
    }

    const result = await sequelize.transaction(async (transaction) => {
      const config = await UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!config) return { notFound: true };

      const currentAlerts = getSafeAlertsColumn(config.alerts, config.watchlist);
      const stkIdx = currentAlerts.stock_alerts.findIndex((s) => s && s.id === stockAlertId);
      if (stkIdx === -1) return { stockAlertNotFound: true };

      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const incomingExpiresRaw = req.body?.expiresAt !== undefined ? req.body.expiresAt : req.body?.expiry;

      const existingStock = currentAlerts.stock_alerts[stkIdx];
      const nextRuntimeState = { ...(currentAlerts.runtimeState || {}) };
      const nextStockAlerts = [...currentAlerts.stock_alerts];
      let updatedTarget = null;

      if (indicatorConfigId) {
        const indIdx = (existingStock.alerts_indicator_config || []).findIndex((c) => c && c.id === indicatorConfigId);
        if (indIdx === -1) return { indicatorNotFound: true };

        const existingInd = existingStock.alerts_indicator_config[indIdx];
        const nextEnabled = forcedEnabled !== null ? Boolean(forcedEnabled) : !existingInd.enabled;

        let nextExpiresAt = existingInd.expiresAt ?? null;
        if (incomingExpiresRaw !== undefined) {
          const parsed = parseExpiresAt(incomingExpiresRaw);
          if (parsed.error) return { validationError: parsed.error };
          nextExpiresAt = parsed.value;
        }
        if (nextEnabled && nextExpiresAt && Date.parse(nextExpiresAt) <= nowMs) {
          return {
            validationError: `Stock indicator alert expired at ${nextExpiresAt}. Provide a future expiresAt or null to restart.`,
          };
        }

        updatedTarget = {
          ...existingInd,
          enabled: nextEnabled,
          status: nextEnabled ? 'active' : (existingInd.status === 'expired' && !nextEnabled ? 'expired' : 'stopped'),
          expiresAt: nextExpiresAt,
          updatedAt: nowIso,
        };

        const nextIndConfigs = [...existingStock.alerts_indicator_config];
        nextIndConfigs[indIdx] = updatedTarget;
        nextStockAlerts[stkIdx] = { ...existingStock, alerts_indicator_config: nextIndConfigs, updatedAt: nowIso };

        if (nextEnabled) {
          for (const [rtKey, rtVal] of Object.entries(nextRuntimeState)) {
            if (rtVal && rtVal.alertType === 'stock' && rtVal.stockAlertId === stockAlertId && rtVal.indicatorConfigId === indicatorConfigId && rtVal.stopped) {
              nextRuntimeState[rtKey] = { ...rtVal, stopped: false, triggerCount: 0 };
            }
          }
        }
      } else {
        const nextEnabled = forcedEnabled !== null ? Boolean(forcedEnabled) : !existingStock.enabled;

        let nextExpiresAt = existingStock.expiresAt ?? null;
        if (incomingExpiresRaw !== undefined) {
          const parsed = parseExpiresAt(incomingExpiresRaw);
          if (parsed.error) return { validationError: parsed.error };
          nextExpiresAt = parsed.value;
        }
        if (nextEnabled && nextExpiresAt && Date.parse(nextExpiresAt) <= nowMs) {
          return {
            validationError: `Stock alert expired at ${nextExpiresAt}. Provide a future expiresAt or null to restart.`,
          };
        }

        updatedTarget = {
          ...existingStock,
          enabled: nextEnabled,
          status: nextEnabled ? 'active' : (existingStock.status === 'expired' && !nextEnabled ? 'expired' : 'stopped'),
          expiresAt: nextExpiresAt,
          updatedAt: nowIso,
        };
        nextStockAlerts[stkIdx] = updatedTarget;

        if (nextEnabled) {
          for (const [rtKey, rtVal] of Object.entries(nextRuntimeState)) {
            if (rtVal && rtVal.alertType === 'stock' && rtVal.stockAlertId === stockAlertId && rtVal.stopped) {
              nextRuntimeState[rtKey] = { ...rtVal, stopped: false, triggerCount: 0 };
            }
          }
        }
      }

      const nextAlerts = {
        ...currentAlerts,
        stock_alerts: nextStockAlerts,
        runtimeState: nextRuntimeState,
      };
      config.set('alerts', nextAlerts);
      config.changed('alerts', true);
      await config.save({ transaction });

      return { updatedTarget, config };
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, message: 'User config not found.' });
    }
    if (result.stockAlertNotFound) {
      return res.status(404).json({ success: false, message: 'Stock alert not found.' });
    }
    if (result.indicatorNotFound) {
      return res.status(404).json({ success: false, message: 'Indicator rule not found inside stock alert.' });
    }
    if (result.validationError) {
      return res.status(400).json({ success: false, message: result.validationError });
    }

    alertService.syncUserAlerts(
      userId,
      result.config.alerts,
      result.config.watchlist,
      result.config.indicators_config
    );
    return res.json({ success: true, data: result.updatedTarget, stock_alerts: result.config.alerts.stock_alerts });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

const toggleStockAlert = (req, res) => setStockAlertEnabledState(req, res, null);
const stopStockAlert = (req, res) => setStockAlertEnabledState(req, res, false);
const startStockAlert = (req, res) => setStockAlertEnabledState(req, res, true);

const deleteStockAlert = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    const stockAlertId = String(req.params?.stockAlertId || '').trim();
    const indicatorConfigId = req.params?.id ? String(req.params.id).trim() : null;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }
    if (!stockAlertId) {
      return res.status(400).json({ success: false, message: 'stockAlertId is required.' });
    }

    const result = await sequelize.transaction(async (transaction) => {
      const config = await UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!config) return { notFound: true };

      const currentAlerts = getSafeAlertsColumn(config.alerts, config.watchlist);
      const stkIdx = currentAlerts.stock_alerts.findIndex((s) => s && s.id === stockAlertId);
      if (stkIdx === -1) return { stockAlertNotFound: true };

      const nextRuntimeState = { ...(currentAlerts.runtimeState || {}) };
      let nextStockAlerts = [...currentAlerts.stock_alerts];

      if (indicatorConfigId) {
        const existingStock = nextStockAlerts[stkIdx];
        const exists = (existingStock.alerts_indicator_config || []).some((c) => c && c.id === indicatorConfigId);
        if (!exists) return { indicatorNotFound: true };

        const remainingInds = existingStock.alerts_indicator_config.filter((c) => c && c.id !== indicatorConfigId);
        if (remainingInds.length === 0) {
          nextStockAlerts = nextStockAlerts.filter((s) => s && s.id !== stockAlertId);
        } else {
          nextStockAlerts[stkIdx] = {
            ...existingStock,
            alerts_indicator_config: remainingInds,
            updatedAt: new Date().toISOString(),
          };
        }

        for (const [rtKey, rtVal] of Object.entries(nextRuntimeState)) {
          if (rtVal && rtVal.alertType === 'stock' && rtVal.stockAlertId === stockAlertId && rtVal.indicatorConfigId === indicatorConfigId) {
            delete nextRuntimeState[rtKey];
          }
        }
      } else {
        nextStockAlerts = nextStockAlerts.filter((s) => s && s.id !== stockAlertId);
        for (const [rtKey, rtVal] of Object.entries(nextRuntimeState)) {
          if (rtVal && rtVal.alertType === 'stock' && rtVal.stockAlertId === stockAlertId) {
            delete nextRuntimeState[rtKey];
          }
        }
      }

      const nextAlerts = {
        ...currentAlerts,
        stock_alerts: nextStockAlerts,
        runtimeState: nextRuntimeState,
      };
      config.set('alerts', nextAlerts);
      config.changed('alerts', true);
      await config.save({ transaction });

      return { config };
    });

    if (result.notFound) {
      return res.status(404).json({ success: false, message: 'User config not found.' });
    }
    if (result.stockAlertNotFound) {
      return res.status(404).json({ success: false, message: 'Stock alert not found.' });
    }
    if (result.indicatorNotFound) {
      return res.status(404).json({ success: false, message: 'Indicator rule not found inside stock alert.' });
    }

    alertService.syncUserAlerts(
      userId,
      result.config.alerts,
      result.config.watchlist,
      result.config.indicators_config
    );

    return res.json({
      success: true,
      message: indicatorConfigId ? 'Indicator rule deleted from stock alert.' : 'Stock alert deleted.',
      data: result.config.alerts.stock_alerts,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};

module.exports = {
  acknowledgeAlertHistory,
  createAlert,
  createStockAlert,
  deleteAlert,
  deleteStockAlert,
  getAlerts,
  getEngineStatus,
  getStockAlerts,
  startAlert,
  startStockAlert,
  stopAlert,
  stopStockAlert,
  toggleAlert,
  toggleStockAlert,
  updateStockAlert,
};
