// Global mappings and data store
module.exports = {
    stocks: [], // Top 200 + Auto-added stocks for WebSocket
    indices: [], // Market indices (NIFTY, BANKNIFTY etc.)
    wsClient: null, // Global WebSocket instance
    wsConnected: false, // True only after Angel One websocket open succeeds
    wsConnectPromise: null, // Prevent parallel websocket handshakes
    wsRateLimitedUntil: 0, // Cooldown window after Angel One 429s
    wsRateLimitAttemptCount: 0, // Exponential backoff for repeated 429s
    symbolToTokenMaster: {}, // All NSE stocks for Historical Data
    tokenToName: {},
    tokenToExchange: {}, // Map token to exchange (NSE, BSE, NFO) 
    latestMarketData: {},
    nfoMasterData: [], // Store NFO scripts for lookup
    mcxMasterData: [], // Store MCX scripts for lookup
    bseMasterData: [], // Store BSE scripts for lookup
    liveCandles: {}, // Real-time candle aggregation { [token]: { open, high, low, close, volume, minute } }
    liveMinuteHistory: {}, // Minute-level candle cache for rebuilding active 3m/5m/15m candles after reloads
    alerts: [], // Real-time indicator alerts
    indicatorSubscriptions: new Map(), // Map<socketId, { symbol, type, interval, exchange }>
    subscribedTokens: new Set(), // Track all Angel One WS subscribed tokens to prevent duplicate subscriptions
    subscribedTokenModes: new Map(), // Track highest Angel subscription mode per token (2 quote, 3 full depth)
    subscriptions: { nse: false, mcx: false }, // Track which market segments are subscribed
    lastTickTime: 0, // Timestamp of last received tick (for dead connection detection)
    wsMonitorIntervalId: null, // Singleton market monitor interval
    wsMonitorLoginData: null,
    wsMonitorIo: null,
    wsLastCooldownLogAt: 0,
    activeTickRestRateLimitedUntil: 0,
    activeTickRestFailureCount: 0,
    activeTickRestLastCooldownLogAt: 0,
    liveDepthFetchLastAt: new Map()
};
