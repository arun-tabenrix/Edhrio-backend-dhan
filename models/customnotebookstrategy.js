'use strict';
const {
  Model
} = require('sequelize');
module.exports = (sequelize, DataTypes) => {
  class CustomNoteBookStrategy extends Model {
    /**
     * Helper method for defining associations.
     * This method is not a part of Sequelize lifecycle.
     * The `models/index` file will call this method automatically.
     */
    static associate(models) {
      // define association here
    }
  }
  CustomNoteBookStrategy.init({
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
      allowNull: false,
    },
    userId: DataTypes.STRING(8),
    name: DataTypes.STRING,
    strategy_type: DataTypes.STRING,
    language: DataTypes.STRING,
    code: DataTypes.TEXT,
    config: DataTypes.JSONB,
    version: DataTypes.INTEGER,
    isActive: {
      type: DataTypes.BOOLEAN,
      allowNull: false
    },
    isDeployed: {
      type: DataTypes.BOOLEAN,
      allowNull: false
    }
  }, {
    sequelize,
    tableName: 'custom_notebook_strategies',
    modelName: 'CustomNoteBookStrategy',
  });
  return CustomNoteBookStrategy;
};