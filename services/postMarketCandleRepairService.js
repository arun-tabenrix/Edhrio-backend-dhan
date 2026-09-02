const { Op } = require('sequelize');
const { Candle, sequelize } = require('../models');
const cron = require('node-cron');
const store = require('./marketStore');
const smartApi = require('./smartApi');
const { queuedApiCall } = require('./dbService');
const {
    getExpectedIntradaySlots,
    getIstPartsFromMs,
    getNseSessionForDate,
    isIntradayTimestampAllowed,
    minutesToHHMM,
} = require('./marketCalendar');

const EXCHANGE = 'NSE';
const INTERVAL = 'FIVE_MINUTE';
const ONE_MINUTE_INTERVAL = 'ONE_MINUTE';
const INTERVAL_MINUTES = 5;
const ENABLED = process.env.ENABLE_POST_MARKET_CANDLE_REPAIR !== 'false';
const CHECK_INTERVAL_MS = Number(process.env.POST_MARKET_REPAIR_INTERVAL_MS || 5 * 60 * 1000);
const SYMBOL_DELAY_MS = Number(process.env.POST_MARKET_REPAIR_SYMBOL_DELAY_MS || 300);
const MAX_SYMBOLS = Number(process.env.POST_MARKET_REPAIR_MAX_SYMBOLS || 0);
const START_DELAY_MINUTES = Number(process.env.POST_MARKET_REPAIR_DELAY_MINUTES || 0);
const LONG_RANGE_LOOKBACK_DAYS = Number(process.env.POST_MARKET_REPAIR_LONG_LOOKBACK_DAYS || 10);
const DB_COOLDOWN_MS = Number(process.env.POST_MARKET_REPAIR_DB_COOLDOWN_MS || 10 * 60 * 1000);
const DB_HEALTH_TIMEOUT_MS = Number(process.env.POST_MARKET_REPAIR_DB_HEALTH_TIMEOUT_MS || 5000);

let timer = null;
let repairInFlight = false;
let completedDate = null;
let lastSkipLogAt = 0;
let dbCooldownUntil = 0;
let lastDbCooldownLogAt = 0;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function shouldLogSkip() {
    const now = Date.now();
    if (now - lastSkipLogAt < 10 * 60 * 1000) return false;
    lastSkipLogAt = now;
    return true;
}

function isDbTimeoutOrConnectionError(err) {
    const text = `${err?.name || ''} ${err?.message || ''} ${err?.parent?.message || ''} ${err?.original?.message || ''}`;
    return err?.name === 'SequelizeConnectionError' ||
        err?.name === 'SequelizeConnectionAcquireTimeoutError' ||
        /timeout expired/i.test(text) ||
        /operation timeout/i.test(text) ||
        /connection.*timeout/i.test(text) ||
        /ECONNRESET|ECONNREFUSED|ETIMEDOUT/i.test(text);
}

function openDbCooldown(reason) {
    dbCooldownUntil = Date.now() + DB_COOLDOWN_MS;
    console.warn(
        `[PostMarketRepair] DB unavailable (${reason}). ` +
        `Pausing repair for ${Math.round(DB_COOLDOWN_MS / 60000)} minute(s) so user APIs can recover.`
    );
}

function isDbCooldownActive() {
    return dbCooldownUntil > Date.now();
}

function maybeLogDbCooldown() {
    if (!isDbCooldownActive()) return;
    const now = Date.now();
    if (now - lastDbCooldownLogAt < 60000) return;
    lastDbCooldownLogAt = now;
    console.warn(
        `[PostMarketRepair] DB cooldown active. Skipping repair for ` +
        `${Math.ceil((dbCooldownUntil - now) / 1000)}s.`
    );
}

async function withTimeout(promise, timeoutMs, label) {
    let timerId;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timerId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
    } finally {
        if (timerId) clearTimeout(timerId);
    }
}

async function assertDbHealthy() {
    if (isDbCooldownActive()) {
        maybeLogDbCooldown();
        return false;
    }

    try {
        await withTimeout(sequelize.authenticate(), DB_HEALTH_TIMEOUT_MS, 'DB health check');
        return true;
    } catch (err) {
        openDbCooldown(err.message);
        return false;
    }
}

function istDateTimeToUtc(dateStr, timeStr) {
    const [yyyy, mm, dd] = dateStr.split('-').map(Number);
    const [hours, minutes] = timeStr.split(':').map(Number);
    return new Date(Date.UTC(yyyy, mm - 1, dd, hours, minutes, 0) - (5.5 * 60 * 60 * 1000));
}

function addDaysToDateStr(dateStr, days) {
    const [yyyy, mm, dd] = dateStr.split('-').map(Number);
    const date = new Date(Date.UTC(yyyy, mm - 1, dd));
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

function parseAngelTimestamp(rawTs) {
    if (rawTs instanceof Date) return rawTs;
    if (typeof rawTs === 'string' && !rawTs.includes('T') && !rawTs.includes('Z') && !rawTs.includes('+')) {
        return new Date(`${rawTs} +05:30`);
    }
    return new Date(rawTs);
}

function isIndexSymbol(symbol) {
    const uSym = String(symbol || '').toUpperCase();
    return uSym.includes('NIFTY') || uSym.includes('SENSEX') || uSym.includes('BANKEX') || uSym.includes('FINNIFTY');
}

function getRepairStocks() {
    const stocks = (store.stocks || [])
        .filter(stock => stock && stock.token && String(stock.segment || EXCHANGE).toUpperCase() === EXCHANGE)
        .filter(stock => !isIndexSymbol(stock.name));

    return MAX_SYMBOLS > 0 ? stocks.slice(0, MAX_SYMBOLS) : stocks;
}

function isValidOhlc(candle) {
    const open = Number(candle.open);
    const high = Number(candle.high);
    const low = Number(candle.low);
    const close = Number(candle.close);

    return Number.isFinite(open) &&
        Number.isFinite(high) &&
        Number.isFinite(low) &&
        Number.isFinite(close) &&
        open > 0 &&
        high > 0 &&
        low > 0 &&
        close > 0 &&
        high >= low &&
        high >= open &&
        high >= close &&
        low <= open &&
        low <= close;
}

function isValidDbCandle(candle) {
    return isValidOhlc(candle) && Number(candle.volume) > 1;
}

function isRateLimitResponse(response) {
    const text = typeof response === 'string'
        ? response
        : JSON.stringify(response || '');

    return text.toLowerCase().includes('exceeding access rate') ||
        text.toLowerCase().includes('rate_limit_exhausted') ||
        text.toLowerCase().includes('access denied');
}

function isInvalidTokenResponse(response) {
    const text = typeof response === 'string'
        ? response
        : JSON.stringify(response || '');

    return String(response?.status) === '403' ||
        response?.errorcode === 'AB1004' ||
        response?.errorCode === 'AG8003' ||
        text.includes('Invalid Token') ||
        text.includes('Token missing');
}

function buildRepairRow(raw, stock, expectedSlotSet) {
    if (!Array.isArray(raw) || raw.length < 6) return null;

    const timestamp = parseAngelTimestamp(raw[0]);
    const ts = timestamp.getTime();
    if (!Number.isFinite(ts)) return null;
    if (!expectedSlotSet.has(ts)) return null;
    if (!isIntradayTimestampAllowed(timestamp, EXCHANGE, INTERVAL)) return null;

    const candle = {
        symbol: String(stock.name || '').toUpperCase(),
        token: String(stock.token),
        exchange: EXCHANGE,
        interval: INTERVAL,
        timestamp,
        time: Math.floor(ts / 1000),
        open: Number(raw[1]),
        high: Number(raw[2]),
        low: Number(raw[3]),
        close: Number(raw[4]),
        volume: Number(raw[5]),
    };

    if (!isValidDbCandle(candle)) return null;
    candle.volume = Math.trunc(candle.volume);
    return candle;
}

async function fetchAngelCandleResponse(stock, dateStr, session, interval, range = null) {
    const params = {
        exchange: EXCHANGE,
        symboltoken: String(stock.token),
        interval,
        fromdate: range?.fromdate || `${dateStr} ${session.open}`,
        todate: range?.todate || `${dateStr} ${session.close}`,
    };

    let response = await queuedApiCall(params);

    if (isInvalidTokenResponse(response)) {
        console.log(`[PostMarketRepair] Token expired while repairing ${stock.name}. Refreshing Angel session...`);
        const { login } = require('./authService');
        await login(true);
        response = await queuedApiCall(params);
    }

    if (isRateLimitResponse(response)) {
        return { data: [], rateLimited: true, message: response?.message || 'rate_limited' };
    }

    if (!response?.status || !Array.isArray(response.data) || response.data.length === 0) {
        return { data: [], rateLimited: false, message: response?.message || 'no_data' };
    }

    return { data: response.data, rateLimited: false };
}

async function fetchAngelRepairRows(stock, dateStr, session, expectedSlotSet) {
    const response = await fetchAngelCandleResponse(stock, dateStr, session, INTERVAL);

    if (response.rateLimited || response.message) {
        return { rows: [], rateLimited: response.rateLimited, message: response.message };
    }

    const rowsByTimestamp = new Map();
    response.data.forEach(raw => {
        const row = buildRepairRow(raw, stock, expectedSlotSet);
        if (row) rowsByTimestamp.set(row.timestamp.getTime(), row);
    });

    let longRangeAdded = 0;
    let longRangeRawCount = 0;
    if (LONG_RANGE_LOOKBACK_DAYS > 0 && rowsByTimestamp.size < expectedSlotSet.size) {
        const longRange = {
            fromdate: `${addDaysToDateStr(dateStr, -LONG_RANGE_LOOKBACK_DAYS)} ${session.open}`,
            todate: `${dateStr} ${session.close}`,
        };
        const longResponse = await fetchAngelCandleResponse(stock, dateStr, session, INTERVAL, longRange);

        if (longResponse.rateLimited) {
            return {
                rows: Array.from(rowsByTimestamp.values()).sort((a, b) => a.timestamp - b.timestamp),
                rateLimited: true,
                message: longResponse.message,
            };
        }

        if (Array.isArray(longResponse.data) && longResponse.data.length > 0) {
            longRangeRawCount = longResponse.data.length;
            longResponse.data.forEach(raw => {
                const row = buildRepairRow(raw, stock, expectedSlotSet);
                if (!row) return;

                const ts = row.timestamp.getTime();
                if (!rowsByTimestamp.has(ts)) {
                    rowsByTimestamp.set(ts, row);
                    longRangeAdded += 1;
                }
            });
        }
    }

    return {
        rows: Array.from(rowsByTimestamp.values()).sort((a, b) => a.timestamp - b.timestamp),
        rateLimited: false,
        longRangeAdded,
        longRangeRawCount,
    };
}

function getSlotMsForTimestamp(timestamp, dateStr, session) {
    const ms = timestamp instanceof Date ? timestamp.getTime() : new Date(timestamp).getTime();
    if (!Number.isFinite(ms)) return null;

    const parts = getIstPartsFromMs(ms);
    if (parts.dateStr !== dateStr) return null;

    const offsetMinutes = parts.totalMinutes - session.openMinutes;
    if (offsetMinutes < 0) return null;

    const slotMinutes = session.openMinutes + (Math.floor(offsetMinutes / INTERVAL_MINUTES) * INTERVAL_MINUTES);
    if (slotMinutes > session.closeMinutes - INTERVAL_MINUTES) return null;

    return istDateTimeToUtc(dateStr, minutesToHHMM(slotMinutes)).getTime();
}

function buildOneMinuteRow(raw, stock, oneMinuteSlotSet) {
    if (!Array.isArray(raw) || raw.length < 6) return null;

    const timestamp = parseAngelTimestamp(raw[0]);
    const ts = timestamp.getTime();
    if (!Number.isFinite(ts)) return null;
    if (!oneMinuteSlotSet.has(ts)) return null;
    if (!isIntradayTimestampAllowed(timestamp, EXCHANGE, ONE_MINUTE_INTERVAL)) return null;

    const candle = {
        symbol: String(stock.name || '').toUpperCase(),
        token: String(stock.token),
        exchange: EXCHANGE,
        interval: ONE_MINUTE_INTERVAL,
        timestamp,
        open: Number(raw[1]),
        high: Number(raw[2]),
        low: Number(raw[3]),
        close: Number(raw[4]),
        volume: Number(raw[5]),
    };

    if (!isValidOhlc(candle)) return null;
    if (!Number.isFinite(candle.volume) || candle.volume < 0) return null;

    candle.volume = Math.trunc(candle.volume);
    return candle;
}

function aggregateOneMinuteRows(rawRows, stock, dateStr, session, expectedSlotSet, missingSlotSet) {
    const closeUtc = istDateTimeToUtc(dateStr, session.close);
    const oneMinuteSlotSet = new Set(
        getExpectedIntradaySlots(dateStr, 1, closeUtc).map(slot => slot.timestamp.getTime())
    );
    const grouped = new Map();

    rawRows.forEach(raw => {
        const minuteCandle = buildOneMinuteRow(raw, stock, oneMinuteSlotSet);
        if (!minuteCandle) return;

        const slotMs = getSlotMsForTimestamp(minuteCandle.timestamp, dateStr, session);
        if (!slotMs || !expectedSlotSet.has(slotMs) || !missingSlotSet.has(slotMs)) return;

        if (!grouped.has(slotMs)) grouped.set(slotMs, []);
        grouped.get(slotMs).push(minuteCandle);
    });

    const aggregated = [];
    grouped.forEach((rows, slotMs) => {
        const uniqueRows = Array.from(
            new Map(rows.map(row => [row.timestamp.getTime(), row])).values()
        ).sort((a, b) => a.timestamp - b.timestamp);

        if (uniqueRows.length !== INTERVAL_MINUTES) return;

        const candle = {
            symbol: String(stock.name || '').toUpperCase(),
            token: String(stock.token),
            exchange: EXCHANGE,
            interval: INTERVAL,
            timestamp: new Date(Number(slotMs)),
            time: Math.floor(Number(slotMs) / 1000),
            open: Number(uniqueRows[0].open),
            high: Math.max(...uniqueRows.map(row => Number(row.high))),
            low: Math.min(...uniqueRows.map(row => Number(row.low))),
            close: Number(uniqueRows[uniqueRows.length - 1].close),
            volume: uniqueRows.reduce((sum, row) => sum + Number(row.volume || 0), 0),
        };

        if (isValidDbCandle(candle)) {
            candle.volume = Math.trunc(candle.volume);
            aggregated.push(candle);
        }
    });

    return aggregated.sort((a, b) => a.timestamp - b.timestamp);
}

async function fetchOneMinuteFallbackRows(stock, dateStr, session, expectedSlotSet, missingSlotSet) {
    if (!missingSlotSet.size) {
        return { rows: [], rateLimited: false };
    }

    const response = await fetchAngelCandleResponse(stock, dateStr, session, ONE_MINUTE_INTERVAL);
    if (response.rateLimited || response.message) {
        return { rows: [], rateLimited: response.rateLimited, message: response.message };
    }

    const rows = aggregateOneMinuteRows(response.data, stock, dateStr, session, expectedSlotSet, missingSlotSet);
    return {
        rows,
        rateLimited: false,
        rawCount: response.data.length,
    };
}

async function auditStockDay(stock, dateStr, expectedSlots, openUtc, closeUtc) {
    const expectedSlotSet = new Set(expectedSlots.map(slot => slot.timestamp.getTime()));
    const dbCandles = await Candle.findAll({
        attributes: ['timestamp', 'open', 'high', 'low', 'close', 'volume'],
        where: {
            symbol: String(stock.name || '').toUpperCase(),
            exchange: EXCHANGE,
            interval: INTERVAL,
            timestamp: {
                [Op.gte]: openUtc,
                [Op.lt]: closeUtc,
            },
        },
        order: [['timestamp', 'ASC']],
        raw: true,
    });

    const validSlots = new Set();
    let placeholderCount = 0;
    let invalidCount = 0;

    dbCandles.forEach(candle => {
        const ts = new Date(candle.timestamp).getTime();
        if (!expectedSlotSet.has(ts)) return;

        if (Number(candle.volume) <= 1) {
            placeholderCount += 1;
            return;
        }

        if (!isValidDbCandle(candle)) {
            invalidCount += 1;
            return;
        }

        validSlots.add(ts);
    });

    const missingSlotMs = expectedSlots
        .map(slot => slot.timestamp.getTime())
        .filter(ts => !validSlots.has(ts));

    return {
        dbCount: dbCandles.length,
        validCount: validSlots.size,
        placeholderCount,
        invalidCount,
        missingCount: missingSlotMs.length,
        missingSlotMs,
        complete: validSlots.size === expectedSlots.length && placeholderCount === 0 && invalidCount === 0,
    };
}

async function removePlaceholderCandles(stock, openUtc, closeUtc) {
    return Candle.destroy({
        where: {
            symbol: String(stock.name || '').toUpperCase(),
            exchange: EXCHANGE,
            interval: INTERVAL,
            timestamp: {
                [Op.gte]: openUtc,
                [Op.lt]: closeUtc,
            },
            volume: {
                [Op.lte]: 1,
            },
        },
    });
}

async function repairStockDay(stock, dateStr, session, expectedSlots, openUtc, closeUtc) {
    const before = await auditStockDay(stock, dateStr, expectedSlots, openUtc, closeUtc);
    if (before.complete) {
        return { status: 'complete', before, saved: 0, removed: 0 };
    }

    const expectedSlotSet = new Set(expectedSlots.map(slot => slot.timestamp.getTime()));
    const fetchResult = await fetchAngelRepairRows(stock, dateStr, session, expectedSlotSet);

    if (fetchResult.rateLimited) {
        return { status: 'rate_limited', before, saved: 0, removed: 0, message: fetchResult.message };
    }

    const targetSlotSet = new Set(before.missingSlotMs || []);
    const rowsToSave = fetchResult.rows.filter(row => targetSlotSet.has(row.timestamp.getTime()));

    if (fetchResult.longRangeRawCount > 0) {
        console.log(
            `[PostMarketRepair] ${stock.name}: long-range ${INTERVAL} fallback raw=${fetchResult.longRangeRawCount}, ` +
            `added=${fetchResult.longRangeAdded || 0}.`
        );
    }

    let saved = 0;
    if (rowsToSave.length > 0) {
        await Candle.bulkCreate(rowsToSave, {
            updateOnDuplicate: ['open', 'high', 'low', 'close', 'volume'],
        });
        saved = rowsToSave.length;
    }

    const removed = before.placeholderCount > 0 ? await removePlaceholderCandles(stock, openUtc, closeUtc) : 0;
    let after = await auditStockDay(stock, dateStr, expectedSlots, openUtc, closeUtc);
    let fallbackSaved = 0;

    if (!after.complete && after.missingCount > 0) {
        const missingSlotSet = new Set(after.missingSlotMs || []);
        const fallbackResult = await fetchOneMinuteFallbackRows(
            stock,
            dateStr,
            session,
            expectedSlotSet,
            missingSlotSet,
        );

        if (fallbackResult.rateLimited) {
            return {
                status: 'rate_limited',
                before,
                after,
                saved,
                fallbackSaved,
                removed,
                message: fallbackResult.message,
            };
        }

        if (fallbackResult.rows.length > 0) {
            await Candle.bulkCreate(fallbackResult.rows, {
                updateOnDuplicate: ['open', 'high', 'low', 'close', 'volume'],
            });
            fallbackSaved = fallbackResult.rows.length;
            saved += fallbackSaved;
            console.log(
                `[PostMarketRepair] ${stock.name}: one-minute fallback saved ${fallbackSaved} ` +
                `missing ${INTERVAL} candle(s) from ${fallbackResult.rawCount || 0} raw minute candle(s).`
            );
            after = await auditStockDay(stock, dateStr, expectedSlots, openUtc, closeUtc);
        }
    }

    return {
        status: after.complete ? 'repaired' : 'incomplete',
        before,
        after,
        saved,
        fallbackSaved,
        removed,
        message: fetchResult.message,
    };
}

async function runPostMarketCandleRepair(options = {}) {
    if (!ENABLED && !options.force) return { skipped: true, reason: 'disabled' };
    if (repairInFlight) return { skipped: true, reason: 'already_running' };

    const nowParts = getIstPartsFromMs(Date.now());
    const dateStr = options.dateStr || nowParts.dateStr;
    const session = getNseSessionForDate(dateStr);

    if (!session) {
        if (shouldLogSkip()) console.log(`[PostMarketRepair] ${dateStr} is not an NSE trading day. Skipping.`);
        return { skipped: true, reason: 'not_trading_day' };
    }

    const minStartMinutes = Math.max(session.closeMinutes + START_DELAY_MINUTES, 930); // 15:30 IST (3:30 PM)
    if (!options.force && nowParts.dateStr === dateStr && nowParts.totalMinutes < minStartMinutes) {
        if (shouldLogSkip()) {
            console.log(`[PostMarketRepair] Waiting for market close. Starts at 15:30 IST (after ${session.close}) for ${dateStr}.`);
        }
        return { skipped: true, reason: 'market_not_closed' };
    }

    if (!options.force && completedDate === dateStr) {
        if (shouldLogSkip()) {
            console.log(`[PostMarketRepair] ${dateStr} snapshot already complete. No more repair work will run for this trading day.`);
        }
        return { skipped: true, reason: 'already_completed' };
    }

    if (!smartApi.access_token && !options.force) {
        if (shouldLogSkip()) console.log('[PostMarketRepair] Angel session not ready yet. Skipping.');
        return { skipped: true, reason: 'angel_session_not_ready' };
    }

    const dbHealthy = await assertDbHealthy();
    if (!dbHealthy && !options.force) {
        return { skipped: true, reason: 'db_unavailable_cooldown' };
    }

    const stocks = getRepairStocks();
    if (stocks.length === 0) {
        console.warn('[PostMarketRepair] No NSE equity stocks loaded in market store. Skipping.');
        return { skipped: true, reason: 'no_stocks' };
    }

    const expectedSlots = getExpectedIntradaySlots(dateStr, INTERVAL_MINUTES, new Date());
    if (expectedSlots.length === 0) {
        return { skipped: true, reason: 'no_expected_slots' };
    }

    const openUtc = expectedSlots[0].timestamp;
    const closeUtc = istDateTimeToUtc(dateStr, session.close);

    repairInFlight = true;
    const summary = {
        dateStr,
        checked: 0,
        alreadyComplete: 0,
        repaired: 0,
        incomplete: 0,
        rateLimited: false,
        dbUnavailable: false,
        saved: 0,
        removedPlaceholders: 0,
    };

    console.log(
        `[PostMarketRepair] Starting ${dateStr} ${INTERVAL} audit for ${stocks.length} stocks ` +
        `(expected ${expectedSlots.length} candles each).`
    );

    try {
        for (const stock of stocks) {
            summary.checked += 1;

            try {
                const result = await repairStockDay(stock, dateStr, session, expectedSlots, openUtc, closeUtc);

                if (result.status === 'complete') {
                    summary.alreadyComplete += 1;
                } else if (result.status === 'repaired') {
                    summary.repaired += 1;
                    summary.saved += result.saved;
                    summary.removedPlaceholders += result.removed;
                    console.log(
                        `[PostMarketRepair] ${stock.name}: repaired ${result.saved} candle(s), ` +
                        `valid ${result.after.validCount}/${expectedSlots.length}.`
                    );
                } else if (result.status === 'rate_limited') {
                    summary.rateLimited = true;
                    console.warn(`[PostMarketRepair] Angel rate limit hit at ${stock.name}. Stopping this cycle; next 5-minute cycle will continue.`);
                    break;
                } else {
                    summary.incomplete += 1;
                    summary.saved += result.saved || 0;
                    summary.removedPlaceholders += result.removed || 0;
                    const after = result.after || result.before;
                    console.warn(
                        `[PostMarketRepair] ${stock.name}: still incomplete ` +
                        `(valid ${after.validCount}/${expectedSlots.length}, placeholders ${after.placeholderCount}, missing ${after.missingCount}).`
                    );
                }
            } catch (err) {
                if (isDbTimeoutOrConnectionError(err)) {
                    summary.dbUnavailable = true;
                    openDbCooldown(err.message);
                    console.error(
                        `[PostMarketRepair] ${stock.name}: DB unavailable during repair. ` +
                        `Stopping this cycle: ${err.message}`
                    );
                    break;
                }

                summary.incomplete += 1;
                console.error(`[PostMarketRepair] ${stock.name}: repair failed:`, err.message);
            }

            if (SYMBOL_DELAY_MS > 0) await sleep(SYMBOL_DELAY_MS);
        }

        if (!summary.rateLimited && !summary.dbUnavailable && summary.incomplete === 0 && summary.checked === stocks.length) {
            completedDate = dateStr;
            console.log(`[PostMarketRepair] ${dateStr} snapshot complete for all ${stocks.length} stocks. Repair work is stopped for today.`);
        }

        console.log(
            `[PostMarketRepair] Finished ${dateStr}. Checked ${summary.checked}/${stocks.length}, ` +
            `complete ${summary.alreadyComplete}, repaired ${summary.repaired}, incomplete ${summary.incomplete}, ` +
            `saved ${summary.saved}, removed placeholders ${summary.removedPlaceholders}` +
            `${summary.dbUnavailable ? ', db unavailable cooldown active' : ''}.`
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
    // 30-55/5 15 * * 1-5 runs at 15:30, 15:35, 15:40, 15:45, 15:50, 15:55 IST
    // */5 16,17 * * 1-5 runs every 5 minutes during hours 16:00 to 17:55 IST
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

    console.log('[PostMarketRepair] Cron scheduler armed. It will run every 5 minutes from 3:30 PM to 5:59 PM IST (Mon-Fri) to repair candles.');
}

module.exports = {
    runPostMarketCandleRepair,
    startPostMarketCandleRepair,
};
