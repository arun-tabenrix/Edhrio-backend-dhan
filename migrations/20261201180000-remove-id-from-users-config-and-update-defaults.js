'use strict';

const crypto = require('crypto');

function generateWatchlistId() {
  return `wl_${crypto.randomBytes(4).toString('hex')}`;
}

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableInfo = await queryInterface.describeTable('users_config');

    if (tableInfo.id) {
      // Drop existing primary key constraint (commonly users_config_pkey) before removing id column
      const [pkRows] = await queryInterface.sequelize.query(`
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'users_config'::regclass AND contype = 'p';
      `);
      for (const row of pkRows) {
        await queryInterface.sequelize.query(
          `ALTER TABLE users_config DROP CONSTRAINT IF EXISTS "${row.conname}";`
        );
      }

      await queryInterface.removeColumn('users_config', 'id');
    }

    // Ensure user_id is the primary key
    const [existingPk] = await queryInterface.sequelize.query(`
      SELECT a.attname
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = 'users_config'::regclass AND i.indisprimary;
    `);
    if (existingPk.length === 0) {
      await queryInterface.sequelize.query(
        'ALTER TABLE users_config ADD PRIMARY KEY (user_id);'
      );
    }

    // Backfill existing rows' watchlist (replace activeWatchlistId -> watchlist_id + watchlist_name) and alerts
    const [rows] = await queryInterface.sequelize.query(
      'SELECT user_id, watchlist, alerts FROM users_config;'
    );

    for (const row of rows) {
      const wl = row.watchlist && typeof row.watchlist === 'object' ? { ...row.watchlist } : {};
      const legacyId = wl.watchlist_id || wl.watclist_id || (wl.activeWatchlistId && wl.activeWatchlistId !== 'default' ? wl.activeWatchlistId : null);
      const watchlistId = legacyId || generateWatchlistId();
      const watchlistName = wl.watchlist_name || wl.name || 'Default Watchlist';

      delete wl.activeWatchlistId;
      delete wl.watclist_id;
      wl.watchlist_id = watchlistId;
      wl.watchlist_name = watchlistName;
      if (Array.isArray(wl.watchlists)) {
        wl.watchlists = wl.watchlists.map((entry) => {
          if (!entry || typeof entry !== 'object') return entry;
          const next = { ...entry };
          delete next.watclist_id;
          delete next.watchlist_id;
          delete next.watchlist_name;
          return next;
        });
      }

      const oldAlerts = row.alerts && typeof row.alerts === 'object' ? row.alerts : {};
      const nextAlerts = {
        maxIndicators: 5,
        watchlist_id: oldAlerts.watchlist_id || watchlistId,
        watchlist_name: oldAlerts.watchlist_name || watchlistName,
        enabled: oldAlerts.enabled !== undefined ? Boolean(oldAlerts.enabled) : true,
        status: oldAlerts.status || 'active',
        alerts_indicator_config: Array.isArray(oldAlerts.alerts_indicator_config)
          ? oldAlerts.alerts_indicator_config.slice(0, 5)
          : [],
        runtimeState: oldAlerts.runtimeState && typeof oldAlerts.runtimeState === 'object'
          ? oldAlerts.runtimeState
          : {},
        history: Array.isArray(oldAlerts.history) ? oldAlerts.history.slice(0, 50) : [],
      };

      await queryInterface.sequelize.query(
        'UPDATE users_config SET watchlist = :watchlist::jsonb, alerts = :alerts::jsonb WHERE user_id = :userId;',
        {
          replacements: {
            userId: row.user_id,
            watchlist: JSON.stringify(wl),
            alerts: JSON.stringify(nextAlerts),
          },
        }
      );
    }

    await queryInterface.changeColumn('users_config', 'alerts', {
      type: Sequelize.JSONB,
      allowNull: false,
      defaultValue: {
        maxIndicators: 5,
        watchlist_id: null,
        watchlist_name: 'Default Watchlist',
        enabled: true,
        status: 'active',
        alerts_indicator_config: [],
        runtimeState: {},
        history: [],
      },
    });
  },

  async down(queryInterface, Sequelize) {
    const tableInfo = await queryInterface.describeTable('users_config');
    if (!tableInfo.id) {
      await queryInterface.sequelize.query(
        'ALTER TABLE users_config DROP CONSTRAINT IF EXISTS users_config_pkey;'
      );
      await queryInterface.addColumn('users_config', 'id', {
        type: Sequelize.UUID,
        defaultValue: Sequelize.UUIDV4,
        allowNull: false,
        primaryKey: true,
      });
    }
  },
};
