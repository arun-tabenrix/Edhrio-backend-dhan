// ------------------- Hull Moving Average (HMA) -------------------

async function calculateHMA(candles, options) {
    const length = options?.length || 9;
    const srcKey = options?.source || "close";

    // Source resolver with parseFloat to handle string values from DB
    const getSourceValue = (c) => {
        switch (srcKey) {
            case "hl2":   return (parseFloat(c.high) + parseFloat(c.low)) / 2;
            case "hlc3":  return (parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 3;
            case "ohlc4": return (parseFloat(c.open) + parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 4;
            case "hlcc4": return (parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close) + parseFloat(c.close)) / 4;
            default:      return parseFloat(c[srcKey]);
        }
    };

    const src = candles.map(c => getSourceValue(c));

    const getWMA = (data, period) => {
        const wma = [];
        for (let i = 0; i < data.length; i++) {
            if (i + 1 < period) {
                wma.push(null);
                continue;
            }
            let numerator = 0;
            let denominator = 0;
            for (let j = 0; j < period; j++) {
                const weight = period - j;
                if (data[i - j] === null) {
                    numerator = null;
                    break;
                }
                numerator += data[i - j] * weight;
                denominator += weight;
            }
            wma.push(numerator === null ? null : numerator / denominator);
        }
        return wma;
    };

    const halfLen = Math.floor(length / 2);
    const wmaHalf = getWMA(src, halfLen);
    const wmaFull = getWMA(src, length);

    const diff = src.map((_, i) => {
        if (wmaHalf[i] === null || wmaFull[i] === null) return null;
        return 2 * wmaHalf[i] - wmaFull[i];
    });

    const sqrtLen = Math.floor(Math.sqrt(length));
    const hullma = getWMA(diff, sqrtLen);

    return candles.map((candle, i) => ({
        time: candle.time,
        hma: hullma[i]
    }));
}

module.exports = { calculateHMA };