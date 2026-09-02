async function calculateSupertrend(candles, options) {
    const atrPeriod = options?.atrLength || 10;
    const factor = options?.factor || 3;

    const n = candles.length;

    const supertrend = new Array(n).fill(null);
    const direction = new Array(n).fill(0);
    const upTrend = new Array(n).fill(null);
    const downTrend = new Array(n).fill(null);
    const bodyMiddleArr = new Array(n).fill(null);

    const finalUpperBand = new Array(n).fill(null);
    const finalLowerBand = new Array(n).fill(null);

    // Parse floats to handle DB strings
    const high = (i) => parseFloat(candles[i].high);
    const low = (i) => parseFloat(candles[i].low);
    const close = (i) => parseFloat(candles[i].close);
    const open = (i) => parseFloat(candles[i].open);

    // ---------------- TRUE RANGE ----------------
    function trueRange(i) {
        if (i === 0) return high(i) - low(i);

        return Math.max(
            high(i) - low(i),
            Math.abs(high(i) - close(i - 1)),
            Math.abs(low(i) - close(i - 1))
        );
    }

    // ---------------- ATR (TV STYLE) ----------------
    const atr = new Array(n).fill(null);
    let trSum = 0;

    for (let i = 0; i < n; i++) {
        const tr = trueRange(i);

        if (i < atrPeriod) {
            trSum += tr;
            if (i === atrPeriod - 1) {
                atr[i] = trSum / atrPeriod;
            }
        } else {
            atr[i] = ((atr[i - 1] * (atrPeriod - 1)) + tr) / atrPeriod;
        }
    }

    // ---------------- SUPER TREND ----------------
    for (let i = 0; i < n; i++) {

        // BODY MIDDLE STORE
        const bodyMiddle = (open(i) + close(i)) / 2;
        bodyMiddleArr[i] = bodyMiddle;

        if (!atr[i]) continue;

        const hl2 = (high(i) + low(i)) / 2;

        const basicUpper = hl2 + factor * atr[i];
        const basicLower = hl2 - factor * atr[i];

        if (i === 0 || !finalUpperBand[i - 1]) {
            finalUpperBand[i] = basicUpper;
            finalLowerBand[i] = basicLower;
            direction[i] = 1;
            supertrend[i] = finalLowerBand[i];
            continue;
        }

        // FINAL UPPER
        finalUpperBand[i] =
            (basicUpper < finalUpperBand[i - 1] || close(i - 1) > finalUpperBand[i - 1])
                ? basicUpper
                : finalUpperBand[i - 1];

        // FINAL LOWER
        finalLowerBand[i] =
            (basicLower > finalLowerBand[i - 1] || close(i - 1) < finalLowerBand[i - 1])
                ? basicLower
                : finalLowerBand[i - 1];

        // TREND SWITCH
        if (direction[i - 1] === -1) {
            if (close(i) > finalUpperBand[i]) {
                direction[i] = 1;
                supertrend[i] = finalLowerBand[i];
            } else {
                direction[i] = -1;
                supertrend[i] = finalUpperBand[i];
            }
        } else {
            if (close(i) < finalLowerBand[i]) {
                direction[i] = -1;
                supertrend[i] = finalUpperBand[i];
            } else {
                direction[i] = 1;
                supertrend[i] = finalLowerBand[i];
            }
        }

        // STORE TRENDS
        if (direction[i] === 1) {
            upTrend[i] = supertrend[i];
            downTrend[i] = null;
        } else {
            downTrend[i] = supertrend[i];
            upTrend[i] = null;
        }
    }

    if (!Array.isArray(candles)) return [];
    return candles.map((c, i) => ({
        time: c.time,
        bodyMiddle: bodyMiddleArr[i],
        supertrend: supertrend[i],
        trendDirection: direction[i],
        upTrend: upTrend[i],
        downTrend: downTrend[i]
    }));
}

module.exports = { calculateSupertrend };
