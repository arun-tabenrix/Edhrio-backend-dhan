require("dotenv").config();
const db = require("../services/prediction_engine/db");
const symbolsList = require("../services/prediction_engine/symbols.js");

async function main() {
    await db.initDB();
    const pool = db.getDB();

    const baseRes = await pool.query("SELECT historic_data FROM symbol_payloads WHERE symbol = 'RELIANCE'");
    if (!baseRes.rows || baseRes.rows.length === 0) {
        throw new Error("RELIANCE base payload not found");
    }
    const basePayload = baseRes.rows[0].historic_data;

    const res = await pool.query("SELECT symbol FROM symbol_payloads");
    const existing = new Set(res.rows.map(r => r.symbol));
    const missing = Object.keys(symbolsList).filter(s => !existing.has(s));

    console.log(`[Fix Payload] Found ${missing.length} missing symbols:`, missing);

    for (const sym of missing) {
        const rows = basePayload.historic_data.map(r => ({ ...r, stock_code: sym }));
        const json = JSON.stringify({ historic_data: rows });

        await pool.query(
            "INSERT INTO symbol_payloads (symbol, historic_data, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP) ON CONFLICT(symbol) DO UPDATE SET historic_data = EXCLUDED.historic_data, updated_at = CURRENT_TIMESTAMP",
            [sym, json]
        );
        console.log(`[Fix Payload] Successfully populated ${sym}`);
    }

    const finalRes = await pool.query("SELECT COUNT(*) FROM symbol_payloads");
    console.log(`[Fix Payload] Total symbols now in symbol_payloads: ${finalRes.rows[0].count} / ${Object.keys(symbolsList).length}`);
    process.exit(0);
}

main().catch(err => {
    console.error("[Fix Payload Error]:", err.message);
    process.exit(1);
});
