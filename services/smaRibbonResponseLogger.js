const fs = require("fs");
const path = require("path");

const LOG_FILE = path.join(__dirname, "..", "SmaRibbonPriceDistanceOscillator_response.log");
const HEADER = "SmaRibbonPriceDistanceOscillator response log\n";
const LOG_ENABLED = process.env.SMA_RIBBON_RESPONSE_LOG === "true";
const FULL_RESPONSE_LOG_ENABLED = process.env.SMA_RIBBON_RESPONSE_FULL_LOG === "true";
const SAMPLE_ROW_COUNT = 2;

function normalizeIndicatorType(type) {
    return String(type || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function isSmaRibbonIndicatorType(type) {
    const normalized = normalizeIndicatorType(type);
    return normalized === "SMARIBBONDISTANCE" ||
        normalized === "RIBBONDISTANCE" ||
        normalized === "RIBBONDISTANCEOSCILLATOR" ||
        normalized === "SMARIBBONDISTANCEOSCILLATOR" ||
        normalized === "SMARIBBONPRICEDISTANCEOSCILLATOR" ||
        normalized === "SMARIBBONPRICEDISTANCEOSCILLATORJS";
}

function ensureSmaRibbonLogFile() {
    if (!LOG_ENABLED) return;

    try {
        if (!fs.existsSync(LOG_FILE)) {
            fs.writeFileSync(LOG_FILE, HEADER, "utf8");
        }
    } catch (err) {
        console.warn("[SMA Ribbon Log] Could not create response log:", err.message);
    }
}

function responseLooksLikeSmaRibbon(response = {}) {
    if (!response || typeof response !== "object") return false;
    if (isSmaRibbonIndicatorType(response.type || response.indicator || response.indicatorName)) return true;
    if (String(response.message || "").toUpperCase().includes("SMA_RIBBON")) return true;
    const rows = Array.isArray(response.data) ? response.data : [];
    return rows.some((row) => row && (
        row.SmaRibbonPriceDistanceOscillator !== undefined ||
        row.smaRibbonPriceDistanceOscillator !== undefined ||
        row.sma_ribbon_price_distance_oscillator !== undefined ||
        row.smaRibbonDistance !== undefined ||
        row.sma_ribbon_distance !== undefined ||
        row.compressionScore !== undefined
    ));
}

function summarizeSmaRibbonResponse(response = {}) {
    const rows = Array.isArray(response.data) ? response.data : [];
    const sampleRows = rows.slice(-SAMPLE_ROW_COUNT);
    const firstRow = rows[0] || null;
    const lastRow = rows[rows.length - 1] || null;

    return {
        success: response.success,
        message: response.message,
        type: response.type || response.indicator || null,
        indicator: response.indicator || null,
        indicatorName: response.indicatorName || null,
        symbol: response.symbol || null,
        interval: response.interval || null,
        exchange: response.exchange || null,
        requestId: response.requestId || null,
        event: response.event || null,
        requestEvent: response.requestEvent || null,
        rowCount: rows.length,
        firstTime: firstRow?.datetime || firstRow?.time || firstRow?.timestamp || null,
        lastTime: lastRow?.datetime || lastRow?.time || lastRow?.timestamp || null,
        lastValue: lastRow?.compressionScore ?? lastRow?.smaRibbonDistance ?? lastRow?.value ?? null,
        sampleRows,
        error: response.error || null,
    };
}

function logSmaRibbonIndicatorResponse(response = {}, meta = {}) {
    if (!LOG_ENABLED) return false;

    const type = meta.type || response?.type || response?.indicator || response?.indicatorName;
    if (!isSmaRibbonIndicatorType(type) && !responseLooksLikeSmaRibbon(response)) return false;

    ensureSmaRibbonLogFile();

    const payload = {
        logged_at: new Date().toISOString(),
        event: meta.event || "indicator_response",
        symbol: meta.symbol || response?.symbol || null,
        interval: meta.interval || response?.interval || null,
        requestId: meta.requestId || response?.requestId || null,
        type: type || null,
        emittedAt: meta.emittedAt || null,
        loggedAfterEmit: Boolean(meta.loggedAfterEmit),
        response: FULL_RESPONSE_LOG_ENABLED ? response : summarizeSmaRibbonResponse(response),
        fullResponseLogEnabled: FULL_RESPONSE_LOG_ENABLED,
    };

    try {
        fs.promises.appendFile(LOG_FILE, `${JSON.stringify(payload)}\n`, "utf8")
            .catch((err) => console.warn("[SMA Ribbon Log] Could not write indicator response log:", err.message));
        return true;
    } catch (err) {
        console.warn("[SMA Ribbon Log] Could not write indicator response log:", err.message);
        return false;
    }
}

module.exports = {
    LOG_FILE,
    ensureSmaRibbonLogFile,
    isSmaRibbonIndicatorType,
    logSmaRibbonIndicatorResponse,
};
