'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class MarketDepthSnapshot extends Model {
    static associate(models) {
      // Define associations if needed
    }
  }

  MarketDepthSnapshot.init(
    {
      id: {
        type: DataTypes.BIGINT,
        autoIncrement: true,
        primaryKey: true,
      },
      security_id: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      symbol: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      exchange_segment: {
        type: DataTypes.STRING,
        allowNull: false,
        defaultValue: 'NSE_EQ',
      },
      exchange_timestamp: {
        type: DataTypes.BIGINT,
        allowNull: true,
      },
      snapshot_time: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      best_bid: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
      },
      best_ask: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
      },
      spread: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
      },
      total_buy_qty: {
        type: DataTypes.BIGINT,
        allowNull: true,
        defaultValue: 0,
      },
      total_sell_qty: {
        type: DataTypes.BIGINT,
        allowNull: true,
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
    },
    {
      sequelize,
      modelName: 'MarketDepthSnapshot',
      tableName: 'market_depth_snapshots',
      timestamps: true,
      indexes: [
        {
          name: 'idx_depth_security_time',
          fields: ['security_id', { name: 'snapshot_time', order: 'DESC' }],
        },
        {
          name: 'idx_depth_snapshot_time',
          fields: [{ name: 'snapshot_time', order: 'DESC' }],
        },
      ],
    }
  );

  return MarketDepthSnapshot;
};

