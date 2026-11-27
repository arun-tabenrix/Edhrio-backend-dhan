require('./utils/fileLogger');
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
require("dotenv").config({ override: true });

process.env.TZ = process.env.TZ || "Asia/Kolkata";

const {
  connectSocket,
  getIO,
  startGoldBroadcast,
} = require("./services/socket");
const { sequelize } = require("./models");
const store = require("./services/marketStore");
const { login } = require("./services/authService");
const {
  fetchTop200Stocks,
  syncLivePrices,
} = require("./services/stockService");
const {
  startWebSocketConnection,
  manageWebSocket,
} = require("./services/webSocketService");
const {
  startSchedulers,
  runInitialHistoricalLoad,
} = require("./services/schedulerService");

const cors = require("cors");

const stockRoutes = require("./routes/stockRoutes");
const stockController = require("./controllers/stockController");
const optionsRoutes = require("./routes/optionsRoutes");
const futuresRoutes = require("./routes/futuresRoutes");
const authRoutes = require("./routes/authRoutes");
const alertRoutes = require("./routes/alertRoutes");
const indicatorRoutes = require("./routes/indicatorRoutes");
const backtestRoutes = require("./routes/backtestRoutes");
const tradeRoutes = require("./routes/tradeRoutes");
const strategyRoutes = require("./routes/strategyRoutes");
const { predictionRouter, startPredictionServices } = require("./controllers/predictionController");
const { startPredictionEngine } = require("./services/prediction_engine/send_predictions");
const { startCronScheduler: startLive5mIngestor } = require("./scripts/live_5m_candle_ingestor");
const { startCronScheduler: startOptionChainIngestor } = require("./scripts/live_5m_option_chain_ingestor");
const { startPostMarketCandleRepair } = require("./services/postMarketCandleRepairService");
const { fetchAndSaveNseHolidays } = require("./scripts/sync_nse_holidays");
const { loadDynamicHolidays } = require("./services/marketCalendar");
const publicRoutes = require("./routes/publicRoutes");
const userConfigRoutes = require("./routes/userConfigRoutes");
const { startLandingSchedulers } = require("./services/landingSyncService");
const { initIndicesSocket } = require("./services/indicesSocketService");
const { startIndices5mSchedulers } = require("./services/postMarketIndicesSyncService");

const app = express();
app.use(express.static('public'));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));
const server = http.createServer(app);
const helmet = require("helmet");

app.use(helmet());

//init socket
connectSocket(server);
const io = getIO();

const alertService = require("./services/alertService");
alertService.init(io);

// Dedicated Indices WebSocket service (native WS + Socket.IO /indices)
initIndicesSocket(server, io);

const HOST = process.env.HOST || "0.0.0.0";
const PORT = process.env.PORT || 5000;
const startupState = {
  databaseReady: false,
  marketFeedsReady: false,
  startupError: null,
};

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    const message = `[Startup] Port ${PORT} is already in use on ${HOST}. Another backend instance is already running; this duplicate process will exit.`;
    startupState.startupError = message;
    console.error(message);
    process.exitCode = 0;
    setTimeout(() => process.exit(0), 250);
    return;
  }

  startupState.startupError = err?.message || String(err);
  console.error("[Startup] Server listen error:", err);
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 250);
});

const allowedOrigins = [
  // Production
  "https://edhrio.com",
  "https://www.edhrio.com",
  // Local development
  "http://localhost:3000",
  "http://localhost:5173",
];

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (mobile apps, Postman, curl)
    if (!origin) return callback(null, true);

    // Allow development/local network origins dynamically
    const isLocalOrigin = /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/.test(origin);

    if (allowedOrigins.includes(origin) || isLocalOrigin) {
      callback(null, true);
    } else {
      callback(new Error(`CORS blocked: ${origin}`));
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
};

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use(cors(corsOptions));
// Handle preflight requests
app.options(/.*/, cors(corsOptions));

app.use(express.static(__dirname + "/public")); // Serve only public/ folder, not entire project root
// Routes
app.use("/auth", authRoutes);
app.use("/equity", stockRoutes);
app.use(["/options", "/api/options"], optionsRoutes);
app.use("/futures", futuresRoutes);
app.use("/alerts", alertRoutes);
app.use("/api/indicator", indicatorRoutes);
app.use("/api/backtest", backtestRoutes);
app.use("/api/trades", tradeRoutes);
app.use("/api/strategy", strategyRoutes);
app.use("/api", predictionRouter);
app.use("/api/public", publicRoutes);
app.use("/api/user-config", userConfigRoutes);

// Direct root indicators endpoint with pagination (50 items per page by default)
app.post("/getIndicators", stockController.getIndicators);
app.get("/getIndicators", stockController.getIndicators);

// High-performance search endpoint (in-memory, 0 DB load on keystrokes)
app.post("/searchIndicators", stockController.searchIndicators);
app.get("/searchIndicators", stockController.searchIndicators);


app.get("/", (req, res) => {
  res.send("Klypto backend is running");
});

app.get("/health", (req, res) => {
  const hasStartupError = Boolean(startupState.startupError);
  const isReady = startupState.databaseReady && startupState.marketFeedsReady;

  res.status(hasStartupError ? 503 : 200).json({
    status: hasStartupError ? "degraded" : isReady ? "ready" : "starting",
    databaseReady: startupState.databaseReady,
    marketFeedsReady: startupState.marketFeedsReady,
    startupError: startupState.startupError,
  });
});

app.get("/health/dhan", (req, res) => {
  const now = Date.now();
  const lastTickAgeSeconds = store.lastTickTime ? Math.round((now - store.lastTickTime) / 1000) : null;

  res.json({
    wsConnected: store.wsConnected,
    wsRateLimited: store.wsRateLimitedUntil > now,
    wsRateLimitedUntil: store.wsRateLimitedUntil ? new Date(store.wsRateLimitedUntil).toISOString() : null,
    lastTickTime: store.lastTickTime ? new Date(store.lastTickTime).toISOString() : "Never",
    lastTickAgeSeconds: lastTickAgeSeconds,
    subscribedTokensCount: store.subscribedTokens ? store.subscribedTokens.size : 0,
    subscribedTokens: store.subscribedTokens ? Array.from(store.subscribedTokens) : [],
    latestMarketDataSnapshot: Object.keys(store.latestMarketData || {}).slice(0, 10).map(key => ({
      key,
      ltp: store.latestMarketData[key].last_traded_price,
      time: store.latestMarketData[key].readable_timestamp || store.latestMarketData[key].last_update_time
    }))
  });
});

// Socket logic is now managed in services/socket.js

async function bootstrap() {
  try {
    server.listen(PORT, HOST, () => {
      console.log(`\n=================================================`);
      console.log(`SERVER RUNNING AT: http://${HOST}:${PORT}`);
      console.log(`-------------------------------------------------`);
      console.log(`EQUITY:   http://${HOST}:${PORT}/equity/stocks`);
      console.log(`EQUITY LIVE:      http://${HOST}:${PORT}/equity/live`);
      console.log(`OPTIONS LIVE:     http://${HOST}:${PORT}/options/live`);
      console.log(`FUTURES LIVE:     http://${HOST}:${PORT}/futures/live`);
      console.log(`HEALTH:   http://${HOST}:${PORT}/health`);
      console.log(`=================================================\n`);
      // Run DhanHQ login tasks after the HTTP server is already accepting requests.
      (async () => {
        try {
          console.log("[Startup] Arming prediction scheduler...");
          startPredictionEngine();
          console.log("[Startup] Arming live 5m candle ingestor...");
          startLive5mIngestor();
          // Option chain ingestor scheduler disabled for now per user request
          // console.log("[Startup] Arming 3:50 PM post-market option chain ingestor...");
          // startOptionChainIngestor();
          console.log("[Startup] Arming post-market candle repair service...");
          startPostMarketCandleRepair();

          console.log("[Startup] Checking NSE Holiday Calendar sync...");
          await fetchAndSaveNseHolidays({ silent: false })
            .then(() => loadDynamicHolidays())
            .catch(e => console.warn("[Startup] NSE Holiday sync warning:", e.message));

          const { getNseSessionForDate } = require("./services/marketCalendar");
          const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
          const session = getNseSessionForDate(todayIso);
          const dayName = new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: 'Asia/Kolkata' });
          if (!session) {
            console.log(`[MarketCalendar] Today is ${dayName} (${todayIso}). Market is CLOSED (Weekend / Holiday). Live WebSocket feeds and trading scanners will remain paused.`);
          } else {
            console.log(`[MarketCalendar] Today is ${dayName} (${todayIso}) - ACTIVE TRADING DAY. Session: ${session.open} to ${session.close}.`);
          }

          console.log("[Startup] Loading stock master data...");
          await fetchTop200Stocks();

          console.log("[Startup] Synchronizing database in background...");
          sequelize.sync().then(() => {
            startupState.databaseReady = true;
            console.log("[Startup] Database synchronized.");
          }).catch(err => console.error("[Startup] Database sync failed:", err.message));

          console.log("[Startup] Logging into DhanHQ in background...");
          const loginData = await login();
          if (!loginData || !loginData.status) {
            const loginError = "DhanHQ login failed.";
            startupState.startupError = loginError;
            console.error(`[Startup] ${loginError}`);
            return;
          }

          store.loginData = loginData.data;

          await manageWebSocket(loginData, io);
          startSchedulers();
          startLandingSchedulers();
          startIndices5mSchedulers();

          startPredictionServices(); // Start collectors/gap filler; scheduler is already armed.
          startupState.marketFeedsReady = true;

          // Non-blocking: sync LTP after startup so server is never stalled waiting for DhanHQ
          setTimeout(() => {
            console.log("[Startup] Running background LTP sync (non-blocking)...");
            syncLivePrices().catch((e) =>
              console.error("[Startup] LTP sync error:", e.message),
            );
          }, 5000);
        } catch (err) {
          startupState.startupError = err.message;
          console.error("[Startup] Background initialization error:", err);
        }
      })();
    });
  } catch (err) {
    console.error("Bootstrap error:", err);
  }
}

bootstrap();
