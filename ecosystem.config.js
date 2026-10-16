module.exports = {
  apps: [
    {
      name: "klypto-share-marketing-backend",
      script: "./index.js",
      watch: false,
      env: {
        NODE_ENV: "development",
        TZ: "Asia/Kolkata",
      },
      env_production: {
        NODE_ENV: "production",
        TZ: "Asia/Kolkata",
      }
    },
    {
      name: "klypto-5m-candle-ingestor",
      script: "./scripts/live_5m_candle_ingestor.js",
      autorestart: true,
      watch: false,
      env: {
        NODE_ENV: "development",
        TZ: "Asia/Kolkata"
      }
    },
    /*
    {
      name: "klypto-dynamic-5m-ingestor",
      script: "./scripts/dynamic_5m_candle_ingestor.js",
      autorestart: true,
      watch: false,
      env: {
        NODE_ENV: "development",
        TZ: "Asia/Kolkata"
      }
    },
    */
    {
      name: "klypto-prediction-engine",
      script: "./services/prediction_engine/send_predictions.js",
      autorestart: true,
      watch: false,
      env: {
        NODE_ENV: "development",
        TZ: "Asia/Kolkata"
      }
    },
    {
      name: "klypto-landing-api",
      script: "./landing-backend/index.js",
      autorestart: true,
      watch: false,
      env: {
        NODE_ENV: "development",
        PORT: 4001,
        TZ: "Asia/Kolkata"
      },
      env_production: {
        NODE_ENV: "production",
        PORT: 4001,
        TZ: "Asia/Kolkata"
      }
    }
  ]
};
