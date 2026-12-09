require("dotenv").config();
const db = require("../services/prediction_engine/db");
const { generate_payload } = require("../services/prediction_engine/calculate_parameters");

const { manualMap } = require("../constants/stockSymbols");

// Select the latest 09:15 candle separately, plus the latest 5 candles.
function buildSixCandlePayload(processed = []) {
    if (!Array.isArray(processed) || processed.length === 0) {
        throw new Error("Cannot build payload: no processed candles available");
    }

    const sorted = [...processed].sort((a, b) =>
        String(a.datetime).localeCompare(String(b.datetime))
    );

    const latestFive = sorted.slice(-5);

    const latest915 = [...sorted].reverse().find(row => {
        const match = String(row?.datetime || "").match(
            /[T\s](\d{2}):(\d{2})(?::\d{2})?/
        );

        return match && match[1] === "09" && match[2] === "15";
    });

    if (!latest915) {
        throw new Error("Cannot build payload: no historical 09:15 candle found");
    }

    const combinedByDatetime = new Map();

    for (const row of [...latestFive, latest915]) {
        combinedByDatetime.set(String(row.datetime), row);
    }

    return [...combinedByDatetime.values()].sort((a, b) =>
        String(a.datetime).localeCompare(String(b.datetime))
    );
}

async function main() {
    await db.initDB();
    const pool = db.getDB();

    console.log("[Payload Builder] Fetching symbols from historical_candles5m...");
    const symbolsRes = await pool.query("SELECT DISTINCT symbol FROM historical_candles5m");
    const symbols = symbolsRes.rows.map(r => r.symbol);
    console.log(`[Payload Builder] Found ${symbols.length} symbols in historical_candles5m.`);

    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < symbols.length; i++) {
        const symbol = symbols[i];
        const mappedSymbol = manualMap[symbol] || symbol;

        try {
            const candlesRes = await pool.query(
                "SELECT to_char(timestamp, 'YYYY-MM-DD HH24:MI:SS') AS datetime, open, high, low, close, volume FROM historical_candles5m WHERE symbol = $1 ORDER BY datetime ASC",
                [symbol]
            );

            if (!candlesRes.rows || candlesRes.rows.length === 0) {
                console.warn(`[Skip] ${symbol}: No candles found.`);
                continue;
            }

            const rawData = candlesRes.rows.map(r => ({
                datetime: String(r.datetime),
                stock_code: symbol,
                exchange_code: "NSE",
                open: parseFloat(r.open),
                high: parseFloat(r.high),
                low: parseFloat(r.low),
                close: parseFloat(r.close),
                volume: parseInt(r.volume, 10)
            }));

            const processed = await generate_payload(rawData);

            // Keep the latest 5 candles + the latest available 09:15 candle.
            const targetPayload = buildSixCandlePayload(processed);

            const payloadJson = JSON.stringify({ historic_data: targetPayload });

            // Insert for raw symbol
            await pool.query(`
                INSERT INTO symbol_payloads (symbol, historic_data, updated_at)
                VALUES ($1, $2, CURRENT_TIMESTAMP)
                ON CONFLICT(symbol) DO UPDATE SET
                    historic_data = EXCLUDED.historic_data,
                    updated_at = CURRENT_TIMESTAMP
            `, [symbol, payloadJson]);

            // Also insert for mappedSymbol if different
            if (mappedSymbol !== symbol) {
                await pool.query(`
                    INSERT INTO symbol_payloads (symbol, historic_data, updated_at)
                    VALUES ($1, $2, CURRENT_TIMESTAMP)
                    ON CONFLICT(symbol) DO UPDATE SET
                        historic_data = EXCLUDED.historic_data,
                        updated_at = CURRENT_TIMESTAMP
                `, [mappedSymbol, payloadJson]);
            }

            successCount++;
            if ((i + 1) % 25 === 0 || i === symbols.length - 1) {
                console.log(`[Progress] ${i + 1}/${symbols.length} symbols processed. (${successCount} succeeded)`);
            }
        } catch (err) {
            console.error(`[Error] ${symbol}:`, err.message);
            failCount++;
        }
    }

    console.log(`\n=================================================`);
    console.log(`[Payload Builder Summary] Total: ${symbols.length}, Success: ${successCount}, Failed: ${failCount}`);
    console.log(`=================================================\n`);
    process.exit(0);
}

main().catch(err => {
    console.error("[Fatal Error]:", err);
    process.exit(1);
});
