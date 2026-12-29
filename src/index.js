const DEFAULT_INDEX = "NIFTY TOTAL MARKET";
const DEFAULT_LIMIT = 50;
const HIGH_VOL_THRESHOLD = 500000;
const NEWS_CACHE_TTL_SECONDS = 300;
const EQUITY_LIST_TTL_SECONDS = 86400;
const MAX_NEWS_LOOKUPS_PER_RUN = 14;

const BLOCKED_SERIES = new Set([
  "BE", "BL", "BT", "BZ", "GC", "IL", "IQ", "IT",
  "N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "NO",
  "P1", "P2", "RR", "SM", "ST", "SZ", "W1", "Y1"
]);

const NSE_HOST = "www.nseindia.com";
const NSE_ARCHIVES_HOST = "archives.nseindia.com";
const YAHOO_HOST = "query1.finance.yahoo.com";
const GOOGLE_NEWS_HOST = "news.google.com";
const BING_NEWS_HOST = "www.bing.com";
const TG_HOST = "api.telegram.org";

const GLOBAL_MARKET_RSS_FEEDS = [
  "https://www.moneycontrol.com/rss/marketreports.xml",
  "https://www.moneycontrol.com/rss/buzzingstocks.xml",
  "https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms",
  "https://www.livemint.com/rss/markets"
];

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

function isMarketOpenIST() {
  const now = new Date();
  const istString = now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
  const istDate = new Date(istString);

  const day = istDate.getDay();
  if (day === 0 || day === 6) return false;

  const totalMinutes = istDate.getHours() * 60 + istDate.getMinutes();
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

async function getCachedJson(env, key, budget) {
  if (env.MARKET_KV && budget && budget.used < budget.max) {
    budget.used++;
    const kvVal = await env.MARKET_KV.get(key, "json");
    if (kvVal !== null) return kvVal;
  }
  return await getEdgeCache(key);
}

async function setCachedJson(env, key, data, ttlSeconds, budget) {
  if (env.MARKET_KV && budget && budget.used < budget.max) {
    budget.used++;
    await env.MARKET_KV.put(key, JSON.stringify(data), { expirationTtl: ttlSeconds });
  }
  await setEdgeCache(key, data, ttlSeconds);
}

// Alternates between Top High (Gainers) and Top Low (Losers) every 2.5 minutes inside a 5-minute cycle
async function resolveCycleMode(env, budget, forcedMode) {
  if (forcedMode === "high" || forcedMode === "low") {
    return forcedMode;
  }

  // Time-slot fallback (2.5 min = 150,000 ms): even slots = "high", odd slots = "low"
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
  const cacheKey = "global_rss_2000_hits_v1";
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
        if (symbolMap.has(tok) && !matchedMap.has(tok)) {
          const shortTitle = article.title.length > 36 ? `${article.title.slice(0, 33)}...` : article.title;
          matchedMap.set(tok, { symbol: tok, title: shortTitle, link: article.link });
        }
      }

      for (const entry of nameEntries) {
        if (matchedMap.has(entry.symbol)) continue;
        if (upperTitle.includes(entry.upperName)) {
          const shortTitle = article.title.length > 36 ? `${article.title.slice(0, 33)}...` : article.title;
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

async function fetchLatestStockNews(symbol, companyName, preMatchedNewsMap, budget) {
  if (preMatchedNewsMap && preMatchedNewsMap.has(symbol)) {
    return preMatchedNewsMap.get(symbol);
  }

  const cacheKey = `news_5m_${symbol}`;
  const cached = await getEdgeCache(cacheKey);
  if (cached && cached.title && cached.link) {
    return cached;
  }

  const fallbackSearchUrl = new URL("/search", `https://${GOOGLE_NEWS_HOST}`);
  fallbackSearchUrl.searchParams.set("q", `${symbol} NSE share news`);
  fallbackSearchUrl.searchParams.set("hl", "en-IN");
  fallbackSearchUrl.searchParams.set("gl", "IN");
  fallbackSearchUrl.searchParams.set("ceid", "IN:en");
  const fallbackObj = { title: `${symbol} News`, link: fallbackSearchUrl.toString() };

  if (budget.used >= budget.max) {
    return fallbackObj;
  }

  try {
    budget.used++;
    const searchUrl = new URL("/v1/finance/search", `https://${YAHOO_HOST}`);
    searchUrl.searchParams.set("q", `${symbol}.NS`);
    searchUrl.searchParams.set("newsCount", "2");
    searchUrl.searchParams.set("quotesCount", "0");

    const res = await fetch(searchUrl.toString(), {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/json"
      }
    });

    if (res.ok) {
      const json = await res.json();
      const topItem = json?.news?.[0];
      if (topItem?.title && topItem?.link) {
        const title = String(topItem.title).trim();
        const shortTitle = title.length > 36 ? `${title.slice(0, 33)}...` : title;
        const newsObj = { title: shortTitle, link: String(topItem.link).trim() };
        await setEdgeCache(cacheKey, newsObj, NEWS_CACHE_TTL_SECONDS);
        return newsObj;
      }
    }
  } catch (_) {}

  if (budget.used + 8 <= budget.max) {
    try {
      budget.used++;
      const cleanName = cleanCompanyBaseName(companyName || symbol);
      const queryTerm = cleanName && cleanName.toUpperCase() !== symbol ? `${cleanName} ${symbol} NSE` : `${symbol} NSE stock`;
      const bingUrl = new URL("/news/search", `https://${BING_NEWS_HOST}`);
      bingUrl.searchParams.set("q", `${queryTerm} share price news`);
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
        const itemMatch = xml.match(/<item>([\s\S]*?)<\/item>/i);
        if (itemMatch) {
          const block = itemMatch[1];
          const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
          const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
          if (titleMatch && linkMatch) {
            const cleanTitle = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
            let cleanLink = decodeXmlEntities(linkMatch[1]).trim();
            try {
              const parsedBing = new URL(cleanLink);
              const realUrl = parsedBing.searchParams.get("url");
              if (realUrl && realUrl.startsWith("http")) cleanLink = realUrl;
            } catch (_) {}

            if (cleanTitle && cleanLink.startsWith("http")) {
              const shortTitle = cleanTitle.length > 36 ? `${cleanTitle.slice(0, 33)}...` : cleanTitle;
              const newsObj = { title: shortTitle, link: cleanLink };
              await setEdgeCache(cacheKey, newsObj, NEWS_CACHE_TTL_SECONDS);
              return newsObj;
            }
          }
        }
      }
    } catch (_) {}
  }

  await setEdgeCache(cacheKey, fallbackObj, 120);
  return fallbackObj;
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

function formatStockLine(stock, rank, analysis, newsMap) {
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

  let newsPart = "";
  const stockNews = newsMap.get(stock.symbol);
  if (stockNews && stockNews.title && stockNews.link) {
    const safeTitle = escapeHtml(stockNews.title);
    newsPart = ` | 📰 <a href="${stockNews.link}">${safeTitle} 🔗</a>`;
  }

  return (
    `${rank}. <b>${sym}</b>${pickTag} ₹${ltp} (<b>${pctStr}</b>) | P:${prevClose} H:${high} L:${low}\n` +
    `   Vol:${formatIndianVol(analysis.vol)}${analysis.volBadge} | ${analysis.flowStatus}${newsPart}\n`
  );
}

async function buildTelegramMessages(stocks, prevStateMap = {}, label = DEFAULT_INDEX, maxLimit = DEFAULT_LIMIT, mode = "high", preMatchedNewsMap, budget) {
  const timeIst = new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    day: "2-digit",
    month: "short"
  });

  const nextStateMap = { ...prevStateMap };
  const qualified = [];

  for (const s of stocks) {
    const analysis = analyzeStock(s, prevStateMap[s.symbol]);
    nextStateMap[s.symbol] = { vol: analysis.vol, ltp: analysis.ltp };
    if (analysis.isIntradayPick || analysis.isLongTermPick) {
      qualified.push({ stock: s, analysis });
    }
    if (qualified.length >= maxLimit) break;
  }

  const newsMap = new Map();
  let lookups = 0;
  for (const { stock } of qualified) {
    if (lookups >= MAX_NEWS_LOOKUPS_PER_RUN && !preMatchedNewsMap.has(stock.symbol)) continue;
    if (!preMatchedNewsMap.has(stock.symbol)) lookups++;
    const news = await fetchLatestStockNews(stock.symbol, stock.companyName, preMatchedNewsMap, budget);
    if (news) {
      newsMap.set(stock.symbol, news);
    }
  }

  const isHigh = mode === "high";
  const mainHeader = isHigh
    ? `🟢 <b>TOP HIGH 50 GAINERS (+%) — Intraday & Long [${escapeHtml(label)}]</b> • ${timeIst} IST\n\n`
    : `🔴 <b>TOP LOW 50 DECREASERS (-%) — Intraday & Long [${escapeHtml(label)}]</b> • ${timeIst} IST\n\n`;
  const contHeader = isHigh
    ? `🟢 <b>TOP HIGH GAINERS (Cont.)</b> • ${timeIst} IST\n\n`
    : `🔴 <b>TOP LOW DECREASERS (Cont.)</b> • ${timeIst} IST\n\n`;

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

  if (qualified.length > 0) {
    qualified.forEach(({ stock, analysis }, idx) => {
      appendBlock(formatStockLine(stock, idx + 1, analysis, newsMap));
    });
  } else {
    appendBlock(
      isHigh
        ? `⚪ No Top High (+%) stocks currently meet the <b>INTRADAY</b> or <b>LONG</b> criteria.`
        : `⚪ No Top Low (-%) stocks currently meet the <b>INTRADAY</b> or <b>LONG</b> criteria.`
    );
  }

  if (currentMsg.trim().length > 0) {
    messages.push(currentMsg.trim());
  }

  return {
    messages,
    nextStateMap,
    newsAttached: newsMap.size,
    matchedCount: qualified.length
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
      const budget = { used: 0, max: 34 };
      try {
        const indexName = url.searchParams.get("index") || DEFAULT_INDEX;
        const limit = Math.min(Number(url.searchParams.get("limit") || DEFAULT_LIMIT), 50);
        const forcedMode = url.searchParams.get("mode"); // optional ?mode=high or ?mode=low
        const mode = await resolveCycleMode(env, budget, forcedMode);

        const { source, universeCount, stocks, preMatchedNewsMap } = await fetchSideMovers(env, indexName, mode, budget);

        if (!stocks.length) {
          return Response.json({
            status: "empty",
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

        const { messages, nextStateMap, newsAttached, matchedCount } = await buildTelegramMessages(
          stocks,
          prevStateMap,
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

        const telegram = await sendTelegramMessages(env, messages, budget);
        return Response.json({
          status: "ok",
          version: "v23-5min-alternating-high50-low50",
          cycleSlot: mode === "high" ? "First 2.5 min -> TOP HIGH 50 (+%)" : "Next 2.5 min -> TOP LOW 50 (-%)",
          mode,
          source,
          nseUniverseScanned: universeCount,
          matchedCount,
          newsAttached,
          subrequestsUsed: budget.used,
          parts: messages.length,
          telegram
        });
      } catch (err) {
        return Response.json({ status: "error", subrequestsUsed: budget.used, error: String(err) }, { status: 500 });
      }
    }

    return Response.json({
      status: "ok",
      version: "v23-5min-alternating-high50-low50",
      schedulePlan: "5-min cycle: First 2.5 min TOP HIGH 50 (+%), Next 2.5 min TOP LOW 50 (-%)",
      defaultIndex: DEFAULT_INDEX,
      defaultLimit: DEFAULT_LIMIT,
      usage: "/send-now (or /send-now?mode=high | /send-now?mode=low)"
    });
  },

  async scheduled(event, env, ctx) {
    if (!isMarketOpenIST()) return;

    ctx.waitUntil(
      (async () => {
        const budget = { used: 0, max: 34 };
        try {
          const mode = await resolveCycleMode(env, budget, null);
          const { source, stocks, preMatchedNewsMap } = await fetchSideMovers(env, DEFAULT_INDEX, mode, budget);

          if (stocks.length) {
            let prevStateMap = {};
            if (env.MARKET_KV && budget.used < budget.max) {
              budget.used++;
              prevStateMap = (await env.MARKET_KV.get("prev_snap", "json")) || {};
            }

            const { messages, nextStateMap, matchedCount } = await buildTelegramMessages(
              stocks,
              prevStateMap,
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
            }
          }
        } catch (err) {
          console.error("Cron run failed:", err);
        }
      })()
    );
  }
};
