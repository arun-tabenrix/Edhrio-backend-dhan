async function calculateOBV(candles, params = {}) {
    if (!candles || candles.length === 0) return [];

    const pickFirst = (...values) => values.find((value) => value !== undefined && value !== null && value !== "");
    const toPositiveNumber = (value, fallback) => {
        const numeric = Number(value);
        return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
    };
    const toFiniteNumber = (value, fallback) => {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : fallback;
    };

    const normalizeMaType = (value) => {
        const raw = String(value || "None").trim();
        const compact = raw.toLowerCase().replace(/\s+/g, "");

        if (!compact || compact === "none") return "None";
        if (
            compact === "sma+bollingerbands" ||
            compact === "sma+bollingerband" ||
            compact === "sma+bollinger" ||
            compact === "sma+bb" ||
            compact === "smabb"
        ) return "SMA + Bollinger Bands";
        if (compact === "sma") return "SMA";
        if (compact === "ema") return "EMA";
        if (compact === "smma" || compact === "rma" || compact === "smma(rma)") return "SMMA (RMA)";
        if (compact === "wma") return "WMA";
        if (compact === "vwma") return "VWMA";

        return raw;
    };

    const sma = (values, length) => {
        const output = new Array(values.length).fill(null);
        for (let i = length - 1; i < values.length; i++) {
            let sum = 0;
            let valid = true;
            for (let j = i - length + 1; j <= i; j++) {
                const numeric = Number(values[j]);
                if (!Number.isFinite(numeric)) {
                    valid = false;
                    break;
                }
                sum += numeric;
            }
            if (valid) output[i] = sum / length;
        }
        return output;
    };

    const ema = (values, length) => {
        const output = new Array(values.length).fill(null);
        const k = 2 / (length + 1);
        let previous = null;
        for (let i = 0; i < values.length; i++) {
            const numeric = Number(values[i]);
            if (!Number.isFinite(numeric)) continue;
            previous = previous === null ? numeric : numeric * k + previous * (1 - k);
            output[i] = previous;
        }
        return output;
    };

    const rma = (values, length) => {
        const output = new Array(values.length).fill(null);
        let previous = null;
        for (let i = length - 1; i < values.length; i++) {
            const numeric = Number(values[i]);
            if (!Number.isFinite(numeric)) continue;

            if (previous === null) {
                let sum = 0;
                let valid = true;
                for (let j = i - length + 1; j <= i; j++) {
                    const windowValue = Number(values[j]);
                    if (!Number.isFinite(windowValue)) {
                        valid = false;
                        break;
                    }
                    sum += windowValue;
                }
                if (!valid) continue;
                previous = sum / length;
            } else {
                previous = (previous * (length - 1) + numeric) / length;
            }

            output[i] = previous;
        }
        return output;
    };

    const wma = (values, length) => {
        const output = new Array(values.length).fill(null);
        const denominator = (length * (length + 1)) / 2;
        for (let i = length - 1; i < values.length; i++) {
            let weightedSum = 0;
            let valid = true;
            for (let j = 0; j < length; j++) {
                const numeric = Number(values[i - length + 1 + j]);
                if (!Number.isFinite(numeric)) {
                    valid = false;
                    break;
                }
                weightedSum += numeric * (j + 1);
            }
            if (valid) output[i] = weightedSum / denominator;
        }
        return output;
    };

    const vwma = (values, volumes, length) => {
        const output = new Array(values.length).fill(null);
        for (let i = length - 1; i < values.length; i++) {
            let sumPV = 0;
            let sumV = 0;
            let valid = true;
            for (let j = i - length + 1; j <= i; j++) {
                const value = Number(values[j]);
                const volume = Number(volumes[j]);
                if (!Number.isFinite(value) || !Number.isFinite(volume)) {
                    valid = false;
                    break;
                }
                sumPV += value * volume;
                sumV += volume;
            }
            if (valid && sumV !== 0) output[i] = sumPV / sumV;
        }
        return output;
    };

    // 1. Core OBV Calculation
    const obv = new Array(candles.length).fill(0);
    for (let i = 1; i < candles.length; i++) {
        const change = parseFloat(candles[i].close) - parseFloat(candles[i - 1].close);
        const sign = change > 0 ? 1 : change < 0 ? -1 : 0;
        obv[i] = obv[i - 1] + (sign * (parseFloat(candles[i].volume) || 0));
    }

    const lengthConfig = typeof params?.length === "object" && params.length !== null ? params.length : {};
    const maType = normalizeMaType(pickFirst(params?.maType, params?.ma_type, lengthConfig.maType, lengthConfig.ma_type));
    const hasMA = maType && maType !== "None" && maType !== "";
    const hasExplicitBBLength = pickFirst(params?.bbLength, params?.bb_length, lengthConfig.bbLength, lengthConfig.bb_length) !== undefined;
    const hasBB = maType === "SMA + Bollinger Bands" || hasExplicitBBLength;
    const maLength = toPositiveNumber(
        pickFirst(
            params?.maLength,
            params?.ma_length,
            lengthConfig.maLength,
            lengthConfig.ma_length,
            typeof params?.length === "number" ? params.length : undefined
        ),
        14
    );

    // 2. Optional Smoothing MA
    let smoothingMA = null;
    if (hasMA) {
        const volumes = candles.map(c => parseFloat(c.volume) || 0);

        switch (maType) {
            case "SMA":
            case "SMA + Bollinger Bands":
                smoothingMA = sma(obv, maLength);
                break;
            case "EMA":
                smoothingMA = ema(obv, maLength);
                break;
            case "SMMA (RMA)":
                smoothingMA = rma(obv, maLength);
                break;
            case "WMA":
                smoothingMA = wma(obv, maLength);
                break;
            case "VWMA":
                smoothingMA = vwma(obv, volumes, maLength);
                break;
            default:
                smoothingMA = sma(obv, maLength);
                break;
        }
    }

    // 3. Optional Bollinger Bands
    let bb = null;
    if (hasBB) {
        const bbLength = toPositiveNumber(
            pickFirst(
                params?.bbLength,
                params?.bb_length,
                lengthConfig.bbLength,
                lengthConfig.bb_length,
                params?.maLength,
                params?.ma_length,
                lengthConfig.maLength,
                lengthConfig.ma_length
            ),
            maLength || 20
        );
        const bbMult = toFiniteNumber(
            pickFirst(
                params?.bbMult,
                params?.bbStdDev,
                params?.bbstdDev,
                params?.stdDev,
                params?.bb_mult,
                params?.bb_std_dev,
                params?.std_dev,
                lengthConfig.bbMult,
                lengthConfig.bbStdDev,
                lengthConfig.bbstdDev,
                lengthConfig.stdDev,
                lengthConfig.bb_mult,
                lengthConfig.bb_std_dev,
                lengthConfig.std_dev
            ),
            2
        );
        const source = smoothingMA || obv; // BB usually applies to the smoothed line if exists

        bb = {
            middle: new Array(candles.length).fill(null),
            upper: new Array(candles.length).fill(null),
            lower: new Array(candles.length).fill(null)
        };

        for (let i = 0; i < candles.length; i++) {
            if (i >= bbLength - 1) {
                const window = source.slice(i - bbLength + 1, i + 1);
                if (window.some(v => !Number.isFinite(Number(v)))) {
                    continue;
                }

                let sum = 0;
                for (let j = 0; j < window.length; j++) sum += Number(window[j]);
                const mean = sum / bbLength;

                let variance = 0;
                for (let j = 0; j < window.length; j++) variance += Math.pow(Number(window[j]) - mean, 2);
                const stdDev = Math.sqrt(variance / bbLength);

                bb.middle[i] = mean;
                bb.upper[i] = mean + bbMult * stdDev;
                bb.lower[i] = mean - bbMult * stdDev;
            }
        }
    }

    // 4. Clean Output (Only return what was calculated)
    return candles.map((c, i) => {
        const result = {
            time: c.time || c.timestamp || c.datetime,
            obv: obv[i],
            value: obv[i] // default value for scanner
        };

        if (hasMA) result.smoothingMA = smoothingMA[i];
        if (hasBB) {
            result.bbMiddle = bb.middle[i];
            result.bbUpper = bb.upper[i];
            result.bbLower = bb.lower[i];
        }

        return result;
    });
}

module.exports = { calculateOBV };
