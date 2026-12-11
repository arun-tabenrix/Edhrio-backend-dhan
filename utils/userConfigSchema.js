'use strict';

const crypto = require('crypto');
const indicatorRegistry = require('../services/indicatorTree/registry');

const MAX_ALERT_INDICATORS = 5;
const MAX_STOCK_ALERTS = 25;
const MAX_STOCK_ALERT_INDICATORS = 20;
const MAX_ALERT_HISTORY = 50;
const ALLOWED_ALERT_OPERATORS = [
  'crosses',
  'crossesAbove',
  'crossesBelow',
  'greaterThan',
  'lessThan',
  'enteringChannel',
  'exitingChannel',
  'insideChannel',
  'outsideChannel',
  'movingUp',
  'movingDown',
  'movingUpPercent',
  'movingDownPercent',
  // Legacy operators kept for backward compatibility
  '>',
  '<',
  '>=',
  '<=',
  'crosses_up',
  'crosses_down',
];
const OPERATOR_ALIAS_MAP = {
  crosses: 'crosses',
  crossing: 'crosses',
  crossesabove: 'crossesAbove',
  crosses_above: 'crossesAbove',
  crossesup: 'crossesAbove',
  crosses_up: 'crossesAbove',
  crossing_up: 'crossesAbove',
  crossesbelow: 'crossesBelow',
  crosses_below: 'crossesBelow',
  crossesdown: 'crossesBelow',
  crosses_down: 'crossesBelow',
  crossing_down: 'crossesBelow',
  greaterthan: 'greaterThan',
  greater_than: 'greaterThan',
  gt: 'greaterThan',
  lessthan: 'lessThan',
  less_than: 'lessThan',
  lt: 'lessThan',
  enteringchannel: 'enteringChannel',
  entering_channel: 'enteringChannel',
  exitingchannel: 'exitingChannel',
  exiting_channel: 'exitingChannel',
  insidechannel: 'insideChannel',
  inside_channel: 'insideChannel',
  outsidechannel: 'outsideChannel',
  outside_channel: 'outsideChannel',
  movingup: 'movingUp',
  moving_up: 'movingUp',
  movingdown: 'movingDown',
  moving_down: 'movingDown',
  movinguppercent: 'movingUpPercent',
  moving_up_percent: 'movingUpPercent',
  movingdownpercent: 'movingDownPercent',
  moving_down_percent: 'movingDownPercent',
  '>': '>',
  '<': '<',
  '>=': '>=',
  '<=': '<=',
};
const CHANNEL_ALERT_OPERATORS = new Set(['enteringChannel', 'exitingChannel', 'insideChannel', 'outsideChannel']);
const MOVING_ALERT_OPERATORS = new Set(['movingUp', 'movingDown', 'movingUpPercent', 'movingDownPercent']);
const ALLOWED_ALERT_TRIGGER_MODES = ['once', 'once_per_bar', 'once_per_bar_close', 'once_per_minute'];
const TRIGGER_MODE_ALIASES = {
  once: 'once',
  only_once: 'once',
  once_per_bar: 'once_per_bar',
  once_per_bar_close: 'once_per_bar_close',
  once_per_minute: 'once_per_minute',
};
const INTERVAL_ALIAS_MAP = {
  '1': 'ONE_MINUTE',
  '1m': 'ONE_MINUTE',
  one_minute: 'ONE_MINUTE',
  '3': 'THREE_MINUTE',
  '3m': 'THREE_MINUTE',
  three_minute: 'THREE_MINUTE',
  '5': 'FIVE_MINUTE',
  '5m': 'FIVE_MINUTE',
  five_minute: 'FIVE_MINUTE',
  '10': 'TEN_MINUTE',
  '10m': 'TEN_MINUTE',
  ten_minute: 'TEN_MINUTE',
  '15': 'FIFTEEN_MINUTE',
  '15m': 'FIFTEEN_MINUTE',
  fifteen_minute: 'FIFTEEN_MINUTE',
  '30': 'THIRTY_MINUTE',
  '30m': 'THIRTY_MINUTE',
  thirty_minute: 'THIRTY_MINUTE',
  '60': 'ONE_HOUR',
  '1h': 'ONE_HOUR',
  one_hour: 'ONE_HOUR',
  day: 'ONE_DAY',
  '1d': 'ONE_DAY',
  d: 'ONE_DAY',
  one_day: 'ONE_DAY',
};

const CONFIG_COLUMNS = [
  'watchlist',
  'indicators_config',
  'charts_config',
  'canvas_config',
  'alerts',
];

const TRADING_PREFERENCES_MAP = {
  watchlists: 'watchlist',
  watchlist_id: 'watchlist',
  watclist_id: 'watchlist',
  activeWatchlistId: 'watchlist',
  watchlist_name: 'watchlist',
  detailsWatchlist: 'watchlist',
  watchlistViewSettings: 'watchlist',
  selectedIndicators: 'indicators_config',
  indicatorConfigs: 'indicators_config',
  indicatorStyles: 'indicators_config',
  indicatorVisibility: 'indicators_config',
  selectedStock: 'charts_config',
  chartConfig: 'charts_config',
  layout: 'charts_config',
  drawings: 'canvas_config',
  alerts_indicator_config: 'alerts',
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function generateWatchlistId() {
  return `wl_${crypto.randomBytes(4).toString('hex')}`;
}

function createDefaultUserConfig() {
  const defaultWatchlistId = generateWatchlistId();
  return {
    watchlist: {
      watchlist_id: defaultWatchlistId,
      watchlist_name: 'Default Watchlist',
      watchlists: [],
      detailsWatchlist: [],
      watchlistViewSettings: {},
    },
    indicators_config: {
      selectedIndicators: [],
      indicatorConfigs: {},
      indicatorStyles: {},
      indicatorVisibility: {},
    },
    charts_config: {
      selectedStock: null,
      chartConfig: {},
      layout: {},
    },
    canvas_config: {
      drawings: [],
    },
    alerts: {
      maxIndicators: MAX_ALERT_INDICATORS,
      watchlist_id: defaultWatchlistId,
      watchlist_name: 'Default Watchlist',
      enabled: true,
      status: 'active',
      expiresAt: null,
      alerts_indicator_config: [],
      stock_alerts: [],
      runtimeState: {},
      history: [],
    },
  };
}

function normalizeWatchlistPayload(rawWatchlist, fallbackDefaults = null) {
  const defaults = fallbackDefaults || createDefaultUserConfig().watchlist;
  const src = isPlainObject(rawWatchlist) ? { ...rawWatchlist } : {};

  const incomingId = src.watchlist_id || src.watclist_id || (src.activeWatchlistId && src.activeWatchlistId !== 'default' ? src.activeWatchlistId : null);
  const watchlistId = (typeof incomingId === 'string' && incomingId.trim())
    ? incomingId.trim()
    : (defaults.watchlist_id || generateWatchlistId());

  const incomingName = src.watchlist_name ?? src.name;
  const watchlistName = (typeof incomingName === 'string' && incomingName.trim())
    ? incomingName.trim()
    : (defaults.watchlist_name || 'Default Watchlist');

  delete src.activeWatchlistId;
  delete src.watclist_id;

  const watchlists = Array.isArray(src.watchlists)
    ? src.watchlists.map((wl) => {
        if (!isPlainObject(wl)) return wl;
        const wlCopy = { ...wl };
        delete wlCopy.watclist_id;
        delete wlCopy.watchlist_id;
        delete wlCopy.watchlist_name;
        return wlCopy;
      })
    : (Array.isArray(defaults.watchlists) ? defaults.watchlists : []);

  return {
    watchlistViewSettings: isPlainObject(src.watchlistViewSettings) ? src.watchlistViewSettings : (defaults.watchlistViewSettings || {}),
    detailsWatchlist: Array.isArray(src.detailsWatchlist) ? src.detailsWatchlist : (defaults.detailsWatchlist || []),
    ...src,
    watchlist_id: watchlistId,
    watchlist_name: watchlistName,
    watchlists,
  };
}

function validateWatchlist(payload) {
  if (!isPlainObject(payload)) {
    return 'watchlist must be a JSON object.';
  }
  if (payload.watchlists !== undefined) {
    if (!Array.isArray(payload.watchlists)) {
      return 'watchlist.watchlists must be an array.';
    }
    for (let i = 0; i < payload.watchlists.length; i++) {
      const wl = payload.watchlists[i];
      if (!isPlainObject(wl)) {
        return `watchlist.watchlists[${i}] must be an object.`;
      }
      if (!Array.isArray(wl.symbols) || wl.symbols.some((s) => typeof s !== 'string' || !s.trim())) {
        return `watchlist.watchlists[${i}].symbols must be an array of non-empty strings.`;
      }
      for (const idField of ['id', 'watchlist_id', 'watclist_id']) {
        if (wl[idField] !== undefined && typeof wl[idField] !== 'string') {
          return `watchlist.watchlists[${i}].${idField} must be a string.`;
        }
      }
      for (const nameField of ['name', 'watchlist_name']) {
        if (wl[nameField] !== undefined && typeof wl[nameField] !== 'string') {
          return `watchlist.watchlists[${i}].${nameField} must be a string.`;
        }
      }
    }
  }
  for (const idField of ['watchlist_id', 'watclist_id', 'activeWatchlistId']) {
    if (payload[idField] !== undefined && payload[idField] !== null && typeof payload[idField] !== 'string') {
      return `watchlist.${idField} must be a string or null.`;
    }
  }
  if (payload.watchlist_name !== undefined && payload.watchlist_name !== null && typeof payload.watchlist_name !== 'string') {
    return 'watchlist.watchlist_name must be a string or null.';
  }
  if (payload.detailsWatchlist !== undefined && !Array.isArray(payload.detailsWatchlist)) {
    return 'watchlist.detailsWatchlist must be an array.';
  }
  if (payload.watchlistViewSettings !== undefined && !isPlainObject(payload.watchlistViewSettings)) {
    return 'watchlist.watchlistViewSettings must be an object.';
  }
  return null;
}

function validateIndicatorsConfig(payload) {
  if (!isPlainObject(payload)) {
    return 'indicators_config must be a JSON object.';
  }
  if (payload.selectedIndicators !== undefined) {
    if (!Array.isArray(payload.selectedIndicators)) {
      return 'indicators_config.selectedIndicators must be an array.';
    }
    for (let i = 0; i < payload.selectedIndicators.length; i++) {
      const item = payload.selectedIndicators[i];
      if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim() || typeof item.type !== 'string' || !item.type.trim()) {
        return `indicators_config.selectedIndicators[${i}] must be an object with non-empty string "id" and "type".`;
      }
    }
  }
  for (const mapKey of ['indicatorConfigs', 'indicatorStyles', 'indicatorVisibility']) {
    if (payload[mapKey] !== undefined && !isPlainObject(payload[mapKey])) {
      return `indicators_config.${mapKey} must be an object.`;
    }
  }
  if (payload.indicatorConfigs !== undefined) {
    for (const [key, cfg] of Object.entries(payload.indicatorConfigs)) {
      if (!isPlainObject(cfg)) {
        return `indicators_config.indicatorConfigs["${key}"] must be an object.`;
      }
    }
  }
  if (payload.indicatorStyles !== undefined) {
    for (const [key, style] of Object.entries(payload.indicatorStyles)) {
      if (!isPlainObject(style)) {
        return `indicators_config.indicatorStyles["${key}"] must be an object.`;
      }
    }
  }
  return null;
}

function validateChartsConfig(payload) {
  if (!isPlainObject(payload)) {
    return 'charts_config must be a JSON object.';
  }
  if (payload.selectedStock !== undefined && payload.selectedStock !== null) {
    if (!isPlainObject(payload.selectedStock)) {
      return 'charts_config.selectedStock must be an object or null.';
    }
    for (const field of ['name', 'token', 'segment', 'exchange']) {
      if (payload.selectedStock[field] !== undefined && typeof payload.selectedStock[field] !== 'string') {
        return `charts_config.selectedStock.${field} must be a string.`;
      }
    }
  }
  if (payload.chartConfig !== undefined && !isPlainObject(payload.chartConfig)) {
    return 'charts_config.chartConfig must be an object.';
  }
  if (payload.layout !== undefined) {
    if (!isPlainObject(payload.layout)) {
      return 'charts_config.layout must be an object.';
    }
    for (const numField of ['sidePanelWidth', 'watchlistOverviewHeight']) {
      if (
        payload.layout[numField] !== undefined &&
        (typeof payload.layout[numField] !== 'number' || !Number.isFinite(payload.layout[numField]) || payload.layout[numField] < 0)
      ) {
        return `charts_config.layout.${numField} must be a non-negative finite number.`;
      }
    }
  }
  return null;
}

function validateCanvasConfig(payload) {
  if (!isPlainObject(payload)) {
    return 'canvas_config must be a JSON object.';
  }
  if (payload.drawings !== undefined) {
    if (!Array.isArray(payload.drawings)) {
      return 'canvas_config.drawings must be an array.';
    }
    for (let i = 0; i < payload.drawings.length; i++) {
      if (!isPlainObject(payload.drawings[i])) {
        return `canvas_config.drawings[${i}] must be a JSON object.`;
      }
    }
  }
  return null;
}

function normalizeWatchlistSymbol(symbol) {
  return String(symbol || '').trim().toUpperCase().replace(/-EQ$/, '');
}

function extractWatchlistSymbols(watchlistConfig, targetWatchlistId = null) {
  const symbols = new Set();
  if (!isPlainObject(watchlistConfig)) return symbols;

  const targetId = targetWatchlistId ? String(targetWatchlistId).trim() : null;
  const topLevelId = watchlistConfig.watchlist_id || watchlistConfig.watclist_id || null;

  let matchedSpecificSubWatchlist = false;
  if (targetId && targetId !== topLevelId && Array.isArray(watchlistConfig.watchlists)) {
    for (const wl of watchlistConfig.watchlists) {
      if (!isPlainObject(wl) || !Array.isArray(wl.symbols)) continue;
      const wlId = wl.watchlist_id || wl.watclist_id || wl.id || null;
      if (wlId && String(wlId).trim() === targetId) {
        matchedSpecificSubWatchlist = true;
        for (const sym of wl.symbols) {
          const normalized = normalizeWatchlistSymbol(sym);
          if (normalized) symbols.add(normalized);
        }
      }
    }
  }

  if (!matchedSpecificSubWatchlist) {
    if (Array.isArray(watchlistConfig.watchlists)) {
      for (const wl of watchlistConfig.watchlists) {
        if (!isPlainObject(wl) || !Array.isArray(wl.symbols)) continue;
        for (const sym of wl.symbols) {
          const normalized = normalizeWatchlistSymbol(sym);
          if (normalized) symbols.add(normalized);
        }
      }
    }

    if (Array.isArray(watchlistConfig.detailsWatchlist)) {
      for (const entry of watchlistConfig.detailsWatchlist) {
        const raw = typeof entry === 'string'
          ? entry
          : (entry?.symbol || entry?.name || entry?.tradingSymbol || '');
        const normalized = normalizeWatchlistSymbol(raw);
        if (normalized) symbols.add(normalized);
      }
    }
  }

  return symbols;
}

function normalizeAlertInterval(interval) {
  const key = String(interval || 'FIVE_MINUTE').trim().toLowerCase();
  return INTERVAL_ALIAS_MAP[key] || String(interval || 'FIVE_MINUTE').trim().toUpperCase() || 'FIVE_MINUTE';
}

function resolveAlertIndicator(rawIndicator) {
  const text = String(rawIndicator || '').trim();
  if (!text) return null;

  const upper = text.toUpperCase();
  if (upper === 'PRICE' || upper === 'LTP') {
    return {
      id: 'PRICE',
      name: 'Price (LTP)',
      defaultParams: {},
      outputKeys: ['price'],
      primaryValueKey: 'price',
    };
  }

  return indicatorRegistry.get(text) || null;
}

function normalizeTriggerMode(rawMode) {
  if (rawMode === undefined || rawMode === null || rawMode === '') {
    return 'once_per_bar';
  }
  const key = String(rawMode).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return TRIGGER_MODE_ALIASES[key] || null;
}

function normalizeAlertOperator(rawOperator) {
  if (rawOperator === undefined || rawOperator === null || rawOperator === '') {
    return null;
  }
  const trimmed = String(rawOperator).trim();
  if (OPERATOR_ALIAS_MAP[trimmed]) {
    return OPERATOR_ALIAS_MAP[trimmed];
  }
  const normalizedKey = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  return OPERATOR_ALIAS_MAP[normalizedKey] || OPERATOR_ALIAS_MAP[normalizedKey.replace(/_/g, '')] || null;
}

function extractChannelBounds(item = {}, base = {}) {
  const arrValue = Array.isArray(item.value) ? item.value : (Array.isArray(base.value) ? base.value : null);
  const rawLower =
    item.lowerValue ??
    item.lowerBound ??
    item.lower ??
    item.minValue ??
    (arrValue ? arrValue[0] : undefined) ??
    base.lowerValue;
  const rawUpper =
    item.upperValue ??
    item.upperBound ??
    item.upper ??
    item.maxValue ??
    (arrValue ? arrValue[1] : undefined) ??
    base.upperValue;
  return { rawLower, rawUpper };
}

function parseExpiresAt(rawValue, fieldName = 'expiresAt') {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return { value: null, error: null };
  }

  let dt = null;
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      return { value: null, error: `${fieldName} must be a valid date and time.` };
    }
    const ms = rawValue < 10000000000 ? rawValue * 1000 : rawValue;
    dt = new Date(ms);
  } else if (rawValue instanceof Date) {
    dt = rawValue;
  } else if (typeof rawValue === 'string') {
    const text = rawValue.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      dt = new Date(`${text}T23:59:59+05:30`);
    } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(text)) {
      const normalized = text.includes('T') ? text : text.replace(' ', 'T');
      dt = new Date(`${normalized}+05:30`);
    } else if (!text.includes('T') && !text.includes('Z') && !/[+-]\d{2}:?\d{2}$/.test(text)) {
      dt = new Date(`${text} +05:30`);
    } else {
      dt = new Date(text);
    }
  } else {
    return { value: null, error: `${fieldName} must be a valid ISO date/time string or null.` };
  }

  if (!dt || Number.isNaN(dt.getTime())) {
    return { value: null, error: `${fieldName} "${rawValue}" is not a valid date and time.` };
  }

  return { value: dt.toISOString(), error: null };
}

function normalizeAlertIndicatorConfigItem(rawItem, { existingItem = null, indicatorsConfig = null } = {}) {
  const nowIso = new Date().toISOString();
  const base = isPlainObject(existingItem) ? existingItem : {};
  const item = isPlainObject(rawItem) ? rawItem : {};

  const indicatorInput = item.indicator ?? item.type ?? base.indicator;
  const indicatorDef = resolveAlertIndicator(indicatorInput);
  const canonicalIndicator = indicatorDef ? indicatorDef.id : String(indicatorInput || '').trim().toUpperCase();

  const indicatorId = item.indicatorId !== undefined
    ? (item.indicatorId ? String(item.indicatorId).trim() : null)
    : (base.indicatorId || null);

  let savedIndicatorParams = {};
  if (indicatorId && isPlainObject(indicatorsConfig?.indicatorConfigs?.[indicatorId])) {
    savedIndicatorParams = indicatorsConfig.indicatorConfigs[indicatorId];
  } else if (isPlainObject(indicatorsConfig?.indicatorConfigs?.[canonicalIndicator])) {
    savedIndicatorParams = indicatorsConfig.indicatorConfigs[canonicalIndicator];
  }

  const resolvedParams = {
    ...(indicatorDef?.defaultParams || {}),
    ...savedIndicatorParams,
    ...(isPlainObject(base.params) ? base.params : {}),
    ...(isPlainObject(item.params) ? item.params : {}),
  };

  const rawTriggerMode = item.triggerMode ?? item.triggerType ?? base.triggerMode;
  const triggerMode = normalizeTriggerMode(rawTriggerMode) || 'once_per_bar';
  const enabled = item.enabled !== undefined
    ? Boolean(item.enabled)
    : (item.active !== undefined ? Boolean(item.active) : (base.enabled !== undefined ? Boolean(base.enabled) : true));
  const status = item.status || (enabled ? 'active' : 'stopped');

  const rawExpiresAt = item.expiresAt !== undefined
    ? item.expiresAt
    : (item.expiry !== undefined ? item.expiry : (base.expiresAt ?? null));
  const { value: expiresAt } = parseExpiresAt(rawExpiresAt);

  const interval = normalizeAlertInterval(item.interval ?? base.interval ?? 'FIVE_MINUTE');
  const outputKey = String(item.outputKey ?? base.outputKey ?? indicatorDef?.primaryValueKey ?? 'value').trim();
  const rawOperator = item.operator ?? item.condition ?? base.operator ?? '';
  const operator = normalizeAlertOperator(rawOperator) || String(rawOperator).trim();
  const isChannel = CHANNEL_ALERT_OPERATORS.has(operator);
  const isMoving = MOVING_ALERT_OPERATORS.has(operator);

  const { rawLower, rawUpper } = extractChannelBounds(item, base);
  const lowerValue = isChannel && rawLower !== undefined && rawLower !== null && rawLower !== '' ? Number(rawLower) : null;
  const upperValue = isChannel && rawUpper !== undefined && rawUpper !== null && rawUpper !== '' ? Number(rawUpper) : null;
  const rawThreshold = item.value !== undefined && !Array.isArray(item.value) ? item.value : base.value;
  const threshold = isChannel
    ? null
    : (rawThreshold !== undefined && rawThreshold !== null && rawThreshold !== '' ? Number(rawThreshold) : null);

  const rawLookback = item.lookbackBars ?? item.bars ?? base.lookbackBars;
  const lookbackBars = isMoving
    ? (Number.isInteger(Number(rawLookback)) && Number(rawLookback) >= 1 ? Number(rawLookback) : 1)
    : undefined;

  const defaultName = isChannel
    ? `${canonicalIndicator} (${interval}) ${operator} [${lowerValue}, ${upperValue}]`
    : `${canonicalIndicator} (${interval}) ${operator} ${threshold}`;

  return {
    id: String(item.id || base.id || `ind_cfg_${crypto.randomUUID().slice(0, 8)}`),
    indicatorId,
    indicator: canonicalIndicator,
    interval,
    params: resolvedParams,
    outputKey,
    operator,
    value: threshold,
    ...(isChannel ? { lowerValue, upperValue } : {}),
    ...(isMoving ? { lookbackBars } : {}),
    triggerMode,
    expiresAt,
    enabled,
    status,
    name: item.name !== undefined
      ? String(item.name).trim()
      : (base.name || defaultName),
    createdAt: base.createdAt || item.createdAt || nowIso,
    updatedAt: nowIso,
  };
}

function normalizeStockAlertItem(rawItem, { existingItem = null, indicatorsConfig = null } = {}) {
  const nowIso = new Date().toISOString();
  const base = isPlainObject(existingItem) ? existingItem : {};
  const item = isPlainObject(rawItem) ? rawItem : {};

  const symbol = normalizeWatchlistSymbol(item.symbol ?? base.symbol);
  const isCommodity = symbol === 'GOLD' || symbol === 'SILVER';
  const exchange = String(item.exchange ?? base.exchange ?? (isCommodity ? 'MCX' : 'NSE')).trim().toUpperCase();
  const token = item.token !== undefined
    ? (item.token ? String(item.token).trim() : null)
    : (base.token || null);

  const enabled = item.enabled !== undefined
    ? Boolean(item.enabled)
    : (item.active !== undefined ? Boolean(item.active) : (base.enabled !== undefined ? Boolean(base.enabled) : true));
  const status = item.status || (enabled ? 'active' : 'stopped');

  const rawExpiresAt = item.expiresAt !== undefined
    ? item.expiresAt
    : (item.expiry !== undefined ? item.expiry : (base.expiresAt ?? null));
  const { value: expiresAt } = parseExpiresAt(rawExpiresAt);

  const existingById = new Map(
    (Array.isArray(base.alerts_indicator_config) ? base.alerts_indicator_config : []).map((c) => [c.id, c])
  );
  const sourceConfigs = Array.isArray(item.alerts_indicator_config)
    ? item.alerts_indicator_config
    : (Array.isArray(base.alerts_indicator_config) ? base.alerts_indicator_config : []);

  return {
    id: String(item.id || base.id || `stk_alt_${crypto.randomUUID().slice(0, 8)}`),
    alertType: 'stock',
    symbol,
    token,
    exchange,
    enabled,
    status,
    expiresAt,
    name: item.name !== undefined
      ? String(item.name).trim()
      : (base.name || `${symbol} Alert`),
    alerts_indicator_config: sourceConfigs
      .slice(0, MAX_STOCK_ALERT_INDICATORS)
      .map((cfg) => normalizeAlertIndicatorConfigItem(cfg, {
        existingItem: cfg?.id ? existingById.get(cfg.id) : null,
        indicatorsConfig,
      })),
    createdAt: base.createdAt || item.createdAt || nowIso,
    updatedAt: nowIso,
  };
}

function validateIndicatorConfigList(configs, fieldPrefix, { maxItems = MAX_ALERT_INDICATORS, requireNonEmpty = false } = {}) {
  if (!Array.isArray(configs)) {
    return `${fieldPrefix} must be an array.`;
  }
  if (requireNonEmpty && configs.length === 0) {
    return `${fieldPrefix} must contain at least one indicator rule.`;
  }
  if (configs.length > maxItems) {
    return `Maximum ${maxItems} indicators are allowed in ${fieldPrefix}.`;
  }

  const seenIds = new Set();
  for (let i = 0; i < configs.length; i++) {
    const item = configs[i];
    const itemPath = `${fieldPrefix}[${i}]`;
    if (!isPlainObject(item)) {
      return `${itemPath} must be a JSON object.`;
    }

    const rawIndicator = item.indicator ?? item.type;
    if (typeof rawIndicator !== 'string' || !rawIndicator.trim()) {
      return `${itemPath}.indicator must be a non-empty string.`;
    }
    const indicatorDef = resolveAlertIndicator(rawIndicator);
    if (!indicatorDef) {
      return `${itemPath}.indicator "${rawIndicator}" is not a supported indicator.`;
    }

    if (item.params !== undefined && !isPlainObject(item.params)) {
      return `${itemPath}.params must be a JSON object.`;
    }

    if (item.outputKey !== undefined && (typeof item.outputKey !== 'string' || !item.outputKey.trim())) {
      return `${itemPath}.outputKey must be a non-empty string.`;
    }

    const rawOp = item.operator ?? item.condition;
    const canonicalOperator = normalizeAlertOperator(rawOp);
    if (!canonicalOperator) {
      return `${itemPath}.operator must be one of: ${ALLOWED_ALERT_OPERATORS.join(', ')}.`;
    }

    if (CHANNEL_ALERT_OPERATORS.has(canonicalOperator)) {
      const { rawLower, rawUpper } = extractChannelBounds(item);
      const lowerNum = Number(rawLower);
      const upperNum = Number(rawUpper);
      if (
        rawLower === undefined || rawLower === null || rawLower === '' || !Number.isFinite(lowerNum) ||
        rawUpper === undefined || rawUpper === null || rawUpper === '' || !Number.isFinite(upperNum)
      ) {
        return `${itemPath}.lowerValue and ${itemPath}.upperValue must both be finite numbers for "${canonicalOperator}".`;
      }
      if (lowerNum > upperNum) {
        return `${itemPath}.lowerValue (${lowerNum}) must be less than or equal to ${itemPath}.upperValue (${upperNum}).`;
      }
    } else {
      const threshold = Number(item.value);
      if (item.value === undefined || item.value === null || item.value === '' || !Number.isFinite(threshold)) {
        return `${itemPath}.value must be a finite number.`;
      }
      if (MOVING_ALERT_OPERATORS.has(canonicalOperator)) {
        if (threshold < 0) {
          return `${itemPath}.value must be non-negative (>= 0) for "${canonicalOperator}".`;
        }
        const rawLookback = item.lookbackBars ?? item.bars;
        if (rawLookback !== undefined && rawLookback !== null && rawLookback !== '') {
          const lbNum = Number(rawLookback);
          if (!Number.isInteger(lbNum) || lbNum < 1 || lbNum > 200) {
            return `${itemPath}.lookbackBars must be an integer between 1 and 200.`;
          }
        }
      }
    }

    const rawTriggerMode = item.triggerMode ?? item.triggerType;
    if (!normalizeTriggerMode(rawTriggerMode)) {
      const looksLikeOperator = Boolean(normalizeAlertOperator(rawTriggerMode));
      return looksLikeOperator
        ? `${itemPath}.triggerMode controls firing frequency (${ALLOWED_ALERT_TRIGGER_MODES.join(', ')}); pass "${rawTriggerMode}" in ${itemPath}.operator.`
        : `${itemPath}.triggerMode must be one of: ${ALLOWED_ALERT_TRIGGER_MODES.join(', ')}.`;
    }

    const rawItemExpires = item.expiresAt !== undefined ? item.expiresAt : item.expiry;
    if (rawItemExpires !== undefined) {
      const { value: parsedItemExpires, error: itemExpErr } = parseExpiresAt(
        rawItemExpires,
        `${itemPath}.expiresAt`
      );
      if (itemExpErr) return itemExpErr;
      if (
        parsedItemExpires &&
        item.enabled !== false &&
        item.status !== 'stopped' &&
        item.status !== 'expired' &&
        Date.parse(parsedItemExpires) <= Date.now()
      ) {
        return `${itemPath}.expiresAt must be a future date and time.`;
      }
    }

    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
      return `${itemPath}.enabled must be a boolean.`;
    }

    if (item.id !== undefined) {
      const idStr = String(item.id).trim();
      if (!idStr) {
        return `${itemPath}.id must be a non-empty string.`;
      }
      if (seenIds.has(idStr)) {
        return `Duplicate id "${idStr}" in ${fieldPrefix}.`;
      }
      seenIds.add(idStr);
    }
  }

  return null;
}

function validateStockAlerts(stockAlerts) {
  if (!Array.isArray(stockAlerts)) {
    return 'alerts.stock_alerts must be an array.';
  }
  if (stockAlerts.length > MAX_STOCK_ALERTS) {
    return `Maximum ${MAX_STOCK_ALERTS} stock alerts are allowed per user.`;
  }

  const seenIds = new Set();
  for (let i = 0; i < stockAlerts.length; i++) {
    const entry = stockAlerts[i];
    const path = `alerts.stock_alerts[${i}]`;
    if (!isPlainObject(entry)) {
      return `${path} must be a JSON object.`;
    }

    const symbol = normalizeWatchlistSymbol(entry.symbol);
    if (!symbol) {
      return `${path}.symbol must be a non-empty string.`;
    }

    if (entry.exchange !== undefined && (typeof entry.exchange !== 'string' || !entry.exchange.trim())) {
      return `${path}.exchange must be a non-empty string.`;
    }

    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      return `${path}.enabled must be a boolean.`;
    }

    const rawExpires = entry.expiresAt !== undefined ? entry.expiresAt : entry.expiry;
    if (rawExpires !== undefined) {
      const { value: parsedExp, error: expErr } = parseExpiresAt(rawExpires, `${path}.expiresAt`);
      if (expErr) return expErr;
      if (
        parsedExp &&
        entry.enabled !== false &&
        entry.status !== 'stopped' &&
        entry.status !== 'expired' &&
        Date.parse(parsedExp) <= Date.now()
      ) {
        return `${path}.expiresAt must be a future date and time.`;
      }
    }

    if (entry.id !== undefined) {
      const idStr = String(entry.id).trim();
      if (!idStr) {
        return `${path}.id must be a non-empty string.`;
      }
      if (seenIds.has(idStr)) {
        return `Duplicate id "${idStr}" in alerts.stock_alerts.`;
      }
      seenIds.add(idStr);
    }

    if (entry.alerts_indicator_config !== undefined) {
      const listErr = validateIndicatorConfigList(
        entry.alerts_indicator_config,
        `${path}.alerts_indicator_config`,
        { maxItems: MAX_STOCK_ALERT_INDICATORS, requireNonEmpty: true }
      );
      if (listErr) return listErr;
    } else {
      return `${path}.alerts_indicator_config is required and must contain at least one indicator rule.`;
    }
  }

  return null;
}

function validateAlerts(payload, options = {}) {
  if (!isPlainObject(payload)) {
    return 'alerts must be a JSON object.';
  }

  if (payload.maxIndicators !== undefined && Number(payload.maxIndicators) !== MAX_ALERT_INDICATORS) {
    return `alerts.maxIndicators is fixed at ${MAX_ALERT_INDICATORS}.`;
  }

  for (const idField of ['watchlist_id', 'watclist_id']) {
    if (payload[idField] !== undefined && payload[idField] !== null && typeof payload[idField] !== 'string') {
      return `alerts.${idField} must be a string or null.`;
    }
  }

  if (payload.watchlist_name !== undefined && payload.watchlist_name !== null && typeof payload.watchlist_name !== 'string') {
    return 'alerts.watchlist_name must be a string or null.';
  }

  if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') {
    return 'alerts.enabled must be a boolean.';
  }

  const rawTopExpires = payload.expiresAt !== undefined ? payload.expiresAt : payload.expiry;
  if (rawTopExpires !== undefined) {
    const { value: parsedTopExpires, error: topExpErr } = parseExpiresAt(rawTopExpires, 'alerts.expiresAt');
    if (topExpErr) return topExpErr;
    if (
      parsedTopExpires &&
      payload.enabled !== false &&
      payload.status !== 'stopped' &&
      payload.status !== 'expired' &&
      Date.parse(parsedTopExpires) <= Date.now()
    ) {
      return 'alerts.expiresAt must be a future date and time.';
    }
  }

  if (payload.history !== undefined && !Array.isArray(payload.history)) {
    return 'alerts.history must be an array.';
  }

  if (payload.runtimeState !== undefined && !isPlainObject(payload.runtimeState)) {
    return 'alerts.runtimeState must be a JSON object.';
  }

  if (payload.alerts_indicator_config !== undefined) {
    if (options.requireNonEmptyWatchlist && options.watchlistSymbols instanceof Set && options.watchlistSymbols.size === 0) {
      return 'Your watchlist has no stocks. Add at least one stock to your watchlist before configuring alerts.';
    }
    const listErr = validateIndicatorConfigList(
      payload.alerts_indicator_config,
      'alerts.alerts_indicator_config',
      { maxItems: MAX_ALERT_INDICATORS }
    );
    if (listErr) return listErr;
  }

  if (payload.stock_alerts !== undefined) {
    const stockErr = validateStockAlerts(payload.stock_alerts);
    if (stockErr) return stockErr;
  }

  return null;
}

const VALIDATORS = {
  watchlist: validateWatchlist,
  indicators_config: validateIndicatorsConfig,
  charts_config: validateChartsConfig,
  canvas_config: validateCanvasConfig,
  alerts: validateAlerts,
};

/**
 * Extracts and validates partial column updates from PATCH /api/user-config/:user_id.
 * Accepts any mix of:
 *   1. Column objects: watchlist, indicators_config, charts_config, canvas_config, alerts
 *   2. A nested tradingPreferences object
 *   3. Flat preference keys directly at root
 */
function parsePatchBody(body) {
  if (!isPlainObject(body)) {
    return { error: 'Request body must be a JSON object.' };
  }

  const flatPreferenceKeys = Object.keys(TRADING_PREFERENCES_MAP);
  const allowedTopLevel = new Set([...CONFIG_COLUMNS, 'tradingPreferences', ...flatPreferenceKeys]);
  const unknownKeys = Object.keys(body).filter((k) => !allowedTopLevel.has(k));
  if (unknownKeys.length > 0) {
    return {
      error: `Unsupported field(s): ${unknownKeys.join(', ')}. Allowed columns: ${CONFIG_COLUMNS.join(', ')}, tradingPreferences, or flat keys (${flatPreferenceKeys.join(', ')}).`,
    };
  }

  const updates = {};
  const assignFlatKey = (key, val) => {
    const targetColumn = TRADING_PREFERENCES_MAP[key];
    if (!targetColumn) {
      return `Unsupported preference key: ${key}.`;
    }
    updates[targetColumn] = updates[targetColumn] || {};
    const mappedKey = (key === 'watclist_id' || key === 'activeWatchlistId') ? 'watchlist_id' : key;
    updates[targetColumn][mappedKey] = val;
    return null;
  };

  if (body.tradingPreferences !== undefined) {
    if (!isPlainObject(body.tradingPreferences)) {
      return { error: 'tradingPreferences must be a JSON object.' };
    }
    for (const [key, val] of Object.entries(body.tradingPreferences)) {
      const err = assignFlatKey(key, val);
      if (err) return { error: err };
    }
  }

  for (const key of flatPreferenceKeys) {
    if (body[key] !== undefined) {
      assignFlatKey(key, body[key]);
    }
  }

  for (const col of CONFIG_COLUMNS) {
    if (body[col] !== undefined) {
      if (!isPlainObject(body[col])) {
        return { error: `${col} must be a JSON object.` };
      }
      updates[col] = { ...(updates[col] || {}), ...body[col] };
    }
  }

  if (Object.keys(updates).length === 0) {
    return { error: `At least one config field (${CONFIG_COLUMNS.join(', ')}) must be provided.` };
  }

  for (const [col, value] of Object.entries(updates)) {
    const err = VALIDATORS[col](value);
    if (err) return { error: err };
  }

  return { updates };
}

function mergeColumnValue(column, existingValue, incomingValue, replace = false, context = {}) {
  const defaults = createDefaultUserConfig()[column];
  if (column === 'watchlist') {
    const base = isPlainObject(existingValue) ? existingValue : {};
    const rawCombined = replace
      ? { ...defaults, ...incomingValue }
      : { ...defaults, ...base, ...incomingValue };
    return normalizeWatchlistPayload(rawCombined, defaults);
  }

  if (replace && column !== 'alerts') {
    return { ...defaults, ...incomingValue };
  }

  const base = isPlainObject(existingValue) ? existingValue : {};
  const merged = replace ? { ...defaults, ...incomingValue } : { ...defaults, ...base, ...incomingValue };

  if (column === 'charts_config') {
    for (const nestedKey of ['chartConfig', 'layout']) {
      if (isPlainObject(incomingValue[nestedKey]) && isPlainObject(base[nestedKey])) {
        merged[nestedKey] = { ...base[nestedKey], ...incomingValue[nestedKey] };
      }
    }
  }

  if (column === 'alerts') {
    const existingConfigsById = new Map(
      (Array.isArray(base.alerts_indicator_config) ? base.alerts_indicator_config : []).map((c) => [c.id, c])
    );
    const sourceConfigs = incomingValue.alerts_indicator_config !== undefined
      ? incomingValue.alerts_indicator_config
      : (replace ? [] : (Array.isArray(base.alerts_indicator_config) ? base.alerts_indicator_config : []));
    const sourceHistory = incomingValue.history !== undefined
      ? incomingValue.history
      : (replace ? [] : (Array.isArray(base.history) ? base.history : []));
    const sourceRuntime = incomingValue.runtimeState !== undefined
      ? incomingValue.runtimeState
      : (replace ? {} : (isPlainObject(base.runtimeState) ? base.runtimeState : {}));

    const effectiveWatchlist = context.watchlistConfig;
    const incomingWlId = incomingValue.watchlist_id || incomingValue.watclist_id;
    const watchlistId = incomingWlId
      ? String(incomingWlId).trim()
      : (base.watchlist_id || effectiveWatchlist?.watchlist_id || defaults.watchlist_id);
    const watchlistName = incomingValue.watchlist_name
      ? String(incomingValue.watchlist_name).trim()
      : (base.watchlist_name || effectiveWatchlist?.watchlist_name || defaults.watchlist_name);

    const enabled = incomingValue.enabled !== undefined
      ? Boolean(incomingValue.enabled)
      : (base.enabled !== undefined ? Boolean(base.enabled) : true);
    const status = incomingValue.status || (enabled ? 'active' : 'stopped');
    const rawExpiresAt = incomingValue.expiresAt !== undefined
      ? incomingValue.expiresAt
      : (incomingValue.expiry !== undefined ? incomingValue.expiry : (base.expiresAt ?? null));
    const { value: expiresAt } = parseExpiresAt(rawExpiresAt);

    delete merged.watclist_id;
    delete merged.expiry;

    const existingStockAlertsById = new Map(
      (Array.isArray(base.stock_alerts) ? base.stock_alerts : []).map((s) => [s.id, s])
    );
    const sourceStockAlerts = incomingValue.stock_alerts !== undefined
      ? incomingValue.stock_alerts
      : (replace ? [] : (Array.isArray(base.stock_alerts) ? base.stock_alerts : []));

    merged.maxIndicators = MAX_ALERT_INDICATORS;
    merged.watchlist_id = watchlistId;
    merged.watchlist_name = watchlistName;
    merged.enabled = enabled;
    merged.status = status;
    merged.expiresAt = expiresAt;
    merged.alerts_indicator_config = sourceConfigs
      .slice(0, MAX_ALERT_INDICATORS)
      .map((item) => normalizeAlertIndicatorConfigItem(item, {
        existingItem: item?.id ? existingConfigsById.get(item.id) : null,
        indicatorsConfig: context.indicatorsConfig || null,
      }));
    merged.stock_alerts = sourceStockAlerts
      .slice(0, MAX_STOCK_ALERTS)
      .map((stk) => normalizeStockAlertItem(stk, {
        existingItem: stk?.id ? existingStockAlertsById.get(stk.id) : null,
        indicatorsConfig: context.indicatorsConfig || null,
      }));
    merged.runtimeState = isPlainObject(sourceRuntime) ? sourceRuntime : {};
    merged.history = Array.isArray(sourceHistory) ? sourceHistory.slice(0, MAX_ALERT_HISTORY) : [];
  }

  return merged;
}

module.exports = {
  ALLOWED_ALERT_OPERATORS,
  ALLOWED_ALERT_TRIGGER_MODES,
  CHANNEL_ALERT_OPERATORS,
  CONFIG_COLUMNS,
  MAX_ALERT_HISTORY,
  MAX_ALERT_INDICATORS,
  MAX_STOCK_ALERTS,
  MAX_STOCK_ALERT_INDICATORS,
  MOVING_ALERT_OPERATORS,
  createDefaultUserConfig,
  extractChannelBounds,
  extractWatchlistSymbols,
  generateWatchlistId,
  mergeColumnValue,
  normalizeAlertIndicatorConfigItem,
  normalizeAlertInterval,
  normalizeAlertOperator,
  normalizeStockAlertItem,
  normalizeTriggerMode,
  normalizeWatchlistPayload,
  normalizeWatchlistSymbol,
  parseExpiresAt,
  parsePatchBody,
  resolveAlertIndicator,
  validateAlerts,
  validateIndicatorConfigList,
  validateStockAlerts,
};
