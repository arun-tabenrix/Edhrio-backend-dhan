require('dotenv').config();
const authService = require('../services/authService');
const stockService = require('../services/stockService');
const store = require('../services/marketStore');
const fs = require('fs');
const path = require('path');

const cacheFile = path.join(__dirname, '../data/scrip_master_cache.json');
if (fs.existsSync(cacheFile)) {
    console.log("Deleting stale cache file:", cacheFile);
    fs.unlinkSync(cacheFile);
}

async function runTest() {
  console.log("=== STARTING DHANHQ INTEGRATION TEST ===");
  console.log("DHAN_CLIENT_ID:", process.env.DHAN_CLIENT_ID ? "PRESENT" : "MISSING");
  console.log("DHAN_ACCESS_TOKEN:", process.env.DHAN_ACCESS_TOKEN ? "PRESENT" : "MISSING");

  console.log("\n1. Testing Authentication Flow...");
  const authRes = await authService.login();
  console.log("Auth Result:", authRes);

  console.log("\n2. Testing Scrip Master Fetch and Parse...");
  await stockService.fetchTop200Stocks();

  console.log("\n=== TEST RESULT SUMMARY ===");
  console.log("Stocks parsed:", store.stocks ? store.stocks.length : 0);
  console.log("Indices parsed:", store.indices ? store.indices.length : 0);
  console.log("Futures parsed:", store.futures ? store.futures.length : 0);

  if (store.stocks && store.stocks.length > 0) {
    console.log("\nSample Stock:", store.stocks[0]);
  }
  if (store.indices && store.indices.length > 0) {
    console.log("\nSample Index:", store.indices[0]);
  }
  if (store.futures && store.futures.length > 0) {
    console.log("\nSample Future:", store.futures[0]);
  }

  console.log("\nIntegration Test Completed Successfully!");
  process.exit(0);
}

runTest().catch(err => {
  console.error("Test failed with error:", err);
  process.exit(1);
});
