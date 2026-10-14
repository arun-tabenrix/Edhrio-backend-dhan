async function calculateWilliamsR(candles, params) {

    const length = params?.length || 14;
    const sourceType = params?.source || "close";

    const result = [];

    // helper function to get source value
    const getSourceValue = (candle) => {

        switch (sourceType) {

            case "open":
                return parseFloat(candle.open);

            case "high":
                return parseFloat(candle.high);

            case "low":
                return parseFloat(candle.low);

            case "hl2":
                return (parseFloat(candle.high) + parseFloat(candle.low)) / 2;

            case "hlc3":
                return (parseFloat(candle.high) + parseFloat(candle.low) + parseFloat(candle.close)) / 3;

            case "ohlc4":
                return (parseFloat(candle.open) + parseFloat(candle.high) + parseFloat(candle.low) + parseFloat(candle.close)) / 4;

            default:
                return parseFloat(candle.close);
        }
    };

    for (let i = 0; i < candles.length; i++) {

        if (i < length - 1) {
            result.push({
                time: candles[i].time,
                value: null,
                williamsr: null,
                williamPercentR: null
            });
            continue;
        }

        const slice = candles.slice(i - length + 1, i + 1);

        const highs = slice.map(c => parseFloat(c.high));
        const lows = slice.map(c => parseFloat(c.low));

        const highestHigh = Math.max(...highs);
        const lowestLow = Math.min(...lows);

        const src = getSourceValue(candles[i]);

        const percentR = highestHigh === lowestLow
            ? 0
            : 100 * (src - highestHigh) / (highestHigh - lowestLow);

        result.push({
            time: candles[i].time,
            value: percentR,
            williamsr: percentR,
            williamPercentR: percentR
        });
    }

    return result;
}

module.exports = { calculateWilliamsR };