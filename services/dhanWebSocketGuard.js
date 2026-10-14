const store = require("./marketStore");
const fs = require("fs");
const path = require("path");

let rejectionGuardInstalled = false;

const VALID_ACTIONS = new Set([1, 0]);
const VALID_MODES = new Set([1, 2, 3, 4]);
const VALID_EXCHANGES = new Set([1, 2, 3, 4, 5, 7, 13]);
const WS_COOLDOWN_FILE = path.join(__dirname, "..", "data", "dhan_ws_cooldown.json");

function describeWebSocketError(error) {
    if (!error) return "Unknown websocket error";
    if (error.message) return error.message;
    if (error.error?.message) return error.error.message;
    if (error.reason) return error.reason;

    const details = [
        error.constructor?.name,
        error.type && `type=${error.type}`,
        error.code && `code=${error.code}`,
        error.target?._url && `url=${error.target._url}`,
        error.target?.url && `url=${error.target.url}`,
    ].filter(Boolean);

    if (details.length > 0) return details.join(" ");

    try {
        return JSON.stringify(error);
    } catch (_) {
        return String(error);
    }
}

function isDhanWebSocketRateLimitError(error) {
    const text = describeWebSocketError(error).toLowerCase();
    return (
        text.includes("429") ||
        text.includes("rate limit") ||
        text.includes("rate-limit") ||
        text.includes("too many requests")
    );
}

function persistDhanWebSocketCooldown(cooldownMs, context) {
    try {
        fs.mkdirSync(path.dirname(WS_COOLDOWN_FILE), { recursive: true });
        fs.writeFileSync(
            WS_COOLDOWN_FILE,
            JSON.stringify({
                wsRateLimitedUntil: store.wsRateLimitedUntil,
                wsRateLimitAttemptCount: store.wsRateLimitAttemptCount || 0,
                cooldownMs,
                context,
                savedAt: new Date().toISOString()
            }, null, 2)
        );
    } catch (error) {
        console.warn("[WebSocket] Could not persist DhanHQ websocket cooldown:", error.message);
    }
}

function hydrateDhanWebSocketCooldown() {
    try {
        if (!fs.existsSync(WS_COOLDOWN_FILE)) return false;
        const parsed = JSON.parse(fs.readFileSync(WS_COOLDOWN_FILE, "utf8"));
        const until = Number(parsed.wsRateLimitedUntil || 0);
        if (!Number.isFinite(until) || until <= Date.now()) {
            store.wsRateLimitedUntil = 0;
            store.wsRateLimitAttemptCount = Math.max(
                Number(store.wsRateLimitAttemptCount || 0),
                Number(parsed.wsRateLimitAttemptCount || 0)
            );
            try {
                fs.unlinkSync(WS_COOLDOWN_FILE);
            } catch (_) {}
            return false;
        }

        store.wsRateLimitedUntil = Math.max(Number(store.wsRateLimitedUntil || 0), until);
        store.wsRateLimitAttemptCount = Math.max(
            Number(store.wsRateLimitAttemptCount || 0),
            Number(parsed.wsRateLimitAttemptCount || 0)
        );
        return true;
    } catch (error) {
        console.warn("[WebSocket] Could not read persisted DhanHQ websocket cooldown:", error.message);
        return false;
    }
}

function clearDhanWebSocketCooldown() {
    store.wsRateLimitedUntil = 0;
    store.wsRateLimitAttemptCount = 0;
    try {
        if (fs.existsSync(WS_COOLDOWN_FILE)) {
            fs.unlinkSync(WS_COOLDOWN_FILE);
        }
    } catch (error) {
        console.warn("[WebSocket] Could not clear DhanHQ websocket cooldown file:", error.message);
    }
}

function markDhanWebSocketRateLimited(context = "live market feed") {
    store.wsRateLimitAttemptCount = (store.wsRateLimitAttemptCount || 0) + 1;
    const baseRateLimitCooldownMs = Number(process.env.DHAN_WS_RATE_LIMIT_COOLDOWN_MS || 120000);
    const maxRateLimitCooldownMs = Number(process.env.DHAN_WS_RATE_LIMIT_MAX_COOLDOWN_MS || 900000);
    const cooldownMs = Math.min(
        baseRateLimitCooldownMs * Math.max(1, 2 ** (store.wsRateLimitAttemptCount - 1)),
        maxRateLimitCooldownMs
    );

    store.wsRateLimitedUntil = Date.now() + cooldownMs;
    persistDhanWebSocketCooldown(cooldownMs, context);
    console.warn(`[WebSocket] DhanHQ rate-limited the ${context}. Cooling down for ${Math.ceil(cooldownMs / 1000)}s.`);
    return cooldownMs;
}

function isDhanWebSocketError(error) {
    const text = describeWebSocketError(error).toLowerCase();
    return (
        error?.constructor?.name === "ErrorEvent" ||
        text.includes("websocket") ||
        text.includes("dhanfeed") ||
        text.includes("unexpected server response") ||
        text.includes("econnreset") ||
        text.includes("etimedout") ||
        text.includes("429") ||
        text.includes("401")
    );
}

function resetDhanWebSocketState() {
    store.wsClient = null;
    store.wsConnected = false;
    store.wsConnectPromise = null;
    store.subscriptions = { nse: false, mcx: false };
    store.subscribedTokens = new Set();
    store.subscribedTokenModes = new Map();
    store.lastTickTime = 0;
}

function toFiniteNumber(value, fieldName) {
    if (value === null || value === undefined || value === "") {
        throw new Error(`Invalid ${fieldName} value passed`);
    }

    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
        throw new Error(`Invalid ${fieldName} value passed`);
    }

    return numericValue;
}

function normalizeFetchDataPayload(payload) {
    if (!payload || typeof payload !== "object") {
        throw new Error("Invalid websocket payload passed");
    }

    const action = toFiniteNumber(payload.action, "Action");
    if (!VALID_ACTIONS.has(action)) {
        throw new Error(`Invalid Action value passed: ${payload.action}. Use 1 to subscribe or 0 to unsubscribe.`);
    }

    const mode = toFiniteNumber(payload.mode, "Mode");
    if (!VALID_MODES.has(mode)) {
        throw new Error(`Invalid Mode value passed: ${payload.mode}`);
    }

    const exchangeType = toFiniteNumber(payload.exchangeType, "Exchange type");
    if (!VALID_EXCHANGES.has(exchangeType)) {
        throw new Error(`Invalid Exchange type passed: ${payload.exchangeType}`);
    }

    const tokens = Array.isArray(payload.tokens)
        ? payload.tokens.map((token) => String(token).trim()).filter(Boolean)
        : [];
    if (tokens.length === 0) {
        throw new Error("Invalid tokens passed");
    }

    if (mode === 4 && tokens.length > 50) {
        throw new Error("Quota exceeded: You can subscribe to a maximum of 50 tokens");
    }

    if (mode === 4 && exchangeType !== 1) {
        throw new Error("Invalid exchange type: Depth mode supports NSE only");
    }

    return {
        ...payload,
        action,
        mode,
        exchangeType,
        tokens,
    };
}

function installDhanWebSocketRejectionGuard() {
    if (rejectionGuardInstalled) return;
    rejectionGuardInstalled = true;

    process.on("unhandledRejection", (reason) => {
        if (isDhanWebSocketError(reason)) {
            console.error("[WebSocket] DhanHQ unhandled rejection:", describeWebSocketError(reason));
            resetDhanWebSocketState();
            return;
        }

        console.error("[UnhandledRejection]", reason);
        setImmediate(() => {
            throw reason instanceof Error ? reason : new Error(describeWebSocketError(reason));
        });
    });
}

module.exports = {
    clearDhanWebSocketCooldown,
    describeWebSocketError,
    hydrateDhanWebSocketCooldown,
    installDhanWebSocketRejectionGuard,
    isDhanWebSocketRateLimitError,
    markDhanWebSocketRateLimited,
    resetDhanWebSocketState,
};
