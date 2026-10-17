'use strict';

const path = require('path');

let marketConfig = {};
try {
    marketConfig = require('../../constants/marketConfig');
} catch (e) {
    marketConfig = {};
}

/**
 * Landing Backend Centralized Constants
 * Inherits from shared constants/marketConfig with fallback to environment variables
 */
module.exports = {
    NEWS_LIMIT: Number(process.env.NEWS_LIMIT) || marketConfig.NEWS_LIMIT || 12,
    MOVERS_LIMIT: Number(process.env.MOVERS_LIMIT) || marketConfig.MOVERS_LIMIT || 10,
};
