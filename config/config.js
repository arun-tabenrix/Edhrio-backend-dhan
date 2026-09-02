require("dotenv").config({ override: true });

function envNumber(name, fallback, min = 0) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? value : fallback;
}

function buildPool(defaultMax) {
  return {
    max: envNumber("DB_POOL_MAX", defaultMax, 1),
    min: envNumber("DB_POOL_MIN", 0),
    acquire: envNumber("DB_POOL_ACQUIRE_MS", 60000, 1000),
    idle: envNumber("DB_POOL_IDLE_MS", 10000, 1000),
  };
}

const dialectOptions = {
  statement_timeout: envNumber("DB_STATEMENT_TIMEOUT_MS", 120000),
  idle_in_transaction_session_timeout: envNumber("DB_IDLE_TRANSACTION_TIMEOUT_MS", 60000),
  connectionTimeoutMillis: envNumber("DB_CONNECTION_TIMEOUT_MS", 15000),
  keepAlive: true,
  keepAliveInitialDelayMillis: envNumber("DB_KEEPALIVE_INITIAL_DELAY_MS", 10000),
};

let credential = {
  host: process.env.DB_HOST,
  username: process.env.DB_USER,
  password: process.env.DB_PASSWORD || process.env.DB_PASS,
  database: process.env.DB_NAME,
  port: process.env.DB_PORT,
  dialect: process.env.DB_DIALECT,
  logging: false,
  pool: buildPool(20),
  dialectOptions,
}

module.exports = {
  "development": credential,
  test: {
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD || process.env.DB_PASS,
    database: process.env.DB_NAME_TEST || 'share_marketing_test',
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    dialect: 'postgres',
    logging: false
  },
  production: {
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD || process.env.DB_PASS,
    database: process.env.DB_NAME,
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    dialect: 'postgres',
    logging: false,
    pool: buildPool(15),
    dialectOptions,
  }
};
