const smartApi = require('../smartApi');
const symbolsList = require('./symbols');
const store = require('../marketStore');

async function getTokenForSymbol(symbol) {
  const cleanSymbol = String(symbol || '').toUpperCase().trim();
  if (!cleanSymbol) return null;

  return (
    symbolsList[cleanSymbol] ||
    store.symbolToTokenMaster?.[cleanSymbol] ||
    store.symbolToTokenMaster?.[`${cleanSymbol}:NSE`] ||
    store.symbolToTokenMaster?.[`${cleanSymbol}_NSE`] ||
    null
  );
}

async function fetchHistoricalCandles(symbol, token, interval, fromDateStr, toDateStr) {
  const payload = {
    exchange: "NSE",
    symboltoken: token,
    interval: interval,
    fromdate: fromDateStr,
    todate: toDateStr,
    symbol: symbol
  };

  try {
    const response = await smartApi.getCandleData(payload);
    return response;
  } catch (err) {
    console.error(`[Dhan prediction_engine] fetchHistoricalCandles failed for ${symbol}:`, err.message);
    return { status: false, message: err.message, data: [] };
  }
}

async function fetchMarketDataBatch(tokens) {
  const payload = {
    mode: "FULL",
    exchangeTokens: {
      "NSE": tokens
    }
  };

  try {
    const response = await smartApi.marketData(payload);
    return response;
  } catch (err) {
    console.error(`[Dhan prediction_engine] fetchMarketDataBatch failed:`, err.message);
    return { status: false, message: err.message, data: { fetched: [] } };
  }
}

module.exports = {
  getTokenForSymbol,
  fetchHistoricalCandles,
  fetchMarketDataBatch
};
