'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const usersTable = await queryInterface.describeTable('users');

    if (!usersTable.refreshToken) {
      await queryInterface.addColumn('users', 'refreshToken', {
        type: Sequelize.STRING(128),
        allowNull: true,
      });
    }

    if (usersTable.expiresAt) {
      await queryInterface.removeColumn('users', 'expiresAt');
    }

    try {
      const tradesTable = await queryInterface.describeTable('trades');
      if (!tradesTable.userId) {
        await queryInterface.addColumn('trades', 'userId', {
          type: Sequelize.STRING(8),
          allowNull: true,
        });
      }
    } catch (_) {
      // trades table may not exist yet if sequelize.sync() hasn't created it
    }
  },

  async down(queryInterface, Sequelize) {
    const usersTable = await queryInterface.describeTable('users');

    if (usersTable.refreshToken) {
      await queryInterface.removeColumn('users', 'refreshToken');
    }

    if (!usersTable.expiresAt) {
      await queryInterface.addColumn('users', 'expiresAt', {
        type: Sequelize.DATE,
        allowNull: true,
      });
    }

    try {
      const tradesTable = await queryInterface.describeTable('trades');
      if (tradesTable.userId) {
        await queryInterface.removeColumn('trades', 'userId');
      }
    } catch (_) {
      // ignore if trades table does not exist
    }
  },
};
