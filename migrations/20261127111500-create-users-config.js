'use strict';
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('users_config', {
      id: {
        type: Sequelize.UUID,
        defaultValue: Sequelize.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      user_id: {
        type: Sequelize.STRING(8),
        allowNull: false,
        unique: true,
        references: {
          model: 'users',
          key: 'id',
        },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      watchlist: {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: {
          watchlists: [],
          activeWatchlistId: 'default',
          detailsWatchlist: [],
          watchlistViewSettings: {},
        },
      },
      indicators_config: {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: {
          selectedIndicators: [],
          indicatorConfigs: {},
          indicatorStyles: {},
          indicatorVisibility: {},
        },
      },
      charts_config: {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: {
          selectedStock: null,
          chartConfig: {},
          layout: {},
        },
      },
      canvas_config: {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: {
          drawings: [],
        },
      },
      createdAt: {
        allowNull: false,
        type: Sequelize.DATE,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
      updatedAt: {
        allowNull: false,
        type: Sequelize.DATE,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
    });

    await queryInterface.addIndex('users_config', ['user_id'], {
      unique: true,
      name: 'users_config_user_id_unique',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('users_config');
  },
};
