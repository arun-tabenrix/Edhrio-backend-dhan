// --------------------------- Calculate Chaikin Money Flow (CMF) ------------------------

async function calculateCMF(candles, options) {
//length = 20
    if (!candles || candles.length === 0) return [];

    const lengthConfig = typeof options?.length === "object" && options.length !== null ? options.length : {};
    const rawLength = typeof options === "number"
        ? options
        : (typeof options?.length === "number" ? options.length : (options?.period || lengthConfig.length || lengthConfig.period || 20));
    const length = Math.max(1, Number(rawLength) || 20);
    const n = candles.length;

    // Check if total volume exists
    const totalVol = candles.reduce((acc, c) => acc + (Number(c.volume) || 0), 0);
    if (totalVol === 0) {
        throw new Error("No volume is provided by the data vendor.");
    }

    const cmfArray = [];

    for (let i = 0; i < n; i++) {

        let sumAD = 0;
        let sumVol = 0;

        for (let j = Math.max(0, i - length + 1); j <= i; j++) {

            const high = Number(candles[j].high);
            const low = Number(candles[j].low);
            const close = Number(candles[j].close);
            const volume = Number(candles[j].volume) || 0;

            let ad = 0;

            if (
                Number.isFinite(high) &&
                Number.isFinite(low) &&
                Number.isFinite(close) &&
                !(close === high && close === low) &&
                !(high === low)
            ) {
                ad = ((2 * close - low - high) / (high - low)) * volume;
            }

            sumAD += ad;
            sumVol += volume;
        }

        const cmf = sumVol !== 0 ? sumAD / sumVol : 0;

        cmfArray.push(cmf);
    }

    // Return chart-friendly format
    return candles.map((c, i) => ({
        time: c.time || c.timestamp || c.datetime,
        value: cmfArray[i],  // chart friendly
        cmf: cmfArray[i]
    }));
}

module.exports = { calculateCMF };
