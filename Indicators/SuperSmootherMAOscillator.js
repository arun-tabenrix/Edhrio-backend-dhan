function superSmootherMAOscillator(candles, options = {}) {
    const lengthOptions = typeof options.length === "object" && options.length !== null
        ? options.length
        : {};
    const numericLength = typeof options.length !== "object" ? options.length : undefined;
    const firstPositiveNumber = (values, fallback) => {
        for (const value of values) {
            const numeric = Number(value);
            if (Number.isFinite(numeric) && numeric > 0) return numeric;
        }
        return fallback;
    };
    const firstDefined = (values, fallback) => {
        for (const value of values) {
            if (value !== undefined && value !== null && value !== "") return value;
        }
        return fallback;
    };

    const smoothingLength = firstPositiveNumber([
        options.smoothingLength,
        options.smoothing_length,
        options.smoothLength,
        options.smooth_length,
        lengthOptions.smoothingLength,
        lengthOptions.smoothing_length,
        lengthOptions.smoothLength,
        lengthOptions.smooth_length,
        numericLength
    ], 5);
    const fastLength = firstPositiveNumber([
        options.fastLength,
        options.fast_length,
        options.fast,
        lengthOptions.fastLength,
        lengthOptions.fast_length,
        lengthOptions.fast
    ], 20);
    const slowLength = firstPositiveNumber([
        options.slowLength,
        options.slow_length,
        options.slow,
        lengthOptions.slowLength,
        lengthOptions.slow_length,
        lengthOptions.slow
    ], 50);
    const atrLength = firstPositiveNumber([
        options.atrLength,
        options.atr_length,
        lengthOptions.atrLength,
        lengthOptions.atr_length
    ], 20);
    const atrMultiplier = firstPositiveNumber([
        options.atrMultiplier,
        options.atr_multiplier,
        lengthOptions.atrMultiplier,
        lengthOptions.atr_multiplier
    ], 1.2); // Pine input, retained for response compatibility
    const signalSensitivity = firstPositiveNumber([
        options.signalSensitivity,
        options.signal_sensitivity,
        lengthOptions.signalSensitivity,
        lengthOptions.signal_sensitivity
    ], 0.03);
    const enableCandleColor = options.enableCandleColor ?? true;
    const enhancedColors = options.enhancedColors ?? true;
    const sourceData = String(firstDefined([
        options.sourceData,
        options.source_data,
        options.source,
        lengthOptions.sourceData,
        lengthOptions.source_data,
        lengthOptions.source
    ], "close")).toLowerCase().replace(/\s+/g, "");

    const nz = (v, replacement = 0) =>
        Number.isFinite(v) ? v : replacement;
    const finiteOrNull = (v) =>
        Number.isFinite(Number(v)) ? Number(v) : null;

    const getSource = (c) => {
        const o = Number(c.open);
        const h = Number(c.high);
        const l = Number(c.low);
        const cl = Number(c.close);

        switch (sourceData) {
            case "open": return o;
            case "high": return h;
            case "low": return l;
            case "hl2": return (h + l) / 2;
            case "hlc3": return (h + l + cl) / 3;
            case "ohlc4": return (o + h + l + cl) / 4;
            case "close":
            default: return cl;
        }
    };

    const emaArray = (data, length) => {
        const alpha = 2 / (length + 1);
        const out = new Array(data.length).fill(NaN);

        for (let i = 0; i < data.length; i++) {
            const v = data[i];

            if (!Number.isFinite(v)) {
                out[i] = i > 0 ? out[i - 1] : NaN;
            } else if (i === 0 || !Number.isFinite(out[i - 1])) {
                out[i] = v;
            } else {
                out[i] = alpha * v + (1 - alpha) * out[i - 1];
            }
        }

        return out;
    };

    // TradingView ta.atr() = RMA(True Range, length)
    const atrArray = (data, length) => {
        const tr = new Array(data.length).fill(NaN);
        const atr = new Array(data.length).fill(NaN);

        for (let i = 0; i < data.length; i++) {
            const h = Number(data[i].high);
            const l = Number(data[i].low);
            const cPrev = i > 0 ? Number(data[i - 1].close) : NaN;

            tr[i] = i === 0 || !Number.isFinite(cPrev)
                ? h - l
                : Math.max(
                    h - l,
                    Math.abs(h - cPrev),
                    Math.abs(l - cPrev)
                );
        }

        let sum = 0;

        for (let i = 0; i < tr.length; i++) {
            if (i < length) {
                sum += tr[i];

                if (i === length - 1) {
                    atr[i] = sum / length;
                }
            } else {
                atr[i] = ((atr[i - 1] * (length - 1)) + tr[i]) / length;
            }
        }

        return atr;
    };

    const crossover = (prevA, currA, prevB, currB) =>
        Number.isFinite(prevA) &&
        Number.isFinite(currA) &&
        Number.isFinite(prevB) &&
        Number.isFinite(currB) &&
        prevA <= prevB &&
        currA > currB;

    const crossunder = (prevA, currA, prevB, currB) =>
        Number.isFinite(prevA) &&
        Number.isFinite(currA) &&
        Number.isFinite(prevB) &&
        Number.isFinite(currB) &&
        prevA >= prevB &&
        currA < currB;

    const tanh = (x) => {
        const ex = Math.exp(2 * x);
        return (ex - 1) / (ex + 1);
    };

    const hsvToRgb = (h, s, v) => {
        const c = v * s;
        const x = c * (1 - Math.abs((h / 60) % 2 - 1));
        const m = v - c;

        let r = 0, g = 0, b = 0;

        if (h < 60) {
            r = c; g = x; b = 0;
        } else if (h < 120) {
            r = x; g = c; b = 0;
        } else if (h < 180) {
            r = 0; g = c; b = x;
        } else if (h < 240) {
            r = 0; g = x; b = c;
        } else if (h < 300) {
            r = x; g = 0; b = c;
        } else {
            r = c; g = 0; b = x;
        }

        return {
            r: Math.trunc((r + m) * 255),
            g: Math.trunc((g + m) * 255),
            b: Math.trunc((b + m) * 255)
        };
    };

    const rgbToHex = ({ r, g, b }) =>
        "#" + ((1 << 24) | (r << 16) | (g << 8) | b)
            .toString(16)
            .slice(1)
            .toUpperCase();

    // SuperSmoother
    const src = candles.map(getSource);

    const a1 = Math.exp(-1.414 * 3.14159 / smoothingLength);
    const b1 = 2.0 * a1 * Math.cos(1.414 * 3.14159 / smoothingLength);
    const c2 = b1;
    const c3 = -a1 * a1;
    const c1 = 1 - c2 - c3;

    const smoothedPrice = new Array(candles.length).fill(NaN);

    for (let i = 0; i < candles.length; i++) {
        smoothedPrice[i] =
            c1 * (src[i] + nz(src[i - 1])) / 2 +
            c2 * nz(smoothedPrice[i - 1]) +
            c3 * nz(smoothedPrice[i - 2]);
    }

    const fastMA = emaArray(smoothedPrice, fastLength);
    const slowMA = emaArray(smoothedPrice, slowLength);

    const oscillator = candles.map((_, i) => fastMA[i] - slowMA[i]);

    const atr20 = atrArray(candles, 20);
    const oscillatorNormalized = oscillator.map((v, i) =>
        Number.isFinite(atr20[i]) && atr20[i] !== 0
            ? (v / atr20[i]) * 100
            : NaN
    );

    const accelRaw = oscillator.map((v, i) => v - oscillator[i - 1]);
    const accelSmooth = emaArray(accelRaw, 3);

    const hueRaw = candles.map((_, i) => {
        const denom = atr20[i] * 0.01;

        if (!Number.isFinite(accelSmooth[i]) || !Number.isFinite(denom) || denom === 0) {
            return NaN;
        }

        const accelNorm = tanh(accelSmooth[i] / denom);
        return 60 + accelNorm * 60;
    });

    const hue = hueRaw.map((v, i) =>
        Number.isFinite(hueRaw[i - 1])
            ? (v + hueRaw[i - 1]) / 2
            : v
    );

    const signalLine = emaArray(oscillator, 25);
    const atrSignal = atrArray(candles, atrLength);

    return candles.map((c, i) => {
        const prevOsc = oscillator[i - 1];
        const currOsc = oscillator[i];
        const prevSig = signalLine[i - 1];
        const currSig = signalLine[i];

        const minSignalThreshold = atrSignal[i] * signalSensitivity;

        const isCrossover = crossover(prevOsc, currOsc, prevSig, currSig);
        const isCrossunder = crossunder(prevOsc, currOsc, prevSig, currSig);

        const bullishSignal =
            isCrossover &&
            Math.abs(currOsc - currSig) > minSignalThreshold;

        const bearishSignal =
            isCrossunder &&
            Math.abs(currOsc - currSig) > minSignalThreshold;

        const oscillatorMomentum = currOsc - prevOsc;
        const signalMomentum = currSig - prevSig;

        const strongBullishSignal =
            bullishSignal && oscillatorMomentum > 0;

        const strongBearishSignal =
            bearishSignal && oscillatorMomentum < 0;

        const oscillatorColor = enhancedColors && Number.isFinite(hue[i])
            ? rgbToHex(hsvToRgb(hue[i], 1.0, 1.0))
            : "#FFFF00";

        const histogramColor =
            currOsc > currSig
                ? enhancedColors ? "#00FF7F" : "#008000"
                : enhancedColors ? "#FF1493" : "#FF0000";

        const signalColor = enhancedColors ? "#FF6B35" : "#FFA500";

        let candleColor = null;

        if (enableCandleColor) {
            if (currOsc > currSig) candleColor = "green";
            else if (currOsc < currSig) candleColor = "red";
            else candleColor = "gray";
        }

        return {
            time: c.time || c.timestamp || c.datetime,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume,

            supersmoother: finiteOrNull(currOsc),
            smoothedPrice: smoothedPrice[i],
            fastMA: fastMA[i],
            slowMA: slowMA[i],
            oscillator: currOsc,
            superSmootherOscillator: currOsc,
            oscillatorNormalized: oscillatorNormalized[i],
            signalLine: currSig,
            histogram: currOsc - currSig,
            atr: atrSignal[i],

            minSignalThreshold,

            bullishSignal,
            bearishSignal,
            strongBullishSignal,
            strongBearishSignal,

            oscillatorMomentum,
            signalMomentum,

            oscillatorColor,
            histogramColor,
            signalColor,
            candleColor
        };
    });
}
module.exports = { superSmootherMAOscillator };
