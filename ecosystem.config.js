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
      name: "klypto-daily-fetcher",
      script: "./workers/daily_5month_fetcher.js",
      cron_restart: "5 0 * * *",
      autorestart: false,
      watch: false,
      env: {
        TZ: "Asia/Kolkata"
      }
    },
    {
      name: "klypto-live-scanner",
      script: "./workers/live_5min_scanner.js",
      cron_restart: "*/5 9-15 * * 1-5",
      autorestart: false,
      watch: false,
      env: {
        TZ: "Asia/Kolkata"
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
    {
      name: "klypto-prediction-engine",
      script: "./services/prediction_engine/send_predictions.js",
      autorestart: true,
      watch: false,
      env: {
        NODE_ENV: "development",
        TZ: "Asia/Kolkata"
      }
    }
  ]
};
