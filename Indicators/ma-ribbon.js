function getSeries(candles, sourceName) {
    const sourceType = String(sourceName || "close").toLowerCase().trim();
    return candles.map(c => {
        const close = Number(c.close);
        const open = c.open !== undefined ? Number(c.open) : close;
        const high = c.high !== undefined ? Number(c.high) : close;
        const low = c.low !== undefined ? Number(c.low) : close;
        
        switch (sourceType) {
            case "open": return open;
            case "high": return high;
            case "low": return low;
            case "hl2": return (high + low) / 2;
            case "hlc3": return (high + low + close) / 3;
            case "ohlc4": return (open + high + low + close) / 4;
            case "volume": return Number(c.volume) || 0;
            default: return close;
        }
    });
}

function calculateSMA(src, len) {
    const result = new Array(src.length).fill(null);
    if (src.length < len || len <= 0) return result;
    
    let sum = 0;
    for (let i = 0; i < len; i++) {
        sum += src[i];
    }
    result[len - 1] = sum / len;
    
    for (let i = len; i < src.length; i++) {
        sum = sum - src[i - len] + src[i];
        result[i] = sum / len;
    }
    return result;
}

function calculateEMA(src, len) {
    const result = new Array(src.length).fill(null);
    if (src.length < len || len <= 0) return result;
    
    const k = 2 / (len + 1);
    let sum = 0;
    for (let i = 0; i < len; i++) {
        sum += src[i];
    }
    let prevEMA = sum / len;
    result[len - 1] = prevEMA;
    
    for (let i = len; i < src.length; i++) {
        prevEMA = (src[i] * k) + (prevEMA * (1 - k));
        result[i] = prevEMA;
    }
    return result;
}

function calculateRMA(src, len) {
    const result = new Array(src.length).fill(null);
    if (src.length < len || len <= 0) return result;
    
    let sum = 0;
    for (let i = 0; i < len; i++) {
        sum += src[i];
    }
    let prevRMA = sum / len;
    result[len - 1] = prevRMA;
    
    for (let i = len; i < src.length; i++) {
        prevRMA = (prevRMA * (len - 1) + src[i]) / len;
        result[i] = prevRMA;
    }
    return result;
}

function calculateWMA(src, len) {
    const result = new Array(src.length).fill(null);
    if (src.length < len || len <= 0) return result;
    
    const weightSum = (len * (len + 1)) / 2;
    for (let i = len - 1; i < src.length; i++) {
        let sum = 0;
        for (let j = 0; j < len; j++) {
            sum += src[i - j] * (len - j);
        }
        result[i] = sum / weightSum;
    }
    return result;
}

function calculateVWMA(src, volume, len) {
    const result = new Array(src.length).fill(null);
    if (src.length < len || len <= 0) return result;
    
    for (let i = len - 1; i < src.length; i++) {
        let sumPV = 0;
        let sumV = 0;
        for (let j = i - len + 1; j <= i; j++) {
            sumPV += src[j] * volume[j];
            sumV += volume[j];
        }
        result[i] = sumV > 0 ? (sumPV / sumV) : null;
    }
    return result;
}

function computeMA(src, volume, len, type) {
    const cleanType = String(type || "SMA").toUpperCase().trim();
    if (cleanType === "SMA") return calculateSMA(src, len);
    if (cleanType === "EMA") return calculateEMA(src, len);
    if (cleanType === "SMMA (RMA)" || cleanType === "RMA" || cleanType === "SMMA") return calculateRMA(src, len);
    if (cleanType === "WMA") return calculateWMA(src, len);
    if (cleanType === "VWMA") return calculateVWMA(src, volume, len);
    return new Array(src.length).fill(null);
}

async function calculateMARibbon(candles, config = {}) {
    if (!Array.isArray(candles) || candles.length === 0) return [];

    const getParam = (prefix, paramName, defaultValue) => {
        const flatUnderscore = config[`${prefix}_${paramName}`];
        if (flatUnderscore !== undefined) return flatUnderscore;

        const capitalizedParam = paramName.charAt(0).toUpperCase() + paramName.slice(1);
        const flatCamel = config[`${prefix}${capitalizedParam}`];
        if (flatCamel !== undefined) return flatCamel;

        if (config[prefix] && typeof config[prefix] === "object") {
            const nested = config[prefix][paramName];
            if (nested !== undefined) return nested;
        }

        return defaultValue;
    };

    // MA #1 parameters
    const show1 = getParam("ma1", "show", config.show_ma1 !== undefined ? config.show_ma1 : (config.showMa1 !== undefined ? config.showMa1 : true));
    const type1 = getParam("ma1", "type", "SMA");
    const source1 = getParam("ma1", "source", "close");
    const length1 = Number(getParam("ma1", "length", 20));

    // MA #2 parameters
    const show2 = getParam("ma2", "show", config.show_ma2 !== undefined ? config.show_ma2 : (config.showMa2 !== undefined ? config.showMa2 : true));
    const type2 = getParam("ma2", "type", "SMA");
    const source2 = getParam("ma2", "source", "close");
    const length2 = Number(getParam("ma2", "length", 50));

    // MA #3 parameters
    const show3 = getParam("ma3", "show", config.show_ma3 !== undefined ? config.show_ma3 : (config.showMa3 !== undefined ? config.showMa3 : true));
    const type3 = getParam("ma3", "type", "SMA");
    const source3 = getParam("ma3", "source", "close");
    const length3 = Number(getParam("ma3", "length", 100));

    // MA #4 parameters
    const show4 = getParam("ma4", "show", config.show_ma4 !== undefined ? config.show_ma4 : (config.showMa4 !== undefined ? config.showMa4 : true));
    const type4 = getParam("ma4", "type", "SMA");
    const source4 = getParam("ma4", "source", "close");
    const length4 = Number(getParam("ma4", "length", 200));

    const volume = candles.map(c => Number(c.volume) || 0);

    const ma1Values = show1 ? computeMA(getSeries(candles, source1), volume, length1, type1) : new Array(candles.length).fill(null);
    const ma2Values = show2 ? computeMA(getSeries(candles, source2), volume, length2, type2) : new Array(candles.length).fill(null);
    const ma3Values = show3 ? computeMA(getSeries(candles, source3), volume, length3, type3) : new Array(candles.length).fill(null);
    const ma4Values = show4 ? computeMA(getSeries(candles, source4), volume, length4, type4) : new Array(candles.length).fill(null);

    return candles.map((c, i) => ({
        time: c.timestamp || c.time,
        ma1: ma1Values[i],
        ma2: ma2Values[i],
        ma3: ma3Values[i],
        ma4: ma4Values[i]
    }));
}

module.exports = { calculateMARibbon };

