/**
 * 9:15 Volatility Momentum Angle Channel Pro
 * JavaScript Equivalent of Pine Script v6
 */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MAX_REASONABLE_VOLUME = 1e12;

function toFiniteNumber(value, fallback = null) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function toFiniteVolume(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > MAX_REASONABLE_VOLUME) {
        return 0;
    }
    return numeric;
}

function parseMarketDate(value) {
    if (!value) return null;

    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? value : null;
    }

    if (typeof value === "number" && Number.isFinite(value)) {
        let ms = value;
        if (Math.abs(ms) < 1e12) ms *= 1000;
        while (Math.abs(ms) > 9999999999999) ms /= 1000;
        return new Date(ms);
    }

    const text = String(value).trim();
    if (!text) return null;

    if (/^\d+$/.test(text)) {
        return parseMarketDate(Number(text));
    }

    const dmyMatch = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:,\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (dmyMatch) {
        const [, dd, mm, yyyy, hh, min, ss = "0"] = dmyMatch;
        return new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(min), Number(ss)) - IST_OFFSET_MS);
    }

    const ymdIstMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (ymdIstMatch) {
        const [, yyyy, mm, dd, hh = "0", min = "0", ss = "0"] = ymdIstMatch;
        return new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(min), Number(ss)) - IST_OFFSET_MS);
    }

    const parsed = new Date(text);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed : null;
}

function getCandleDate(candle) {
    return parseMarketDate(candle.timestamp) ||
        parseMarketDate(candle.time) ||
        parseMarketDate(candle.datetime) ||
        null;
}

function getIstParts(date) {
    const istDate = new Date(date.getTime() + IST_OFFSET_MS);
    const yyyy = istDate.getUTCFullYear();
    const mm = String(istDate.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(istDate.getUTCDate()).padStart(2, "0");

    return {
        hour: istDate.getUTCHours(),
        minute: istDate.getUTCMinutes(),
        dateKey: `${yyyy}-${mm}-${dd}`
    };
}

function volatilityMomentumAngleChannelPro(candles, options = {}) {
    const sessionStartHour = options.sessionStartHour !== undefined ? options.sessionStartHour : 9;
    const sessionStartMin = options.sessionStartMin !== undefined ? options.sessionStartMin : 15;
    const atrLen = options.atrLen || 14;
    const volLen = options.volLen || 20;
    const angleLen = options.angleLen || 5;
    const orBars = options.orBars || 3;
    const channelMult = options.channelMult || 1.5;
    const sharpAngle = options.sharpAngle || 65;
    const extremeAngle = options.extremeAngle || 80;

    let results = [];
    
    // Arrays for simple calculations
    let trArray = [];
    let atrArray = [];
    let volArray = [];
    let volAvgArray = [];
    
    let orHigh = null;
    let orLow = null;
    let barCounter = 0;
    let lastDate = null;

    for (let i = 0; i < candles.length; i++) {
        let c = candles[i];
        let open = toFiniteNumber(c.open, 0);
        let high = toFiniteNumber(c.high, open);
        let low = toFiniteNumber(c.low, open);
        let close = toFiniteNumber(c.close, open);
        let volume = toFiniteVolume(c.volume);

        if (high < low) {
            const temp = high;
            high = low;
            low = temp;
        }
        high = Math.max(high, open, close);
        low = Math.min(low, open, close);
        
        const date = getCandleDate(c);
        const istParts = date ? getIstParts(date) : { hour: null, minute: null, dateKey: null };
        let h = istParts.hour;
        let m = istParts.minute;
        let dateKey = istParts.dateKey;
        
        // New Day Check
        let newDay = dateKey !== null && lastDate !== dateKey;
        if (newDay) {
            orHigh = null;
            orLow = null;
            barCounter = 0;
            lastDate = dateKey;
        }

        // Opening Range logic
        const isOpeningRangeBar =
            h === sessionStartHour &&
            m >= sessionStartMin &&
            barCounter < orBars;

        if (isOpeningRangeBar) {
            orHigh = orHigh === null ? high : Math.max(orHigh, high);
            orLow = orLow === null ? low : Math.min(orLow, low);
            barCounter += 1;
        }
        
        let is915 = (h === sessionStartHour && m === sessionStartMin);

        // TR & ATR (RMA based usually in PineScript, but let's use RMA like PineScript's `ta.atr`)
        let prevClose = i > 0 ? candles[i - 1].close : close;
        let tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
        trArray.push(tr);
        
        let atr = null;
        if (i === atrLen - 1) {
            let sum = 0;
            for(let j = 0; j <= i; j++) sum += trArray[j];
            atr = sum / atrLen;
        } else if (i >= atrLen) {
            atr = (atrArray[i - 1] * (atrLen - 1) + tr) / atrLen;
        }
        atrArray.push(atr);

        // Vol Average (SMA)
        volArray.push(volume);
        let volAvg = null;
        if (i >= volLen - 1) {
            let sum = 0;
            for(let j = i - volLen + 1; j <= i; j++) sum += volArray[j];
            volAvg = sum / volLen;
        }
        volAvgArray.push(volAvg);

        // Core data
        let body = Math.abs(close - open);
        let rangeCandle = high - low;
        
        let bodyPower = rangeCandle > 0 ? body / rangeCandle : 0;
        let atrPower = (atr && atr > 0) ? rangeCandle / atr : 0;
        let volPower = (volAvg && volAvg > 0) ? volume / volAvg : 0;

        // Angle Calculation
        let priceChange = 0;
        if (i >= angleLen) {
            priceChange = close - candles[i - angleLen].close;
        }
        let normalizedSlope = (atr && atr > 0) ? priceChange / atr : 0;
        let angle = Math.atan(normalizedSlope) * 180 / Math.PI;
        let absAngle = Math.abs(angle);

        // Volatility Momentum Score
        let angleScore = Math.min(absAngle / 90 * 40, 40);
        let atrScore = Math.min(atrPower * 20, 25);
        let volScore = Math.min(volPower * 10, 25);
        let bodyScore = Math.min(bodyPower * 10, 10);
        let volMomentumScore = angleScore + atrScore + volScore + bodyScore;

        // Signal Conditions
        let sharpUp = angle >= sharpAngle && atrPower > 1.2 && volPower > 1.5 && bodyPower > 0.55;
        let sharpDown = angle <= -sharpAngle && atrPower > 1.2 && volPower > 1.5 && bodyPower > 0.55;
        let extremeUp = angle >= extremeAngle && atrPower > 1.5 && volPower > 2.0;
        let extremeDown = angle <= -extremeAngle && atrPower > 1.5 && volPower > 2.0;
        let highMoveProbability = volMomentumScore >= 70;

        // Channel Zone
        let upperChannel = atr !== null ? close + atr * channelMult : null;
        let lowerChannel = atr !== null ? close - atr * channelMult : null;

        results.push({
            time: c.time || c.timestamp || c.datetime,
            atr: atr,
            volAvg: volAvg,
            orHigh: orHigh,
            orLow: orLow,
            angle: angle,
            volMomentumScore: volMomentumScore,
            volatility_momentum_pro: volMomentumScore,
            sharpUp: sharpUp,
            sharpDown: sharpDown,
            extremeUp: extremeUp,
            extremeDown: extremeDown,
            highMoveProbability: highMoveProbability,
            upperChannel: upperChannel,
            lowerChannel: lowerChannel,
            is915: is915,
            atrPower: atrPower,
            volPower: volPower,
            openingRangeHigh: orHigh,
            openingRangeLow: orLow
        });
    }

    return results;
}

module.exports = {
    volatilityMomentumAngleChannelPro
};
