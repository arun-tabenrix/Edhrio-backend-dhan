function firstDefined(values, fallback) {
    for (const value of values) {
        if (value !== undefined && value !== null && value !== "") return value;
    }
    return fallback;
}

function positiveNumber(value, fallback) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function positiveInteger(value, fallback) {
    const numeric = Math.floor(Number(value));
    return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function finiteNumberOrNull(value) {
    if (value === undefined || value === null || value === "" || typeof value === "boolean") return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}

function safeDiv(numerator, denominator) {
    const n = Number(numerator);
    const d = Number(denominator);
    return Number.isFinite(n) && Number.isFinite(d) && d !== 0 ? n / d : 0;
}

function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
}

function percentDistance(firstValue, secondValue, referencePrice) {
    return safeDiv(Math.abs(firstValue - secondValue), referencePrice) * 100;
}

function getSourceValue(candle = {}, source = "close") {
    const open = Number(candle.open);
    const high = Number(candle.high);
    const low = Number(candle.low);
    const close = Number(candle.close);
    const volume = Number(candle.volume);
    const normalized = String(source || "close").toLowerCase().replace(/\s+/g, "");

    switch (normalized) {
        case "open": return open;
        case "high": return high;
        case "low": return low;
        case "volume": return volume;
        case "hl2": return (high + low) / 2;
        case "hlc3": return (high + low + close) / 3;
        case "ohlc4": return (open + high + low + close) / 4;
        case "close":
        default: return close;
    }
}

function smaSeries(values, length) {
    const output = new Array(values.length).fill(null);
    const period = positiveInteger(length, 1);
    let rollingSum = 0;
    let validCount = 0;
    const queue = [];

    for (let i = 0; i < values.length; i += 1) {
        const value = Number(values[i]);
        const valid = Number.isFinite(value);
        queue.push(valid ? value : null);
        if (valid) {
            rollingSum += value;
            validCount += 1;
        }

        if (queue.length > period) {
            const removed = queue.shift();
            if (removed !== null) {
                rollingSum -= removed;
                validCount -= 1;
            }
        }

        if (queue.length === period && validCount === period) {
            output[i] = rollingSum / period;
        }
    }

    return output;
}

function percentileNearestRank(values, index, lookback, percentile) {
    const length = positiveNumber(lookback, 500);
    if (index + 1 < length) return null;

    const window = values.slice(index - length + 1, index + 1);
    if (window.some((value) => finiteNumberOrNull(value) === null)) return null;

    const sorted = window.map(Number).sort((a, b) => a - b);
    const pct = clamp(Number(percentile) || 20, 1, 100);
    const rank = Math.ceil((pct / 100) * length);
    return sorted[Math.max(0, Math.min(sorted.length - 1, rank - 1))];
}

function getCompressionColor(confirmedTightRibbon, compressionScore, compressionThreshold) {
    if (confirmedTightRibbon) return "fuchsia";
    if (Number.isFinite(compressionScore) && compressionScore >= compressionThreshold) return "aqua";
    if (Number.isFinite(compressionScore) && compressionScore >= 50) return "orange";
    return "gray";
}

function calculateSmaRibbonPriceDistanceOscillator(candles, options = {}) {
    if (!Array.isArray(candles)) return [];

    const lengthOptions = typeof options.length === "object" && options.length !== null
        ? options.length
        : {};
    const source = firstDefined([
        options.source,
        options.sourceData,
        options.source_data,
        lengthOptions.source,
        lengthOptions.sourceData,
        lengthOptions.source_data,
    ], "close");
    const sma1Length = positiveInteger(firstDefined([
        options.sma1Length,
        options.sma1_length,
        options.sma1,
        lengthOptions.sma1Length,
        lengthOptions.sma1_length,
        lengthOptions.sma1,
    ], 20), 20);
    const sma2Length = positiveInteger(firstDefined([
        options.sma2Length,
        options.sma2_length,
        options.sma2,
        lengthOptions.sma2Length,
        lengthOptions.sma2_length,
        lengthOptions.sma2,
    ], 50), 50);
    const sma3Length = positiveInteger(firstDefined([
        options.sma3Length,
        options.sma3_length,
        options.sma3,
        lengthOptions.sma3Length,
        lengthOptions.sma3_length,
        lengthOptions.sma3,
    ], 100), 100);
    const sma4Length = positiveInteger(firstDefined([
        options.sma4Length,
        options.sma4_length,
        options.sma4,
        lengthOptions.sma4Length,
        lengthOptions.sma4_length,
        lengthOptions.sma4,
    ], 200), 200);
    const tightDistancePercent = positiveNumber(firstDefined([
        options.tightDistancePercent,
        options.tight_distance_percent,
        options.maxRibbonDistancePercent,
        options.maximumRibbonDistancePercent,
        lengthOptions.tightDistancePercent,
        lengthOptions.tight_distance_percent,
    ], 0.5), 0.5);
    const compressionThreshold = clamp(Number(firstDefined([
        options.compressionThreshold,
        options.compression_threshold,
        lengthOptions.compressionThreshold,
        lengthOptions.compression_threshold,
    ], 80)) || 80, 1, 100);
    const useAdaptiveThreshold = firstDefined([
        options.useAdaptiveThreshold,
        options.use_adaptive_threshold,
        lengthOptions.useAdaptiveThreshold,
        lengthOptions.use_adaptive_threshold,
    ], false) === true || String(firstDefined([
        options.useAdaptiveThreshold,
        options.use_adaptive_threshold,
        lengthOptions.useAdaptiveThreshold,
        lengthOptions.use_adaptive_threshold,
    ], "false")).toLowerCase() === "true";
    const adaptiveLookback = positiveInteger(firstDefined([
        options.adaptiveLookback,
        options.adaptive_lookback,
        lengthOptions.adaptiveLookback,
        lengthOptions.adaptive_lookback,
    ], 500), 500);
    const adaptivePercentile = clamp(Number(firstDefined([
        options.adaptivePercentile,
        options.adaptive_percentile,
        lengthOptions.adaptivePercentile,
        lengthOptions.adaptive_percentile,
    ], 20)) || 20, 1, 50);
    const minimumTightBars = positiveInteger(firstDefined([
        options.minimumTightBars,
        options.minimum_tight_bars,
        options.minTightBars,
        options.min_tight_bars,
        lengthOptions.minimumTightBars,
        lengthOptions.minimum_tight_bars,
    ], 20), 20);
    const requirePriceInsideRibbon = firstDefined([
        options.requirePriceInsideRibbon,
        options.require_price_inside_ribbon,
        lengthOptions.requirePriceInsideRibbon,
        lengthOptions.require_price_inside_ribbon,
    ], false) === true || String(firstDefined([
        options.requirePriceInsideRibbon,
        options.require_price_inside_ribbon,
        lengthOptions.requirePriceInsideRibbon,
        lengthOptions.require_price_inside_ribbon,
    ], "false")).toLowerCase() === "true";
    const mintick = positiveNumber(firstDefined([
        options.mintick,
        options.minTick,
        options.min_tick,
        lengthOptions.mintick,
        lengthOptions.minTick,
        lengthOptions.min_tick,
    ], 0.05), 0.05);

    const sourceValues = candles.map((candle) => getSourceValue(candle, source));
    const sma1 = smaSeries(sourceValues, sma1Length);
    const sma2 = smaSeries(sourceValues, sma2Length);
    const sma3 = smaSeries(sourceValues, sma3Length);
    const sma4 = smaSeries(sourceValues, sma4Length);
    const maximumRibbonDistanceSeries = new Array(candles.length).fill(null);
    const rows = [];

    let tightBarCount = 0;

    for (let i = 0; i < candles.length; i += 1) {
        const candle = candles[i] || {};
        const open = Number(candle.open);
        const close = Number(candle.close);
        const currentSmas = [sma1[i], sma2[i], sma3[i], sma4[i]].map(finiteNumberOrNull);
        const allSmasReady = currentSmas.every((value) => value !== null);

        let highestSMA = null;
        let lowestSMA = null;
        let ribbonCenter = null;
        let referencePrice = Math.max(Math.abs(close), mintick);
        let distance12 = null;
        let distance13 = null;
        let distance14 = null;
        let distance23 = null;
        let distance24 = null;
        let distance34 = null;
        let averagePairDistance = null;
        let maximumRibbonDistance = null;
        let historicalTightThreshold = null;
        let effectiveDistanceThreshold = Math.max(tightDistancePercent, 0.0001);
        let distanceRatio = null;
        let compressionScore = null;
        let priceInsideRibbon = false;
        let rawTightRibbon = false;

        if (allSmasReady && Number.isFinite(referencePrice) && referencePrice > 0) {
            const [s1, s2, s3, s4] = currentSmas;
            highestSMA = Math.max(s1, s2, s3, s4);
            lowestSMA = Math.min(s1, s2, s3, s4);
            ribbonCenter = (s1 + s2 + s3 + s4) / 4;

            distance12 = percentDistance(s1, s2, referencePrice);
            distance13 = percentDistance(s1, s3, referencePrice);
            distance14 = percentDistance(s1, s4, referencePrice);
            distance23 = percentDistance(s2, s3, referencePrice);
            distance24 = percentDistance(s2, s4, referencePrice);
            distance34 = percentDistance(s3, s4, referencePrice);
            averagePairDistance = (distance12 + distance13 + distance14 + distance23 + distance24 + distance34) / 6;
            maximumRibbonDistance = safeDiv(highestSMA - lowestSMA, referencePrice) * 100;
            maximumRibbonDistanceSeries[i] = maximumRibbonDistance;

            historicalTightThreshold = useAdaptiveThreshold
                ? percentileNearestRank(
                    maximumRibbonDistanceSeries,
                    i,
                    adaptiveLookback,
                    adaptivePercentile,
                )
                : null;
            effectiveDistanceThreshold = Math.max(
                useAdaptiveThreshold
                    ? (historicalTightThreshold ?? tightDistancePercent)
                    : tightDistancePercent,
                0.0001,
            );
            distanceRatio = maximumRibbonDistance / effectiveDistanceThreshold;
            compressionScore = clamp(100 - distanceRatio * 20, 0, 100);
            priceInsideRibbon = close >= lowestSMA && close <= highestSMA;
            rawTightRibbon =
                compressionScore >= compressionThreshold &&
                (!requirePriceInsideRibbon || priceInsideRibbon);
        }

        const prevTightBarCount = i > 0 ? rows[i - 1].tightBarCount : 0;
        const prevRawTightRibbon = i > 0 ? Boolean(rows[i - 1].rawTightRibbon) : false;
        const prevConfirmedTightRibbon = i > 0 ? Boolean(rows[i - 1].confirmedTightRibbon) : false;
        const prevMaximumRibbonDistance = i > 0 ? rows[i - 1].maximumRibbonDistance : null;

        if (rawTightRibbon) tightBarCount += 1;
        else tightBarCount = 0;

        const confirmedTightRibbon = tightBarCount >= minimumTightBars;
        const newTightRibbon = confirmedTightRibbon && !prevConfirmedTightRibbon;
        const ribbonExpanding =
            Number.isFinite(maximumRibbonDistance) &&
            Number.isFinite(prevMaximumRibbonDistance) &&
            maximumRibbonDistance > prevMaximumRibbonDistance;
        const expansionFromTightRibbon = prevConfirmedTightRibbon && ribbonExpanding;
        const compressionReleased =
            !rawTightRibbon &&
            prevRawTightRibbon &&
            prevTightBarCount >= minimumTightBars;
        const bullishRelease =
            compressionReleased &&
            Number.isFinite(close) &&
            Number.isFinite(open) &&
            Number.isFinite(highestSMA) &&
            close > highestSMA &&
            close > open;
        const bearishRelease =
            compressionReleased &&
            Number.isFinite(close) &&
            Number.isFinite(open) &&
            Number.isFinite(lowestSMA) &&
            close < lowestSMA &&
            close < open;
        const priceDistanceFromRibbonCenter =
            Number.isFinite(ribbonCenter) && Number.isFinite(referencePrice) && referencePrice > 0
                ? safeDiv(Math.abs(close - ribbonCenter), referencePrice) * 100
                : null;

        rows.push({
            time: candle.time || candle.timestamp || candle.datetime,
            value: compressionScore,
            sma_ribbon_distance: compressionScore,
            ribbon_distance: compressionScore,
            SmaRibbonPriceDistanceOscillator: compressionScore,
            smaRibbonPriceDistanceOscillator: compressionScore,
            sma_ribbon_price_distance_oscillator: compressionScore,
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close,
            volume: candle.volume,
            smaRibbonDistance: compressionScore,
            ribbonDistance: compressionScore,
            compressionScore,
            ribbonCompressionScore: compressionScore,
            compressionColor: getCompressionColor(confirmedTightRibbon, compressionScore, compressionThreshold),
            sma1: currentSmas[0],
            sma2: currentSmas[1],
            sma3: currentSmas[2],
            sma4: currentSmas[3],
            highestSMA,
            lowestSMA,
            ribbonCenter,
            referencePrice: Number.isFinite(referencePrice) ? referencePrice : null,
            distance12,
            distance13,
            distance14,
            distance23,
            distance24,
            distance34,
            averagePairDistance,
            maximumRibbonDistance,
            historicalTightThreshold,
            effectiveDistanceThreshold,
            distanceRatio,
            priceInsideRibbon,
            rawTightRibbon,
            tightBarCount,
            confirmedTightRibbon,
            newTightRibbon,
            ribbonExpanding,
            expansionFromTightRibbon,
            compressionReleased,
            bullishRelease,
            bearishRelease,
            priceDistanceFromRibbonCenter,
            tightDistancePercent,
            compressionThreshold,
            minimumTightBars,
        });
    }

    return rows;
}

module.exports = {
    calculateSmaRibbonPriceDistanceOscillator,
};
