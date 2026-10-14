const express = require("express");
const router = express.Router();
const stockController = require("../controllers/stockController");
const historicalController = require("../controllers/historicalController");
const optionChainController = require("../controllers/optionChainController");

// Data table APIs
router.get("/data-table", optionChainController.getDataTable);
router.get("/symbols", optionChainController.getUniqueSymbols);
router.get("/expiries", optionChainController.getUniqueExpiries);
router.get("/ingest-dump", optionChainController.ingestDumpData);

router.get("/live", stockController.getLiveOptions);
router.get("/historical", historicalController.getOptionsHistoricalData);
router.get("/chain", stockController.getOptionsChain);
router.get("/trending", stockController.getTrendingOptions);
router.get("/historical-chain", stockController.getHistoricalOptionChain);
router.post("/sync-chain-history", stockController.syncOptionsChainHistory);

router.post("/sync-priority-history", async (req, res) => {
  res.json({
    success: true,
    message: "optionSyncService removed. Sync not available.",
  });
});

router.post("/bulk-sync-history", async (req, res) => {
  const {
    syncAllUnderlyingsHistory,
    syncAllOptionsHistory,
  } = require("../services/bulkSyncService");

  syncAllUnderlyingsHistory().catch((e) =>
    console.error("Underlying sync failed:", e),
  );
  syncAllOptionsHistory().catch((e) =>
    console.error("Options sync failed:", e),
  );

  res.json({
    success: true,
    message: "Mega Bulk Sync started in background. It will take many hours.",
  });
});

router.post("/snapshot", async (req, res) => {
  res.json({
    success: true,
    message: "optionChainService removed. Snapshot not available.",
  });
});

module.exports = router;
