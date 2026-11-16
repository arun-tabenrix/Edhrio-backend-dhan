const fs = require('fs');
const path = require('path');
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DYNAMIC_HOLIDAY_PATH = path.join(__dirname, '..', 'data', 'nse_holidays.json');

const NSE_TRADING_HOLIDAYS = new Set([
    // 2024 holidays from 1 October onward
    "2024-10-02",
    "2024-11-01",
    "2024-11-15",
    "2024-11-20",
    "2024-12-25",

    // 2025 CM/FO full-day trading holidays
    "2025-02-26",
    "2025-03-14",
    "2025-03-31",
    "2025-04-10",
    "2025-04-14",
    "2025-04-18",
    "2025-05-01",
    "2025-08-15",
    "2025-08-27",
    "2025-10-02",
    "2025-10-21",
    "2025-10-22",
    "2025-11-05",
    "2025-12-25",

    // 2026 CM/FO full-day trading holidays
    "2026-01-15",
    "2026-01-26",
    "2026-03-03",
    "2026-03-26",
    "2026-03-31",
    "2026-04-03",
    "2026-04-14",
    "2026-05-01",
    "2026-05-28",
    "2026-06-26",
    "2026-08-15",
    "2026-09-14",
    "2026-10-02",
    "2026-10-20",
    "2026-11-10",
    "2026-11-24",
    "2026-12-25",
]);

const SPECIAL_TRADING_SESSIONS = {
    "2024-11-01": {
        label: "Diwali Muhurat Trading",
        open: "18:00",
        close: "19:00",
    },
    "2025-02-01": {
        label: "Union Budget Saturday special session",
        open: "09:15",
        close: "15:30",
    },
    "2025-10-21": {
        label: "Diwali Muhurat Trading",
        open: "13:45",
        close: "14:45",
    },
    "2026-02-01": {
        label: "Union Budget Sunday special session",
        open: "09:15",
        close: "15:30",
    },
    "2026-11-08": {
        label: "Diwali Muhurat Trading",
        open: "14:20",
        close: "15:15",
    }
};

function loadDynamicHolidays() {
    try {
        if (fs.existsSync(DYNAMIC_HOLIDAY_PATH)) {
            const fileData = JSON.parse(fs.readFileSync(DYNAMIC_HOLIDAY_PATH, 'utf8'));
            if (Array.isArray(fileData.holidays)) {
                fileData.holidays.forEach(h => NSE_TRADING_HOLIDAYS.add(h));
            }
            if (fileData.specialSessions && typeof fileData.specialSessions === 'object') {
                Object.assign(SPECIAL_TRADING_SESSIONS, fileData.specialSessions);
            }
            console.log(`[MarketCalendar] Loaded dynamic NSE holiday calendar (${NSE_TRADING_HOLIDAYS.size} holidays total).`);
        }
    } catch (err) {
        console.warn(`[MarketCalendar] Failed loading dynamic NSE holidays: ${err.message}`);
    }
}

// Initial load
loadDynamicHolidays();

const SPECIAL_TRADING_DATES = new Set(Object.keys(SPECIAL_TRADING_SESSIONS));
const REGULAR_SESSION_OPEN = "09:15";
const OLD_CLOSE = "15:30";                 // last 5m candle 15:25
const NEW_CLOSE = "15:15";                 // last 5m candle 15:10
const NEW_HOURS_EFFECTIVE_DATE = "2026-08-03";



function getIstPartsFromMs(ms) {
    const istDate = new Date(ms + IST_OFFSET_MS);
    const hours = istDate.getUTCHours();
    const minutes = istDate.getUTCMinutes();

    return {
        dateStr: istDate.toISOString().slice(0, 10),
        day: istDate.getUTCDay(),
        hours,
        minutes,
        hhmm: (hours * 100) + minutes,
        totalMinutes: (hours * 60) + minutes,
    };
}

function normalizeDateStr(value) {
    if (!value) return null;
    if (typeof value === "string") return value.slice(0, 10);

    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return getIstPartsFromMs(d.getTime()).dateStr;
}

function timeToMinutes(value) {
    const [hh, mm] = String(value || "00:00").split(":").map(Number);
    return (hh * 60) + (mm || 0);
}

function minutesToHHMM(value) {
    const hh = Math.floor(value / 60);
    const mm = value % 60;
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function getNseSessionForDate(dateStr) {
    const normalized = normalizeDateStr(dateStr);
    if (!normalized) return null;

    const specialSession = SPECIAL_TRADING_SESSIONS[normalized];
    if (specialSession) {
        return {
            ...specialSession,
            date: normalized,
            special: true,
            openMinutes: timeToMinutes(specialSession.open),
            closeMinutes: timeToMinutes(specialSession.close),
        };
    }

    if (NSE_TRADING_HOLIDAYS.has(normalized)) return null;

    const [yyyy, mm, dd] = normalized.split("-").map(Number);
    const day = new Date(Date.UTC(yyyy, mm - 1, dd)).getUTCDay();
    if (day === 0 || day === 6) return null;
// BEFORE
    //return {
        //date: normalized,
        //label: "Regular NSE/BSE session",
        //open: "09:15",
        //close: "15:30",
        //special: false,
        //openMinutes: timeToMinutes("09:15"),
        //closeMinutes: timeToMinutes("15:30"),
    //};

// AFTER
const usesNewHours = normalized >= NEW_HOURS_EFFECTIVE_DATE;  // lexicographic works for YYYY-MM-DD
const close = usesNewHours ? NEW_CLOSE : OLD_CLOSE;
    return {
        date: normalized,
        label: "Regular NSE/BSE session",
        open: REGULAR_SESSION_OPEN,
        close,
        special: false,
        openMinutes: timeToMinutes(REGULAR_SESSION_OPEN),
        closeMinutes: timeToMinutes(close),
    };
}

function isSpecialTradingDate(dateStr) {
    return SPECIAL_TRADING_DATES.has(normalizeDateStr(dateStr));
}

function isNseTradingDate(dateStr) {
    return Boolean(getNseSessionForDate(dateStr));
}

function isIntradayTimestampAllowed(timestamp, exchange = "NSE", interval = "FIVE_MINUTE") {
    if (exchange === "MCX") return true;

    const ms = timestamp instanceof Date ? timestamp.getTime() : new Date(timestamp).getTime();
    if (!Number.isFinite(ms)) return false;

    const { dateStr, totalMinutes } = getIstPartsFromMs(ms);
    const session = getNseSessionForDate(dateStr);
    if (!session) return false;
    if (interval === "ONE_DAY") return true;

    return totalMinutes >= session.openMinutes && totalMinutes < session.closeMinutes;
}

function isExchangeOpenNow(exchange = "NSE", now = new Date()) {
    if (exchange === "MCX") {
        const { day, totalMinutes } = getIstPartsFromMs(now.getTime());
        return day >= 1 && day <= 5 && totalMinutes >= timeToMinutes("09:00") && totalMinutes <= timeToMinutes("15:30");
    }

    const { dateStr, totalMinutes } = getIstPartsFromMs(now.getTime());
    const session = getNseSessionForDate(dateStr);
    return Boolean(session && totalMinutes >= session.openMinutes && totalMinutes <= session.closeMinutes);
}

function parseMarketTimestampMs(value) {
    if (!value) return Date.now();

    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? ms : Date.now();
    }

    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
        return numeric > 10000000000 ? numeric : numeric * 1000;
    }

    const text = String(value).trim();
    const angelMatch = text.match(/^(\d{2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
    if (angelMatch) {
        const [, dd, mon, yyyy, hh, mm, ss] = angelMatch;
        const monthLookup = {
            JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
            JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
        };
        const monthIndex = monthLookup[mon.toUpperCase()];
        if (monthIndex !== undefined) {
            return Date.UTC(Number(yyyy), monthIndex, Number(dd), Number(hh), Number(mm), Number(ss)) - IST_OFFSET_MS;
        }
    }

    let parseText = text;
    if (!parseText.includes("T") && !parseText.includes("Z") && !parseText.includes("+")) {
        parseText = `${parseText} +05:30`;
    }

    const parsedMs = new Date(parseText).getTime();
    return Number.isFinite(parsedMs) ? parsedMs : Date.now();
}

function isAngelOneLiveTickAllowed(timestamp = new Date(), exchange = "NSE") {
    const normalizedExchange = String(exchange || "NSE").toUpperCase();
    const ms = parseMarketTimestampMs(timestamp);

    if (normalizedExchange === "MCX") {
        return isExchangeOpenNow("MCX", new Date(ms));
    }

    const angelEquityExchanges = new Set(["NSE", "BSE", "NFO", "BFO"]);
    if (!angelEquityExchanges.has(normalizedExchange)) {
        return isExchangeOpenNow(normalizedExchange, new Date(ms));
    }

    const { dateStr, totalMinutes } = getIstPartsFromMs(ms);
    const session = getNseSessionForDate(dateStr);
    if (!session) return false;

    const lastLiveTickMinute = Math.max(session.openMinutes, session.closeMinutes - 5);
    return totalMinutes >= session.openMinutes && totalMinutes <= lastLiveTickMinute;
}

function getExpectedIntradaySlots(dateStr, intervalMinutes = 5, now = new Date()) {
    const session = getNseSessionForDate(dateStr);
    if (!session || !intervalMinutes) return [];

    const normalized = normalizeDateStr(dateStr);
    const isToday = normalized === getIstPartsFromMs(now.getTime()).dateStr;
    const nowParts = getIstPartsFromMs(now.getTime());
    const lastStartMinutes = session.closeMinutes - intervalMinutes;
    let endStartMinutes = lastStartMinutes;

    if (isToday && nowParts.totalMinutes < session.closeMinutes) {
        const latestCompletedStartMinutes =
            Math.floor((nowParts.totalMinutes - intervalMinutes) / intervalMinutes) * intervalMinutes;
        endStartMinutes = Math.min(
            latestCompletedStartMinutes,
            lastStartMinutes,
        );
    }

    if (endStartMinutes < session.openMinutes) return [];

    const [yyyy, mm, dd] = normalized.split("-").map(Number);
    const slots = [];
    for (let minute = session.openMinutes; minute <= endStartMinutes; minute += intervalMinutes) {
        const utcMs = Date.UTC(yyyy, mm - 1, dd, 0, minute, 0) - IST_OFFSET_MS;
        slots.push({
            date: normalized,
            time: minutesToHHMM(minute),
            timestamp: new Date(utcMs),
        });
    }
    return slots;
}

function isDhanLiveTickAllowed(timestamp = new Date(), exchange = "NSE") {
    return isAngelOneLiveTickAllowed(timestamp, exchange);
}

function getNextTradingDay(dateStr) {
    const normalized = normalizeDateStr(dateStr) || getIstPartsFromMs(Date.now()).dateStr;
    const [yyyy, mm, dd] = normalized.split("-").map(Number);
    let curr = new Date(Date.UTC(yyyy, mm - 1, dd));

    for (let i = 0; i < 30; i++) {
        curr.setUTCDate(curr.getUTCDate() + 1);
        const nextStr = curr.toISOString().slice(0, 10);
        if (isNseTradingDate(nextStr)) {
            return nextStr;
        }
    }
    return normalized;
}

function getPreviousTradingDay(dateStr) {
    const normalized = normalizeDateStr(dateStr) || getIstPartsFromMs(Date.now()).dateStr;
    const [yyyy, mm, dd] = normalized.split("-").map(Number);
    let curr = new Date(Date.UTC(yyyy, mm - 1, dd));

    for (let i = 0; i < 30; i++) {
        curr.setUTCDate(curr.getUTCDate() - 1);
        const prevStr = curr.toISOString().slice(0, 10);
        if (isNseTradingDate(prevStr)) {
            return prevStr;
        }
    }
    return normalized;
}

module.exports = {
    NSE_TRADING_HOLIDAYS,
    SPECIAL_TRADING_DATES,
    SPECIAL_TRADING_SESSIONS,
    loadDynamicHolidays,
    getExpectedIntradaySlots,
    getIstPartsFromMs,
    getNseSessionForDate,
    getNextTradingDay,
    getPreviousTradingDay,
    isAngelOneLiveTickAllowed,
    isDhanLiveTickAllowed,
    isExchangeOpenNow,
    isIntradayTimestampAllowed,
    isNseTradingDate,
    isSpecialTradingDate,
    minutesToHHMM,
    normalizeDateStr,
    timeToMinutes,
};

