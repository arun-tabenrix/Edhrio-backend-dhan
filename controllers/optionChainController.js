const { Op } = require("sequelize");
const { OptionsChainData, sequelize } = require("../models");

// In-memory cache for unique symbols and expiries
let cachedSymbols = null;
let lastSymbolsCacheTime = 0;
const SYMBOLS_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes
let cachedExpiries = {};
const EXPIRIES_CACHE_DURATION = 5 * 60 * 1000;

const DATA_TABLE_MAX_LIMIT = 500;
const DATA_TABLE_ALL_LIMIT = 5000;

function clearOptionChainCache() {
    cachedSymbols = null;
    lastSymbolsCacheTime = 0;
    cachedExpiries = {};
}

/**
 * Fetch main data table with filters, sorting, and pagination from `options_chain_data`
 */
exports.getDataTable = async (req, res) => {
    try {
        const fetchAll = !req.query.limit || req.query.limit === "all";
        const requestedLimit = parseInt(req.query.limit, 10);
        const limit = fetchAll
            ? null
            : Math.min(Math.max(requestedLimit || DATA_TABLE_ALL_LIMIT, 1), DATA_TABLE_ALL_LIMIT);

        const whereClause = {};
        const stockName = req.query.stockName || req.query.symbol;
        const expiryDate = req.query.expiry_date || req.query.expiryDate || req.query.expiry;
        const selectedDate = req.query.date || req.query.selectedDate;

        if (stockName && stockName !== "All Stocks") {
            whereClause.symbol = String(stockName).toUpperCase();
        }

        if (expiryDate && expiryDate !== "All Expiries") {
            whereClause.expiry = String(expiryDate).trim();
        }

        if (selectedDate) {
            whereClause.timestamp = {
                [Op.between]: [
                    new Date(`${selectedDate}T00:00:00+05:30`),
                    new Date(`${selectedDate}T23:59:59+05:30`)
                ]
            };
        }

        const sortBy = req.query.sortBy || "strike";
        const sortOrder = req.query.sortOrder === "DESC" ? "DESC" : "ASC";

        const queryOptions = {
            where: whereClause,
            order: [[sortBy, sortOrder]],
        };

        if (!fetchAll) {
            queryOptions.limit = limit;
        }

        const rows = await OptionsChainData.findAll(queryOptions);
        const totalRecords = fetchAll
            ? rows.length
            : await OptionsChainData.count({ where: whereClause });

        return res.status(200).json({
            success: true,
            count: rows.length,
            totalRecords,
            filters: {
                stockName: stockName || null,
                expiry: expiryDate || null,
                date: selectedDate || null,
            },
            data: rows,
        });
    } catch (error) {
        console.error("Error fetching Option Chain Data Table:", error);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * Fetch unique symbols from `options_chain_data`
 */
exports.getUniqueSymbols = async (req, res) => {
    try {
        const now = Date.now();
        if (cachedSymbols && now - lastSymbolsCacheTime < SYMBOLS_CACHE_DURATION) {
            return res.status(200).json({ success: true, data: cachedSymbols });
        }

        const [results] = await sequelize.query(`
            SELECT DISTINCT symbol FROM options_chain_data ORDER BY symbol ASC;
        `);

        const symbolList = results.map((s) => s.symbol).filter(Boolean);
        cachedSymbols = symbolList;
        lastSymbolsCacheTime = now;

        return res.status(200).json({ success: true, data: symbolList });
    } catch (error) {
        console.error("Error fetching unique symbols:", error);
        return res.status(500).json({ success: false, message: "Internal Server Error" });
    }
};

/**
 * Fetch unique expiry dates from `options_chain_data`
 */
exports.getUniqueExpiries = async (req, res) => {
    try {
        const stockName = req.query.stockName && req.query.stockName !== "All Stocks"
            ? req.query.stockName
            : "all";
        const now = Date.now();

        if (cachedExpiries[stockName] && now - cachedExpiries[stockName].timestamp < EXPIRIES_CACHE_DURATION) {
            return res.status(200).json({ success: true, data: cachedExpiries[stockName].data });
        }

        let query = `SELECT DISTINCT expiry FROM options_chain_data ORDER BY expiry ASC;`;
        const replacements = {};

        if (stockName !== "all") {
            query = `SELECT DISTINCT expiry FROM options_chain_data WHERE symbol = :stockName ORDER BY expiry ASC;`;
            replacements.stockName = stockName;
        }

        const [results] = await sequelize.query(query, { replacements });
        const expiryList = results.map((e) => e.expiry).filter(Boolean);

        cachedExpiries[stockName] = {
            data: expiryList,
            timestamp: now,
        };

        return res.status(200).json({ success: true, data: expiryList });
    } catch (error) {
        console.error("Error fetching unique expiries:", error);
        return res.status(500).json({ success: false, message: "Internal Server Error" });
    }
};

/**
 * Ingestion trigger endpoint to run live option chain ingestion manually
 */
exports.ingestDumpData = async (req, res) => {
    try {
        const { fetchAndInsertOptionChain } = require("../scripts/live_5m_option_chain_ingestor");
        const symbol = req.query.symbol ? [req.query.symbol] : null;

        fetchAndInsertOptionChain(true, symbol).catch(err => {
            console.error("[Manual Ingest Trigger Error]:", err.message);
        });

        clearOptionChainCache();

        return res.status(200).json({
            success: true,
            message: "Option chain snapshot ingestion triggered in background.",
            target: symbol || "Default Indices (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY)"
        });
    } catch (error) {
        console.error("Error during manual ingestion trigger:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

exports.clearOptionChainCache = clearOptionChainCache;
