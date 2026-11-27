const { Op } = require("sequelize");
const { ExpiredOptions, sequelize } = require("../models");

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
 * Fetch main data table with filters, sorting, and pagination from `options_chain`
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
        const optionType = req.query.optionType || req.query.option_type || req.query.type;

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

        // Support CE/CALL and PE/PUT seamlessly in Data Table
        if (optionType && String(optionType).trim().toUpperCase() !== "ALL") {
            const rawOpt = String(optionType).trim().toUpperCase();
            if (rawOpt === "CE" || rawOpt === "CALL") {
                whereClause.option_type = { [Op.in]: ["CALL", "CE"] };
            } else if (rawOpt === "PE" || rawOpt === "PUT") {
                whereClause.option_type = { [Op.in]: ["PUT", "PE"] };
            }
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

        const rows = await ExpiredOptions.findAll(queryOptions);
        const totalRecords = fetchAll
            ? rows.length
            : await ExpiredOptions.count({ where: whereClause });

        return res.status(200).json({
            success: true,
            count: rows.length,
            totalRecords,
            filters: {
                stockName: stockName || null,
                expiry: expiryDate || null,
                date: selectedDate || null,
                optionType: optionType || null,
            },
            data: rows,
        });
    } catch (error) {
        console.error("Error fetching Option Chain Data Table:", error);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

/**
 * Fetch unique symbols from `options_chain`
 */
exports.getUniqueSymbols = async (req, res) => {
    try {
        const now = Date.now();
        if (cachedSymbols && now - lastSymbolsCacheTime < SYMBOLS_CACHE_DURATION) {
            return res.status(200).json({ success: true, data: cachedSymbols });
        }

        const [results] = await sequelize.query(`
            SELECT DISTINCT symbol FROM expired_options ORDER BY symbol ASC;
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
 * Fetch unique expiry dates from `expired_options`
 * Endpoint: GET /api/options/expiries
 * Query params (optional):
 *   - symbol or stockName: filter expiries for a particular symbol (e.g. 'TMPV', 'ABB')
 *   - order or sortOrder: 'DESC' (default) or 'ASC'
 */
exports.getUniqueExpiries = async (req, res) => {
    try {
        const symbol = req.query.symbol || req.query.stockName;
        const stockName = (symbol && symbol !== "All Stocks") ? String(symbol).toUpperCase().trim() : "all";
        const order = String(req.query.order || req.query.sortOrder || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";
        const cacheKey = `${stockName}_${order}`;
        const now = Date.now();

        if (cachedExpiries[cacheKey] && now - cachedExpiries[cacheKey].timestamp < EXPIRIES_CACHE_DURATION) {
            return res.status(200).json({ 
                success: true, 
                count: cachedExpiries[cacheKey].data.length, 
                data: cachedExpiries[cacheKey].data 
            });
        }

        const op = order === "ASC" ? ">" : "<";
        let query = "";
        const replacements = {};

        if (stockName !== "all") {
            query = `
                WITH RECURSIVE t AS (
                    (SELECT expiry FROM public.expired_options WHERE symbol = :stockName ORDER BY expiry ${order} LIMIT 1)
                    UNION ALL
                    SELECT (SELECT expiry FROM public.expired_options WHERE symbol = :stockName AND expiry ${op} t.expiry ORDER BY expiry ${order} LIMIT 1)
                    FROM t
                    WHERE t.expiry IS NOT NULL
                )
                SELECT expiry FROM t WHERE expiry IS NOT NULL;
            `;
            replacements.stockName = stockName;
        } else {
            query = `
                WITH RECURSIVE t AS (
                    (SELECT expiry FROM public.expired_options ORDER BY expiry ${order} LIMIT 1)
                    UNION ALL
                    SELECT (SELECT expiry FROM public.expired_options WHERE expiry ${op} t.expiry ORDER BY expiry ${order} LIMIT 1)
                    FROM t
                    WHERE t.expiry IS NOT NULL
                )
                SELECT expiry FROM t WHERE expiry IS NOT NULL;
            `;
        }

        const [results] = await sequelize.query(query, { replacements });
        const expiryList = results.map((e) => e.expiry).filter(Boolean);

        cachedExpiries[cacheKey] = {
            data: expiryList,
            timestamp: now,
        };

        return res.status(200).json({ 
            success: true, 
            count: expiryList.length, 
            data: expiryList 
        });
    } catch (error) {
        console.error("Error fetching unique expiries:", error);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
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

/**
 * REST API to get historical option chain data for expired contracts only.
 * Mandatory query parameters: symbol, timestamp (for example: 2026-04-01 09:15:00).
 * (expiry, atm, optionType are optional filters).
 * Always returns all available expiry dates at the start of the response ("expiry_dates": [...]).
 * Missing/unavailable data fields are safely formatted as "NA".
 */
exports.getHistoricalExpiredOptionChain = async (req, res) => {
    try {
        const { getHistoricalExpiredOptions } = require("../services/optionChainHistoricalService");

        const symbol = req.query.symbol || req.query.stockName;
        const timestamp = req.query.timestamp || req.query.datetime || req.query.date || req.query.time;
        const expiry = req.query.expiry || req.query.expiry_date || req.query.expiryDate;
        const atm = req.query.atm || req.query.strike_atm || req.query.strikeAtm;
        const optionType = req.query.optionType || req.query.option_type || req.query.type;
        const fromDate = req.query.fromDate || req.query.fromdate;
        const toDate = req.query.toDate || req.query.todate;
        const page = req.query.page;
        const limit = req.query.limit;
        const sortOrder = req.query.sortOrder || req.query.order || req.query.sort;
        const format = req.query.format || req.query.view;

        const result = await getHistoricalExpiredOptions({
            symbol: symbol ? String(symbol).trim() : '',
            timestamp: timestamp ? String(timestamp).trim() : '',
            expiry: expiry ? String(expiry).trim() : undefined,
            atm: atm ? String(atm).trim() : undefined,
            optionType: optionType ? String(optionType).trim() : undefined,
            fromDate,
            toDate,
            page,
            limit,
            sortOrder,
            format
        });

        if (!result.success) {
            return res.status(400).json(result);
        }

        return res.status(200).json(result);
    } catch (error) {
        console.error("Error fetching historical expired option chain:", error);
        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
            error: error.message
        });
    }
};

// Alias for seamless backward compatibility
exports.getHistoricalOptionChain = exports.getHistoricalExpiredOptionChain;

