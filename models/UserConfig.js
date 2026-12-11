'use strict';
const { Model } = require('sequelize');
const {
  createDefaultUserConfig,
} = require('../utils/userConfigSchema');

module.exports = (sequelize, DataTypes) => {
  class UserConfig extends Model {
    static associate(models) {
      UserConfig.belongsTo(models.User, {
        foreignKey: 'userId',
        as: 'user',
        onDelete: 'CASCADE',
      });
    }
  }

  UserConfig.init({
    userId: {
      type: DataTypes.STRING(8),
      field: 'user_id',
      primaryKey: true,
      allowNull: false,
      unique: true,
    },
    watchlist: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: () => createDefaultUserConfig().watchlist,
    },
    indicators_config: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: () => createDefaultUserConfig().indicators_config,
    },
    charts_config: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: () => createDefaultUserConfig().charts_config,
    },
    canvas_config: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: () => createDefaultUserConfig().canvas_config,
    },
    alerts: {
      type: DataTypes.JSONB,
      allowNull: false,
      defaultValue: () => createDefaultUserConfig().alerts,
    },
  }, {
    sequelize,
    modelName: 'UserConfig',
    tableName: 'users_config',
    timestamps: true,
    indexes: [
      {
        unique: true,
        fields: ['user_id'],
        name: 'users_config_user_id_unique',
      },
    ],
  });

  return UserConfig;
};
