async function calculateUltimateOscillator(candles, params = {}) {
    const lengthConfig = typeof params?.length === "object" && params.length !== null ? params.length : {};
    const length1 = Number(params?.length1 ?? params?.shortLength ?? lengthConfig.length1 ?? lengthConfig.shortLength ?? 7) || 7;
    const length2 = Number(params?.length2 ?? params?.middleLength ?? lengthConfig.length2 ?? lengthConfig.middleLength ?? 14) || 14;
    const length3 = Number(params?.length3 ?? params?.longLength ?? lengthConfig.length3 ?? lengthConfig.longLength ?? 28) || 28;

    const bpArr = [];   // Buying Pressure
    const trArr = [];   // True Range
    const result = [];
    const series = [];

    for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        const prevClose = i > 0 ? parseFloat(candles[i - 1].close) : parseFloat(c.close);

        const high_ = Math.max(parseFloat(c.high), prevClose);
        const low_ = Math.min(parseFloat(c.low), prevClose);

        const bp = parseFloat(c.close) - low_;
        const tr = high_ - low_;

        bpArr.push(bp);
        trArr.push(tr);

        function average(bpArr, trArr, length) {
            if (i < length - 1) return null;
            const bpSlice = bpArr.slice(i - length + 1, i + 1);
            const trSlice = trArr.slice(i - length + 1, i + 1);
            const sumBP = bpSlice.reduce((a, b) => a + b, 0);
            const sumTR = trSlice.reduce((a, b) => a + b, 0);
            return sumTR === 0 ? 0 : sumBP / sumTR;
        }

        const avg7 = average(bpArr, trArr, length1);
        const avg14 = average(bpArr, trArr, length2);
        const avg28 = average(bpArr, trArr, length3);

        const uo = (avg7 === null || avg14 === null || avg28 === null) 
            ? null 
            : 100 * (4 * avg7 + 2 * avg14 + avg28) / 7;

        series.push({ time: c.time, uo: uo, ultimate: uo });
    }

    return series;
}

module.exports = { calculateUltimateOscillator };
