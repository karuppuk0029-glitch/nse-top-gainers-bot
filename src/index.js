const DEFAULT_INDEX = "NIFTY TOTAL MARKET";
const DEFAULT_LIMIT = 50;
const HIGH_VOL_THRESHOLD = 500000;
const NEWS_CACHE_TTL_SECONDS = 300;
const EQUITY_LIST_TTL_SECONDS = 86400;
const SENT_DEDUP_TTL_SECONDS = 86400; // 24 hours per IST trading day
const MAX_NEWS_LOOKUPS_PER_RUN = 14;

const BLOCKED_SERIES = new Set([
  "BE", "BL", "BT", "BZ", "GC", "IL", "IQ", "IT",
  "N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "NO",
  "P1", "P2", "RR", "SM", "ST", "SZ", "W1", "Y1"
]);

const NSE_HOST = "www.nseindia.com";
const NSE_ARCHIVES_HOST = "archives.nseindia.com";
const YAHOO_HOST = "query1.finance.yahoo.com";
const BING_NEWS_HOST = "www.bing.com";
const TG_HOST = "api.telegram.org";

const GLOBAL_MARKET_RSS_FEEDS = [
  "https://www.moneycontrol.com/rss/marketreports.xml",
  "https://www.moneycontrol.com/rss/buzzingstocks.xml",
  "https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms",
  "https://www.livemint.com/rss/markets"
];

// Only allow genuine fundamental, corporate action, result, dividend & order headlines
const ALLOWED_NEWS_REGEX = /\b(q[1-4]\s*fy\d{2,4}|q[1-4]\s*results?|quarterly\s*results?|financial\s*results?|annual\s*report|net\s*profit|operating\s*profit|ebitda|revenue\s*(rises|jumps|grows|up|falls|drops)|profit\s*(rises|jumps|grows|up|falls|drops)|dividend|interim\s*dividend|final\s*dividend|order\s*win|bags?\s*order|bagged\s*order|awarded\s*contract|wins?\s*contract|acquisition|acquires|stake\s*sale|bonus\s*issue|stock\s*split|buyback|merger|demerger|joint\s*venture|mou\s*signed|capex|expansion|usfda\s*approval|board\s*meeting)\b/i;

// Strictly block full/truncated quote pages, generic news hubs, listicles, and price-action chatter
const BLOCKED_PRICE_NEWS_REGEX = /(share\s*price|stock\s*price|share\s*pri|stock\s*pri|\bnews\b\s*$|latest\s*news|live\s*nse|live\s*bse|nse\s*live|bse\s*live|stock\s*quote|market\s*cap|shares?\s*(jump|surge|rally|soar|plunge|tumble|fall|drop|slip|gain|rise|tank|zoom|hit)|stocks?\s*(jump|surge|rally|fall|drop|gain|rise|watch|buzz)|top\s*gainers|top\s*losers|intraday|target\s*price|buy\s*or\s*sell|should\s*you\s*buy|technical\s*breakout|chart\s*check|ipo\s*stocks)/i;

function isQualifyingFundamentalNews(rawTitle, symbol = "", companyName = "") {
  const text = String(rawTitle || "").trim();
  if (!text || text.length < 22) return false;

  // Reject any headline containing "Share Price", "Stock Price", or ending with "News"
  if (BLOCKED_PRICE_NEWS_REGEX.test(text)) return false;

  // Reject truncated titles containing "Share Pri..." or "Stock Pri..."
  if (/\b(share|stock)\s*pri/i.test(text)) return false;

  // Must match a concrete fundamental/corporate catalyst
  if (!ALLOWED_NEWS_REGEX.test(text)) return false;

  // Verify the article actually mentions the stock symbol or core company name
  const upperText = text.toUpperCase();
  const upperSym = String(symbol || "").toUpperCase();
  const cleanBase = cleanCompanyBaseName(companyName).toUpperCase();

  // Prevent "EMAMILTD" matching "EMAMI REALTY"
  if (upperSym === "EMAMILTD" && upperText.includes("EMAMI REALTY")) return false;

  const escapedSym = upperSym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matchesSymbol = upperSym.length >= 3 && new RegExp(`\\b${escapedSym}\\b`).test(upperText);
  const matchesCompany = cleanBase.length >= 4 && upperText.includes(cleanBase);

  return matchesSymbol || matchesCompany;
}

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Ch-Ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  "Sec-Ch-Ua-Mobile": "?0",
  "Sec-Ch-Ua-Platform": '"Windows"',
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
  "Referer": `https://${NSE_HOST}/market-data/live-equity-market`
};

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseCleanNumber(val) {
  if (val === null || val === undefined) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const cleaned = String(val).replace(/,/g, "").trim();
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : 0;
}

function formatIndianVol(vol) {
  if (vol >= 10000000) return `${(vol / 10000000).toFixed(2)}Cr`;
  if (vol >= 100000) return `${(vol / 100000).toFixed(2)}L`;
  if (vol >= 1000) return `${(vol / 1000).toFixed(1)}K`;
  return String(vol);
}

function isAllowedEquity(item) {
  const symbol = String(item?.symbol || "").trim().toUpperCase();
  if (!symbol || symbol.includes(" ")) return false;
  if (/-(ST|SM|BE|BL|BT|BZ|RR|NO|N\d|P\d|W\d|Y\d)$/i.test(symbol)) return false;

  const series = String(item?.series || item?.meta?.series || "EQ").trim().toUpperCase();
  if (BLOCKED_SERIES.has(series) || series !== "EQ") return false;

  return true;
}

function getISTParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  return map;
}

function getTodayISTKey() {
  const p = getISTParts(new Date());
  return `sent_tg_stocks_${p.year || "2026"}-${p.month || "01"}-${p.day || "01"}`;
}

function isMarketOpenIST() {
  const p = getISTParts(new Date());
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;

  const hour = Number(p.hour || 0) % 24;
  const minute = Number(p.minute || 0);
  const totalMinutes = hour * 60 + minute;
  return totalMinutes >= (9 * 60 + 15) && totalMinutes <= (15 * 60 + 30);
}

function extractCookies(response) {
  if (typeof response.headers.getSetCookie === "function") {
    return response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0].trim())
      .filter(Boolean)
      .join("; ");
  }
  const raw = response.headers.get("set-cookie") || "";
  return raw
    .split(/,(?=\s*[a-zA-Z0-9_-]+=)/)
    .map((c) => c.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

function cleanCompanyBaseName(rawName) {
  return String(rawName || "")
    .replace(/\b(Limited|Ltd\.?|India|Industries|Corporation|Corp\.?|Enterprises|Holdings|Group|Private|Pvt\.?)\b/gi, "")
    .replace(/[^a-zA-Z0-9\s&.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function getEdgeCache(key) {
  try {
    const cache = caches.default;
    const req = new Request(`https://cache.internal/${encodeURIComponent(key)}`);
    const res = await cache.match(req);
    if (res) return await res.json();
  } catch (_) {}
  return null;
}

async function setEdgeCache(key, data, ttlSeconds) {
  try {
    const cache = caches.default;
    const req = new Request(`https://cache.internal/${encodeURIComponent(key)}`);
    const res = new Response(JSON.stringify(data), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttlSeconds}`
      }
    });
    await cache.put(req, res);
  } catch (_) {}
}

async function getCachedJson(env, key, budget, bypassLimit = false) {
  if (env.MARKET_KV && budget && (bypassLimit || budget.used < budget.max)) {
    budget.used++;
    const kvVal = await env.MARKET_KV.get(key, "json");
    if (kvVal !== null) return kvVal;
  }
  return await getEdgeCache(key);
}

async function setCachedJson(env, key, data, ttlSeconds, budget, bypassLimit = false) {
  if (env.MARKET_KV && budget && (bypassLimit || budget.used < budget.max)) {
    budget.used++;
    await env.MARKET_KV.put(key, JSON.stringify(data), { expirationTtl: ttlSeconds });
  }
  await setEdgeCache(key, data, ttlSeconds);
}

async function getAlreadySentSet(env, budget) {
  const key = getTodayISTKey();
  const list = await getCachedJson(env, key, budget, true);
  return new Set(Array.isArray(list) ? list : []);
}

async function saveAlreadySentSet(env, sentSet, budget) {
  const key = getTodayISTKey();
  await setCachedJson(env, key, Array.from(sentSet), SENT_DEDUP_TTL_SECONDS, budget, true);
}

async function resolveCycleMode(env, budget, forcedMode) {
  if (forcedMode === "high" || forcedMode === "low") {
    return forcedMode;
  }

  const timeSlotMode = Math.floor(Date.now() / 150000) % 2 === 0 ? "high" : "low";

  if (env.MARKET_KV && budget.used + 2 <= budget.max) {
    try {
      budget.used++;
      const lastMode = await env.MARKET_KV.get("cycle_turn_mode_v1");
      const nextMode = lastMode === "high" ? "low" : "high";
      budget.used++;
      await env.MARKET_KV.put("cycle_turn_mode_v1", nextMode);
      return nextMode;
    } catch (_) {
      return timeSlotMode;
    }
  }

  return timeSlotMode;
}

async function getAllNseEquities(env, budget) {
  const kvKey = "nse_all_eq_master_v1";
  const cached = await getCachedJson(env, kvKey, budget);
  if (Array.isArray(cached) && cached.length > 1500) {
    return cached;
  }

  if (budget.used >= budget.max) return [];

  try {
    budget.used++;
    const csvUrl = `https://${NSE_ARCHIVES_HOST}/content/equities/EQUITY_L.csv`;
    const res = await fetch(csvUrl, {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "text/csv,text/plain,*/*"
      }
    });

    if (res.ok) {
      const csvText = await res.text();
      const lines = csvText.split(/\r?\n/);
      const list = [];

      for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const cols = line.split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map((c) => c.replace(/^"|"$/g, "").trim());
        const symbol = (cols[0] || "").toUpperCase();
        const name = cols[1] || "";
        const series = (cols[2] || "").toUpperCase();

        if (symbol && series === "EQ" && isAllowedEquity({ symbol, series })) {
          const cleanName = cleanCompanyBaseName(name);
          list.push({ symbol, name, cleanName });
        }
      }

      if (list.length > 1500) {
        await setCachedJson(env, kvKey, list, EQUITY_LIST_TTL_SECONDS, budget);
      }
      if (list.length > 0) return list;
    }
  } catch (err) {
    console.warn("EQUITY_L.csv fetch failed:", err.message);
  }

  return [];
}

async function scanGlobalRssForAllNse(allEquities, env, budget) {
  const cacheKey = "global_rss_fundamental_hits_v4";
  const cached = await getCachedJson(env, cacheKey, budget);
  if (cached && Array.isArray(cached.hits)) {
    return cached.hits;
  }

  if (!allEquities.length || budget.used + GLOBAL_MARKET_RSS_FEEDS.length > budget.max) {
    return [];
  }

  const symbolMap = new Map();
  const nameEntries = [];
  for (const eq of allEquities) {
    symbolMap.set(eq.symbol, eq);
    if (eq.cleanName && eq.cleanName.length >= 6) {
      nameEntries.push({
        symbol: eq.symbol,
        name: eq.name,
        upperName: eq.cleanName.toUpperCase()
      });
    }
  }

  const feedResults = await Promise.allSettled(
    GLOBAL_MARKET_RSS_FEEDS.map(async (feedUrl) => {
      budget.used++;
      const res = await fetch(feedUrl, {
        headers: {
          "User-Agent": BROWSER_HEADERS["User-Agent"],
          "Accept": "application/rss+xml, application/xml, text/xml"
        }
      });
      if (!res.ok) return [];
      const xml = await res.text();
      const items = [];
      const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
      let match;
      while ((match = itemRegex.exec(xml)) !== null) {
        const block = match[1];
        const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        const linkMatch = block.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
        if (titleMatch && linkMatch) {
          const title = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
          const link = decodeXmlEntities(linkMatch[1]).trim();
          if (title && link.startsWith("http")) {
            items.push({ title, link });
          }
        }
      }
      return items;
    })
  );

  const matchedMap = new Map();

  for (const r of feedResults) {
    if (r.status !== "fulfilled") continue;
    for (const article of r.value) {
      const upperTitle = article.title.toUpperCase();

      const tokens = article.title.match(/\b[A-Z]{3,15}\b/g) || [];
      for (const tok of tokens) {
        const eq = symbolMap.get(tok);
        if (eq && !matchedMap.has(tok) && isQualifyingFundamentalNews(article.title, eq.symbol, eq.name)) {
          const shortTitle = article.title.length > 85 ? `${article.title.slice(0, 82)}...` : article.title;
          matchedMap.set(tok, { symbol: tok, title: shortTitle, link: article.link });
        }
      }

      for (const entry of nameEntries) {
        if (matchedMap.has(entry.symbol)) continue;
        if (upperTitle.includes(entry.upperName) && isQualifyingFundamentalNews(article.title, entry.symbol, entry.name)) {
          const shortTitle = article.title.length > 85 ? `${article.title.slice(0, 82)}...` : article.title;
          matchedMap.set(entry.symbol, { symbol: entry.symbol, title: shortTitle, link: article.link });
        }
      }
    }
  }

  const hits = Array.from(matchedMap.values()).slice(0, 35);
  if (hits.length > 0) {
    await setCachedJson(env, cacheKey, { hits }, NEWS_CACHE_TTL_SECONDS, budget);
  }
  return hits;
}

function mapNSEItem(item) {
  return {
    symbol: item.symbol,
    companyName: item?.meta?.companyName || item.symbol,
    ltp: parseCleanNumber(item.lastPrice),
    perChange: parseCleanNumber(item.pChange),
    prev_price: parseCleanNumber(item.previousClose),
    open_price: parseCleanNumber(item.open || item.lastPrice),
    high_price: parseCleanNumber(item.dayHigh || item.lastPrice),
    low_price: parseCleanNumber(item.dayLow || item.lastPrice),
    trade_quantity: parseCleanNumber(item.totalTradedVolume),
    yearHigh: parseCleanNumber(item.yearHigh),
    yearLow: parseCleanNumber(item.yearLow),
    perChange365d: parseCleanNumber(item.perChange365d),
    trailingPE: 0,
    marketCapCr: 0
  };
}

function mapYahooQuote(q) {
  return {
    symbol: q.symbol.replace(/\.NS$/i, ""),
    companyName: q.shortName || q.longName || q.symbol.replace(/\.NS$/i, ""),
    series: "EQ",
    ltp: parseCleanNumber(q.regularMarketPrice),
    perChange: parseCleanNumber(q.regularMarketChangePercent),
    prev_price: parseCleanNumber(q.regularMarketPreviousClose),
    open_price: parseCleanNumber(q.regularMarketOpen || q.regularMarketPrice),
    high_price: parseCleanNumber(q.regularMarketDayHigh || q.regularMarketPrice),
    low_price: parseCleanNumber(q.regularMarketDayLow || q.regularMarketPrice),
    trade_quantity: parseCleanNumber(q.regularMarketVolume),
    yearHigh: parseCleanNumber(q.fiftyTwoWeekHigh),
    yearLow: parseCleanNumber(q.fiftyTwoWeekLow),
    twoHundredDayAvg: parseCleanNumber(q.twoHundredDayAverage),
    trailingPE: parseCleanNumber(q.trailingPE),
    marketCapCr: parseCleanNumber(q.marketCap) / 10000000
  };
}

async function fetchBatchYahooQuotes(symbols, budget) {
  if (!symbols.length || budget.used >= budget.max) return [];
  try {
    budget.used++;
    const nsSymbols = symbols.slice(0, 35).map((s) => `${s}.NS`).join(",");
    const quoteUrl = new URL("/v7/finance/quote", `https://${YAHOO_HOST}`);
    quoteUrl.searchParams.set("symbols", nsSymbols);

    const res = await fetch(quoteUrl.toString(), {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/json"
      }
    });

    if (!res.ok) return [];
    const json = await res.json();
    const results = json?.quoteResponse?.result || [];
    return results
      .filter((q) => String(q?.symbol || "").endsWith(".NS"))
      .map(mapYahooQuote)
      .filter((item) => isAllowedEquity(item) && item.ltp > 0);
  } catch (e) {
    return [];
  }
}

async function fetchFromNSEIndices(indexName = DEFAULT_INDEX, budget) {
  if (budget.used + 2 > budget.max) throw new Error("Subrequest budget reserved");

  budget.used++;
  const warmUrl = new URL("/market-data/live-equity-market", `https://${NSE_HOST}`).toString();
  const warmRes = await fetch(warmUrl, {
    headers: {
      ...BROWSER_HEADERS,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "none"
    }
  });

  const cookieHeader = extractCookies(warmRes);
  if (!cookieHeader) throw new Error("NSE did not issue session cookies");

  budget.used++;
  const apiUrl = new URL("/api/equity-stockIndices", `https://${NSE_HOST}`);
  apiUrl.searchParams.set("index", indexName);

  const res = await fetch(apiUrl.toString(), {
    headers: { ...BROWSER_HEADERS, Cookie: cookieHeader }
  });

  if (!res.ok) throw new Error(`NSE 403/HTTP ${res.status}`);

  const json = await res.json();
  return (json?.data || [])
    .filter((item) => item?.priority !== 1 && isAllowedEquity(item))
    .map(mapNSEItem);
}

async function fetchYahooPredefined(scrId, budget) {
  if (budget.used >= budget.max) return [];
  budget.used++;
  const yahooUrl = new URL("/v1/finance/screener/predefined/saved", `https://${YAHOO_HOST}`);
  yahooUrl.searchParams.set("formatted", "false");
  yahooUrl.searchParams.set("lang", "en-IN");
  yahooUrl.searchParams.set("region", "IN");
  yahooUrl.searchParams.set("scrIds", scrId);
  yahooUrl.searchParams.set("count", "150");

  const res = await fetch(yahooUrl.toString(), {
    headers: {
      "User-Agent": BROWSER_HEADERS["User-Agent"],
      "Accept": "application/json"
    }
  });

  if (!res.ok) return [];
  const json = await res.json();
  const quotes = json?.finance?.result?.[0]?.quotes || [];
  return quotes
    .filter((q) => String(q?.symbol || "").endsWith(".NS"))
    .map(mapYahooQuote)
    .filter((item) => isAllowedEquity(item));
}

async function fetchQualifyingStockNews(symbol, companyName, preMatchedNewsMap, budget) {
  if (preMatchedNewsMap && preMatchedNewsMap.has(symbol)) {
    const pre = preMatchedNewsMap.get(symbol);
    if (pre && isQualifyingFundamentalNews(pre.title, symbol, companyName)) {
      return pre;
    }
  }

  const cacheKey = `fund_news_5m_v3_${symbol}`;
  const cached = await getEdgeCache(cacheKey);
  if (cached !== null) {
    return cached.skip ? null : cached;
  }

  if (budget.used >= budget.max) {
    return null;
  }

  // 1. Yahoo Finance News
  try {
    budget.used++;
    const searchUrl = new URL("/v1/finance/search", `https://${YAHOO_HOST}`);
    searchUrl.searchParams.set("q", `${symbol}.NS`);
    searchUrl.searchParams.set("newsCount", "5");
    searchUrl.searchParams.set("quotesCount", "0");

    const res = await fetch(searchUrl.toString(), {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/json"
      }
    });

    if (res.ok) {
      const json = await res.json();
      const newsItems = json?.news || [];
      for (const item of newsItems) {
        const title = String(item?.title || "").trim();
        const link = String(item?.link || "").trim();
        if (title && link && isQualifyingFundamentalNews(title, symbol, companyName)) {
          const shortTitle = title.length > 85 ? `${title.slice(0, 82)}...` : title;
          const newsObj = { title: shortTitle, link };
          await setEdgeCache(cacheKey, newsObj, NEWS_CACHE_TTL_SECONDS);
          return newsObj;
        }
      }
    }
  } catch (_) {}

  // 2. Bing News RSS targeted specifically at fundamental keywords
  if (budget.used + 6 <= budget.max) {
    try {
      budget.used++;
      const cleanName = cleanCompanyBaseName(companyName || symbol);
      const queryTerm = cleanName && cleanName.toUpperCase() !== symbol ? `"${cleanName}" OR ${symbol}` : `${symbol} NSE`;
      const bingUrl = new URL("/news/search", `https://${BING_NEWS_HOST}`);
      bingUrl.searchParams.set(
        "q",
        `(${queryTerm}) (results OR revenue OR profit OR order OR dividend OR acquisition OR growth OR sales)`
      );
      bingUrl.searchParams.set("format", "rss");
      bingUrl.searchParams.set("cc", "IN");

      const res = await fetch(bingUrl.toString(), {
        headers: {
          "User-Agent": BROWSER_HEADERS["User-Agent"],
          "Accept": "application/rss+xml, application/xml, text/xml"
        }
      });

      if (res.ok) {
        const xml = await res.text();
        const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
        let match;
        while ((match = itemRegex.exec(xml)) !== null) {
          const block = match[1];
          const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
          const linkMatch = block.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
          if (titleMatch && linkMatch) {
            const cleanTitle = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
            let cleanLink = decodeXmlEntities(linkMatch[1]).trim();
            try {
              const parsedBing = new URL(cleanLink);
              const realUrl = parsedBing.searchParams.get("url");
              if (realUrl && realUrl.startsWith("http")) cleanLink = realUrl;
            } catch (_) {}

            if (cleanTitle && cleanLink.startsWith("http") && isQualifyingFundamentalNews(cleanTitle, symbol, companyName)) {
              const shortTitle = cleanTitle.length > 85 ? `${cleanTitle.slice(0, 82)}...` : cleanTitle;
              const newsObj = { title: shortTitle, link: cleanLink };
              await setEdgeCache(cacheKey, newsObj, NEWS_CACHE_TTL_SECONDS);
              return newsObj;
            }
          }
        }
      }
    } catch (_) {}
  }

  await setEdgeCache(cacheKey, { skip: true }, NEWS_CACHE_TTL_SECONDS);
  return null;
}

async function fetchSideMovers(env, indexName = DEFAULT_INDEX, mode = "high", budget) {
  const [allEquities, indexResult] = await Promise.all([
    getAllNseEquities(env, budget),
    (async () => {
      try {
        const nseList = await fetchFromNSEIndices(indexName, budget);
        if (nseList.length > 0) {
          return { items: nseList, baseLabel: `NSE ${indexName}` };
        }
      } catch (err) {
        console.warn("Primary NSE index fetch failed, using Yahoo fallback:", err.message);
      }
      const scrId = mode === "high" ? "day_gainers_in" : "day_losers_in";
      const yahooList = await fetchYahooPredefined(scrId, budget);
      return { items: yahooList, baseLabel: "NSE via Yahoo Feed" };
    })()
  ]);

  const globalRssHits = await scanGlobalRssForAllNse(allEquities, env, budget);
  const preMatchedNewsMap = new Map();
  for (const hit of globalRssHits) {
    preMatchedNewsMap.set(hit.symbol, { title: hit.title, link: hit.link });
  }

  const mergedMap = new Map();
  for (const item of indexResult.items) {
    mergedMap.set(item.symbol, item);
  }

  const missingRssSymbols = globalRssHits
    .map((h) => h.symbol)
    .filter((sym) => !mergedMap.has(sym));

  if (missingRssSymbols.length > 0) {
    const extraQuotes = await fetchBatchYahooQuotes(missingRssSymbols, budget);
    for (const q of extraQuotes) {
      if (!mergedMap.has(q.symbol)) {
        mergedMap.set(q.symbol, q);
      }
    }
  }

  const allItems = Array.from(mergedMap.values());
  const stocks =
    mode === "high"
      ? allItems.filter((item) => item.perChange > 0).sort((a, b) => b.perChange - a.perChange)
      : allItems.filter((item) => item.perChange < 0).sort((a, b) => a.perChange - b.perChange);

  const universeCount = allEquities.length || allItems.length;
  const sourceLabel = `${indexResult.baseLabel} • ${universeCount} NSE EQ Scanned`;

  return {
    source: sourceLabel,
    universeCount,
    stocks,
    preMatchedNewsMap
  };
}

function analyzeStock(stock, prevSnap) {
  const ltp = parseCleanNumber(stock.ltp);
  const pct = parseCleanNumber(stock.perChange);
  const absPct = Math.abs(pct);
  const open = parseCleanNumber(stock.open_price || ltp);
  const high = parseCleanNumber(stock.high_price || ltp);
  const low = parseCleanNumber(stock.low_price || ltp);
  const vol = parseCleanNumber(stock.trade_quantity);

  const isHighVol = vol >= HIGH_VOL_THRESHOLD;
  const volBadge = isHighVol ? "🟢" : "🔴";

  const range = high - low;
  const buyRatio = range > 0 ? (ltp - low) / range : (ltp >= open ? 0.75 : 0.25);
  const buyVol = Math.round(vol * buyRatio);
  const sellVol = Math.max(0, vol - buyVol);
  const isBuyDominant = buyVol >= sellVol;

  let flowStatus = "";
  if (prevSnap && prevSnap.vol > 0) {
    const deltaVol = Math.max(0, vol - prevSnap.vol);
    const priceUp = ltp >= prevSnap.ltp;

    if (priceUp && deltaVol > 0) {
      flowStatus = `Buy▲🟢(+${formatIndianVol(deltaVol)}) Sell▼🔴`;
    } else if (!priceUp && deltaVol > 0) {
      flowStatus = `Buy▼🔴 Sell▲🟢(+${formatIndianVol(deltaVol)})`;
    } else {
      flowStatus = isBuyDominant ? "Buy▲🟢 Sell▼🔴" : "Buy▼🔴 Sell▲🟢";
    }
  } else {
    flowStatus = isBuyDominant ? "Buy▲🟢 Sell▼🔴" : "Buy▼🔴 Sell▲🟢";
  }

  const isStrongIntradayMove = pct >= 0 ? buyRatio >= 0.60 : buyRatio <= 0.40;
  const isIntradayPick =
    ltp >= 100 &&
    ltp <= 1500 &&
    isHighVol &&
    isStrongIntradayMove &&
    absPct >= 5.0 &&
    absPct <= 16.0;

  const yearHigh = parseCleanNumber(stock.yearHigh);
  const twoHundredDMA = parseCleanNumber(stock.twoHundredDayAvg);
  const pe = parseCleanNumber(stock.trailingPE);
  const mcapCr = parseCleanNumber(stock.marketCapCr);

  const aboveLongTrend =
    (twoHundredDMA > 0 && ltp > twoHundredDMA) ||
    (yearHigh > 0 && ltp >= yearHigh * 0.75) ||
    parseCleanNumber(stock.perChange365d) > 10;

  const healthyFundamentals =
    (mcapCr === 0 || mcapCr >= 1000) &&
    (pe === 0 || (pe >= 5 && pe <= 55));

  const isLongTermPick =
    ltp >= 100 &&
    isHighVol &&
    aboveLongTrend &&
    healthyFundamentals;

  return { vol, volBadge, flowStatus, ltp, isIntradayPick, isLongTermPick };
}

function formatStockLine(stock, rank, analysis, newsObj) {
  const sym = escapeHtml(stock.symbol);
  const ltp = parseCleanNumber(stock.ltp).toFixed(2);
  const rawPct = parseCleanNumber(stock.perChange);
  const pctStr = rawPct >= 0 ? `+${rawPct.toFixed(2)}%` : `${rawPct.toFixed(2)}%`;
  const prevClose = parseCleanNumber(stock.prev_price).toFixed(2);
  const high = parseCleanNumber(stock.high_price || stock.ltp).toFixed(2);
  const low = parseCleanNumber(stock.low_price || stock.ltp).toFixed(2);

  let pickTag = "";
  if (analysis.isIntradayPick && analysis.isLongTermPick) {
    pickTag = " ⭐<b>INTRA+LONG</b>";
  } else if (analysis.isIntradayPick) {
    pickTag = " ⭐<b>INTRADAY</b>";
  } else if (analysis.isLongTermPick) {
    pickTag = " 🏛️<b>LONG</b>";
  }

  const safeTitle = escapeHtml(newsObj.title);
  const newsPart = ` | 📰 <a href="${newsObj.link}">${safeTitle} 🔗</a>`;

  return (
    `${rank}. <b>${sym}</b>${pickTag} ₹${ltp} (<b>${pctStr}</b>) | P:${prevClose} H:${high} L:${low}\n` +
    `   Vol:${formatIndianVol(analysis.vol)}${analysis.volBadge} | ${analysis.flowStatus}${newsPart}\n`
  );
}

async function buildTelegramMessages(stocks, prevStateMap = {}, alreadySentSet = new Set(), label = DEFAULT_INDEX, maxLimit = DEFAULT_LIMIT, mode = "high", preMatchedNewsMap, budget) {
  const timeIst = new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    day: "2-digit",
    month: "short"
  });

  const nextStateMap = { ...prevStateMap };
  const candidates = [];

  for (const s of stocks) {
    const analysis = analyzeStock(s, prevStateMap[s.symbol]);
    nextStateMap[s.symbol] = { vol: analysis.vol, ltp: analysis.ltp };

    if (alreadySentSet.has(s.symbol)) continue;

    if (analysis.isIntradayPick || analysis.isLongTermPick) {
      candidates.push({ stock: s, analysis });
    }
  }

  const qualifiedWithNews = [];
  let lookups = 0;

  for (const item of candidates) {
    if (qualifiedWithNews.length >= maxLimit) break;

    const sym = item.stock.symbol;
    if (lookups >= MAX_NEWS_LOOKUPS_PER_RUN && !preMatchedNewsMap.has(sym)) continue;
    if (!preMatchedNewsMap.has(sym)) lookups++;

    const newsObj = await fetchQualifyingStockNews(sym, item.stock.companyName, preMatchedNewsMap, budget);
    if (newsObj && newsObj.title && newsObj.link) {
      qualifiedWithNews.push({ ...item, newsObj });
    }
  }

  const isHigh = mode === "high";
  const mainHeader = isHigh
    ? `🟢 <b>NEW TOP HIGH GAINERS (+%) — Fundamental News Only [${escapeHtml(label)}]</b> • ${timeIst} IST\n\n`
    : `🔴 <b>NEW TOP LOW DECREASERS (-%) — Fundamental News Only [${escapeHtml(label)}]</b> • ${timeIst} IST\n\n`;
  const contHeader = isHigh
    ? `🟢 <b>NEW TOP HIGH GAINERS (Cont.)</b> • ${timeIst} IST\n\n`
    : `🔴 <b>NEW TOP LOW DECREASERS (Cont.)</b> • ${timeIst} IST\n\n`;

  const MAX_TG_CHARS = 3950;
  const messages = [];
  let currentMsg = mainHeader;

  const appendBlock = (block) => {
    if (currentMsg.length + block.length > MAX_TG_CHARS) {
      messages.push(currentMsg.trim());
      currentMsg = contHeader + block;
    } else {
      currentMsg += block;
    }
  };

  if (qualifiedWithNews.length > 0) {
    qualifiedWithNews.forEach(({ stock, analysis, newsObj }, idx) => {
      appendBlock(formatStockLine(stock, idx + 1, analysis, newsObj));
    });
  } else {
    appendBlock(
      isHigh
        ? `⚪ No new Top High (+%) stocks with qualifying fundamental/order/result news.`
        : `⚪ No new Top Low (-%) stocks with qualifying fundamental/order/result news.`
    );
  }

  if (currentMsg.trim().length > 0) {
    messages.push(currentMsg.trim());
  }

  return {
    messages,
    nextStateMap,
    newlyAlertedSymbols: qualifiedWithNews.map((q) => q.stock.symbol),
    matchedCount: qualifiedWithNews.length
  };
}

async function sendTelegramMessages(env, messages, budget) {
  const tgUrl = new URL(`/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, `https://${TG_HOST}`).toString();
  const results = [];

  for (const text of messages) {
    budget.used++;
    const res = await fetch(tgUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true
      })
    });
    results.push(await res.json());
  }

  return results;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/send-now") {
      const budget = { used: 0, max: 42 };
      try {
        const indexName = url.searchParams.get("index") || DEFAULT_INDEX;
        const limit = Math.min(Number(url.searchParams.get("limit") || DEFAULT_LIMIT), 50);
        const forcedMode = url.searchParams.get("mode");
        const resetSent = url.searchParams.get("reset") === "1";
        const mode = await resolveCycleMode(env, budget, forcedMode);

        const [alreadySentSet, movers] = await Promise.all([
          resetSent ? Promise.resolve(new Set()) : getAlreadySentSet(env, budget),
          fetchSideMovers(env, indexName, mode, budget)
        ]);

        const { source, universeCount, stocks, preMatchedNewsMap } = movers;

        if (!stocks.length) {
          return Response.json({
            status: "empty",
            version: "v26-strict-fundamental-filter",
            mode,
            source,
            subrequestsUsed: budget.used,
            message: `No clean EQ ${mode === "high" ? "gainers" : "decreasers"} returned`
          });
        }

        let prevStateMap = {};
        if (env.MARKET_KV && budget.used < budget.max) {
          budget.used++;
          prevStateMap = (await env.MARKET_KV.get("prev_snap", "json")) || {};
        }

        const { messages, nextStateMap, newlyAlertedSymbols, matchedCount } = await buildTelegramMessages(
          stocks,
          prevStateMap,
          alreadySentSet,
          source,
          limit,
          mode,
          preMatchedNewsMap,
          budget
        );

        if (env.MARKET_KV && budget.used < budget.max) {
          budget.used++;
          await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
        }

        let telegram = [];
        if (matchedCount > 0) {
          telegram = await sendTelegramMessages(env, messages, budget);
          for (const sym of newlyAlertedSymbols) {
            alreadySentSet.add(sym);
          }
          await saveAlreadySentSet(env, alreadySentSet, budget);
        }

        return Response.json({
          status: "ok",
          version: "v26-strict-fundamental-filter",
          mode,
          source,
          nseUniverseScanned: universeCount,
          alreadySentSkippedCount: alreadySentSet.size - newlyAlertedSymbols.length,
          newlyMatchedCount: matchedCount,
          newlyAlertedSymbols,
          subrequestsUsed: budget.used,
          parts: matchedCount > 0 ? messages.length : 0,
          telegram
        });
      } catch (err) {
        return Response.json({ status: "error", subrequestsUsed: budget.used, error: String(err) }, { status: 500 });
      }
    }

    return Response.json({
      status: "ok",
      version: "v26-strict-fundamental-filter",
      defaultIndex: DEFAULT_INDEX,
      defaultLimit: DEFAULT_LIMIT,
      usage: "/send-now (optional: ?mode=high | ?mode=low | ?reset=1)"
    });
  },

  async scheduled(event, env, ctx) {
    if (!isMarketOpenIST()) return;

    ctx.waitUntil(
      (async () => {
        const budget = { used: 0, max: 42 };
        try {
          const mode = await resolveCycleMode(env, budget, null);
          const [alreadySentSet, movers] = await Promise.all([
            getAlreadySentSet(env, budget),
            fetchSideMovers(env, DEFAULT_INDEX, mode, budget)
          ]);

          const { source, stocks, preMatchedNewsMap } = movers;

          if (stocks.length) {
            let prevStateMap = {};
            if (env.MARKET_KV && budget.used < budget.max) {
              budget.used++;
              prevStateMap = (await env.MARKET_KV.get("prev_snap", "json")) || {};
            }

            const { messages, nextStateMap, newlyAlertedSymbols, matchedCount } = await buildTelegramMessages(
              stocks,
              prevStateMap,
              alreadySentSet,
              source,
              DEFAULT_LIMIT,
              mode,
              preMatchedNewsMap,
              budget
            );

            if (env.MARKET_KV && budget.used < budget.max) {
              budget.used++;
              await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
            }

            if (matchedCount > 0) {
              await sendTelegramMessages(env, messages, budget);
              for (const sym of newlyAlertedSymbols) {
                alreadySentSet.add(sym);
              }
              await saveAlreadySentSet(env, alreadySentSet, budget);
            }
          }
        } catch (err) {
          console.error("Cron run failed:", err);
        }
      })()
    );
  }
};
