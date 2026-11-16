/**
 * test_option_chain.js
 * Comprehensive diagnostic script to test and benchmark Dhan Option Chain
 * via both Dhan REST API (/v2/optionchain) and Dhan WebSocket (DhanFeed).
 *
 * Usage:
 *   node scripts/test_option_chain.js
 *   node scripts/test_option_chain.js --symbol=BANKNIFTY
 *   node scripts/test_option_chain.js --symbol=RELIANCE
 *   node scripts/test_option_chain.js --duration=3000
 */

require('dotenv').config();
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { DhanFeed, Quote, Ticker } = require('dhanhq');

const DHAN_BASE_URL = process.env.DHAN_API_BASE_URL || "https://api.dhan.co/v2";
const CLIENT_ID = process.env.DHAN_CLIENT_ID;
const ACCESS_TOKEN = process.env.DHAN_ACCESS_TOKEN;

const KNOWN_INDICES = {
    NIFTY: { scrip: 13, seg: 'IDX_I', name: 'NIFTY' },
    BANKNIFTY: { scrip: 25, seg: 'IDX_I', name: 'BANKNIFTY' },
    FINNIFTY: { scrip: 27, seg: 'IDX_I', name: 'FINNIFTY' },
    MIDCPNIFTY: { scrip: 442, seg: 'IDX_I', name: 'MIDCPNIFTY' }
};

const headers = {
    'access-token': ACCESS_TOKEN,
    'client-id': CLIENT_ID,
    'Content-Type': 'application/json'
};

function resolveUnderlying(symbolStr) {
    const sym = String(symbolStr || 'NIFTY').toUpperCase().trim();
    if (KNOWN_INDICES[sym]) {
        return KNOWN_INDICES[sym];
    }

    // Resolve stock from cache
    try {
        const cachePath = path.join(__dirname, '../data/scrip_master_cache.json');
        if (fs.existsSync(cachePath)) {
            const scrips = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
            const match = scrips.find(s =>
                s.exch_seg === 'NSE' &&
                s.segment === 'E' &&
                (s.symbol === sym || s.symbol === `${sym}-EQ` || s.name === sym)
            );
            if (match) {
                return {
                    scrip: Number(match.token),
                    seg: 'NSE_EQ',
                    name: sym
                };
            }
        }
    } catch (e) {
        console.warn("[Resolver] Warning loading scrip cache:", e.message);
    }

    // Default fallback
    return { scrip: 13, seg: 'IDX_I', name: 'NIFTY' };
}

async function testRESTOptionChain(target) {
    console.log(`\n========================================================================`);
    console.log(`[TEST 1] Testing Dhan REST API for Option Chain (${target.name})`);
    console.log(`- Underlying Scrip: ${target.scrip} | Segment: ${target.seg}`);
    console.log(`- Endpoint        : ${DHAN_BASE_URL}/optionchain`);
    console.log(`========================================================================`);

    const startTime = Date.now();

    // 1. Expiries
    const expStart = Date.now();
    const expRes = await axios.post(`${DHAN_BASE_URL}/optionchain/expirylist`, {
        UnderlyingScrip: target.scrip,
        UnderlyingSeg: target.seg
    }, { headers, timeout: 10000 });
    const expDuration = Date.now() - expStart;

    const expList = expRes.data?.data || [];
    if (!Array.isArray(expList) || expList.length === 0) {
        throw new Error(`No expiry dates found for ${target.name}`);
    }

    console.log(`1. Expiry List Retrieved:`);
    console.log(`Time taken    : ${expDuration} ms`);
    console.log(`Total Expiries: ${expList.length}`);
    console.log(`Active Dates  : ${expList.slice(0, 4).join(', ')}...`);

    // 2. Full Chain
    const selectedExpiry = expList[0];
    console.log(`\n2. Querying Full Option Chain for Expiry: ${selectedExpiry}...`);
    const chainStart = Date.now();
    const chainRes = await axios.post(`${DHAN_BASE_URL}/optionchain`, {
        UnderlyingScrip: target.scrip,
        UnderlyingSeg: target.seg,
        Expiry: selectedExpiry
    }, { headers, timeout: 15000 });
    const chainDuration = Date.now() - chainStart;
    const totalDuration = Date.now() - startTime;

    const { last_price, oc } = chainRes.data.data;
    const strikes = Object.keys(oc).map(Number).sort((a, b) => a - b);
    const atmStrike = strikes.reduce((prev, curr) =>
        Math.abs(curr - last_price) < Math.abs(prev - last_price) ? curr : prev
    );

    const atmObj = oc[atmStrike.toFixed(6)] || oc[String(atmStrike)] || {};

    console.log(`   - Time taken         : ${chainDuration} ms (Total API roundtrip: ${totalDuration} ms)`);
    console.log(`   - Underlying Spot LTP: ₹${last_price}`);
    console.log(`   - Total Strike Range : ${strikes[0]} to ${strikes[strikes.length - 1]} (${strikes.length} strikes)`);
    console.log(`   - Resolved ATM Strike: ₹${atmStrike}`);

    console.log(`\n--- REST API Payload Schema (ATM Strike: ₹${atmStrike}) ---`);
    console.log(`[CALL (CE) Token: ${atmObj.ce?.security_id}]:`, {
        ltp: atmObj.ce?.last_price,
        close: atmObj.ce?.previous_close_price,
        netChange: (atmObj.ce?.last_price - atmObj.ce?.previous_close_price).toFixed(2),
        oi: atmObj.ce?.oi,
        previous_oi: atmObj.ce?.previous_oi,
        oi_change: atmObj.ce?.oi - atmObj.ce?.previous_oi,
        volume: atmObj.ce?.volume,
        iv: atmObj.ce?.implied_volatility ? Number(atmObj.ce.implied_volatility.toFixed(2)) : 0,
        greeks: atmObj.ce?.greeks,
        bestBid: `${atmObj.ce?.top_bid_quantity} @ ₹${atmObj.ce?.top_bid_price}`,
        bestAsk: `${atmObj.ce?.top_ask_quantity} @ ₹${atmObj.ce?.top_ask_price}`
    });

    console.log(`[PUT (PE) Token: ${atmObj.pe?.security_id}]:`, {
        ltp: atmObj.pe?.last_price,
        close: atmObj.pe?.previous_close_price,
        netChange: (atmObj.pe?.last_price - atmObj.pe?.previous_close_price).toFixed(2),
        oi: atmObj.pe?.oi,
        previous_oi: atmObj.pe?.previous_oi,
        oi_change: atmObj.pe?.oi - atmObj.pe?.previous_oi,
        volume: atmObj.pe?.volume,
        iv: atmObj.pe?.implied_volatility ? Number(atmObj.pe.implied_volatility.toFixed(2)) : 0,
        greeks: atmObj.pe?.greeks,
        bestBid: `${atmObj.pe?.top_bid_quantity} @ ₹${atmObj.pe?.top_bid_price}`,
        bestAsk: `${atmObj.pe?.top_ask_quantity} @ ₹${atmObj.pe?.top_ask_price}`
    });

    return {
        spotPrice: last_price,
        selectedExpiry,
        atmStrike,
        totalStrikes: strikes.length,
        ceToken: String(atmObj.ce?.security_id),
        peToken: String(atmObj.pe?.security_id),
        fullOC: oc
    };
}

async function testWebSocketOptionChain(ceToken, peToken, listenDurationMs = 5000) {
    console.log(`\n========================================================================`);
    console.log(`[TEST 2] Testing Dhan WebSocket for Option Tokens (${ceToken} CE, ${peToken} PE)`);
    console.log(`- Connection URL     : wss://api-feed.dhan.co`);
    console.log(`- Subscription Mode  : Quote (17) [LTP, OHLC, Vol, ATP] + OI Packets`);
    console.log(`- Listening Duration : ${listenDurationMs / 1000}s`);
    console.log(`========================================================================`);

    return new Promise((resolve) => {
        let quoteCount = 0;
        let oiCount = 0;
        const capturedPackets = [];
        const startConn = Date.now();

        const feed = new DhanFeed(
            CLIENT_ID,
            ACCESS_TOKEN,
            [],
            Quote,
            async (f) => {
                const connTime = Date.now() - startConn;
                console.log(`   ✓ WebSocket connection established & authorized in ${connTime} ms`);
                console.log(`   ✓ Subscribing to ExchangeSegment=2 (NSE_FNO), SecurityIds=[${ceToken}, ${peToken}]...`);
                await f.subscribeSymbols(Quote, [
                    [2, String(ceToken)],
                    [2, String(peToken)]
                ]);
                console.log(`   ✓ Subscription request dispatched.`);
            },
            async (f, tick) => {
                if (!tick) return;
                if (tick.type === 'Quote Packet') {
                    quoteCount++;
                    if (capturedPackets.length < 2) {
                        capturedPackets.push({ type: 'Quote', data: tick });
                    }
                } else if (tick.type === 'OI Data Packet') {
                    oiCount++;
                    if (capturedPackets.length < 4) {
                        capturedPackets.push({ type: 'OI', data: tick });
                    }
                }
            },
            async (f, code, reason) => {
                console.log(`   [WebSocket Close]: Code ${code} - ${reason}`);
            }
        );

        feed.connect();

        setTimeout(async () => {
            console.log(`\n--- WebSocket Streaming Summary (${listenDurationMs / 1000}s) ---`);
            console.log(`   ✓ Total Quote Packets: ${quoteCount}`);
            console.log(`   ✓ Total OI Packets   : ${oiCount}`);

            console.log(`\n--- WebSocket Received Packet Schema ---`);
            capturedPackets.forEach((p, i) => {
                console.log(`Packet #${i + 1} [${p.type}]:`, p.data);
            });

            try {
                await feed.close();
            } catch (e) { }

            resolve({ quoteCount, oiCount, capturedPackets });
        }, listenDurationMs);
    });
}

function printComparisonAnalysis() {
    console.log(`\n========================================================================`);
    console.log(`[ANALYSIS] Architectural Comparison: WebSocket vs REST API for Option Chain`);
    console.log(`========================================================================`);
    console.log(`
┌───────────────────────┬───────────────────────────────┬───────────────────────────────┐
│ Feature / Metric      │ REST API (/v2/optionchain)    │ WebSocket (DhanFeed)          │
├───────────────────────┼───────────────────────────────┼───────────────────────────────┤
│ Implied Volatility    │ YES (Calculated by Dhan)      │ NO (Not sent in WS stream)    │
│ Option Greeks         │ YES (Delta, Gamma, Theta, Vega)│ NO (Must compute client-side) │
│ Completeness at 09:20 │ 100% (All strikes & expiries) │ Incomplete (Only traded ticks)│
│ Request Overhead      │ 1 HTTP call = ~260 strikes    │ Must subscribe each token     │
│ Bandwidth / CPU       │ Light (1 request on trigger)  │ Heavy (continuous tick stream)│
│ Dhan Connection Limit │ Endpoint limit (1 req / 3s)   │ Max 5000 tokens / connection  │
│ Best For At 09:20     │ Snapshot storage & DB insert  │ Real-time UI live price pulse │
└───────────────────────┴───────────────────────────────┴───────────────────────────────┘
`);
}

async function main() {
    try {
        const symbolArg = process.argv.find(a => a.startsWith('--symbol='));
        const durationArg = process.argv.find(a => a.startsWith('--duration='));

        const symbol = symbolArg ? symbolArg.split('=')[1] : 'NIFTY';
        const duration = durationArg ? Number(durationArg.split('=')[1]) : 5000;

        const target = resolveUnderlying(symbol);

        const restResult = await testRESTOptionChain(target);
        if (restResult.ceToken && restResult.peToken) {
            await testWebSocketOptionChain(restResult.ceToken, restResult.peToken, duration);
        }

        printComparisonAnalysis();
        process.exit(0);
    } catch (err) {
        console.error("\n[Error in Test Suite]:", err.message);
        process.exit(1);
    }
}

main();
