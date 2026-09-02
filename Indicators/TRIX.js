// ---------------------------------- TRIX Indicator ----------------------------------

async function calculateTRIX(candles, options) {
    const length = options?.length || 18;
    const srcKey = options?.source || "close";

    const src = candles.map(c => {
        switch (srcKey) {
            case "hl2":   return (parseFloat(c.high) + parseFloat(c.low)) / 2;
            case "hlc3":  return (parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 3;
            case "ohlc4": return (parseFloat(c.open) + parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 4;
            default:      return parseFloat(c[srcKey]);
        }
    });

    const logSrc = src.map(v => Math.log(v));

    function ema(values, period) {
        const k = 2 / (period + 1);
        const result = [];
        let prevEma = values[0];
        result.push(prevEma);
        for (let i = 1; i < values.length; i++) {
            prevEma = values[i] * k + prevEma * (1 - k);
            result.push(prevEma);
        }
        return result;
    }

    const ema1 = ema(logSrc, length);
    const ema2 = ema(ema1, length);
    const ema3 = ema(ema2, length);

    const result = [];
    for (let i = 0; i < ema3.length; i++) {
        let value = 0;
        if (i > 0) {
            value = (ema3[i] - ema3[i - 1]) * 10000;
        }
        result.push({
            time: candles[i].time,
            trix: value
        });
    }

    return result;
}

module.exports = { calculateTRIX };