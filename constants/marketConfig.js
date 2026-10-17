'use strict';

/**
 * Centralized Market & Landing Configuration
 * Single Source of Truth (SSOT)
 * Modify values here or in environment variables to update behavior across the entire backend.
 */
module.exports = {
    // Number of news headlines fetched from DhanHQ and returned by news endpoints
    NEWS_LIMIT: Number(process.env.NEWS_LIMIT) || 12,

    // Number of top gainers / losers / volume movers
    MOVERS_LIMIT: Number(process.env.MOVERS_LIMIT) || 10,
};
