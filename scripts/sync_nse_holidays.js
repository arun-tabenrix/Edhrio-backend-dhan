const fs = require('fs');
const path = require('path');
const axios = require('axios');

const HOLIDAY_FILE_PATH = path.join(__dirname, '..', 'data', 'nse_holidays.json');
const NSE_HOLIDAY_URL = 'https://www.nseindia.com/api/holiday-master?type=trading';

/**
 * Normalizes date strings to YYYY-MM-DD format
 * Accepts formats like "02-Oct-2024", "2024-10-02", "02-10-2024"
 */
function normalizeHolidayDate(rawDate) {
    if (!rawDate) return null;
    const str = String(rawDate).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

    const parts = str.split('-');
    if (parts.length === 3) {
        let day, monthStr, year;
        if (parts[0].length === 4) {
            [year, monthStr, day] = parts;
        } else {
            [day, monthStr, year] = parts;
        }

        const months = {
            JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
            JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12'
        };

        let month = months[monthStr.toUpperCase()];
        if (!month) {
            month = String(monthStr).padStart(2, '0');
        }
        day = String(day).padStart(2, '0');

        if (year && month && day) {
            return `${year}-${month}-${day}`;
        }
    }

    const d = new Date(str);
    if (!isNaN(d.getTime())) {
        return d.toISOString().slice(0, 10);
    }
    return null;
}

/**
 * Fetches latest holiday list from NSE API and updates data/nse_holidays.json
 */
async function fetchAndSaveNseHolidays(options = {}) {
    const { silent = false } = options;
    if (!silent) console.log('[NSE Holiday Sync] Fetching official trading holidays from NSE India...');

    try {
        // Step 1: Initialize cookies by requesting home page
        const client = axios.create({
            timeout: 10000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.5',
            }
        });

        // Touch home page to acquire session cookies
        const homeRes = await client.get('https://www.nseindia.com');
        const cookies = homeRes.headers['set-cookie'];

        const apiHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'application/json, text/plain, */*',
            'Referer': 'https://www.nseindia.com/resources/exchange-communication-holidays',
        };

        if (cookies) {
            apiHeaders['Cookie'] = cookies.map(c => c.split(';')[0]).join('; ');
        }

        const res = await client.get(NSE_HOLIDAY_URL, { headers: apiHeaders });
        const nseData = res.data;

        let existingCalendar = { holidays: [], specialSessions: {} };
        if (fs.existsSync(HOLIDAY_FILE_PATH)) {
            try {
                existingCalendar = JSON.parse(fs.readFileSync(HOLIDAY_FILE_PATH, 'utf8'));
            } catch (e) {}
        }

        const holidaySet = new Set(existingCalendar.holidays || []);

        // NSE JSON structure usually has keys like "CM" (Capital Market) or "FO" (Derivatives)
        const cmHolidays = nseData?.CM || nseData?.FO || nseData?.trading || [];
        if (Array.isArray(cmHolidays)) {
            cmHolidays.forEach(item => {
                const parsedDate = normalizeHolidayDate(item.tradingDate || item.date || item.holidayDate);
                if (parsedDate) {
                    holidaySet.add(parsedDate);
                }
            });
        }

        const sortedHolidays = Array.from(holidaySet).sort();

        const updatedPayload = {
            lastUpdated: new Date().toISOString(),
            source: 'NSE Official API',
            holidays: sortedHolidays,
            specialSessions: existingCalendar.specialSessions || {}
        };

        const dataDir = path.dirname(HOLIDAY_FILE_PATH);
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }

        fs.writeFileSync(HOLIDAY_FILE_PATH, JSON.stringify(updatedPayload, null, 2), 'utf8');
        if (!silent) console.log(`[NSE Holiday Sync] Successfully synced ${sortedHolidays.length} holidays to ${HOLIDAY_FILE_PATH}`);
        return { success: true, count: sortedHolidays.length, data: updatedPayload };
    } catch (err) {
        if (!silent) console.warn(`[NSE Holiday Sync] Live NSE fetch skipped (${err.message}). Using local calendar.`);
        return { success: false, error: err.message };
    }
}

if (require.main === module) {
    fetchAndSaveNseHolidays();
}

module.exports = {
    fetchAndSaveNseHolidays,
    normalizeHolidayDate
};
