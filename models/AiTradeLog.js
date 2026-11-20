'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class AiTradeLog extends Model {
    static associate(models) {
      // Define associations here if any
    }
  }

  AiTradeLog.init(
    {
      uuid: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      symbol: {
        type: DataTypes.STRING(30),
        allowNull: false,
      },
      entry_time: {
        type: DataTypes.DATE,
        allowNull: false,
      },
      trade_type: {
        type: DataTypes.STRING(10),
        allowNull: false,
      },
      signal: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      trend: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },
      status: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },
      strategy_version: {
        type: DataTypes.STRING(10),
        allowNull: false,
      },
      entry_price: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      rsi: {
        type: DataTypes.DECIMAL(10, 4),
        allowNull: true,
      },
      candle_open: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_high: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_low: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_close: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_volume: {
        type: DataTypes.BIGINT,
        allowNull: true,
      },
      created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      sequelize,
      modelName: 'AiTradeLog',
      tableName: 'ai_trade_logs',
      underscored: true,
      timestamps: false, // created_at is manually managed above
      indexes: [
        { fields: ['symbol'] },
        { fields: ['entry_time'] },
        { fields: ['trade_type'] },
        { fields: ['status'] },
        { fields: ['created_at'] },
        {
          // Composite unique index to prevent duplicate log entries
          unique: true,
          fields: ['symbol', 'entry_time', 'trade_type'],
          name: 'unique_ai_trade_log_symbol_entry_time_type',
        },
      ],
    }
  );

  return AiTradeLog;
};
