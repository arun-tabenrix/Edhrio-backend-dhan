require('dotenv').config({ override: true });
const axios = require('axios');
const store = require('./marketStore');

let client_id = process.env.DHAN_CLIENT_ID || "YOUR_DHAN_CLIENT_ID";
let access_token = process.env.DHAN_ACCESS_TOKEN || "YOUR_DHAN_ACCESS_TOKEN";
const base_url = process.env.DHAN_API_BASE_URL || "https://api.dhan.co/v2";

function getExchangeSegment(exchange, symbol) {
    const ex = String(exchange || "NSE").toUpperCase();
    const sym = String(symbol || "").toUpperCase();
    
    if (ex === "NSE") {
        const indices = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"];
        if (indices.some(idx => sym.startsWith(idx))) {
            return "IDX_I";
        }
        return "NSE_EQ";
    }
    if (ex === "NFO" || ex === "NSE_FNO") {
        return "NSE_FNO";
    }
    if (ex === "BSE") {
        return "BSE_EQ";
    }
    if (ex === "BFO" || ex === "BSE_FNO") {
        return "BSE_FNO";
    }
    if (ex === "MCX" || ex === "MCX_COMM") {
        return "MCX_COMM";
    }
    return "NSE_EQ";
}

function getInstrumentType(exchange, symbol) {
    const ex = String(exchange || "NSE").toUpperCase();
    const sym = String(symbol || "").toUpperCase();

    if (ex === "NSE" || ex === "BSE") {
        const indices = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"];
        if (indices.some(idx => sym.startsWith(idx))) {
            return "INDEX";
        }
        return "EQUITY";
    }
    
    if (ex === "NFO" || ex === "BFO" || ex === "NSE_FNO" || ex === "BSE_FNO") {
        const isOption = sym.endsWith("CE") || sym.endsWith("PE") || /\d{5}[CP]E$/.test(sym);
        const isIndex = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"].some(idx => sym.startsWith(idx));
        
        if (isOption) {
            return isIndex ? "OPTIDX" : "OPTSTK";
        } else {
            return isIndex ? "FUTIDX" : "FUTSTK";
        }
    }
    
    if (ex === "MCX" || ex === "MCX_COMM") {
        return "FUTCOM";
    }
    
    return "EQUITY";
}

async function getCandleData({ exchange, symboltoken, interval, fromdate, todate, symbol }) {
    const finalIntervalMap = {
        "ONE_MINUTE": "1", "1": "1", "1m": "1",
        "THREE_MINUTE": "1", "3": "1", "3m": "1",
        "FIVE_MINUTE": "5", "5": "5", "5m": "5",
        "TEN_MINUTE": "5", "10": "5", "10m": "5",
        "FIFTEEN_MINUTE": "15", "15": "15", "15m": "15",
        "THIRTY_MINUTE": "30", "30": "30", "30m": "30",
        "ONE_HOUR": "60", "60": "60", "1h": "60",
        "ONE_DAY": "day", "day": "day", "1d": "day", "d": "day"
    };

    const apiInterval = finalIntervalMap[interval] || "1";
    const targetSymbol = symbol || store.tokenToName[symboltoken] || "";
    const segment = getExchangeSegment(exchange, targetSymbol);
    const instrument = getInstrumentType(exchange, targetSymbol);
    
    const formatDate = (dateStr) => {
        if (!dateStr) return "";
        const parts = dateStr.split(" ");
        return parts[0];
    };

    const fromDateVal = formatDate(fromdate);
    const toDateVal = formatDate(todate);

    const isDaily = apiInterval === "day";
    const endpoint = isDaily ? `${base_url}/charts/historical` : `${base_url}/charts/intraday`;

    const payload = {
        securityId: String(symboltoken),
        exchangeSegment: segment,
        instrument: instrument,
        fromDate: fromDateVal,
        toDate: toDateVal
    };

    if (!isDaily) {
        payload.interval = apiInterval;
    }

    try {
        const response = await axios.post(endpoint, payload, {
            headers: {
                "access-token": access_token,
                "client-id": client_id,
                "Content-Type": "application/json"
            },
            timeout: 30000
        });

        if (response.data && Array.isArray(response.data.open)) {
            const dataLength = response.data.open.length;
            const dataList = [];
            for (let i = 0; i < dataLength; i++) {
                const ts = response.data.timestamp[i];
                const tsMs = ts > 9999999999 ? ts : ts * 1000;
                dataList.push([
                    new Date(tsMs).toISOString(),
                    response.data.open[i],
                    response.data.high[i],
                    response.data.low[i],
                    response.data.close[i],
                    response.data.volume[i]
                ]);
            }
            return { status: true, message: "SUCCESS", data: dataList };
        }

        return { status: false, message: "No data from Dhan", data: [] };
    } catch (error) {
        if (error.response && error.response.status === 429) {
            const backoffs = [1000, 2000, 3000];
            for (let attempt = 0; attempt < backoffs.length; attempt++) {
                await new Promise(resolve => setTimeout(resolve, backoffs[attempt]));
                try {
                    const retryRes = await axios.post(endpoint, payload, {
                        headers: {
                            "access-token": access_token,
                            "client-id": client_id,
                            "Content-Type": "application/json"
                        },
                        timeout: 25000
                    });
                    if (retryRes.data && (Array.isArray(retryRes.data) || retryRes.data.start_Time)) {
                        if (Array.isArray(retryRes.data)) {
                            return { status: true, message: "SUCCESS", data: retryRes.data };
                        }
                        const dataList = [];
                        const len = retryRes.data.start_Time ? retryRes.data.start_Time.length : 0;
                        for (let i = 0; i < len; i++) {
                            dataList.push([
                                retryRes.data.start_Time[i],
                                retryRes.data.open[i],
                                retryRes.data.high[i],
                                retryRes.data.low[i],
                                retryRes.data.close[i],
                                retryRes.data.volume[i]
                            ]);
                        }
                        return { status: true, message: "SUCCESS", data: dataList };
                    }
                } catch (retryErr) {
                    if (attempt === backoffs.length - 1) {
                        return { status: false, message: "Rate limit backoff exhausted", data: null };
                    }
                }
            }
        }
        console.error(`[Dhan smartApi] getCandleData failed for ${targetSymbol || symboltoken}:`, error.message);
        return { status: false, message: error.message, data: null };
    }
}

async function marketData(params) {
    const endpoint = `${base_url}/marketfeed/quote`;
    const payload = {};

    for (const [exchange, tokens] of Object.entries(params.exchangeTokens || {})) {
        let segment = "NSE_EQ";
        if (exchange === "NSE") segment = "NSE_EQ";
        else if (exchange === "NFO") segment = "NSE_FNO";
        else if (exchange === "BSE") segment = "BSE_EQ";
        else if (exchange === "MCX") segment = "MCX_COMM";
        
        payload[segment] = tokens.map(Number);
    }

    try {
        const response = await axios.post(endpoint, payload, {
            headers: {
                "access-token": access_token,
                "client-id": client_id,
                "Content-Type": "application/json"
            },
            timeout: 25000
        });

        const fetched = [];
        if (response.data && response.data.data) {
            for (const [segmentKey, instruments] of Object.entries(response.data.data)) {
                let exchange = "NSE";
                if (segmentKey === "NSE_EQ") exchange = "NSE";
                else if (segmentKey === "NSE_FNO") exchange = "NFO";
                else if (segmentKey === "BSE_EQ") exchange = "BSE";
                else if (segmentKey === "MCX_COMM") exchange = "MCX";

                for (const [securityId, quote] of Object.entries(instruments)) {
                    const sym = store.tokenToName[securityId] || securityId;
                    fetched.push({
                        symbolToken: securityId,
                        token: securityId,
                        tradingSymbol: sym,
                        exchange: exchange,
                        ltp: quote.last_price || 0,
                        close: quote.close || quote.ohlc?.close || quote.last_price || 0,
                        open: quote.open || quote.ohlc?.open || quote.last_price || 0,
                        high: quote.high || quote.ohlc?.high || quote.last_price || 0,
                        low: quote.low || quote.ohlc?.low || quote.last_price || 0,
                        lastTradeQty: quote.volume || 0,
                        tradeVolume: quote.volume || 0,
                        depth: {
                            buy: (quote.market_depth?.buy || []).map(b => ({
                                price: b.price,
                                quantity: b.quantity,
                                orders: b.orders || 1
                            })),
                            sell: (quote.market_depth?.sell || []).map(s => ({
                                price: s.price,
                                quantity: s.quantity,
                                orders: s.orders || 1
                            }))
                        }
                    });
                }
            }
        }

        return { status: true, message: "SUCCESS", data: { fetched } };
    } catch (error) {
        if (error.response && error.response.status === 429) {
            // Rate limit hit: sleep 500ms and retry once silently
            await new Promise(resolve => setTimeout(resolve, 500));
            try {
                const retryRes = await axios.post(endpoint, payload, {
                    headers: {
                        "access-token": access_token,
                        "client-id": client_id,
                        "Content-Type": "application/json"
                    },
                    timeout: 25000
                });
                const fetched = [];
                if (retryRes.data && retryRes.data.data) {
                    for (const [segmentKey, instruments] of Object.entries(retryRes.data.data)) {
                        let exchange = "NSE";
                        if (segmentKey === "NSE_EQ") exchange = "NSE";
                        else if (segmentKey === "NSE_FNO") exchange = "NFO";
                        else if (segmentKey === "BSE_EQ") exchange = "BSE";
                        else if (segmentKey === "MCX_COMM") exchange = "MCX";

                        for (const [securityId, quote] of Object.entries(instruments)) {
                            const sym = store.tokenToName[securityId] || securityId;
                            fetched.push({
                                symbolToken: securityId,
                                token: securityId,
                                tradingSymbol: sym,
                                exchange: exchange,
                                ltp: quote.last_price || 0,
                                close: quote.close || quote.ohlc?.close || quote.last_price || 0,
                                open: quote.open || quote.ohlc?.open || quote.last_price || 0,
                                high: quote.high || quote.ohlc?.high || quote.last_price || 0,
                                low: quote.low || quote.ohlc?.low || quote.last_price || 0,
                                volume: quote.volume || quote.volume_traded || 0,
                                depth: {
                                    buy: (quote.market_depth?.buy || []).map(b => ({
                                        price: b.price,
                                        quantity: b.quantity,
                                        orders: b.orders || 1
                                    })),
                                    sell: (quote.market_depth?.sell || []).map(s => ({
                                        price: s.price,
                                        quantity: s.quantity,
                                        orders: s.orders || 1
                                    }))
                                }
                            });
                        }
                    }
                }
                return { status: true, message: "SUCCESS", data: { fetched } };
            } catch (retryErr) {
                // Return silently without log spam on rate limit
                return { status: false, message: "Rate limit backoff active", data: { fetched: [] } };
            }
        }
        console.error(`[Dhan smartApi] marketData failed:`, error.message);
        return { status: false, message: error.message, data: { fetched: [] } };
    }
}

const smartApiMock = {
    get access_token() {
        return access_token;
    },
    set access_token(val) {
        access_token = val;
    },
    setAccessToken(token) {
        access_token = token;
    },
    generateSession(clientCode, password, totp) {
        client_id = process.env.DHAN_CLIENT_ID || client_id;
        access_token = process.env.DHAN_ACCESS_TOKEN || access_token;
        return Promise.resolve({
            status: true,
            message: "SUCCESS",
            data: {
                jwtToken: access_token,
                feedToken: "mock-feed-token"
            }
        });
    },
    getCandleData,
    marketData,
    getMarketData: marketData,
};

module.exports = smartApiMock;
