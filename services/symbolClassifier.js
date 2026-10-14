function normalizeSymbol(symbol) {
    return String(symbol || "").toUpperCase().trim();
}

function isOptionContractSymbol(symbol) {
    const normalized = normalizeSymbol(symbol).replace(/\s+/g, "");
    return (normalized.endsWith("CE") || normalized.endsWith("PE")) && /\d/.test(normalized);
}

function isFuturesContractSymbol(symbol) {
    const normalized = normalizeSymbol(symbol).replace(/\s+/g, "");
    return normalized.includes("FUT") && /\d/.test(normalized);
}

function isDerivativeContractSymbol(symbol) {
    return isOptionContractSymbol(symbol) || isFuturesContractSymbol(symbol);
}

module.exports = {
    isDerivativeContractSymbol,
    isFuturesContractSymbol,
    isOptionContractSymbol,
    normalizeSymbol,
};
