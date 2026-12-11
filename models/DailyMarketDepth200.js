'use strict';

const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class DailyMarketDepth200 extends Model {
    static associate(models) {
      // Define associations if needed
    }
  }

  DailyMarketDepth200.init(
    {
      id: {
        type: DataTypes.BIGINT,
        autoIncrement: true,
        primaryKey: true,
      },
      trade_date: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      symbol: {
        type: DataTypes.STRING(50),
        allowNull: false,
      },
      security_id: {
        type: DataTypes.STRING(50),
        allowNull: false,
      },
      exchange_segment: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'NSE_EQ',
      },
      total_buy_tiers: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      total_sell_tiers: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      best_bid: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      best_ask: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      spread: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      total_buy_qty: {
        type: DataTypes.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      total_sell_qty: {
        type: DataTypes.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      total_buy_orders: {
        type: DataTypes.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      total_sell_orders: {
        type: DataTypes.BIGINT,
        allowNull: false,
        defaultValue: 0,
      },
      bids: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
        comment: 'Array of up to 200 bid levels: [{ level, price, quantity, orders }]',
      },
      asks: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
        comment: 'Array of up to 200 ask levels: [{ level, price, quantity, orders }]',
      },
      captured_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      updated_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      sequelize,
      modelName: 'DailyMarketDepth200',
      tableName: 'daily_market_depth_200',
      timestamps: true,
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      indexes: [
        {
          unique: true,
          name: 'uq_daily_depth_200_date_security',
          fields: ['trade_date', 'security_id'],
        },
        {
          name: 'idx_daily_depth_200_symbol_date',
          fields: ['symbol', { name: 'trade_date', order: 'DESC' }],
        },
        {
          name: 'idx_daily_depth_200_trade_date',
          fields: [{ name: 'trade_date', order: 'DESC' }],
        },
      ],
    }
  );

  return DailyMarketDepth200;
};
