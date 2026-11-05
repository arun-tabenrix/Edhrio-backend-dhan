'use strict';

const http = require('http');
const cron = require('node-cron');
const db = require('../db');

const TRADING_BACKEND_URL = process.env.TRADING_BACKEND_URL || 'http://localhost:4000';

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
 * Batched concurrency ensures we never overwhelm trading backend or Dhan HQ limits.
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

        // 2. Dynamically include any current market movers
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

        console.log(`[LocalSync] Starting scheduled company info sync for ${stockIds.size} stocks (forceRefresh=${forceRefresh})...`);

        const ids = Array.from(stockIds);
        let updatedCount = 0;
        const BATCH_SIZE = 5;

        for (let i = 0; i < ids.length; i += BATCH_SIZE) {
            const batch = ids.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(async (id) => {
                try {
                    const ok = await syncLocalCompanyInfo(id, forceRefresh);
                    if (ok) updatedCount++;
                } catch (err) {
                    console.warn(`[LocalSync] Failed syncing company info for ${id}:`, err.message);
                }
            }));

            // Small 150ms delay between batches to respect rate limits
            if (i + BATCH_SIZE < ids.length) {
                await new Promise(r => setTimeout(r, 150));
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
