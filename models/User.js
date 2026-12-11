const crypto = require('crypto');

const generateShortId = () => crypto.randomBytes(6).toString('base64url').slice(0, 8);

module.exports = (sequelize, DataTypes) => {
  const User = sequelize.define('User', {
    id: {
      type: DataTypes.STRING(8),
      defaultValue: () => generateShortId(),
      primaryKey: true,
    },
    firstName: DataTypes.STRING,
    lastName: DataTypes.STRING,
    email: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
      validate: { isEmail: true },
    },
    password: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    mobile: {
      type: DataTypes.STRING(10),
      validate: {
        is: {
          args: /^[0-9]{10}$/,
          msg: 'Mobile number must be 10-digit number',
        },
      },
    },
    otp: DataTypes.INTEGER,
    refreshToken: {
      type: DataTypes.STRING(128),
      allowNull: true,
    },
    verified: { type: DataTypes.BOOLEAN, defaultValue: false },
  }, {
    tableName: 'users',
    timestamps: true,
  });
  User.associate = models => {
    User.hasMany(models.UserStrategy, {
      foreignKey: 'userId',
      as: 'strategies',
      onDelete: 'CASCADE',
    });
    User.hasOne(models.UserConfig, {
      foreignKey: 'userId',
      as: 'config',
      onDelete: 'CASCADE',
    });
  };
  return User;
};
