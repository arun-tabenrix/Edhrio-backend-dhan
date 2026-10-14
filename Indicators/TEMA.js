async function calculateTEMA(candles, options) {
    const length = options?.length || 14;
    const srcKey = options?.source || "close";

    const src = candles.map(c => {
        switch (srcKey) {
            case "hl2":   return (parseFloat(c.high) + parseFloat(c.low)) / 2;
            case "hlc3":  return (parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 3;
            case "ohlc4": return (parseFloat(c.open) + parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 4;
            case "hlcc4": return (parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close) + parseFloat(c.close)) / 4;
            default:      return parseFloat(c[srcKey]);
        }
    });

    function ema(values, period) {
        const k = 2 / (period + 1);
        const result = [];
        for (let i = 0; i < values.length; i++) {
            if (i === 0) {
                result.push(values[i]);
            } else {
                result.push(values[i] * k + result[i - 1] * (1 - k));
            }
        }
        return result;
    }

    const ema1 = ema(src, length);
    const ema2 = ema(ema1, length);
    const ema3 = ema(ema2, length);

    const tema = src.map((_, i) => 3 * (ema1[i] - ema2[i]) + ema3[i]);

    return candles.map((candle, index) => ({
        time: candle.time,
        tema: tema[index] ?? null
    }));
}

module.exports = { calculateTEMA };
