const path = require('path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });

const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'landing_page',
    port: Number(process.env.DB_PORT) || 5432,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
    console.error('[LandingDB] Unexpected client error on idle connection:', err.message);
});

// Auto-initialize tables needed for market cache
async function initLandingDb() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS landing_market_cache (
                key VARCHAR(100) PRIMARY KEY,
                payload JSONB NOT NULL,
                "updatedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log(`[LandingDB] Connected to local database '${process.env.DB_NAME}' and verified landing_market_cache table.`);
    } catch (err) {
        console.error('[LandingDB] Init table error:', err.message);
    } finally {
        client.release();
    }
}

module.exports = {
    query: (text, params) => pool.query(text, params),
    pool,
    initLandingDb
};
