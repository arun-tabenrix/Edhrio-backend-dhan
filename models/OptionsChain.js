'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class OptionsChain extends Model {
    static associate(models) {
      // Define associations here if needed
    }
  }

  OptionsChain.init({
    symbol: {
      type: DataTypes.STRING(50),
      allowNull: false,
      primaryKey: true,
    },
    exchange: {
      type: DataTypes.STRING(20),
      defaultValue: 'NSE_FNO',
    },
    timestamp: {
      type: DataTypes.DATE,
      allowNull: false,
      primaryKey: true,
    },
    expiry: {
      type: DataTypes.DATEONLY,
      allowNull: false,
      primaryKey: true,
    },
    strike: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: false,
      primaryKey: true,
    },
    option_type: {
      type: DataTypes.STRING(10), // 'CE' or 'PE'
      allowNull: true,
    },
    security_id: DataTypes.STRING(50),
    ltp: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    open: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    high: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    low: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    close: {
      type: DataTypes.DECIMAL(12, 2),
      defaultValue: 0,
    },
    volume: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    oi: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    iv: {
      type: DataTypes.DECIMAL(8, 4),
      defaultValue: 0,
    },
    strike_atm: {
      type: DataTypes.STRING(20),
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
    modelName: 'OptionsChain',
    tableName: 'options_chain',
    timestamps: false,
    indexes: [
      {
        unique: true,
        fields: ['symbol', 'expiry', 'strike', 'option_type', 'timestamp'],
        name: 'unique_options_chain_record'
      }
    ]
  });

  return OptionsChain;
};
