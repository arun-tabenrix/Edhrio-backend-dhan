const { sequelize } = require('../models');
const cron = require('node-cron');
const store = require('./marketStore');
const smartApi = require('./smartApi');
const { fetchTop200Stocks } = require('./stockService');
const {
    getExpectedIntradaySlots,
    getIstPartsFromMs,
    getNseSessionForDate,
} = require('./marketCalendar');

const EXCHANGE = 'NSE';
const INTERVAL_MINUTES = 5;
const ENABLED = process.env.ENABLE_POST_MARKET_CANDLE_REPAIR !== 'false';
const SYMBOL_DELAY_MS = Number(process.env.POST_MARKET_REPAIR_SYMBOL_DELAY_MS || 200);
const MAX_SYMBOLS = Number(process.env.POST_MARKET_REPAIR_MAX_SYMBOLS || 0);

let timer = null;
let repairInFlight = false;
let completedDate = null;
let lastSkipLogAt = 0;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function shouldLogSkip() {
    const now = Date.now();
    if (now - lastSkipLogAt < 10 * 60 * 1000) return false;
    lastSkipLogAt = now;
    return true;
}

function formatISTString(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
}

function isoToISTString(isoStr) {
    const d = new Date(isoStr);
    return formatISTString(d);
}

function isIndexSymbol(symbol) {
    const uSym = String(symbol || '').toUpperCase();
    return uSym.includes('NIFTY') || uSym.includes('SENSEX') || uSym.includes('BANKEX') || uSym.includes('FINNIFTY');
}

function getRepairStocks() {
    const stocks = (store.stocks || [])
        .filter(stock => stock && stock.token && String(stock.segment || EXCHANGE).toUpperCase() === EXCHANGE)
        .filter(stock => !isIndexSymbol(stock.name || stock.userCode));

    return MAX_SYMBOLS > 0 ? stocks.slice(0, MAX_SYMBOLS) : stocks;
}

/**
 * Audits historical_candles5m for a specific stock and date string (YYYY-MM-DD).
 */
async function auditStockDay(stock, dateStr) {
    const symbol = (stock.name || stock.userCode).toUpperCase();
    const openTime = `${dateStr} 09:15:00`;
    const closeTime = `${dateStr} 15:30:00`;

    const [rows] = await sequelize.query(`
        SELECT to_char(timestamp, 'YYYY-MM-DD HH24:MI:SS') as datetime, open, high, low, close, volume
        FROM historical_candles5m
        WHERE symbol = :symbol AND timestamp >= :openTime AND timestamp <= :closeTime;
    `, {
        replacements: { symbol, openTime, closeTime }
    });

    const validCount = rows.filter(r => Number(r.volume) >= 0 && Number(r.close) > 0).length;

    // Check count in candles table as well
    const openUtc = new Date(openTime + " +05:30");
    const closeUtc = new Date(closeTime + " +05:30");
    const [candlesRows] = await sequelize.query(`
        SELECT timestamp FROM candles
        WHERE symbol = :symbol AND exchange = 'NSE' AND interval = 'FIVE_MINUTE'
          AND timestamp >= :openUtc AND timestamp <= :closeUtc;
    `, {
        replacements: { symbol, openUtc, closeUtc }
    });

    // Expected slots during market hours is 72 slots (09:15 to 15:30)
    const expectedCount = 72;
    const isComplete = (validCount >= expectedCount) && (candlesRows.length >= expectedCount);

    return {
        symbol,
        validCount,
        expectedCount,
        missingCount: expectedCount - validCount,
        complete: isComplete,
        existingRows: rows
    };
}

/**
 * Repair candles for a single stock on a given dateStr (YYYY-MM-DD) in historical_candles5m.
 */
async function repairStockDay(stock, dateStr) {
    const symbol = (stock.name || stock.userCode).toUpperCase();
    const securityId = stock.token;

    const before = await auditStockDay(stock, dateStr);
    if (before.complete) {
        return { status: 'complete', before, after: before, saved: 0 };
    }

    let saved = 0;
    try {
        const response = await smartApi.getCandleData({
            exchange: "NSE",
            symboltoken: securityId,
            interval: "FIVE_MINUTE",
            fromdate: dateStr,
            todate: dateStr,
            symbol: symbol
        });

        if (response && response.status && Array.isArray(response.data)) {
            for (const row of response.data) {
                const tickTimeStr = isoToISTString(row[0]);
                const open = parseFloat(row[1]);
                const high = parseFloat(row[2]);
                const low = parseFloat(row[3]);
                const close = parseFloat(row[4]);
                const volume = Math.abs(Number(row[5] || 0));

                if (open > 0 && close > 0) {
                    // 1. Insert into historical_candles5m (IST Timestamp)
                    await sequelize.query(`
                        INSERT INTO historical_candles5m (symbol, timestamp, open, high, low, close, volume)
                        VALUES (:symbol, :datetime, :open, :high, :low, :close, :volume)
                        ON CONFLICT (symbol, timestamp) DO UPDATE SET
                            open = EXCLUDED.open,
                            high = EXCLUDED.high,
                            low = EXCLUDED.low,
                            close = EXCLUDED.close,
                            volume = EXCLUDED.volume;
                    `, {
                        replacements: { symbol, datetime: tickTimeStr, open, high, low, close, volume }
                    });

                    // 2. Dual Insert into candles table (UTC Timestamp with Security Token)
                    const utcTimestamp = new Date(tickTimeStr + " +05:30");
                    await sequelize.query(`
                        INSERT INTO candles (symbol, token, exchange, interval, timestamp, open, high, low, close, volume, "createdAt", "updatedAt")
                        VALUES (:symbol, :token, 'NSE', 'FIVE_MINUTE', :utcTimestamp, :open, :high, :low, :close, :volume, NOW(), NOW())
                        ON CONFLICT (symbol, exchange, interval, timestamp) DO UPDATE SET
                            token = EXCLUDED.token,
                            open = EXCLUDED.open,
                            high = EXCLUDED.high,
                            low = EXCLUDED.low,
                            close = EXCLUDED.close,
                            volume = EXCLUDED.volume,
                            "updatedAt" = NOW();
                    `, {
                        replacements: { symbol, token: stock.token, utcTimestamp, open, high, low, close, volume }
                    });
                    saved++;
                }
            }
        }
    } catch (err) {
        console.error(`[PostMarketRepair] Error repairing ${symbol}:`, err.message);
    }

    const after = await auditStockDay(stock, dateStr);
    return {
        status: after.complete ? 'repaired' : 'incomplete',
        before,
        after,
        saved
    };
}

async function runPostMarketCandleRepair(options = {}) {
    if (!ENABLED && !options.force) return { skipped: true, reason: 'disabled' };
    if (repairInFlight) return { skipped: true, reason: 'already_running' };

    const nowParts = getIstPartsFromMs(Date.now());
    const dateStr = options.dateStr || nowParts.dateStr;
    const session = getNseSessionForDate(dateStr);

    if (!session && !options.force) {
        if (shouldLogSkip()) console.log(`[PostMarketRepair] ${dateStr} is not an NSE trading day. Skipping.`);
        return { skipped: true, reason: 'not_trading_day' };
    }

    if (!store.stocks || store.stocks.length === 0) {
        await fetchTop200Stocks();
    }

    const stocks = getRepairStocks();
    if (stocks.length === 0) {
        console.warn('[PostMarketRepair] No NSE equity stocks loaded in market store. Skipping.');
        return { skipped: true, reason: 'no_stocks' };
    }

    repairInFlight = true;
    const summary = {
        dateStr,
        checked: 0,
        alreadyComplete: 0,
        repaired: 0,
        incomplete: 0,
        saved: 0
    };

    console.log(
        `\n================================================================================\n` +
        `[PostMarketRepair] Starting ${dateStr} 5m Candle Audit & Repair into 'historical_candles5m' for ${stocks.length} stocks...\n` +
        `================================================================================`
    );

    try {
        for (let i = 0; i < stocks.length; i++) {
            const stock = stocks[i];
            summary.checked += 1;

            const result = await repairStockDay(stock, dateStr);

            if (result.status === 'complete') {
                summary.alreadyComplete += 1;
            } else if (result.status === 'repaired') {
                summary.repaired += 1;
                summary.saved += result.saved;
                console.log(
                    `[PostMarketRepair] 💾 ${result.after.symbol.padEnd(12)}: Repaired ${result.saved} candle(s) | ` +
                    `Valid: ${result.after.validCount}/72`
                );
            } else {
                summary.incomplete += 1;
                summary.saved += result.saved || 0;
            }

            if (SYMBOL_DELAY_MS > 0 && i < stocks.length - 1) {
                await sleep(SYMBOL_DELAY_MS);
            }
        }

        if (summary.incomplete === 0 && summary.checked === stocks.length) {
            completedDate = dateStr;
            console.log(`[PostMarketRepair] ✅ ${dateStr} Snapshot 100% complete for all ${stocks.length} stocks in 'historical_candles5m'.`);
        }

        console.log(
            `\n================================================================================\n` +
            `[PostMarketRepair CLOSED] Finished ${dateStr} Repair Run.\n` +
            `- Checked    : ${summary.checked}/${stocks.length}\n` +
            `- Complete   : ${summary.alreadyComplete}\n` +
            `- Repaired   : ${summary.repaired}\n` +
            `- Incomplete : ${summary.incomplete}\n` +
            `- Rows Saved : ${summary.saved} inserted/updated in 'historical_candles5m'\n` +
            `================================================================================\n`
        );

        return summary;
    } finally {
        repairInFlight = false;
    }
}

function startPostMarketCandleRepair() {
    if (!ENABLED) {
        console.log('[PostMarketRepair] Disabled by ENABLE_POST_MARKET_CANDLE_REPAIR=false.');
        return;
    }

    if (timer) return;

    // Cron expression runs every 5 minutes starting at 3:30 PM (15:30) through 5:59 PM (17:59) Monday through Friday.
    timer = [
        cron.schedule('30-55/5 15 * * 1-5', () => {
            runPostMarketCandleRepair().catch(err => {
                console.error('[PostMarketRepair] Scheduled run failed:', err.message);
            });
        }, {
            scheduled: true,
            timezone: "Asia/Kolkata"
        }),
        cron.schedule('*/5 16,17 * * 1-5', () => {
            runPostMarketCandleRepair().catch(err => {
                console.error('[PostMarketRepair] Scheduled run failed:', err.message);
            });
        }, {
            scheduled: true,
            timezone: "Asia/Kolkata"
        })
    ];

    console.log('[PostMarketRepair] Cron scheduler armed. Will run every 5m from 3:30 PM to 5:59 PM IST (Mon-Fri) to repair historical_candles5m.');
}

module.exports = {
    runPostMarketCandleRepair,
    startPostMarketCandleRepair,
};
