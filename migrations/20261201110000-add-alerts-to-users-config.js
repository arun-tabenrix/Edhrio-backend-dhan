'use strict';
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableInfo = await queryInterface.describeTable('users_config');
    if (!tableInfo.alerts) {
      await queryInterface.addColumn('users_config', 'alerts', {
        type: Sequelize.JSONB,
        allowNull: false,
        defaultValue: {
          maxAlerts: 5,
          items: [],
          history: [],
        },
      });
    }
  },

  async down(queryInterface) {
    const tableInfo = await queryInterface.describeTable('users_config');
    if (tableInfo.alerts) {
      await queryInterface.removeColumn('users_config', 'alerts');
    }
  },
};
