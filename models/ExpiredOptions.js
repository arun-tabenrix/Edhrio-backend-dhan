'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class ExpiredOptions extends Model {
    static associate(models) {
      // Define associations here if needed
    }
  }

  ExpiredOptions.init({
    timestamp: {
      type: DataTypes.DATE,
      allowNull: false,
    },
    symbol: {
      type: DataTypes.STRING(50),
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
      type: DataTypes.STRING(10), // 'CALL' or 'PUT' (also accepts 'CE' or 'PE')
      allowNull: false,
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
    oi: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    volume: {
      type: DataTypes.BIGINT,
      defaultValue: 0,
    },
    iv: {
      type: DataTypes.DECIMAL(8, 4),
      defaultValue: 0,
    },
    strike_atm: {
      type: DataTypes.STRING(20),
      allowNull: false,
    },
    exchange: {
      type: DataTypes.STRING(20),
      defaultValue: 'NSE_FNO',
    },
    security_id: {
      type: DataTypes.STRING(20),
      allowNull: true,
    },
    created_at: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    updated_at: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    }
  }, {
    sequelize,
    modelName: 'ExpiredOptions',
    tableName: 'expired_options',
    timestamps: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
  });

  // Table has composite identity (symbol, expiry, strike, option_type, timestamp) and no single 'id' column
  ExpiredOptions.removeAttribute('id');

  return ExpiredOptions;
};
