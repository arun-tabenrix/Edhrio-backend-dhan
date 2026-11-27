'use strict';

const { sequelize } = require('../models');

// Baseline known expired expiries from public.expired_options for instant fallback & fast startup
const DEFAULT_EXPIRIES = [
    '2026-11-23', '2026-09-28', '2026-08-25',
    '2026-07-28', '2026-06-30', '2026-05-26',
    '2026-04-28', '2026-03-31', '2026-02-24',
    '2026-01-27', '2025-12-30', '2025-11-25',
    '2025-10-28', '2025-09-30', '2025-08-28',
    '2025-07-31', '2025-06-26', '2025-05-29',
    '2025-04-24', '2025-03-27', '2025-02-27',
    '2025-01-30', '2024-12-26', '2024-11-28',
    '2024-10-31', '2024-09-26', '2024-08-29',
    '2024-07-25', '2024-06-27', '2024-05-30',
    '2024-04-25', '2024-03-28'
];

let cachedExpiries = [...DEFAULT_EXPIRIES];
let lastCacheFetchTime = Date.now();
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes TTL

/**
 * Calculates current IST date and cutoff date for expired contracts.
 * On Indian exchanges (NSE/BSE), weekly/monthly contracts expire at 15:30 IST on the expiry day.
 * - If current time >= 15:30 IST: contracts expiring today are considered expired.
 * - If current time < 15:30 IST: only contracts strictly before today are considered expired.
 */
function getIstCurrentDateAndCutoff() {
    const now = new Date();
    const istString = now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
    const istDate = new Date(istString);

    const year = istDate.getFullYear();
    const month = String(istDate.getMonth() + 1).padStart(2, '0');
    const day = String(istDate.getDate()).padStart(2, '0');
    const todayStr = `${year}-${month}-${day}`;

    const hours = istDate.getHours();
    const minutes = istDate.getMinutes();
    const isPastMarketClose = hours > 15 || (hours === 15 && minutes >= 30);

    let cutoffDateStr = todayStr;
    if (!isPastMarketClose) {
        const yesterday = new Date(istDate);
        yesterday.setDate(yesterday.getDate() - 1);
        const yYear = yesterday.getFullYear();
        const yMonth = String(yesterday.getMonth() + 1).padStart(2, '0');
        const yDay = String(yesterday.getDate()).padStart(2, '0');
        cutoffDateStr = `${yYear}-${yMonth}-${yDay}`;
    }

    return { todayStr, isPastMarketClose, cutoffDateStr };
}

/**
 * Sanitizes data values: if null, undefined, NaN, or empty, returns 'NA'
 */
function sanitizeValue(val) {
    if (val === null || val === undefined || val === '') return 'NA';
    if (typeof val === 'number') {
        return Number.isNaN(val) ? 'NA' : val;
    }
    const str = String(val).trim();
    if (str === '') return 'NA';
    const num = Number(str);
    return Number.isNaN(num) ? str : num;
}

/**
 * Formats date into "YYYY-MM-DD HH:mm:ss GMT+0530 (India Standard Time)"
 * Replaces "Tue Nov 24 2026" style with "2026-11-24"
 */
function formatCustomDateString(val) {
    if (!val || val === 'NA') return 'NA';
    const date = new Date(val);
    if (isNaN(date.getTime())) return String(val);

    // Convert to IST (+5:30)
    const istTime = new Date(date.getTime() + (330 + date.getTimezoneOffset()) * 60000);

    const year = istTime.getFullYear();
    const month = String(istTime.getMonth() + 1).padStart(2, '0');
    const day = String(istTime.getDate()).padStart(2, '0');
    const hours = String(istTime.getHours()).padStart(2, '0');
    const minutes = String(istTime.getMinutes()).padStart(2, '0');
    const seconds = String(istTime.getSeconds()).padStart(2, '0');

    const datePart = `${year}-${month}-${day}`;
    const timePart = `${hours}:${minutes}:${seconds}`;

    return `${datePart} ${timePart} GMT+0530 (India Standard Time)`;
}

/**
 * Normalizes user-supplied timestamp string into standard PostgreSQL format: 'YYYY-MM-DD HH:mm:ss'.
 * Handles:
 *   "2026-04-01 09:15:00" -> "2026-04-01 09:15:00"
 *   "2026-04-01 09:15"    -> "2026-04-01 09:15:00"
 *   "2026-04-01T09:15:00" -> "2026-04-01 09:15:00"
 *   "2026-04-01+09:15:00" -> "2026-04-01 09:15:00"
 *   "2024-02-28T03:45:00.000Z" (UTC) -> "2024-02-28 09:15:00" (IST)
 */
function normalizeTimestampInput(input) {
    if (!input || !String(input).trim()) return null;
    let str = String(input).trim();

    // Replace '+' from URL encoding if any (e.g. '2026-04-01+09:15:00')
    if (str.includes('+') && !str.includes('T') && !str.includes('+05')) {
        str = str.replace(/\+/g, ' ');
    }

    // If ISO with Z (UTC) or offset, convert to IST (+5:30)
    if (str.toUpperCase().endsWith('Z') || str.includes('+05:30') || str.includes('+0530')) {
        const d = new Date(str);
        if (!isNaN(d.getTime())) {
            const istTime = new Date(d.getTime() + (330 + d.getTimezoneOffset()) * 60000);
            const year = istTime.getFullYear();
            const month = String(istTime.getMonth() + 1).padStart(2, '0');
            const day = String(istTime.getDate()).padStart(2, '0');
            const hours = String(istTime.getHours()).padStart(2, '0');
            const minutes = String(istTime.getMinutes()).padStart(2, '0');
            const seconds = String(istTime.getSeconds()).padStart(2, '0');
            return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
        }
    }

    // If ISO with 'T' e.g. 2026-04-01T09:15:00
    if (str.includes('T')) {
        str = str.replace('T', ' ');
    }

    const parts = str.split(' ');
    const datePart = parts[0];
    let timePart = parts[1] || '09:15:00';

    const timeSegments = timePart.split(':');
    const hh = String(timeSegments[0] || '09').padStart(2, '0');
    const mm = String(timeSegments[1] || '15').padStart(2, '0');
    const ss = String(timeSegments[2] || '00').padStart(2, '0');

    return `${datePart} ${hh}:${mm}:${ss}`;
}

/**
 * Normalizes user-supplied ATM query string into standard format.
 * Examples:
 *   "ATM" / "0" / "atm" -> "ATM"
 *   "ATM+1" / "atm+1" / "+1" / "1" -> "ATM+1"
 *   "ATM-1" / "atm-1" / "-1" -> "ATM-1"
 *   "ATM+2" / "+2" / "2" -> "ATM+2"
 *   "ATM-2" / "-2" -> "ATM-2"
 *   "ALL" / "*" -> "ALL"
 */
function normalizeAtmInput(input) {
    if (!input || typeof input !== 'string') return null;
    const clean = input.toUpperCase().replace(/\s+/g, '');
    if (clean === 'ALL' || clean === '*') return 'ALL';
    if (clean === 'ATM' || clean === '0' || clean === 'ATM+0' || clean === 'ATM-0') return 'ATM';

    const match = clean.match(/^(?:ATM)?([+-]?\d+)$/);
    if (match) {
        const offset = parseInt(match[1], 10);
        if (offset === 0) return 'ATM';
        return offset > 0 ? `ATM+${offset}` : `ATM${offset}`;
    }
    return clean;
}

/**
 * Fetches all distinct expiry dates from public.expired_options.
 * Uses in-memory caching to avoid table-scan overhead on every request.
 */
async function getAllExpiryDates() {
    const now = Date.now();
    if (cachedExpiries.length > 0 && (now - lastCacheFetchTime < CACHE_TTL_MS)) {
        return cachedExpiries;
    }

    try {
        const [results] = await sequelize.query(`
            WITH RECURSIVE t AS (
                (SELECT expiry FROM public.expired_options ORDER BY expiry DESC LIMIT 1)
                UNION ALL
                SELECT (SELECT expiry FROM public.expired_options WHERE expiry < t.expiry ORDER BY expiry DESC LIMIT 1)
                FROM t
                WHERE t.expiry IS NOT NULL
            )
            SELECT expiry FROM t WHERE expiry IS NOT NULL;
        `);

        if (results && results.length > 0) {
            cachedExpiries = results.map(r => r.expiry).filter(Boolean);
            lastCacheFetchTime = now;
        }
    } catch (err) {
        console.error("[OptionChainHistoricalService] Error refreshing expiry dates from DB, using cached list:", err.message);
    }

    return cachedExpiries;
}

/**
 * Fetches all expired expiry dates from public.expired_options.
 */
async function getExpiredExpiryDates() {
    const { cutoffDateStr } = getIstCurrentDateAndCutoff();
    const allExpiries = await getAllExpiryDates();
    return allExpiries.filter(e => e <= cutoffDateStr);
}

/**
 * Main service to fetch historical expired option chain data.
 *
 * Mandatory parameters: symbol, timestamp (for example: '2026-04-01 09:15:00')
 * Optional filters: expiry, atm (e.g. 'ATM', 'ATM+1'), optionType ('CALL' / 'PUT' / 'ALL')
 *
 * @param {Object} options
 * @param {string} options.symbol - Underlying symbol (e.g. 'TMPV', 'WIPRO') [MANDATORY]
 * @param {string} options.timestamp - Snapshot timestamp (e.g. '2026-04-01 09:15:00') [MANDATORY]
 * @param {string} [options.expiry] - Optional filter by expiry date (YYYY-MM-DD)
 * @param {string} [options.atm] - Optional filter by moneyness tier (e.g. 'ATM', 'ATM+1', 'ATM-1')
 * @param {string} [options.optionType] - Optional filter ('CE', 'PE', 'CALL', 'PUT', or 'ALL'). If omitted, returns interleaved CALL and PUT.
 * @param {number|string} [options.page=1] - 1-based page number for pagination
 * @param {number|string} [options.limit=15] - Records per page (default 15, or 'all')
 * @param {string} [options.sortOrder='ASC'] - Sort direction by strike ('ASC' or 'DESC')
 * @param {string} [options.format='flat'] - 'flat' (interleaved CALL, PUT, CALL, PUT) or 'paired' (matrix side-by-side per strike)
 */
async function getHistoricalExpiredOptions(options = {}) {
    const {
        symbol,
        timestamp,
        expiry,
        atm,
        optionType,
        fromDate,
        toDate,
        page = 1,
        limit = 15,
        sortOrder = 'ASC',
        format = 'flat'
    } = options;

    // Retrieve all expired expiry dates from public.expired_options for header metadata
    const allExpiryDates = await getExpiredExpiryDates();
    const sym = symbol ? String(symbol).toUpperCase().trim() : '';

    // Validate mandatory parameters (symbol, timestamp)
    const missing = [];
    if (!symbol || !String(symbol).trim()) missing.push('symbol');
    if (!timestamp || !String(timestamp).trim()) missing.push('timestamp');

    if (missing.length > 0) {
        return {
            success: false,
            message: `Missing mandatory parameter(s): ${missing.join(', ')}. Parameters ('symbol', 'timestamp') are required. (e.g. symbol=TMPV&timestamp=2026-04-01 09:15:00)`,
            missing_parameters: missing,
            expiry_dates: allExpiryDates
        };
    }

    const normalizedTs = normalizeTimestampInput(timestamp);
    if (!normalizedTs) {
        return {
            success: false,
            message: `Invalid timestamp format '${timestamp}'. Expected format: 'YYYY-MM-DD HH:mm:ss' (e.g. 2026-04-01 09:15:00).`,
            expiry_dates: allExpiryDates
        };
    }

    // Optional optionType filter (if provided)
    let optTypeValues = [];
    let effectiveOptType = 'ALL';
    if (optionType && String(optionType).trim()) {
        const rawOptType = String(optionType).toUpperCase().trim();
        if (['CE', 'CALL'].includes(rawOptType)) {
            optTypeValues = ['CALL', 'CE'];
            effectiveOptType = 'CALL';
        } else if (['PE', 'PUT'].includes(rawOptType)) {
            optTypeValues = ['PUT', 'PE'];
            effectiveOptType = 'PUT';
        } else if (rawOptType !== 'ALL') {
            return {
                success: false,
                message: `Invalid optionType '${optionType}'. Must be 'CE', 'PE', 'CALL', 'PUT', or 'ALL'.`,
                expiry_dates: allExpiryDates
            };
        }
    }

    // Optional expiry filter (if provided)
    const selectedExpiry = expiry && String(expiry).trim() ? String(expiry).trim() : null;
    if (selectedExpiry) {
        const { cutoffDateStr } = getIstCurrentDateAndCutoff();
        if (selectedExpiry > cutoffDateStr) {
            return {
                success: false,
                expiry_dates: allExpiryDates,
                symbol: sym,
                expiry: selectedExpiry,
                message: `Expiry date '${selectedExpiry}' is a future/active contract. This API is strictly restricted to expired contracts. Available expired dates: ${allExpiryDates.slice(0, 10).join(', ')}...`
            };
        }
    }

    // Optional atm filter (if provided)
    const requestedAtm = atm && String(atm).trim() ? normalizeAtmInput(atm) : null;

    // Parse pagination parameters (Default limit: 15, Default page: 1)
    const isAllLimit = String(limit).toLowerCase() === 'all' || limit === -1;
    const parsedLimit = parseInt(limit, 10);
    const safeLimit = isAllLimit
        ? null
        : ((isNaN(parsedLimit) || parsedLimit <= 0) ? 15 : Math.min(parsedLimit, 1000));

    const parsedPage = parseInt(page, 10);
    const safePage = (isNaN(parsedPage) || parsedPage <= 0) ? 1 : parsedPage;
    const orderDirection = String(sortOrder).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';

    // Step 1: Fast seek for immediate prior snapshot timestamp to compute oi_change & oi_percent_change
    let prevTimestamp = null;
    try {
        const [prevRows] = await sequelize.query(`
            SELECT timestamp 
            FROM public.expired_options 
            WHERE symbol = :sym AND timestamp < :normalizedTs
            ORDER BY timestamp DESC 
            LIMIT 1;
        `, { replacements: { sym, normalizedTs } });

        if (prevRows && prevRows.length > 0) {
            prevTimestamp = prevRows[0].timestamp;
        }
    } catch (e) {
        console.warn("[OptionChainHistoricalService] Warning during prior timestamp lookup:", e.message);
    }

    const timestampsToFetch = prevTimestamp ? [normalizedTs, prevTimestamp] : [normalizedTs];

    // Base WHERE conditions for the CTE (partitioned across target and prior snapshot)
    const cteWhereConditions = [
        'symbol = :sym',
        'timestamp IN (:timestampsToFetch)'
    ];
    const replacements = { sym, normalizedTs, timestampsToFetch };

    if (selectedExpiry) {
        cteWhereConditions.push('expiry = :selectedExpiry');
        replacements.selectedExpiry = selectedExpiry;
    }

    if (requestedAtm && requestedAtm !== 'ALL') {
        cteWhereConditions.push('strike_atm = :requestedAtm');
        replacements.requestedAtm = requestedAtm;
    }

    if (optTypeValues.length > 0) {
        cteWhereConditions.push('option_type IN (:optTypeValues)');
        replacements.optTypeValues = optTypeValues;
    }

    const offset = safeLimit ? (safePage - 1) * safeLimit : 0;
    replacements.offset = offset;
    if (safeLimit) {
        replacements.limit = safeLimit;
    }

    const paginationSql = safeLimit ? 'LIMIT :limit OFFSET :offset' : '';

    // Step 2: Query CTE with LAG() over contract partitions to dynamically calculate oi_change and oi_percent_change
    const [rows] = await sequelize.query(`
        WITH base AS (
            SELECT 
                timestamp, symbol, expiry, strike, option_type, 
                open, high, low, close, oi, volume, iv, strike_atm, 
                exchange, security_id, created_at, updated_at,
                LAG(oi, 1) OVER (
                    PARTITION BY symbol, expiry, strike, option_type 
                    ORDER BY timestamp ASC
                ) AS prev_oi
            FROM public.expired_options 
            WHERE ${cteWhereConditions.join(' AND ')}
        )
        SELECT count(*) OVER() as full_count,
               timestamp, symbol, expiry, strike, option_type, 
               open, high, low, close, oi, 
               COALESCE(oi - prev_oi, 0) AS oi_change,
               CASE 
                   WHEN prev_oi IS NULL OR prev_oi = 0 THEN 0.00
                   ELSE ROUND(((oi - prev_oi)::numeric / prev_oi::numeric) * 100, 2)
               END AS oi_percent_change,
               volume, iv, strike_atm, 
               exchange, security_id, created_at, updated_at
        FROM base
        WHERE timestamp = :normalizedTs
        ORDER BY strike ${orderDirection}, CASE WHEN option_type = 'CALL' THEN 1 ELSE 2 END ASC
        ${paginationSql};
    `, { replacements });

    let totalRecords = 0;
    if (rows && rows.length > 0) {
        totalRecords = parseInt(rows[0].full_count, 10);
    } else if (offset > 0) {
        const [countCheck] = await sequelize.query(`
            SELECT count(*) as total 
            FROM public.expired_options 
            WHERE symbol = :sym AND timestamp = :normalizedTs
            ${selectedExpiry ? 'AND expiry = :selectedExpiry' : ''}
            ${requestedAtm && requestedAtm !== 'ALL' ? 'AND strike_atm = :requestedAtm' : ''}
            ${optTypeValues.length > 0 ? 'AND option_type IN (:optTypeValues)' : ''};
        `, { replacements });
        totalRecords = countCheck && countCheck.length > 0 ? parseInt(countCheck[0].total, 10) : 0;
    }

    const totalPages = safeLimit ? Math.ceil(totalRecords / safeLimit) : (totalRecords > 0 ? 1 : 0);
    const hasNextPage = safeLimit ? (safePage < totalPages) : false;
    const hasPrevPage = safeLimit ? (safePage > 1 && safePage <= totalPages + 1) : false;

    const paginationMeta = {
        current_page: safePage,
        limit: safeLimit || totalRecords,
        total_records: totalRecords,
        total_pages: totalPages,
        has_next_page: hasNextPage,
        has_prev_page: hasPrevPage,
        next_page: hasNextPage ? safePage + 1 : null,
        prev_page: hasPrevPage ? safePage - 1 : null
    };

    // If no records exist for this symbol at this timestamp, return "NA" as required
    if (totalRecords === 0) {
        return {
            success: true,
            expiry_dates: allExpiryDates,
            symbol: sym,
            timestamp: normalizedTs,
            ...(selectedExpiry ? { expiry: selectedExpiry } : {}),
            ...(requestedAtm ? { atm: requestedAtm } : {}),
            option_type: effectiveOptType,
            total_records: 0,
            pagination: paginationMeta,
            data: 'NA',
            message: `No historical option chain data found for symbol '${sym}' at timestamp '${normalizedTs}'`
        };
    }

    let finalData;
    if (String(format).toLowerCase() === 'paired') {
        // Group into paired call/put objects per strike snapshot
        const pairedMap = new Map();
        for (const row of rows) {
            const strikeKey = `${row.strike}_${row.expiry}`;
            if (!pairedMap.has(strikeKey)) {
                pairedMap.set(strikeKey, {
                    timestamp: formatCustomDateString(row.timestamp),
                    symbol: sanitizeValue(row.symbol),
                    expiry: sanitizeValue(row.expiry),
                    strike: sanitizeValue(row.strike),
                    strike_atm: sanitizeValue(row.strike_atm),
                    exchange: sanitizeValue(row.exchange),
                    call: null,
                    put: null
                });
            }
            const item = pairedMap.get(strikeKey);
            const sideData = {
                option_type: sanitizeValue(row.option_type),
                open: sanitizeValue(row.open),
                high: sanitizeValue(row.high),
                low: sanitizeValue(row.low),
                close: sanitizeValue(row.close),
                oi: sanitizeValue(row.oi),
                oi_change: sanitizeValue(row.oi_change),
                oi_percent_change: sanitizeValue(row.oi_percent_change),
                volume: sanitizeValue(row.volume),
                iv: sanitizeValue(row.iv),
                security_id: sanitizeValue(row.security_id),
                created_at: formatCustomDateString(row.created_at),
                updated_at: formatCustomDateString(row.updated_at)
            };
            if (row.option_type === 'CALL') {
                item.call = sideData;
            } else if (row.option_type === 'PUT') {
                item.put = sideData;
            }
        }
        finalData = Array.from(pairedMap.values());
    } else {
        // Default flat array: strictly interleaved [ CALL, PUT, CALL, PUT, ... ]
        finalData = rows.map(row => ({
            timestamp: formatCustomDateString(row.timestamp),
            symbol: sanitizeValue(row.symbol),
            expiry: sanitizeValue(row.expiry),
            strike: sanitizeValue(row.strike),
            option_type: sanitizeValue(row.option_type),
            open: sanitizeValue(row.open),
            high: sanitizeValue(row.high),
            low: sanitizeValue(row.low),
            close: sanitizeValue(row.close),
            oi: sanitizeValue(row.oi),
            oi_change: sanitizeValue(row.oi_change),
            oi_percent_change: sanitizeValue(row.oi_percent_change),
            volume: sanitizeValue(row.volume),
            iv: sanitizeValue(row.iv),
            strike_atm: sanitizeValue(row.strike_atm),
            exchange: sanitizeValue(row.exchange),
            security_id: sanitizeValue(row.security_id),
            created_at: formatCustomDateString(row.created_at),
            updated_at: formatCustomDateString(row.updated_at)
        }));
    }

    return {
        success: true,
        expiry_dates: allExpiryDates,
        symbol: sym,
        timestamp: normalizedTs,
        ...(selectedExpiry ? { expiry: selectedExpiry } : {}),
        ...(requestedAtm ? { atm: requestedAtm } : {}),
        option_type: effectiveOptType,
        total_records: totalRecords,
        pagination: paginationMeta,
        data: finalData
    };
}

module.exports = {
    getAllExpiryDates,
    getExpiredExpiryDates,
    getHistoricalExpiredOptions,
    normalizeTimestampInput,
    normalizeAtmInput,
    getIstCurrentDateAndCutoff,
    sanitizeValue
};
