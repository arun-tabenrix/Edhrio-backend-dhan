// ------------------------- Standard Deviation --------------------------------------

async function calculateStdev(candles, options) {

    const length = options?.length || 20;
    const source = options?.source || "close";

    const n = candles?.length;

    // Source series — parseFloat ensures strings from DB don't cause NaN via concatenation
    const src = candles.map(c => {
        switch (source) {
            case "hl2":
                return (parseFloat(c.high) + parseFloat(c.low)) / 2;
            case "hlc3":
                return (parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 3;
            case "ohlc4":
                return (parseFloat(c.open) + parseFloat(c.high) + parseFloat(c.low) + parseFloat(c.close)) / 4;
            case "open":
                return parseFloat(c.open);
            case "high":
                return parseFloat(c.high);
            case "low":
                return parseFloat(c.low);
            case "close":
            default:
                return parseFloat(c.close);
        }
    });

    const result = [];

    for (let i = 0; i < n; i++) {

        let value = null;

        if (i >= length - 1) {

            const slice = src.slice(i - length + 1, i + 1);

            const mean =
                slice.reduce((acc, val) => acc + val, 0) / length;

            const variance =
                slice.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / length;

            value = Math.sqrt(variance);
        }

        result.push({
            time: candles[i].time,
            stddev: value,   // named 'stddev' so frontend can use it directly
            value: value     // also keep 'value' for compatibility
        });
    }

    return result;
}

module.exports = { calculateStdev };