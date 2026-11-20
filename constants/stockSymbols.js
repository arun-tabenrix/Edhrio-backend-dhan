'use strict';

/**
 * stockSymbols.js
 * Centralized Single Source of Truth (SSOT) for:
 * 1. Tracked user symbols (equity stocks)
 * 2. Manual broker alias to official NSE trading symbol mappings
 * 3. Market indices configurations
 */

const USER_SYMBOLS = Object.freeze([
    "ABB", "ABBPOW", "ADAENT", "ADAGRE", "ADAPOR", "ADATRA", "ADICAP", "ALKLAB", "AMBCE", "AMBEN", "ANGBRO", "APLAPO", "APOHOS",
    "ASHLEY", "ASIPAI", "ASTPOL", "AURPHA", "AUSMA", "AVESUP", "AXIBAN", "BAAUTO", "BAFINS", "BAJFI", "BAJHOL", "BANBAN", "BANBAR", "BANIND", "BHAAIR",
    "BHADYN", "BHAELE", "BHAFOR", "BHAINF", "BHAPET", "BHEL", "BIOCON", "BLUSTA", "BOSLIM", "BRIIND", "BSE", "CADHEA", "CANBAN", "CDSL", "CHOINV",
    "CIPLA", "COALIN", "COLPAL", "COMAGE", "CONCOR", "CROGR", "CROGRE", "CUMIND", "DABUR", "DELLIM", "DIVLAB", "DIXTEC", "DLFLIM", "DRREDD", "EICMOT",
    "EXIIND", "FEDBAN", "FORHEA", "FSNECO", "GAIL", "GLEPHA", "GMRINF", "GODCON", "GODPRO", "GRASIM", "HAVIND", "HCLTEC", "HDFAMC", "HDFBAN", "HDFSTA",
    "HERHON", "HINAER", "HINDAL", "HINLEV", "HINPET", "HINZIN", "HUDCO", "ICIBAN", "ICILOM", "ICIPRU", "IDECEL", "IDFBAN", "IIFWEA", "INDBA", "INDEN",
    "INDHO", "INDHOT", "INDIBA", "INDOIL", "INDR", "INDREN", "INFEDG", "INFTEC", "INOWIN", "INTAVI", "ITC", "JINSP", "JIOFIN", "JSWENE", "JSWSTE",
    "JUBFOO", "KALJEW", "KAYTEC", "KEIIND", "KFITEC", "KOTAKBANK", "KPITE", "LARTOU", "LAULAB", "LIC", "LICHF", "LTFINA", "LTINFO", "LUPIN", "MACDEV",
    "M&M", "MANAFI", "MAPHA", "MARLIM", "MARUTI", "MAXFIN", "MAXHEA", "MAZDOC", "MCX", "UNOMINDA", "MOTHERSON", "MPHLIM", "MUTFIN", "NATIONALUM", "NMDC",
    "NBCC", "NESIND", "NHPC", "NIITEC", "NTPC", "NUVWEA", "OBEREA", "ODICEM", "OILIND", "ONE97", "ONGC", "ORAFIN", "PAGIND", "PBFINT", "PERSYS", "PETLNG",
    "PGELEC", "PHOMIL", "PIDIND", "PIIND", "PIRPHA", "PNBHOU", "POLI", "POWFIN", "POWGRI", "PREENR", "PREEST", "PUNBAN", "RAIVIK", "RBLBAN", "RELIND",
    "RUCSOY", "RURELE", "SAIL", "SBICAR", "SBILIF", "SHRCEM", "SHRTRA", "SIEMEN", "SOLIN", "SONBLW", "SRF", "STABAN", "SUNPHA", "SUPIND", "SUZENE",
    "SWILIM", "SYNINT", "TATELX", "TATGLO", "TATMOT", "TATPOW", "TATSTE", "TATTEC", "TCS", "TECMAH", "TITIND", "TORPHA", "TORPOW", "TRENT", "TUBIN",
    "TVSMOT", "ULTCEM", "UNIBAN", "UNIP", "UNISPI", "VARBEV", "VEDLIM", "VOLTAS", "WAAENE", "WIPRO", "YESBAN", "ZOMLIM"
]);

const MANUAL_MAP = Object.freeze({
    "ABB": "ABB", "ABBPOW": "POWERINDIA", "ADAENT": "ADANIENT", "ADAGRE": "ADANIGREEN", "ADAPOR": "ADANIPORTS", "ADATRA": "ADANIENSOL",
    "ADICAP": "ABCAPITAL", "ALKLAB": "ALKEM", "AMBCE": "AMBUJACEM", "AMBEN": "AMBER", "ANGBRO": "ANGELONE", "APLAPO": "APLAPOLLO", "APOHOS": "APOLLOHOSP",
    "ASHLEY": "ASHOKLEY", "ASIPAI": "ASIANPAINT", "ASTPOL": "ASTRAL", "AURPHA": "AUROPHARMA", "AUSMA": "AUBANK", "AVESUP": "DMART", "AXIBAN": "AXISBANK",
    "BAAUTO": "BAJAJ-AUTO", "BAFINS": "BAJAJFINSV", "BAJFI": "BAJFINANCE", "BAJHOL": "BAJAJHLDNG", "BANBAN": "BANDHANBNK", "BANBAR": "BANKBARODA",
    "BANIND": "BANKINDIA", "BHAAIR": "BHARTIARTL", "BHADYN": "BDL", "BHAELE": "BEL", "BHAFOR": "BHARATFORG", "BHAINF": "INDUSTOWER", "BHAPET": "BPCL",
    "BHEL": "BHEL", "BIOCON": "BIOCON", "BLUSTA": "BLUESTARCO", "BOSLIM": "BOSCHLTD", "BRIIND": "BRITANNIA", "BSE": "BSE", "CADHEA": "ZYDUSLIFE",
    "CANBAN": "CANBK", "CDSL": "CDSL", "CHOINV": "CHOLAFIN", "CIPLA": "CIPLA", "COALIN": "COALINDIA", "COLPAL": "COLPAL", "COMAGE": "CAMS",
    "CONCOR": "CONCOR", "CROGR": "CROMPTON", "CROGRE": "CGPOWER", "CUMIND": "CUMMINSIND", "DABUR": "DABUR", "DABIND": "DABUR", "DELLIM": "DELHIVERY",
    "DIVLAB": "DIVISLAB", "DIXTEC": "DIXON", "DLFLIM": "DLF", "DRREDD": "DRREDDY", "EICMOT": "EICHERMOT", "EXIIND": "EXIDEIND", "FEDBAN": "FEDERALBNK",
    "FORHEA": "FORTIS", "FSNECO": "NYKAA", "GAIL": "GAIL", "GLEPHA": "GLENMARK", "GMRINF": "GMRAIRPORT", "GODCON": "GODREJCP", "GODPRO": "GODREJPROP",
    "GRASIM": "GRASIM", "HAVIND": "HAVELLS", "HCLTEC": "HCLTECH", "HDFAMC": "HDFCAMC", "HDFBAN": "HDFCBANK", "HDFSTA": "HDFCLIFE", "HERHON": "HEROMOTOCO",
    "HINAER": "HAL", "HINDAL": "HINDALCO", "HINLEV": "HINDUNILVR", "HINPET": "HINDPETRO", "HINZIN": "HINDZINC", "HUDCO": "HUDCO", "ICIBAN": "ICICIBANK",
    "ICILOM": "ICICIGI", "ICIPRU": "ICICILIFE", "ICICILIFE": "ICICILIFE", "ICICIPRULI": "ICICILIFE", "IDECEL": "IDEA", "IDFBAN": "IDFCFIRSTB", "IIFWEA": "360ONE", "INDBA": "INDUSINDBK", "INDEN": "IEX",
    "INDHO": "SAMMAANCAP", "INDHOT": "INDHOTEL", "INDIBA": "INDIANB", "INDOIL": "IOC", "INDR": "IRFC", "INDREN": "IREDA", "INFEDG": "NAUKRI",
    "INFTEC": "INFY", "INOWIN": "INOXWIND", "INTAVI": "INDIGO", "ITC": "ITC", "JINSP": "JINDALSTEL", "JIOFIN": "JIOFIN", "JSWENE": "JSWENERGY",
    "JSWSTE": "JSWSTEEL", "JUBFOO": "JUBLFOOD", "KALJEW": "KALYANKJIL", "KAYTEC": "KAYNES", "KEIIND": "KEI", "KFITEC": "KFINTECH",
    "KOTAKBANK": "KOTAKBANK", "KOTMAH": "KOTAKBANK",
    "KPITE": "KPITTECH", "LARTOU": "LT", "LAULAB": "LAURUSLABS", "LIC": "LICI", "LICHF": "LICHSGFIN", "LTFINA": "LTF", "LTINFO": "LTM", "LUPIN": "LUPIN",
    "MACDEV": "LODHA", "M&M": "M&M", "MAHMAH": "M&M", "MANAFI": "MANAPPURAM", "MAPHA": "MANKIND", "MARLIM": "MARICO", "MARUTI": "MARUTI", "MAXFIN": "MFSL",
    "MAXHEA": "MAXHEALTH", "MAZDOC": "MAZDOCK", "MCX": "MCX", "UNOMINDA": "UNOMINDA", "MININD": "UNOMINDA", "MOTHERSON": "MOTHERSON", "MOTSUM": "MOTHERSON",
    "MPHLIM": "MPHASIS", "MUTFIN": "MUTHOOTFIN", "NATIONALUM": "NATIONALUM", "NATALU": "NATIONALUM", "NMDC": "NMDC", "NATMIN": "NMDC",
    "NBCC": "NBCC", "NESIND": "NESTLEIND", "NHPC": "NHPC", "NIITEC": "COFORGE", "NTPC": "NTPC", "NUVWEA": "NUVAMA",
    "OBEREA": "OBEROIRLTY", "ODICEM": "DALBHARAT", "OILIND": "OIL", "ONE97": "PAYTM", "ONGC": "ONGC", "ORAFIN": "OFSS", "PAGIND": "PAGEIND",
    "PBFINT": "POLICYBZR", "PERSYS": "PERSISTENT", "PETLNG": "PETRONET", "PGELEC": "PGEL", "PHOMIL": "PHOENIXLTD", "PIDIND": "PIDILITIND",
    "PIIND": "PIIND", "PIRPHA": "PPLPHARMA", "PNBHOU": "PNBHOUSING", "POLI": "POLYCAB", "POWFIN": "PFC", "POWGRI": "POWERGRID", "PREENR": "PREMIERENE",
    "PREEST": "PRESTIGE", "PUNBAN": "PNB", "RAIVIK": "RVNL", "RBLBAN": "RBLBANK", "RELIND": "RELIANCE", "RUCSOY": "PATANJALI", "RURELE": "RECLTD",
    "SAIL": "SAIL", "SBICAR": "SBICARD", "SBILIF": "SBILIFE", "SHRCEM": "SHREECEM", "SHRTRA": "SHRIRAMFIN", "SIEMEN": "SIEMENS", "SOLIN": "SOLARINDS",
    "SONBLW": "SONACOMS", "SRF": "SRF", "STABAN": "SBIN", "SUNPHA": "SUNPHARMA", "SUPIND": "SUPREMEIND", "SUZENE": "SUZLON", "SYNINT": "SYNGENE",
    "SWILIM": "SWIGGY", "TATELX": "TATAELXSI", "TATGLO": "TATACONSUM", "TATMOT": "TMPV", "TATPOW": "TATAPOWER", "TATSTE": "TATASTEEL",
    "TATTEC": "TATATECH", "TCS": "TCS", "TECMAH": "TECHM", "TITIND": "TITAN", "TORPHA": "TORNTPHARM", "TORPOW": "TORNTPOWER", "TRENT": "TRENT",
    "TUBIN": "TIINDIA", "TVSMOT": "TVSMOTOR", "ULTCEM": "ULTRACEMCO", "UNIBAN": "UNIONBANK", "UNIP": "UPL", "UNISPI": "UNITDSPR", "VARBEV": "VBL",
    "VEDLIM": "VEDL", "VOLTAS": "VOLTAS", "WAAENE": "WAAREEENER", "WIPRO": "WIPRO", "YESBAN": "YESBANK", "ZOMLIM": "ETERNAL"
});

const INDICES = Object.freeze([
    { name: "NIFTY", token: "99926000", dhanToken: "13", segment: "IDX_I", searchNames: ["Nifty 50", "NIFTY 50", "Nifty50"] },
    { name: "NIFTY IT", token: "99926008", dhanToken: "29", segment: "IDX_I", searchNames: ["Nifty IT", "NIFTY IT", "NIFTYIT"] },
    { name: "BANKNIFTY", token: "99926009", dhanToken: "25", segment: "IDX_I", searchNames: ["Nifty Bank", "NIFTY BANK", "BANKNIFTY"] },
    { name: "NIFTY FMCG", token: "99926021", dhanToken: "28", segment: "IDX_I", searchNames: ["Nifty FMCG", "NIFTY FMCG"] },
    { name: "NIFTY PHARMA", token: "99926023", dhanToken: "32", segment: "IDX_I", searchNames: ["Nifty Pharma", "NIFTY PHARMA"] },
    { name: "NIFTY PSU BANK", token: "99926025", dhanToken: "33", segment: "IDX_I", searchNames: ["Nifty PSU Bank", "NIFTY PSU BANK"] },
    { name: "NIFTY AUTO", token: "99926029", dhanToken: "14", segment: "IDX_I", searchNames: ["Nifty Auto", "NIFTY AUTO"] },
    { name: "NIFTY METAL", token: "99926030", dhanToken: "31", segment: "IDX_I", searchNames: ["Nifty Metal", "NIFTY METAL"] },
    { name: "NIFTY COMMODITIES", token: "99926035", dhanToken: "39", segment: "IDX_I", searchNames: ["Nifty Commodities", "NIFTY COMMODITIES"] },
    { name: "FINNIFTY", token: "99926037", dhanToken: "27", segment: "IDX_I", searchNames: ["Nifty Fin Services", "NIFTY FINANCIAL SERVICES", "FINNIFTY", "Finnifty"] }
]);

function findDhanIndexConfig(dhanToken) {
    if (!dhanToken) return null;
    const clean = String(dhanToken).trim();
    return INDICES.find(idx => String(idx.dhanToken) === clean) || null;
}

function findIndexConfig(identifier, exchange = null) {
    if (!identifier) return null;
    const clean = String(identifier).toUpperCase().replace(/-EQ$/, "").trim();
    const compact = clean.replace(/\s+/g, "");
    const normExchange = exchange ? String(exchange).toUpperCase().trim() : null;
    const isExplicitEquity = normExchange && ["NSE", "BSE", "MCX", "NFO", "BFO"].includes(normExchange);

    return INDICES.find(idx => {
        if (idx.name.toUpperCase() === clean || idx.name.replace(/\s+/g, "").toUpperCase() === compact) return true;
        if (String(idx.token) === clean) return true;
        if (idx.searchNames && idx.searchNames.some(sn => sn.toUpperCase() === clean || sn.replace(/\s+/g, "").toUpperCase() === compact)) return true;
        // Never match short integer dhanTokens (e.g. "13", "25") if this is known to be an equity exchange
        if (!isExplicitEquity && String(idx.dhanToken) === clean) {
            if (/^\d{1,4}$/.test(clean)) {
                return normExchange === "IDX_I" || normExchange === "INDEX";
            }
            return true;
        }
        return false;
    }) || null;
}

function isIndexSymbol(symbol) {
    if (!symbol) return false;
    const clean = String(symbol).toUpperCase().replace(/-EQ$/, "").trim();
    // Do not treat pure short numbers like "13" as index symbols
    if (/^\d{1,4}$/.test(clean)) return false;
    return Boolean(findIndexConfig(clean));
}

module.exports = {
    USER_SYMBOLS,
    MANUAL_MAP,
    INDICES,
    findIndexConfig,
    findDhanIndexConfig,
    isIndexSymbol,
    userSymbols: USER_SYMBOLS,
    manualMap: MANUAL_MAP,
    indices: INDICES
};

