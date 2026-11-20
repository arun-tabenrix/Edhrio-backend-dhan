'use strict';
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('ai_trade_logs', {
      uuid: {
        type: Sequelize.UUID,
        defaultValue: Sequelize.UUIDV4,
        allowNull: false,
        primaryKey: true,
      },
      symbol: {
        type: Sequelize.STRING(30),
        allowNull: false,
      },
      entry_time: {
        type: Sequelize.DATE,
        allowNull: false,
      },
      trade_type: {
        type: Sequelize.STRING(10),
        allowNull: false,
      },
      signal: {
        type: Sequelize.STRING(50),
        allowNull: true,
      },
      trend: {
        type: Sequelize.STRING(20),
        allowNull: true,
      },
      status: {
        type: Sequelize.STRING(20),
        allowNull: true,
      },
      strategy_version: {
        type: Sequelize.STRING,
        allowNull: true,
      },
      entry_price: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      rsi: {
        type: Sequelize.DECIMAL(10, 4),
        allowNull: true,
      },
      candle_open: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_high: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_low: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_close: {
        type: Sequelize.DECIMAL(12, 2),
        allowNull: true,
      },
      candle_volume: {
        type: Sequelize.BIGINT,
        allowNull: true,
      },
      created_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP'),
      },
    });

    // --- Individual column indexes ---
    await queryInterface.addIndex('ai_trade_logs', ['symbol'], {
      name: 'idx_ai_trade_logs_symbol',
    });
    await queryInterface.addIndex('ai_trade_logs', ['entry_time'], {
      name: 'idx_ai_trade_logs_entry_time',
    });
    await queryInterface.addIndex('ai_trade_logs', ['trade_type'], {
      name: 'idx_ai_trade_logs_trade_type',
    });
    await queryInterface.addIndex('ai_trade_logs', ['status'], {
      name: 'idx_ai_trade_logs_status',
    });
    await queryInterface.addIndex('ai_trade_logs', ['created_at'], {
      name: 'idx_ai_trade_logs_created_at',
    });

    // --- Composite unique index to prevent duplicate entries ---
    await queryInterface.addIndex(
      'ai_trade_logs',
      ['symbol', 'entry_time', 'trade_type'],
      {
        unique: true,
        name: 'unique_ai_trade_log_symbol_entry_time_type',
      }
    );
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.dropTable('ai_trade_logs');
  },
};
