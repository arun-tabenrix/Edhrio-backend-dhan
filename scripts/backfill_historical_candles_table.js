require("dotenv").config();
const { sequelize } = require("../models");

async function main() {
    console.log("[Backfill] Truncating and rebuilding 'historical_candles5m' with 100% IST timestamps...");

    // 1. Clear historical_candles5m table
    await sequelize.query("TRUNCATE TABLE historical_candles5m RESTART IDENTITY");

    // 2. Insert from "Candles" table converting timestamp (UTC) to IST (+5h 30m)
    const sql = `
        INSERT INTO historical_candles5m (symbol, timestamp, open, high, low, close, volume)
        SELECT 
            symbol,
            (timestamp + INTERVAL '5 hours 30 minutes') AS datetime,
            open,
            high,
            low,
            close,
            volume
        FROM "Candles"
        WHERE exchange = 'NSE'
          AND interval = 'FIVE_MINUTE'
          AND volume > 1
        ON CONFLICT (symbol, timestamp) DO UPDATE SET
            open = EXCLUDED.open,
            high = EXCLUDED.high,
            low = EXCLUDED.low,
            close = EXCLUDED.close,
            volume = EXCLUDED.volume;
    `;

    await sequelize.query(sql);
    console.log("[Backfill] SQL Insertion with IST timestamps complete!");

    const [countResult] = await sequelize.query("SELECT COUNT(*) AS total FROM historical_candles5m");
    console.log("[Backfill] Total rows in 'historical_candles5m':", countResult[0].total);

    const [distinctResult] = await sequelize.query("SELECT COUNT(DISTINCT symbol) AS symbols FROM historical_candles5m");
    console.log("[Backfill] Distinct symbols in 'historical_candles5m':", distinctResult[0].symbols);

    const [sample] = await sequelize.query("SELECT id, symbol, to_char(timestamp, 'YYYY-MM-DD HH24:MI:SS') AS datetime_ist, open, high, low, close, volume FROM historical_candles5m ORDER BY datetime DESC LIMIT 10");
    console.log("[Backfill] Sample recent IST rows in 'historical_candles5m':", sample);

    process.exit(0);
}

main().catch(err => {
    console.error("[Backfill Error]:", err.message);
    process.exit(1);
});
