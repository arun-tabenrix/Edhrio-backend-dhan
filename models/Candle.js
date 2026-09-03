'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class Candle extends Model {
    static associate(models) {
      // define association here
    }
  }

  function isIndexSymbol(symbol) {
    const uSym = String(symbol || '').toUpperCase();
    return uSym.includes('NIFTY') || uSym.includes('SENSEX') || uSym.includes('BANKEX') || uSym.includes('FINNIFTY');
  }

  function isCashEquityCandle(candle) {
    const exchange = String(candle.exchange || '').toUpperCase();
    return (exchange === 'NSE' || exchange === 'BSE') && !isIndexSymbol(candle.symbol);
  }

  function hasPlaceholderVolume(candle) {
    if (!isCashEquityCandle(candle)) return false;
    const volume = Number(candle.volume);
    return Number.isFinite(volume) && volume <= 1;
  }

  Candle.init({
    symbol: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    token: {
      type: DataTypes.STRING,
      allowNull: false
    },
    exchange: {
      type: DataTypes.STRING, // NSE or NFO
      allowNull: false
    },
    interval: {
      type: DataTypes.STRING,
      allowNull: false
    },
    timestamp: {
      type: DataTypes.DATE,
      allowNull: false
    },
    open: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: false
    },
    high: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: false
    },
    low: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: false
    },
    close: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: false
    },
    volume: {
      type: DataTypes.BIGINT,
      allowNull: false
    }
  }, {
    sequelize,
    modelName: 'Candle',
    tableName: 'candles',
    timestamps: true,
    hooks: {
      beforeBulkCreate(candles) {
        if (!Array.isArray(candles)) return;

        let removed = 0;
        for (let i = candles.length - 1; i >= 0; i -= 1) {
          const candle = candles[i]?.dataValues || candles[i];
          if (hasPlaceholderVolume(candle)) {
            candles.splice(i, 1);
            removed += 1;
          }
        }

        if (removed > 0) {
          console.warn(`[CandleGuard] Blocked ${removed} NSE/BSE stock candle(s) with placeholder volume <= 1.`);
        }
      },
      beforeCreate(candle) {
        if (hasPlaceholderVolume(candle?.dataValues || candle)) {
          throw new Error('Refusing to save NSE/BSE stock candle with placeholder volume <= 1');
        }
      },
      beforeUpsert(values) {
        if (hasPlaceholderVolume(values)) {
          throw new Error('Refusing to upsert NSE/BSE stock candle with placeholder volume <= 1');
        }
      },
    },
    indexes: [
      {
        unique: true,
        fields: ['symbol', 'exchange', 'interval', 'timestamp'] // Prevent duplicate candles across exchanges
      }
    ]
  });
  return Candle;
};
