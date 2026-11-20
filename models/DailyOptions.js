'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class DailyOptions extends Model {
    static associate(models) {
      // Define associations here if needed
    }
  }

  DailyOptions.init({
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    symbol: {
      type: DataTypes.STRING(50),
      allowNull: false,
    },
    exchange: {
      type: DataTypes.STRING(20),
      defaultValue: 'NSE_FNO',
    },
    timestamp: {
      type: DataTypes.DATE,
      allowNull: false,
    },
    expiry: {
      type: DataTypes.DATEONLY,
      allowNull: false,
    },
    strike: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
    },
    option_type: {
      type: DataTypes.STRING(10), // 'CE' or 'PE'
      allowNull: false,
    },
    security_id: DataTypes.STRING(50),
    spot_price: DataTypes.DECIMAL(12, 2),
    ltp: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    close: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    net_change: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    percent_change: {
      type: DataTypes.DECIMAL(8, 2),
      defaultValue: 0,
    },
    avg_price: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    volume: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    previous_volume: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    oi: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    previous_oi: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    oi_change: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    iv: {
      type: DataTypes.DECIMAL(8, 4),
      defaultValue: 0,
    },
    delta: {
      type: DataTypes.DECIMAL(8, 5),
      defaultValue: 0,
    },
    theta: {
      type: DataTypes.DECIMAL(10, 5),
      defaultValue: 0,
    },
    gamma: {
      type: DataTypes.DECIMAL(10, 6),
      defaultValue: 0,
    },
    vega: {
      type: DataTypes.DECIMAL(10, 5),
      defaultValue: 0,
    },
    top_bid_price: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    top_bid_qty: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    top_ask_price: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    top_ask_qty: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    created_at: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    }
  }, {
    sequelize,
    modelName: 'DailyOptions',
    tableName: 'daily_options',
    timestamps: false,
    indexes: [
      {
        unique: true,
        fields: ['security_id'],
        name: 'unique_daily_options_security_id'
      },
      {
        unique: true,
        fields: ['symbol', 'expiry', 'strike', 'option_type', 'timestamp'],
        name: 'unique_daily_options_record'
      },
      {
        fields: ['symbol', 'timestamp'],
        name: 'idx_daily_options_sym_time'
      },
      {
        fields: ['expiry'],
        name: 'idx_daily_options_expiry'
      }
    ]
  });

  return DailyOptions;
};

