async function calculateMomentum(candles, params) {
    const length = params?.length || 10;
    const sourceType = params?.source || "close";

    const result = [];

    // helper to get source value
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

        if (i < length) {
            result.push({ ...candles[i], mom: null });
            continue;
        }

        const current = getSourceValue(candles[i]);
        const past = getSourceValue(candles[i - length]);

        const mom = current - past;

        result.push({
            time: candles[i].time,
            mom: mom
        });

    }

    return result;
}

module.exports = { calculateMomentum };