'use strict';

const http = require('http');
const cron = require('node-cron');
const db = require('../db');

const TRADING_BACKEND_URL = process.env.TRADING_BACKEND_URL || 'http://localhost:4000';

// Core platform equities guaranteed to sync in every morning & afternoon cron
const DEFAULT_PRIORITY_STOCKS = [
    '11536', // TCS
    '2885',  // RELIANCE
    '1594',  // INFY
    '1333',  // HDFCBANK
    '4963',  // ICICIBANK
    '3045',  // SBIN
    '10604', // BHARTIARTL
    '1660',  // ITC
    '1922',  // KOTAKBANK
    '11483', // LT
    '3506',  // TITAN
    '3456',  // TMPV
    '3499',  // TATASTEEL
    '236',   // ASIANPAINT
    '3787',  // WIPRO
    '526',   // BPCL
    '11630', // NTPC
    '21808', // SBILIFE
    '3103',  // SHREECEM
    '25',    // ADANIENT
    '15083', // ADANIPORTS
    '547',   // BRITANNIA
    '1185',  // AMBER
    '11703', // ALKEM
    '2031',  // M&M
    '4503',  // MPHASIS
    '31181', // MCX
    '14418', // ASTRAL
    '17400', // NHPC
    '11491', // APARINDS
    '18457', // POWERINDIA
    '312',   // TIINDIA
    '7406',  // GLENMARK
    '2955',  // KALYANKJIL
    '21238', // AUBANK
    '5900',  // AXISBANK
    '1624'   // IOC
];

function fetchInternalJson(urlPath) {
    return new Promise((resolve) => {
        const fullUrl = `${TRADING_BACKEND_URL}${urlPath}`;
        http.get(fullUrl, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    resolve(null);
                }
            });
        }).on('error', (err) => {
            console.warn(`[LocalSync] Could not reach trading backend at ${fullUrl}:`, err.message);
            resolve(null);
        });
    });
}

async function saveToLocalDb(key, payload) {
    if (!payload) return;
    try {
        await db.query(`
            INSERT INTO landing_market_cache (key, payload, "updatedAt")
            VALUES ($1, $2, NOW())
            ON CONFLICT (key) DO UPDATE 
            SET payload = EXCLUDED.payload, "updatedAt" = NOW();
        `, [key, JSON.stringify(payload)]);
    } catch (e) {
        console.error(`[LocalSync] DB write error for '${key}':`, e.message);
    }
}

function isPostMarketRepairBlackout() {
    const now = new Date();
    const istTimeStr = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' });
    const [hours, minutes] = istTimeStr.split(':').map(Number);
    const totalMinutes = hours * 60 + minutes;
    return totalMinutes >= 925 && totalMinutes <= 990; // 3:25 PM to 4:30 PM IST (15:25 - 16:30)
}

async function syncLocalNews() {
    if (isPostMarketRepairBlackout()) {
        console.log('[LocalSync] Post-market repair blackout active. Skipping news sync.');
        return;
    }
    const res = await fetchInternalJson('/api/public/news');
    // Only update if fresh non-empty articles are returned. Never wipe out old news!
    if (res && res.success && Array.isArray(res.data) && res.data.length > 0) {
        await saveToLocalDb('news_headlines', res.data);
        console.log('[LocalSync] Synced latest news into local database (landing_page).');
    } else {
        console.log('[LocalSync] Keeping existing news in DB (no new payload received).');
    }
}

async function syncLocalMovers() {
    if (isPostMarketRepairBlackout()) {
        console.log('[LocalSync] Post-market repair blackout active. Skipping movers sync.');
        return;
    }
    const res = await fetchInternalJson('/api/public/movers');
    const hasMovers = (res?.data?.gainers && res.data.gainers.length > 0) ||
        (res?.data?.losers && res.data.losers.length > 0);

    // Only update if real movers are returned. Never wipe out previous closing movers!
    if (res && res.success && hasMovers) {
        await saveToLocalDb('market_movers', res.data);
        console.log('[LocalSync] Synced latest market movers into local database (landing_page).');
    } else {
        console.log('[LocalSync] Keeping existing market movers in DB (off-hours or empty payload).');
    }
}

async function syncLocalCompanyInfo(securityId, forceRefresh = false) {
    if (!securityId) return false;
    const queryParam = forceRefresh ? '?refresh=true' : '';
    const res = await fetchInternalJson(`/api/public/company-info/${securityId}${queryParam}`);
    if (res && res.success && res.data) {
        // Poison Protection: Never save or overwrite DB with an empty fallback stub!
        const isRichData = res.data.source === 'dhan_hq' || (res.data.data?.CO && res.data.data.CO.MARKET_CAP != null);
        if (!isRichData) {
            console.warn(`[LocalSync] Skipped caching empty fallback stub for ${securityId}.`);
            return false;
        }

        await saveToLocalDb(`company_info_${securityId}`, res.data);
        if (res.data.symbol && res.data.symbol !== securityId) {
            await saveToLocalDb(`company_info_${res.data.symbol}`, res.data);
        }
        if (res.data.securityId && res.data.securityId !== securityId) {
            await saveToLocalDb(`company_info_${res.data.securityId}`, res.data);
        }
        console.log(`[LocalSync] Synced company info (${securityId}) into local database (landing_page).`);
        return true;
    }
    return false;
}

/**
 * Full refresh for all cached stocks & active movers across the database.
 * Sequential execution with 650ms spacing ensures we never exceed Dhan HQ API rate limits.
 */
async function syncAllCompanyInfo(forceRefresh = true) {
    if (isPostMarketRepairBlackout()) {
        console.log('[LocalSync] Post-market repair blackout active. Skipping company info sync.');
        return;
    }

    try {
        // 1. Gather all existing unique stock IDs stored in landing_market_cache
        const existingRows = await db.query(`
            SELECT DISTINCT COALESCE(payload->>'securityId', SUBSTRING(key FROM 14)) AS id
            FROM landing_market_cache
            WHERE key LIKE 'company_info_%'
        `);
        const stockIds = new Set(existingRows.rows.map(r => r.id).filter(Boolean));

        // 2. Pre-seed core priority platform equities (guaranteed warm-up)
        for (const id of DEFAULT_PRIORITY_STOCKS) {
            stockIds.add(id);
        }

        // 3. Dynamically include any current market movers
        try {
            const moversRes = await fetchInternalJson('/api/public/movers');
            const activeMovers = [
                ...(moversRes?.data?.gainers || []),
                ...(moversRes?.data?.losers || []),
                ...(moversRes?.data?.topVolume || [])
            ];
            for (const stock of activeMovers) {
                const id = stock.token || stock.securityId || stock.symbol;
                if (id) stockIds.add(String(id));
            }
        } catch (e) {
            // Non-blocking mover fetch
        }

        if (stockIds.size === 0) {
            console.log('[LocalSync] No company info records found to sync.');
            return;
        }

        console.log(`[LocalSync] Starting scheduled company info sync for ${stockIds.size} stocks (sequential 650ms throttling, forceRefresh=${forceRefresh})...`);

        const ids = Array.from(stockIds);
        let updatedCount = 0;

        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            try {
                const ok = await syncLocalCompanyInfo(id, forceRefresh);
                if (ok) updatedCount++;
            } catch (err) {
                console.warn(`[LocalSync] Failed syncing company info for ${id}:`, err.message);
            }

            // Dhan HQ rate limit protection: 650ms gap between calls
            if (i < ids.length - 1) {
                await new Promise(r => setTimeout(r, 650));
            }
        }

        console.log(`[LocalSync] Completed company info sync: ${updatedCount}/${ids.length} stocks successfully updated in local DB.`);
    } catch (err) {
        console.error('[LocalSync] Error during company info batch sync:', err.message);
    }
}

async function syncAllLocalData() {
    console.log('[LocalSync] Triggering full local database sync from Trading Engine...');
    await syncLocalNews();
    await syncLocalMovers();
    await syncAllCompanyInfo(false);
}

function startLocalLandingSchedulers() {
    console.log('[LocalSync] Arming local database sync schedulers for landing_page...');

    // 1. Sync News every 30 minutes into local DB
    cron.schedule('*/30 * * * *', () => {
        syncLocalNews().catch(console.error);
    }, { scheduled: true, timezone: 'Asia/Kolkata' });

    // 2. Sync Market Movers every 10 minutes between 9 AM and 3 PM (Mon-Fri)
    cron.schedule('*/10 9-15 * * 1-5', () => {
        syncLocalMovers().catch(console.error);
    }, { scheduled: true, timezone: 'Asia/Kolkata' });

    // 3. Pre-market Company Info Sync at 08:30 AM IST (Mon-Fri) before market opens
    cron.schedule('30 8 * * 1-5', () => {
        console.log('[LocalSync Cron] Running Pre-Market Company Info sync (08:30 AM IST)...');
        syncAllCompanyInfo(true).catch(console.error);
    }, { scheduled: true, timezone: 'Asia/Kolkata' });

    // 4. Post-market Company Info Sync at 04:45 PM IST (Mon-Fri) after market closes & blackout ends (after 4:30 PM)
    cron.schedule('45 16 * * 1-5', () => {
        console.log('[LocalSync Cron] Running Post-Market Company Info sync (04:45 PM IST)...');
        syncAllCompanyInfo(true).catch(console.error);
    }, { scheduled: true, timezone: 'Asia/Kolkata' });

    // 5. Initial sync 3 seconds after boot
    setTimeout(() => {
        syncAllLocalData().catch(console.error);
    }, 3000);
}

module.exports = {
    syncLocalNews,
    syncLocalMovers,
    syncLocalCompanyInfo,
    syncAllCompanyInfo,
    syncAllLocalData,
    startLocalLandingSchedulers,
    saveToLocalDb
};
