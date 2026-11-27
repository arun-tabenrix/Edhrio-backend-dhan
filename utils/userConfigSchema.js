'use strict';

const CONFIG_COLUMNS = [
  'watchlist',
  'indicators_config',
  'charts_config',
  'canvas_config',
];

const TRADING_PREFERENCES_MAP = {
  watchlists: 'watchlist',
  activeWatchlistId: 'watchlist',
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
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function createDefaultUserConfig() {
  return {
    watchlist: {
      watchlists: [],
      activeWatchlistId: 'default',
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
      if (wl.id !== undefined && typeof wl.id !== 'string') {
        return `watchlist.watchlists[${i}].id must be a string.`;
      }
      if (wl.name !== undefined && typeof wl.name !== 'string') {
        return `watchlist.watchlists[${i}].name must be a string.`;
      }
    }
  }
  if (
    payload.activeWatchlistId !== undefined &&
    payload.activeWatchlistId !== null &&
    typeof payload.activeWatchlistId !== 'string'
  ) {
    return 'watchlist.activeWatchlistId must be a string or null.';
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

const VALIDATORS = {
  watchlist: validateWatchlist,
  indicators_config: validateIndicatorsConfig,
  charts_config: validateChartsConfig,
  canvas_config: validateCanvasConfig,
};

/**
 * Extracts and validates partial column updates from PATCH /api/user-config/:user_id.
 * Accepts any mix of:
 *   1. Column objects: watchlist, indicators_config, charts_config, canvas_config
 *   2. A nested tradingPreferences object
 *   3. Flat preference keys directly at root (e.g., watchlists, selectedIndicators, chartConfig)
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
    updates[targetColumn][key] = val;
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

/**
 * Merges incoming column fields into existing column data while keeping
 * charts_config nested objects (chartConfig, layout) patch-friendly.
 */
function mergeColumnValue(column, existingValue, incomingValue, replace = false) {
  const defaults = createDefaultUserConfig()[column];
  if (replace) {
    return { ...defaults, ...incomingValue };
  }

  const base = isPlainObject(existingValue) ? existingValue : {};
  const merged = { ...defaults, ...base, ...incomingValue };

  if (column === 'charts_config') {
    for (const nestedKey of ['chartConfig', 'layout']) {
      if (isPlainObject(incomingValue[nestedKey]) && isPlainObject(base[nestedKey])) {
        merged[nestedKey] = { ...base[nestedKey], ...incomingValue[nestedKey] };
      }
    }
  }

  return merged;
}

module.exports = {
  CONFIG_COLUMNS,
  createDefaultUserConfig,
  parsePatchBody,
  mergeColumnValue,
};
