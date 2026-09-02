/**
 * 9:15 Body Box DNA Oscillator
 * JavaScript Version (Equivalent of Pine Script v6)
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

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

    const slashDateMatch = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:,\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
    if (slashDateMatch) {
        const [, first, second, yyyy, hh, min, ss = "0", meridiem] = slashDateMatch;
        const a = Number(first);
        const b = Number(second);
        const day = b > 12 && a <= 12 ? b : a;
        const month = b > 12 && a <= 12 ? a : b;
        let hour = Number(hh);

        if (meridiem) {
            const marker = meridiem.toUpperCase();
            if (marker === "PM" && hour < 12) hour += 12;
            if (marker === "AM" && hour === 12) hour = 0;
        }

        return new Date(Date.UTC(Number(yyyy), month - 1, day, hour, Number(min), Number(ss)) - IST_OFFSET_MS);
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
    return parseMarketDate(candle.datetime) ||
        parseMarketDate(candle.timestamp) ||
        parseMarketDate(candle.time) ||
        new Date();
}

function body915DNAOscillator(candles, options = {}) {
    const lookback915 = options.lookback915 || 60;
    const boxDivisor = options.boxDivisor || 10.0;
    const marketHour = options.marketHour !== undefined ? options.marketHour : 9;
    const marketMinute = options.marketMinute !== undefined ? options.marketMinute : 15;

    // PineScript syminfo.mintick equivalent
    const mintick = options.mintick || options.minTick || 0.05;

    let bodyArray = [];
    let results = [];

    for (let i = 0; i < candles.length; i++) {
        let c = candles[i];

        let date = getCandleDate(c);
        const istDate = new Date(date.getTime() + IST_OFFSET_MS);
        let h = istDate.getUTCHours();
        let m = istDate.getUTCMinutes();

        let is915 = h === marketHour && m === marketMinute;

        if (!is915) {
            results.push({
                time: c.time || c.timestamp || c.datetime,
                body915dna: null,
                is915: false,
                body915: null,
                directionalBodyBoxes: null,
                bodyBoxes: null,
                avgBoxes: null,
                maxBoxes: null,
                minBoxes: null,
                bodyPercentile: null,
                expansionScore: null,
                zScore: null,
                healthy915: null,
                bull915: null,
                bear915: null,
                monsterBody: null,
                strongBody: null,
                normalBody: null,
                smallBody: null,
                status: null
            });
            continue;
        }

        let body915 = Math.abs(c.close - c.open);
        let bull915 = c.close > c.open;
        let bear915 = c.close < c.open;

        let pastCount = bodyArray.length;

        let pastMinBody = null;
        let pastMaxBody = null;
        let pastAvgBody = null;

        if (pastCount > 0) {
            pastMinBody = Math.min(...bodyArray);
            pastMaxBody = Math.max(...bodyArray);

            let sum = bodyArray.reduce((acc, val) => acc + val, 0);
            pastAvgBody = sum / pastCount;
        } else {
            pastAvgBody = body915;
        }

        // PineScript same logic:
        // boxSize := pastAvgBody / boxDivisor
        // boxSize := boxSize <= 0 ? syminfo.mintick : boxSize
        let boxSize = pastAvgBody / boxDivisor;
        boxSize = boxSize <= 0 ? mintick : boxSize;

        let bodyBoxes = body915 / boxSize;
        let minBoxes = pastMinBody !== null ? pastMinBody / boxSize : null;
        let maxBoxes = pastMaxBody !== null ? pastMaxBody / boxSize : null;
        let avgBoxes = pastAvgBody !== null ? pastAvgBody / boxSize : null;

        let expansionScore = pastAvgBody > 0 ? (body915 / pastAvgBody) * 100 : null;

        let smallerCount = 0;
        let bodyPercentile = null;

        if (pastCount > 0) {
            for (let j = 0; j < pastCount; j++) {
                let oldBody = bodyArray[j];

                if (body915 >= oldBody) {
                    smallerCount++;
                }
            }

            bodyPercentile = (smallerCount / pastCount) * 100;
        }

        let sumDiff = 0.0;
        let zScore = null;

        if (pastCount > 1) {
            for (let j = 0; j < pastCount; j++) {
                let oldBody = bodyArray[j];
                sumDiff += Math.pow(oldBody - pastAvgBody, 2);
            }

            let stdevBody = Math.sqrt(sumDiff / pastCount);
            zScore = stdevBody > 0 ? (body915 - pastAvgBody) / stdevBody : 0;
        }

        bodyArray.push(body915);

        if (bodyArray.length > lookback915) {
            bodyArray.shift();
        }

        let directionalBodyBoxes = bull915 ? bodyBoxes : bear915 ? -bodyBoxes : 0;

        let smallBody = expansionScore !== null && expansionScore < 70;
        let normalBody = expansionScore !== null && expansionScore >= 70 && expansionScore < 130;
        let strongBody = expansionScore !== null && expansionScore >= 130 && expansionScore < 200;
        let monsterBody = expansionScore !== null && expansionScore >= 200;

        let healthy915 =
            expansionScore !== null &&
            bodyPercentile !== null &&
            expansionScore >= 100 &&
            bodyPercentile >= 60;

        let status = "SMALL BODY";

        if (monsterBody) {
            status = "MONSTER BODY";
        } else if (strongBody) {
            status = "STRONG BODY";
        } else if (normalBody) {
            status = "NORMAL BODY";
        }

        const result = {
            time: c.time || c.timestamp || c.datetime,
            body915dna: directionalBodyBoxes,
            is915: true,
            body915: body915,
            directionalBodyBoxes: directionalBodyBoxes,
            bodyBoxes: bodyBoxes,
            avgBoxes: avgBoxes,
            maxBoxes: maxBoxes,
            minBoxes: minBoxes,
            bodyPercentile: bodyPercentile,
            expansionScore: expansionScore,
            zScore: zScore,
            healthy915: healthy915,
            bull915: bull915,
            bear915: bear915,
            monsterBody: monsterBody,
            strongBody: strongBody,
            normalBody: normalBody,
            smallBody: smallBody,
            status: status
        };

        results.push(result);
    }

    return results;
}

module.exports = {
    body915DNAOscillator
};
