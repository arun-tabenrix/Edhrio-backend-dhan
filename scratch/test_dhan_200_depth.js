require('dotenv').config();
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');

const DHAN_CLIENT_ID = process.env.DHAN_CLIENT_ID;
const DHAN_ACCESS_TOKEN = process.env.DHAN_ACCESS_TOKEN;

// Configurable options
const DEPTH_LEVEL = process.env.DEPTH_LEVEL || "200";
const TEST_SECURITY_ID = process.env.TEST_SECURITY_ID || "11703";
const TEST_EXCHANGE_SEGMENT = process.env.TEST_EXCHANGE_SEGMENT || "NSE_EQ";

// How many levels to display in terminal (e.g., 20, 50, 200)
// Defaults to 200 so you can inspect all 200 levels!
const SHOW_LEVELS = parseInt(process.env.SHOW_LEVELS || "200", 10);

if (!DHAN_CLIENT_ID || !DHAN_ACCESS_TOKEN) {
    console.error(" Missing DHAN_CLIENT_ID or DHAN_ACCESS_TOKEN in .env!");
    process.exit(1);
}

const ENDPOINT_200 = `wss://full-depth-api.dhan.co/twohundreddepth`;
const ENDPOINT_20 = `wss://depth-api-feed.dhan.co/twentydepth`;

const baseUrl = DEPTH_LEVEL === "20" ? ENDPOINT_20 : ENDPOINT_200;
const wsUrl = `${baseUrl}?token=${encodeURIComponent(DHAN_ACCESS_TOKEN)}&clientId=${encodeURIComponent(DHAN_CLIENT_ID)}&authType=2`;

console.log("==================================================================");
console.log(` DHAN FULL MARKET DEPTH TEST CLIENT`);
console.log(`Mode               : ${DEPTH_LEVEL}-Level Depth Feed`);
console.log(`Display Levels     : Showing up to ${SHOW_LEVELS} levels in terminal`);
console.log(`Target Instrument  : ${TEST_EXCHANGE_SEGMENT} | SecurityId: ${TEST_SECURITY_ID}`);
console.log("==================================================================\n");

const ws = new WebSocket(wsUrl);

ws.on('open', () => {
    console.log(` [WebSocket Connected] Handshake successful!`);

    const subscriptionPayload = DEPTH_LEVEL === "200"
        ? {
            RequestCode: 23,
            ExchangeSegment: TEST_EXCHANGE_SEGMENT,
            SecurityId: String(TEST_SECURITY_ID)
        }
        : {
            RequestCode: 23,
            InstrumentCount: 1,
            InstrumentList: [
                {
                    ExchangeSegment: TEST_EXCHANGE_SEGMENT,
                    SecurityId: String(TEST_SECURITY_ID)
                }
            ]
        };

    console.log("Sending Subscription Payload:", JSON.stringify(subscriptionPayload, null, 2));
    ws.send(JSON.stringify(subscriptionPayload));
    console.log(" Streaming live market depth...\n");
});

function parseDepthBuffer(buffer, depthLevel) {
    const packets = [];
    let cursor = 0;

    while (cursor + 12 <= buffer.length) {
        const packetLength = buffer.readInt16LE(cursor);
        if (packetLength <= 0 || cursor + packetLength > buffer.length) break;

        const feedCode = buffer.readUInt8(cursor + 2); // 41 = Buy (Bid), 51 = Sell (Ask)
        const exchangeSegment = buffer.readUInt8(cursor + 3);
        const securityId = buffer.readInt32LE(cursor + 4);
        const noOfRows = buffer.readUInt32LE(cursor + 8);

        const side = feedCode === 41 ? "BUY (BID)" : (feedCode === 51 ? "SELL (ASK)" : `CODE_${feedCode}`);
        const levels = [];
        const depthLevelSize = 16;
        const headerSize = 12;
        const maxTiers = depthLevel === "200" ? Math.min(noOfRows || 200, 200) : 20;

        for (let i = 0; i < maxTiers; i++) {
            const offset = cursor + headerSize + (i * depthLevelSize);
            if (offset + depthLevelSize > cursor + packetLength) break;

            const price = buffer.readDoubleLE(offset);
            const quantity = buffer.readUInt32LE(offset + 8);
            const orders = buffer.readUInt32LE(offset + 12);

            if (price > 0 || quantity > 0) {
                levels.push({
                    level: i + 1,
                    price: Number(price.toFixed(2)),
                    quantity,
                    orders
                });
            }
        }

        packets.push({
            packetLength,
            feedCode,
            side,
            exchangeSegment,
            securityId,
            noOfRows,
            totalLevels: levels.length,
            levels
        });

        cursor += packetLength;
    }

    return packets;
}

let latestBidPacket = null;
let latestAskPacket = null;
let snapshotSaved = false;

ws.on('message', (data, isBinary) => {
    if (!isBinary) return;

    const buf = Buffer.from(data);
    const parsedPackets = parseDepthBuffer(buf, DEPTH_LEVEL);

    for (const pkt of parsedPackets) {
        if (pkt.feedCode === 41) latestBidPacket = pkt;
        if (pkt.feedCode === 51) latestAskPacket = pkt;

        console.log(`\n==================================================================`);
        console.log(` [${pkt.side}] SecurityId: ${pkt.securityId} | Total Active Tiers: ${pkt.totalLevels} levels`);
        console.log(`==================================================================`);

        // Slice up to SHOW_LEVELS (up to 200)
        const preview = pkt.levels.slice(0, SHOW_LEVELS).map((lvl) => ({
            Level: `#${lvl.level}`,
            Price: `₹${lvl.price.toFixed(2)}`,
            Quantity: lvl.quantity.toLocaleString('en-IN'),
            Orders: lvl.orders
        }));

        console.table(preview);

        // Save full JSON snapshot when both Bid and Ask are received
        if (latestBidPacket && latestAskPacket && !snapshotSaved) {
            snapshotSaved = true;
            const snapshotFile = path.join(__dirname, 'depth_200_snapshot.json');
            const fullSnapshot = {
                securityId: pkt.securityId,
                exchangeSegment: TEST_EXCHANGE_SEGMENT,
                capturedAt: new Date().toISOString(),
                totalBuyTiers: latestBidPacket.totalLevels,
                totalSellTiers: latestAskPacket.totalLevels,
                bids: latestBidPacket.levels, // Full 200 Buy Levels
                asks: latestAskPacket.levels  // Full 200 Sell Levels
            };

            fs.writeFileSync(snapshotFile, JSON.stringify(fullSnapshot, null, 2));
            console.log(`\n [SNAPSHOT SAVED]: Full 200-level order book saved to:`);
            console.log(`${snapshotFile}`);
            console.log(`\n Exiting test script after capturing all 200 levels.`);
            ws.close();
            process.exit(0);
        }
    }
});

ws.on('error', (err) => console.error(" [WebSocket Error]:", err.message));
ws.on('close', (code, reason) => console.log(` [WebSocket Closed] Code: ${code}`));

setTimeout(() => {
    console.log("\nTimeout reached. Closing socket.");
    ws.close();
    process.exit(0);
}, 15000);