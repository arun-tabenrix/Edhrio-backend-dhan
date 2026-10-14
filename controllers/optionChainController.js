const { Op } = require("sequelize");
const { OptionChainData, sequelize } = require("../models");
const { processTargetFolder } = require("../services/ingestionService");
const path = require("path");

// In-memory cache for unique symbols and expiries
let cachedSymbols = null;
let lastSymbolsCacheTime = 0;
const SYMBOLS_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes
let cachedExpiries = {}; // Key: stockName (or 'all'), Value: { data, timestamp }
const EXPIRIES_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes
const DATA_TABLE_MAX_LIMIT = 500;
const DATA_TABLE_ALL_LIMIT = 5000;
const DATA_TABLE_ATTRIBUTES = [
    "id",
    "date_ist",
    "symbol",
    "expiry_date",
    "strike",
    "option_side",
    "request_option_type",
    "response_leg",
    "side",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "oi",
    "iv",
    "timestamp_ist",
    "timestamp_epoch",
];
const DATA_TABLE_SORT_FIELDS = new Set([
    "id",
    "date_ist",
    "symbol",
    "expiry_date",
    "strike",
    "option_side",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "oi",
    "iv",
    "timestamp_ist",
    "timestamp_epoch",
    "createdAt",
    "updatedAt",
]);

// Helper to clear caches on demand (e.g., after data ingestion)
function clearOptionChainCache() {
    cachedSymbols = null;
    lastSymbolsCacheTime = 0;
    cachedExpiries = {};
}

function parseDateFilter(value) {
    if (!value) return null;

    const raw = String(value).trim();
    const normalized = raw.replace(/\//g, "-");
    let yyyy;
    let mm;
    let dd;

    let match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
        [, yyyy, mm, dd] = match;
    } else {
        match = normalized.match(/^(\d{2})-(\d{2})-(\d{4})$/);
        if (!match) return null;
        [, dd, mm, yyyy] = match;
    }

    const year = Number(yyyy);
    const month = Number(mm);
    const day = Number(dd);
    const parsed = new Date(Date.UTC(year, month - 1, day));

    if (
        parsed.getUTCFullYear() !== year ||
        parsed.getUTCMonth() !== month - 1 ||
        parsed.getUTCDate() !== day
    ) {
        return null;
    }

    const isoDate = `${yyyy}-${mm}-${dd}`;
    const indianDate = `${dd}-${mm}-${yyyy}`;
    const startEpoch = Math.floor(new Date(`${isoDate}T00:00:00+05:30`).getTime() / 1000);

    return {
        variants: [...new Set([raw, normalized, isoDate, indianDate])],
        isoDate,
        indianDate,
        startEpoch,
        endEpoch: startEpoch + 24 * 60 * 60 - 1,
    };
}

/**
 * Fetch main data table with filters, sorting, and pagination
 */
exports.getDataTable = async (req, res) => {
    try {
        // 1. Optional limit. Frontend can pass limit=all to receive all matching rows.
        const fetchAll = !req.query.limit || req.query.limit === "all";
        const requestedLimit = parseInt(req.query.limit, 10);
        const limit = fetchAll
            ? null
            : Math.min(Math.max(requestedLimit || DATA_TABLE_ALL_LIMIT, 1), DATA_TABLE_ALL_LIMIT);

        // 2. Filters Setup
        const whereClause = {};
        const stockName = req.query.stockName || req.query.symbol;
        const expiryDate = req.query.expiry_date || req.query.expiryDate;
        const selectedDate = req.query.date || req.query.selectedDate || req.query.selectDate || req.query.date_ist;

        // Stock Name (Symbol) Filter
        if (stockName && stockName !== "All Stocks") {
            whereClause.symbol = String(stockName).toUpperCase();
        }

        // Expiry Date Filter
        if (expiryDate && expiryDate !== "All Expiries") {
            const parsedExpiry = parseDateFilter(expiryDate);
            whereClause.expiry_date = parsedExpiry?.indianDate || String(expiryDate).trim();
        }

        // Single selected date filter from frontend date picker.
        if (selectedDate) {
            const parsedDate = parseDateFilter(selectedDate);
            if (!parsedDate) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid date. Use YYYY-MM-DD, DD-MM-YYYY, or DD/MM/YYYY format.",
                });
            }

            whereClause[Op.or] = [
                { date_ist: { [Op.in]: parsedDate.variants } },
                { timestamp_epoch: { [Op.between]: [parsedDate.startEpoch, parsedDate.endEpoch] } },
            ];
        }

        // Date Range Filter (Using timestamp_epoch which has valid Unix timestamps)
        if (!selectedDate && (req.query.fromDate || req.query.toDate)) {
            whereClause.timestamp_epoch = {};
            if (req.query.fromDate) {
                const parsedFromDate = parseDateFilter(req.query.fromDate);
                whereClause.timestamp_epoch[Op.gte] = parsedFromDate
                    ? parsedFromDate.startEpoch
                    : Math.floor(new Date(req.query.fromDate).getTime() / 1000);
            }
            if (req.query.toDate) {
                const parsedToDate = parseDateFilter(req.query.toDate);
                if (parsedToDate) {
                    whereClause.timestamp_epoch[Op.lte] = parsedToDate.endEpoch;
                } else {
                    const endDate = new Date(req.query.toDate);
                    endDate.setHours(23, 59, 59, 999);
                    whereClause.timestamp_epoch[Op.lte] = Math.floor(endDate.getTime() / 1000);
                }
            }
        }

        // 3. Sorting Setup
        let sortBy = req.query.sortBy || "timestamp_epoch"; // Default sort by valid epoch
        if (sortBy === "timestamp_ist") sortBy = "timestamp_epoch"; // Redirect invalid column
        if (!DATA_TABLE_SORT_FIELDS.has(sortBy)) sortBy = "timestamp_epoch";
        const sortOrder = req.query.sortOrder === "ASC" ? "ASC" : "DESC"; // Default to DESC
        const orderClause = [[sortBy, sortOrder]];

        // 4. Query Database
        const queryOptions = {
            where: whereClause,
            order: orderClause,
            attributes: DATA_TABLE_ATTRIBUTES,
        };

        if (!fetchAll) {
            queryOptions.limit = limit;
        }

        const rows = await OptionChainData.findAll(queryOptions);
        const pageRows = rows;

        // Map and normalize option_type (CE/PE)
        const formattedRows = pageRows.map((row) => {
            const data = row.toJSON();
            let type =
                data.option_side ||
                data.response_leg ||
                data.side ||
                data.request_option_type ||
                "Unknown";
            if (type.toUpperCase() === "CALL") type = "CE";
            if (type.toUpperCase() === "PUT") type = "PE";
            data.optionType = type.toUpperCase();

            // remove unnecessary columns to keep response light
            delete data.request_option_type;
            delete data.response_leg;
            delete data.side;

            return data;
        });

        const totalRecords = fetchAll
            ? formattedRows.length
            : await OptionChainData.count({ where: whereClause });

        // 6. Return Response
        return res.status(200).json({
            success: true,
            count: formattedRows.length,
            totalRecords,
            filters: {
                stockName: stockName || null,
                expiry_date: expiryDate || null,
                date: selectedDate || null,
            },
            data: formattedRows,
        });
    } catch (error) {
        console.error("Error fetching Option Chain Data Table:", error);
        return res
            .status(500)
            .json({ success: false, message: "Internal Server Error" });
    }
};

/**
 * Fetch unique symbols for dropdown (optimized with recursive CTE and caching)
 */
exports.getUniqueSymbols = async (req, res) => {
    try {
        const now = Date.now();
        if (cachedSymbols && now - lastSymbolsCacheTime < SYMBOLS_CACHE_DURATION) {
            return res.status(200).json({ success: true, data: cachedSymbols });
        }

        // Fast index-skip scan emulation query for Postgres
        const query = `
            WITH RECURSIVE t AS (
                (SELECT symbol FROM option_chain_data ORDER BY symbol LIMIT 1)
                UNION ALL
                SELECT (SELECT symbol FROM option_chain_data WHERE symbol > t.symbol ORDER BY symbol LIMIT 1)
                FROM t
                WHERE t.symbol IS NOT NULL
            )
            SELECT symbol FROM t WHERE symbol IS NOT NULL;
        `;

        const [results] = await sequelize.query(query);
        const symbolList = results.map((s) => s.symbol).filter((s) => s != null);

        cachedSymbols = symbolList;
        lastSymbolsCacheTime = now;

        return res.status(200).json({ success: true, data: symbolList });
    } catch (error) {
        console.error("Error fetching unique symbols:", error);
        return res
            .status(500)
            .json({ success: false, message: "Internal Server Error" });
    }
};

/**
 * Fetch unique expiry dates for dropdown (optimized with recursive CTE and caching)
 */
exports.getUniqueExpiries = async (req, res) => {
    try {
        const stockName =
            req.query.stockName && req.query.stockName !== "All Stocks"
                ? req.query.stockName
                : "all";
        const now = Date.now();

        if (
            cachedExpiries[stockName] &&
            now - cachedExpiries[stockName].timestamp < EXPIRIES_CACHE_DURATION
        ) {
            return res
                .status(200)
                .json({ success: true, data: cachedExpiries[stockName].data });
        }

        let query;
        if (stockName !== "all") {
            // Fast index-skip scan for specific stock using composite index
            query = `
                WITH RECURSIVE t AS (
                    (SELECT expiry_date FROM option_chain_data WHERE symbol = :stockName ORDER BY expiry_date LIMIT 1)
                    UNION ALL
                    SELECT (SELECT expiry_date FROM option_chain_data WHERE symbol = :stockName AND expiry_date > t.expiry_date ORDER BY expiry_date LIMIT 1)
                    FROM t
                    WHERE t.expiry_date IS NOT NULL
                )
                SELECT expiry_date FROM t WHERE expiry_date IS NOT NULL;
            `;
        } else {
            // Fast index-skip scan for all stocks
            query = `
                WITH RECURSIVE t AS (
                    (SELECT expiry_date FROM option_chain_data ORDER BY expiry_date LIMIT 1)
                    UNION ALL
                    SELECT (SELECT expiry_date FROM option_chain_data WHERE expiry_date > t.expiry_date ORDER BY expiry_date LIMIT 1)
                    FROM t
                    WHERE t.expiry_date IS NOT NULL
                )
                SELECT expiry_date FROM t WHERE expiry_date IS NOT NULL;
            `;
        }

        const [results] = await sequelize.query(query, {
            replacements: { stockName },
        });
        const expiryList = results
            .map((e) => e.expiry_date)
            .filter((e) => e != null);

        cachedExpiries[stockName] = {
            data: expiryList,
            timestamp: now,
        };

        return res.status(200).json({ success: true, data: expiryList });
    } catch (error) {
        console.error("Error fetching unique expiries:", error);
        return res
            .status(500)
            .json({ success: false, message: "Internal Server Error" });
    }
};

/**
 * Smart endpoint to automatically scan and ingest the 'vikas' folder
 */
exports.ingestDumpData = async (req, res) => {
    try {
        const startTime = Date.now();
        const forceReingest = req.query.force === "true";

        // Find the absolute path to the vikas folder
        const vikasFolderPath = path.join(__dirname, "../vikas");

        const summary = await processTargetFolder(vikasFolderPath, forceReingest);

        // Clear option chain memory cache as new records are loaded
        clearOptionChainCache();

        // Calculate Execution Time
        const totalTimeMs = Date.now() - startTime;
        const minutes = Math.floor(totalTimeMs / 60000);
        const seconds = ((totalTimeMs % 60000) / 1000).toFixed(2);
        summary.executionTime = `${minutes} minute(s) and ${seconds} second(s)`;

        if (summary.filesProcessed === 0 && summary.filesSkipped > 0) {
            return res.status(200).json({
                success: true,
                message: "No new files found. All records are already saved.",
                details: summary,
            });
        }

        return res.status(200).json({
            success: true,
            message: forceReingest
                ? "Successfully FORCE re-ingested dump records."
                : "Successfully ingested new dump records.",
            details: summary,
        });
    } catch (error) {
        console.error("Error during smart ingestion:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
