'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('daily_market_depth_200', {
      id: {
        type: Sequelize.BIGINT,
        autoIncrement: true,
        primaryKey: true,
        allowNull: false,
      },
      trade_date: {
        type: Sequelize.DATEONLY,
        allowNull: false,
      },
      symbol: {
        type: Sequelize.STRING(50),
        allowNull: false,
      },
      security_id: {
        type: Sequelize.STRING(50),
        allowNull: false,
      },
      exchange_segment: {
        type: Sequelize.STRING(20),
        allowNull: false,
        defaultValue: 'NSE_EQ',
      },
      total_buy_tiers: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      total_sell_tiers: {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      best_bid: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      best_ask: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      spread: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      total_buy_qty: {
        type: Sequelize.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      total_sell_qty: {
        type: Sequelize.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      total_buy_orders: {
        type: Sequelize.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      total_sell_orders: {
        type: Sequelize.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      bids: {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: [],
      },
      asks: {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: [],
      },
      captured_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
      created_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
      updated_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
    });

    await queryInterface.addConstraint('daily_market_depth_200', {
      fields: ['trade_date', 'security_id'],
      type: 'unique',
      name: 'uq_daily_depth_200_date_security',
    });

    await queryInterface.addIndex('daily_market_depth_200', ['symbol', { name: 'trade_date', order: 'DESC' }], {
      name: 'idx_daily_depth_200_symbol_date',
    });

    await queryInterface.addIndex('daily_market_depth_200', [{ name: 'trade_date', order: 'DESC' }], {
      name: 'idx_daily_depth_200_trade_date',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('daily_market_depth_200');
  },
};
