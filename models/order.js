module.exports = (sequelize, DataTypes) => {
  const Order = sequelize.define("Order", {
    
    // 🔹 Primary Key (UUID)
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true
    },

    // 🔹 Angel One Order ID
    order_id: {
      type: DataTypes.STRING,
      allowNull: false
    },
    strike_price: {
      type: DataTypes.FLOAT,
      allowNull: true
    },
    
    expirey_date:{
      type:DataTypes.STRING,
      allowNull: false
    },
    // 🔹 User Mapping
    user_id: {
      type: DataTypes.STRING(8),
      allowNull: false
    },

    // 🔹 Angel Client Code
    uniqueorderid: {
      type: DataTypes.STRING,
      allowNull: false
    },
    client_id: {
      type: DataTypes.STRING,
      allowNull: true
    },

    // 🔹 Order Info
    tradingsymbol: DataTypes.STRING,
    symboltoken: DataTypes.STRING,
    transactiontype: DataTypes.STRING,
    ordertype: DataTypes.STRING,

    price: DataTypes.FLOAT,
    quantity: DataTypes.INTEGER,

    exchange: DataTypes.STRING,
    product_type: DataTypes.STRING,
    duration: DataTypes.STRING,

    // 🔹 Status Tracking
    status: {
      type: DataTypes.STRING,
      defaultValue: "OPEN"
    },
    status_message: DataTypes.TEXT,

    average_price: DataTypes.FLOAT,
    filled_quantity: DataTypes.INTEGER,
    pending_quantity: DataTypes.INTEGER,

    order_time: DataTypes.DATE,
    exchange_time: DataTypes.DATE,

    // 🔹 Debugging
    raw_response: DataTypes.JSONB,
    is_active: {
      type: DataTypes.BOOLEAN,
      defaultValue: true
    }

  }, {
    tableName: "orders",
    timestamps: true
  });

  return Order;
};