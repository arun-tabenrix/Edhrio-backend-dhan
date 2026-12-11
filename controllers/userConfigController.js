'use strict';

const { User, UserConfig, sequelize } = require('../models');
const alertService = require('../services/alertService');
const {
  CONFIG_COLUMNS,
  createDefaultUserConfig,
  extractWatchlistSymbols,
  mergeColumnValue,
  normalizeWatchlistPayload,
  parsePatchBody,
  validateAlerts,
} = require('../utils/userConfigSchema');

function formatConfigResponse(user, configRow, requestedFields = null) {
  const defaults = createDefaultUserConfig();
  const payload = {
    userId: user.id,
    profile: {
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      mobile: user.mobile,
      verified: user.verified,
    },
  };

  const fields = requestedFields && requestedFields.length > 0 ? requestedFields : CONFIG_COLUMNS;
  for (const col of fields) {
    if (col === 'watchlist') {
      payload[col] = configRow
        ? normalizeWatchlistPayload(configRow.watchlist, defaults.watchlist)
        : defaults.watchlist;
    } else {
      payload[col] = configRow ? { ...defaults[col], ...(configRow[col] || {}) } : defaults[col];
    }
  }

  if (configRow) {
    payload.createdAt = configRow.createdAt;
    payload.updatedAt = configRow.updatedAt;
  }

  return payload;
}

async function findOrCreateLockedConfig(userId, transaction) {
  let config = await UserConfig.findOne({
    where: { userId },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  if (config) return config;

  try {
    return await UserConfig.create(
      { userId, ...createDefaultUserConfig() },
      { transaction }
    );
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      return UserConfig.findOne({
        where: { userId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
    }
    throw err;
  }
}

function resolveUserId(req) {
  const raw = req.user?.id || req.params?.user_id;
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

/**
 * GET /api/user-config/:user_id
 * Returns the specified user's profile and config (auto-initialized with defaults if missing).
 * Optional ?fields=watchlist,charts_config filters which config columns are returned.
 */
const getUserConfig = async (req, res) => {
  try {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(400).json({ success: false, message: 'user_id route param is required.' });
    }

    let requestedFields = null;
    if (req.query.fields) {
      requestedFields = String(req.query.fields)
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean);

      const invalid = requestedFields.filter((f) => !CONFIG_COLUMNS.includes(f));
      if (invalid.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid fields: ${invalid.join(', ')}. Allowed: ${CONFIG_COLUMNS.join(', ')}.`,
        });
      }
    }

    const user = await User.findByPk(userId, {
      attributes: ['id', 'firstName', 'lastName', 'email', 'mobile', 'verified'],
    });
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const [config] = await UserConfig.findOrCreate({
      where: { userId },
      defaults: { userId, ...createDefaultUserConfig() },
    });

    return res.json({
      success: true,
      data: formatConfigResponse(user, config, requestedFields),
    });
  } catch (error) {
    console.error('[UserConfig.getUserConfig] Error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch user config.', error: error.message });
  }
};

async function applyPatchUpdates(req, res, updates) {
  const userId = resolveUserId(req);
  if (!userId) {
    return res.status(400).json({ success: false, message: 'user_id route param is required.' });
  }

  const replaceMode = req.query.mode === 'replace';

  const result = await sequelize.transaction(async (transaction) => {
    const user = await User.findByPk(userId, {
      attributes: ['id', 'firstName', 'lastName', 'email', 'mobile', 'verified'],
      transaction,
    });
    if (!user) {
      return { notFound: true };
    }

    const config = await findOrCreateLockedConfig(userId, transaction);

    const effectiveWatchlist = updates.watchlist
      ? mergeColumnValue('watchlist', config.watchlist, updates.watchlist, replaceMode)
      : normalizeWatchlistPayload(config.watchlist);
    const effectiveIndicatorsConfig = updates.indicators_config
      ? mergeColumnValue('indicators_config', config.indicators_config, updates.indicators_config, replaceMode)
      : config.indicators_config;
    const targetWatchlistId =
      updates.alerts?.watchlist_id ||
      updates.alerts?.watclist_id ||
      config.alerts?.watchlist_id ||
      effectiveWatchlist.watchlist_id;
    const watchlistSymbols = extractWatchlistSymbols(effectiveWatchlist, targetWatchlistId);

    if (updates.alerts) {
      const hasIndicatorRules = Array.isArray(updates.alerts.alerts_indicator_config) &&
        updates.alerts.alerts_indicator_config.length > 0;
      const alertError = validateAlerts(updates.alerts, {
        watchlistSymbols,
        requireNonEmptyWatchlist: hasIndicatorRules,
      });
      if (alertError) {
        return { validationError: alertError };
      }
    }

    for (const [col, incoming] of Object.entries(updates)) {
      const mergedVal = mergeColumnValue(col, config[col], incoming, replaceMode, {
        indicatorsConfig: effectiveIndicatorsConfig,
        watchlistConfig: effectiveWatchlist,
      });

      config.set(col, mergedVal);
      config.changed(col, true);
    }

    // Keep alerts watchlist metadata synced when watchlist_id / watchlist_name updates
    if (updates.watchlist && !updates.alerts && config.alerts && typeof config.alerts === 'object') {
      config.set('alerts', {
        ...config.alerts,
        watchlist_id: effectiveWatchlist.watchlist_id,
        watchlist_name: effectiveWatchlist.watchlist_name,
      });
      config.changed('alerts', true);
    }

    await config.save({ transaction });
    return { user, config };
  });

  if (result.notFound) {
    return res.status(404).json({ success: false, message: 'User not found.' });
  }
  if (result.validationError) {
    return res.status(400).json({ success: false, message: result.validationError });
  }

  if (updates.alerts || updates.watchlist || updates.indicators_config) {
    alertService.syncUserAlerts(
      userId,
      result.config.alerts,
      result.config.watchlist,
      result.config.indicators_config
    );
  }

  return res.json({
    success: true,
    message: 'User config updated successfully.',
    data: formatConfigResponse(result.user, result.config),
  });
}

/**
 * PATCH /api/user-config/:user_id
 * Atomically upserts/merges any subset of watchlist, indicators_config, charts_config, canvas_config.
 */
const patchUserConfig = async (req, res) => {
  try {
    const { updates, error } = parsePatchBody(req.body);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }
    return await applyPatchUpdates(req, res, updates);
  } catch (error) {
    console.error('[UserConfig.patchUserConfig] Error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update user config.', error: error.message });
  }
};

module.exports = {
  getUserConfig,
  patchUserConfig,
};
