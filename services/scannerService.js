const { sequelize } = require('../models');

async function getAvailableSymbolsFromDB() {
    try {
        const [rows] = await sequelize.query("SELECT DISTINCT symbol FROM historical_candles5m ORDER BY symbol ASC;");
        return rows.map(r => r.symbol);
    } catch (err) {
        console.error("[ScannerService] Error fetching symbols from DB:", err.message);
        return [];
    }
}

module.exports = {
    getAvailableSymbolsFromDB,
    getSymbols: getAvailableSymbolsFromDB
};
