'use strict';
/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('custom_notebook_strategies', {
      id: {
        allowNull: false,
        primaryKey: true,
        type: Sequelize.UUID,
        defaultValue: Sequelize.UUIDV4,
      },
      userId: {
        type: Sequelize.UUID,
        allowNull: false,
        references: {
          model: "Users",
          key: "id",
        },
        onUpdate: "CASCADE",
        onDelete: "CASCADE",
      },
      name: {
        type: Sequelize.STRING,
        allowNull: true
      },
      strategy_type: {
        type: Sequelize.STRING,
        allowNull: true
      },
      language: {
        type: Sequelize.STRING,
        allowNull: true
      },
      code: {
        type: Sequelize.TEXT
      },
      config: {
        type: Sequelize.JSONB,
        allowNull: true
      },
      version: {
        type: Sequelize.INTEGER,
        allowNull: true
      },
      isActive: {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false
      },
      isDeployed: {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false
      },
      createdAt: {
        allowNull: false,
        type: Sequelize.DATE
      },
      updatedAt: {
        allowNull: false,
        type: Sequelize.DATE
      }
    });

    await queryInterface.addIndex("custom_notebook_strategies", ["userId"], {
      name: "custom_notebook_strategies_user_id_index",
    });

    await queryInterface.addIndex(
      "custom_notebook_strategies",
      ["strategy_type"],
      {
        name: "custom_notebook_strategies_strategy_type_index",
      }
    );
  },
  async down(queryInterface, Sequelize) {
    await queryInterface.dropTable('custom_notebook_strategies');
  }
};
