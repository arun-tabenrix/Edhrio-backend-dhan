'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class MarketIndex extends Model {
    static associate(models) {
      // define associations here if needed
    }
  }

  MarketIndex.init({
    id: {
      type: DataTypes.BIGINT,
      primaryKey: true,
      autoIncrement: true
    },
    symbol: {
      type: DataTypes.STRING(50),
      allowNull: false
    },
    token: {
      type: DataTypes.STRING(50)
    },
    timestamp: {
      type: DataTypes.DATE,
      allowNull: false
    },
    open: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false
    },
    high: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false
    },
    low: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false
    },
    close: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false
    },
    volume: {
      type: DataTypes.BIGINT,
      defaultValue: 0
    }
  }, {
    sequelize,
    modelName: 'MarketIndex',
    tableName: 'indices',
    timestamps: true,
    createdAt: 'created_at',
    updatedAt: false,
    indexes: [
      {
        unique: true,
        fields: ['symbol', 'timestamp']
      },
      {
        fields: ['symbol', 'timestamp']
      }
    ]
  });

  return MarketIndex;
};
