/**
 * socketEvents.js
 * Centralized registry for all Socket.io event names to ensure consistency 
 * across backend and frontend.
 */

module.exports = {
    // --- INPUT EVENTS (Client to Server) ---
    GET_HISTORICAL_DATA: "getManualHistoricalData", // Fetch historical candles
    GET_INDICATOR_DETAILS: "getIndicatorDetails",   // Fetch full indicator series
    GET_INDICATOR_DETAILS_BATCH: "getIndicatorDetailsBatch", // Fetch multiple indicator series with shared candle context
    GET_SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR: "getSmaRibbonPriceDistanceOscillator",
    GET_LIVE_INDICATOR: "getLiveIndicatorUpdate",   // Fetch single tick indicator value
    GET_RSI_SCANNER: "getRsiScanner",               // Trigger manual RSI scan
    SET_RSI_ALERT: "setRsiAlert",                   // Set background monitoring threshold
    GET_LIVE_TICK: "getLiveTick",                   // Fetch live tick for a symbol
    GET_ALL_STOCKS: "getAllStocks",                 // Request initial stock list
    SUBSCRIBE_OPTION_CHAIN: "subscribeOptionChain", // Subscribe to live option chain updates
    UNSUBSCRIBE_OPTION_CHAIN: "unsubscribeOptionChain",
    UNSUBSCRIBE_INDICATOR: "unsubscribeIndicator",  // Unsubscribe / close indicator streaming
    GET_MASTER_WATCHLIST: "getMasterWatchlist",     // Request master watchlist data
    UPDATE_INDICATOR: "updateIndicator",            // Request dynamic indicator values
    GET_BACKTEST_DASHBOARD: "getBacktestDashboard", // Request backtest metrics
    
    // --- 200-LEVEL FULL MARKET DEPTH EVENTS ---
    SUBSCRIBE_DEPTH_200: "subscribeDepth200",       // Client subscribes to live 200-level depth
    UNSUBSCRIBE_DEPTH_200: "unsubscribeDepth200",   // Client unsubscribes from 200-level depth
    GET_DEPTH_200_SNAPSHOT: "getDepth200Snapshot", // Client requests on-demand depth snapshot

    // --- ON-DEMAND OPTION TICK STREAMING (INPUT) ---
    SUBSCRIBE_OPTION_TICK: "subscribeOptionTick",         // Client subscribes to option contract ticks
    UNSUBSCRIBE_OPTION_TICK: "unsubscribeOptionTick",     // Client unsubscribes from option contract ticks
    GET_OPTION_TICK_SNAPSHOT: "getOptionTickSnapshot",   // Client requests current option tick snapshot
    
    // --- OUTPUT EVENTS (Server to Client) ---
    BACKTEST_DASHBOARD_RESPONSE: "backtestDashboardResponse",
    UPDATE_INDICATOR_RESPONSE: "updateIndicatorResponse",
    UNSUBSCRIBE_INDICATOR_RESPONSE: "unsubscribeIndicatorResponse",
    MASTER_WATCHLIST_RESPONSE: "masterWatchlistResponse",
    HISTORICAL_DATA_RESPONSE: "historicalDataResponse",
    HISTORICAL_DATA_ERROR: "historicalDataError",
    
    INDICATOR_DETAILS_RESPONSE: "indicatorDetailsResponse",
    INDICATOR_DETAILS_ERROR: "indicatorDetailsError",
    INDICATOR_DETAILS_BATCH_RESPONSE: "indicatorDetailsBatchResponse",
    INDICATOR_DETAILS_BATCH_ERROR: "indicatorDetailsBatchError",
    SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_RESPONSE: "smaRibbonPriceDistanceOscillatorResponse",
    SMA_RIBBON_PRICE_DISTANCE_OSCILLATOR_ERROR: "smaRibbonPriceDistanceOscillatorError",
    
    LIVE_INDICATOR_RESPONSE: "liveIndicatorResponse",
    STRATEGY_LIVE_TICK: "strategyLiveTick",
    
    RSI_SCANNER_RESPONSE: "rsiScannerResponse",
    RSI_SCANNER_ERROR: "rsiScannerError",
    
    STOCKS_LIST: "stocks",
    STOCK_UPDATE: "stockUpdate",
    LIVE_TICK: "liveTick",
    
    GET_ALL_INDICES: "getIndices",
    INDICES_LIST: "indices",
    INDEX_UPDATE: "indexUpdate",
    
    GOLD_UPDATE: "goldUpdate",
    ALERT_TRIGGERED: "ALERT_TRIGGERED",
    ALERTS_REPLAY: "ALERTS_REPLAY",
    SYNC_STATUS: "syncStatus",
    OPTION_CHAIN_UPDATE: "optionChainUpdate",       // Real-time option chain data
    OPTION_CHAIN_ERROR: "optionChainError",
    
    // --- MULTI-USER DYNAMIC SCANNER EVENTS ---
    SCANNER_PROGRESS: "scannerProgress",            // Emits progress of background scan
    NEW_SCANNER_SIGNAL: "newScannerSignal",         // Emits immediately when a new signal is found
    SCANNER_COMPLETE: "scannerComplete",            // Emits when scan finishes
    SCANNER_ERROR: "scannerError",                  // Emits when an error occurs during scanning
    
    // --- AI PREDICTION EVENTS ---
    AI_PREDICTION_STATUS: "aiPredictionStatus",     // Emits overall progress of the 09:21 AI job
    AI_PREDICTION_RESULT: "aiPredictionResult",     // Emits each symbol's prediction API outcome
    AI_TRADE_SIGNAL: "aiTradeSignal",

    // --- 200-LEVEL FULL MARKET DEPTH RESPONSES ---
    DEPTH_200_UPDATE: "depth200Update",             // Real-time streaming 200-level depth update
    DEPTH_200_SNAPSHOT: "depth200Snapshot",         // Initial / on-demand depth snapshot
    DEPTH_200_ERROR: "depth200Error",               // Depth error message

    // --- ON-DEMAND OPTION TICK RESPONSES ---
    OPTION_TICK_UPDATE: "optionTickUpdate",               // Real-time streaming option tick
    OPTION_INITIAL_SNAPSHOT: "optionInitialSnapshot",     // Immediate snapshot on join
    OPTION_TICK_ERROR: "optionTickError"                  // Option tick error message
};
