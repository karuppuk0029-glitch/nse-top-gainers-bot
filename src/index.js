const DEFAULT_INDEX = "NIFTY TOTAL MARKET";
const DEFAULT_LIMIT = 50;
const HIGH_VOL_THRESHOLD = 500000;
const MIN_PRICE_INR = 50;
const MIN_PCT_CHANGE = 0.0; // 0.0% minimum daily gain
const MAX_PCT_CHANGE = 3.0; // +3.0% maximum daily gain
const MAX_BELOW_HIGH_PCT = -5.0; // Must be at least -5.0% below today's high (-5%, -6%, -7%, -8%...)
const PCT_STEP_UP_FOR_REPEAT = 0.50; // Re-alert same-day HIT only if gain increases by >= +0.50%
const NEWS_CACHE_TTL_SECONDS = 300;
const EQUITY_LIST_TTL_SECONDS = 86400;
const MAX_NEWS_LOOKUPS_PER_RUN = 5;
const MAX_NEWS_AGE_HOURS = 48;
const RUN_LOCK_SECONDS = 30;
const BATCH_QUOTE_SIZE = 150;
const QUOTE_BATCHES_PER_RUN = 4;

const BLOCKED_SERIES = new Set([
  "BE", "BL", "BT", "BZ", "GC", "IL", "IQ", "IT",
  "N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "NO",
  "P1", "P2", "RR", "SM", "ST", "SZ", "W1", "Y1"
]);

const NSE_HOST = "www.nseindia.com";
const NSE_ARCHIVES_HOST = "archives.nseindia.com";
const YAHOO_HOST = "query1.finance.yahoo.com";
const BING_NEWS_HOST = "www.bing.com";
const GOOGLE_NEWS_HOST = "news.google.com";
const TG_HOST = "api.telegram.org";

const GLOBAL_MARKET_RSS_FEEDS = [
  "https://www.moneycontrol.com/rss/marketreports.xml",
  "https://www.moneycontrol.com/rss/buzzingstocks.xml",
  "https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms",
  "https://www.livemint.com/rss/markets"
];

// Positive fundamental & NSE corporate filing catalyst keywords
const GOOD_NEWS_REGEX = /\b(order|orders|contract|contracts|bagged|bags|wins|won|awarded|l1|lowest bidder|deal|bulk deal|block deal|mou|agreement|tie-up|partnership|joint venture|jv|subsidiary|dividend|bonus|split|buyback|profit|pat|ebitda|revenue|growth|surge in profit|results|financial results|q1|q2|q3|q4|fy26|fy27|infuses|infusion|invests|investment|funding|raises|fundraise|stake|promoter|institutional|fii|dii|acquires|acquisition|merger|approval|approves|approved|nod|clearance|usfda|launch|launches|expansion|capacity|new plant|commissioning|commissioned|allotment|f&o|inclusion|crosses|milestone|record|upgrade|target|press release|media release|update on|intimation)\b/i;

// Negative fundamental / risk catalyst keywords
const BAD_NEWS_REGEX = /\b(loss|losses|net loss|slump|slumps|plunge|plunges|tumbles|crashes|falls|drop|drops|decline|declines|weak results|miss|misses|penalty|fine|fined|raid|raids|fraud|default|defaults|downgrade|downgraded|resigns|resignation|termination|terminated|cancel|cancelled|cancellation|probe|investigation|sebi|show cause|notice|fire|accident|strike|shutdown|halt|suspension|suspended|pledge|pledged|sell-off|offloads)\b/i;

// Generic price-chasing or routine compliance noise to ignore
const ROUTINE_NOISE_REGEX = /\b(trading window|closure of trading|why .* jumped|why .* rose|hits upper circuit|hit upper circuit|hits \d+%)\b/i;

function isFreshNews(pubDateInput, maxAgeHours = MAX_NEWS_AGE_HOURS) {
  if (!pubDateInput) return true;
  let ts = 0;
  if (typeof pubDateInput === "number") {
    ts = pubDateInput < 1e12 ? pubDateInput * 1000 : pubDateInput;
  } else {
    ts = Date.parse(String(pubDateInput).trim());
  }
  if (!Number.isFinite(ts) || ts <= 0) return true;
  const ageMs = Date.now() - ts;
  return ageMs >= -3600 * 1000 && ageMs <= maxAgeHours * 3600 * 1000;
}

// Returns "GOOD", "BAD", or null (ignore routine noise)
function classifyNewsSentiment(title, symbol = "") {
  const text = String(title || "").trim();
  if (!text) return null;
  if (ROUTINE_NOISE_REGEX.test(text)) return null;

  const tickerMatch = text.match(/\(NSE:\s*([A-Z0-9&-]+)\)/i);
  if (tickerMatch && symbol && tickerMatch[1].toUpperCase() !== symbol.toUpperCase()) {
    return null;
  }

  if (BAD_NEWS_REGEX.test(text)) return "BAD";
  if (GOOD_NEWS_REGEX.test(text)) return "GOOD";
  return null;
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
  "Referer": `https://${NSE_HOST}/companies-listing/corporate-filings-announcements`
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

function getBelowHighPct(item) {
  const ltp = parseCleanNumber(item.ltp);
  const high = parseCleanNumber(item.high_price || ltp);
  if (high <= 0) return 0;
  return ((ltp - high) / high) * 100;
}

function isAllowedEquity(item) {
  const symbol = String(item?.symbol || "").trim().toUpperCase();
  if (!symbol || symbol.includes(" ")) return false;
  if (/-(RE\d*|ST|SM|BE|BL|BT|BZ|RR|NO|N\d|P\d|W\d|Y\d)$/i.test(symbol)) return false;
  if (symbol.endsWith("BEES") || symbol.endsWith("ETF")) return false;

  const series = String(item?.series || item?.meta?.series || "EQ").trim().toUpperCase();
  if (BLOCKED_SERIES.has(series) || series !== "EQ") return false;

  return true;
}

function isQualifiedPositiveGainer(item) {
  const ltp = parseCleanNumber(item.ltp);
  const pct = parseCleanNumber(item.perChange);
  const belowHighPct = getBelowHighPct(item);

  return (
    ltp >= MIN_PRICE_INR &&
    pct >= MIN_PCT_CHANGE &&
    pct <= MAX_PCT_CHANGE &&
    belowHighPct <= MAX_BELOW_HIGH_PCT
  );
}

function getTodayISTKey() {
  const now = new Date();
  const istString = now.toLocaleString("en-CA", { timeZone: "Asia/Kolkata" });
  return `sent_nse_filings_news_0to3_drop5_${istString.slice(0, 10)}`;
}

function formatNseDateIST(daysOffset = 0) {
  const dt = new Date(Date.now() + daysOffset * 86400 * 1000);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric"
  }).formatToParts(dt);
  const d = parts.find((p) => p.type === "day")?.value || "01";
  const m = parts.find((p) => p.type === "month")?.value || "01";
  const y = parts.find((p) => p.type === "year")?.value || "2026";
  return `${d}-${m}-${y}`;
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

async function acquireRunLock(lockName = "global_scan_lock", ttlSeconds = RUN_LOCK_SECONDS) {
  const existing = await getEdgeCache(lockName);
  if (existing && existing.locked) {
    return false;
  }
  await setEdgeCache(lockName, { locked: true, at: Date.now() }, ttlSeconds);
  return true;
}

async function safeFetch(url, options, budget) {
  if (!budget || budget.used >= budget.max) {
    return null;
  }
  budget.used++;
  try {
    return await fetch(url, options);
  } catch (_) {
    return null;
  }
}

async function safeKvGet(env, key, budget) {
  if (!env.MARKET_KV || !budget || budget.used >= budget.max) return null;
  budget.used++;
  try {
    return await env.MARKET_KV.get(key, "json");
  } catch (_) {
    return null;
  }
}

async function safeKvPut(env, key, valueObj, ttlSeconds, budget) {
  if (!env.MARKET_KV || !budget || budget.used >= budget.max) return false;
  budget.used++;
  try {
    const opts = ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
    await env.MARKET_KV.put(key, JSON.stringify(valueObj), opts);
    return true;
  } catch (_) {
    return false;
  }
}

async function getCachedJson(env, key, budget) {
  const edgeVal = await getEdgeCache(key);
  if (edgeVal !== null) return edgeVal;

  const kvVal = await safeKvGet(env, key, budget);
  if (kvVal !== null) {
    await setEdgeCache(key, kvVal, 120);
    return kvVal;
  }
  return null;
}

async function setCachedJson(env, key, data, ttlSeconds, budget) {
  await setEdgeCache(key, data, ttlSeconds);
  await safeKvPut(env, key, data, ttlSeconds, budget);
}

async function getNseSessionCookie(budget) {
  const cacheKey = "nse_session_cookie_v1";
  const cached = await getEdgeCache(cacheKey);
  if (cached && cached.cookie) {
    return cached.cookie;
  }

  const warmUrl = new URL("/market-data/live-equity-market", `https://${NSE_HOST}`).toString();
  const warmRes = await safeFetch(
    warmUrl,
    {
      headers: {
        ...BROWSER_HEADERS,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none"
      }
    },
    budget
  );

  if (!warmRes) return "";
  const cookieHeader = extractCookies(warmRes);
  if (cookieHeader) {
    await setEdgeCache(cacheKey, { cookie: cookieHeader }, 120);
  }
  return cookieHeader;
}

async function scanOfficialNseAnnouncements(allEquities, env, budget) {
  const cacheKey = "nse_official_corp_ann_full_v2";
  const cached = await getCachedJson(env, cacheKey, budget);
  if (cached && Array.isArray(cached.hits)) {
    return cached.hits;
  }

  if (!allEquities.length || budget.used + 2 > budget.max) {
    return [];
  }

  const cookieHeader = await getNseSessionCookie(budget);
  if (!cookieHeader) return [];

  const fromDate = formatNseDateIST(-2);
  const toDate = formatNseDateIST(0);

  const annUrl = new URL("/api/corporate-announcements", `https://${NSE_HOST}`);
  annUrl.searchParams.set("index", "equities");
  annUrl.searchParams.set("from_date", fromDate);
  annUrl.searchParams.set("to_date", toDate);

  const res = await safeFetch(
    annUrl.toString(),
    { headers: { ...BROWSER_HEADERS, Cookie: cookieHeader } },
    budget
  );

  if (!res || !res.ok) return [];

  try {
    const list = await res.json();
    if (!Array.isArray(list)) return [];

    const validSymbols = new Set(allEquities.map((e) => e.symbol));
    const matchedMap = new Map();

    for (const item of list) {
      const sym = String(item?.symbol || "").trim().toUpperCase();
      if (!sym || !validSymbols.has(sym) || matchedMap.has(sym)) continue;

      const subject = String(item?.desc || "").trim();
      const details = String(item?.attchmntText || "").trim();
      const combinedText = `${subject}: ${details}`;

      const sentiment = classifyNewsSentiment(combinedText, sym);
      if (!sentiment) continue;

      const pdfFile = String(item?.attchmntFile || "").trim();
      const link = pdfFile.startsWith("http")
        ? pdfFile
        : `https://${NSE_HOST}/companies-listing/corporate-filings-announcements?symbol=${encodeURIComponent(sym)}`;

      const rawLabel = subject && subject.toLowerCase() !== "general updates"
        ? (details && details.length > subject.length ? `${subject} — ${details}` : subject)
        : (details || subject);
      const cleanLabel = `[NSE] ${rawLabel.replace(/\s+/g, " ").trim()}`;
      const fullTitle = cleanLabel.length > 220 ? `${cleanLabel.slice(0, 217)}...` : cleanLabel;

      matchedMap.set(sym, { symbol: sym, title: fullTitle, link, sentiment });
    }

    const hits = Array.from(matchedMap.values());
    if (hits.length > 0) {
      await setCachedJson(env, cacheKey, { hits }, NEWS_CACHE_TTL_SECONDS, budget);
    }
    return hits;
  } catch (_) {
    return [];
  }
}

async function getAllNseEquities(env, budget) {
  const kvKey = "nse_all_eq_master_v2";
  const cached = await getCachedJson(env, kvKey, budget);
  if (Array.isArray(cached) && cached.length > 1500) {
    return cached;
  }

  const csvUrl = `https://${NSE_ARCHIVES_HOST}/content/equities/EQUITY_L.csv`;
  const res = await safeFetch(
    csvUrl,
    {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "text/csv,text/plain,*/*"
      }
    },
    budget
  );

  if (res && res.ok) {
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

  return [];
}

async function scanGlobalRssForNews(allEquities, env, budget) {
  const cacheKey = "global_rss_news_full_v2";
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
      const escaped = eq.cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      nameEntries.push({
        symbol: eq.symbol,
        regex: new RegExp(`\\b${escaped}\\b`, "i")
      });
    }
  }

  const feedResults = await Promise.allSettled(
    GLOBAL_MARKET_RSS_FEEDS.map(async (feedUrl) => {
      const res = await safeFetch(
        feedUrl,
        {
          headers: {
            "User-Agent": BROWSER_HEADERS["User-Agent"],
            "Accept": "application/rss+xml, application/xml, text/xml"
          }
        },
        budget
      );
      if (!res || !res.ok) return [];
      const xml = await res.text();
      const items = [];
      const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
      let match;
      while ((match = itemRegex.exec(xml)) !== null) {
        const block = match[1];
        const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        const linkMatch = block.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
        const pubDateMatch = block.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);
        if (titleMatch && linkMatch) {
          const title = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
          const link = decodeXmlEntities(linkMatch[1]).trim();
          const pubDate = pubDateMatch ? decodeXmlEntities(pubDateMatch[1]).trim() : "";
          const sentiment = classifyNewsSentiment(title);
          if (title && link.startsWith("http") && isFreshNews(pubDate) && sentiment) {
            items.push({ title, link, sentiment });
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
      const nseTagMatch = article.title.match(/\(NSE:\s*([A-Z0-9&-]+)\)/i);
      if (nseTagMatch) {
        const sym = nseTagMatch[1].toUpperCase();
        const sentiment = classifyNewsSentiment(article.title, sym);
        if (symbolMap.has(sym) && !matchedMap.has(sym) && sentiment) {
          const fullTitle = article.title.length > 180 ? `${article.title.slice(0, 177)}...` : article.title;
          matchedMap.set(sym, { symbol: sym, title: fullTitle, link: article.link, sentiment });
        }
      }

      for (const entry of nameEntries) {
        if (matchedMap.has(entry.symbol)) continue;
        const sentiment = classifyNewsSentiment(article.title, entry.symbol);
        if (entry.regex.test(article.title) && sentiment) {
          const fullTitle = article.title.length > 180 ? `${article.title.slice(0, 177)}...` : article.title;
          matchedMap.set(entry.symbol, { symbol: entry.symbol, title: fullTitle, link: article.link, sentiment });
        }
      }
    }
  }

  const hits = Array.from(matchedMap.values());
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

async function fetchBatchYahooQuotesChunk(symbols, budget) {
  if (!symbols.length) return [];
  const nsSymbols = symbols.map((s) => `${s}.NS`).join(",");
  const quoteUrl = new URL("/v7/finance/quote", `https://${YAHOO_HOST}`);
  quoteUrl.searchParams.set("symbols", nsSymbols);

  const res = await safeFetch(
    quoteUrl.toString(),
    {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/json"
      }
    },
    budget
  );

  if (!res || !res.ok) return [];
  try {
    const json = await res.json();
    const results = json?.quoteResponse?.result || [];
    return results
      .filter((q) => String(q?.symbol || "").endsWith(".NS"))
      .map(mapYahooQuote)
      .filter((item) => isAllowedEquity(item) && item.ltp > 0);
  } catch (_) {
    return [];
  }
}

async function fetchRotatingNseQuotesViaYahoo(allEquities, budget) {
  if (!allEquities.length) return { quotes: [], batchRange: "0-0" };
  const symbols = allEquities.map((e) => e.symbol);
  const totalChunks = Math.ceil(symbols.length / BATCH_QUOTE_SIZE);

  const cursorKey = "nse_quote_rotation_cursor_v2";
  const cursorObj = (await getEdgeCache(cursorKey)) || { chunkIdx: 0 };
  const startChunk = Number(cursorObj.chunkIdx || 0) % Math.max(1, totalChunks);

  const chunksToFetch = [];
  for (let i = 0; i < Math.min(QUOTE_BATCHES_PER_RUN, totalChunks); i++) {
    const idx = (startChunk + i) % totalChunks;
    const sliceStart = idx * BATCH_QUOTE_SIZE;
    chunksToFetch.push(symbols.slice(sliceStart, sliceStart + BATCH_QUOTE_SIZE));
  }

  const nextChunk = (startChunk + chunksToFetch.length) % Math.max(1, totalChunks);
  await setEdgeCache(cursorKey, { chunkIdx: nextChunk }, 3600);

  const results = await Promise.allSettled(
    chunksToFetch.map((chunk) => fetchBatchYahooQuotesChunk(chunk, budget))
  );

  const quotes = [];
  for (const r of results) {
    if (r.status === "fulfilled") {
      quotes.push(...r.value);
    }
  }

  const fromIdx = startChunk * BATCH_QUOTE_SIZE + 1;
  const toIdx = Math.min(symbols.length, (startChunk + chunksToFetch.length) * BATCH_QUOTE_SIZE);
  return { quotes, batchRange: `${fromIdx}-${toIdx}` };
}

async function fetchFromNSEIndices(indexName = DEFAULT_INDEX, budget) {
  if (budget.used + 1 > budget.max) throw new Error("Subrequest budget reserved");

  const cookieHeader = await getNseSessionCookie(budget);
  if (!cookieHeader) throw new Error("NSE did not issue session cookies");

  const apiUrl = new URL("/api/equity-stockIndices", `https://${NSE_HOST}`);
  apiUrl.searchParams.set("index", indexName);

  const res = await safeFetch(
    apiUrl.toString(),
    { headers: { ...BROWSER_HEADERS, Cookie: cookieHeader } },
    budget
  );

  if (!res || !res.ok) throw new Error(`NSE HTTP ${res ? res.status : 0}`);

  const json = await res.json();
  return (json?.data || [])
    .filter((item) => item?.priority !== 1 && isAllowedEquity(item))
    .map(mapNSEItem);
}

async function fetchYahooPositiveGainersPool(budget) {
  const scrIds = ["day_gainers_in", "most_actives_in"];
  const results = await Promise.allSettled(
    scrIds.map(async (scrId) => {
      const yahooUrl = new URL("/v1/finance/screener/predefined/saved", `https://${YAHOO_HOST}`);
      yahooUrl.searchParams.set("formatted", "false");
      yahooUrl.searchParams.set("lang", "en-IN");
      yahooUrl.searchParams.set("region", "IN");
      yahooUrl.searchParams.set("scrIds", scrId);
      yahooUrl.searchParams.set("count", "250");

      const res = await safeFetch(
        yahooUrl.toString(),
        {
          headers: {
            "User-Agent": BROWSER_HEADERS["User-Agent"],
            "Accept": "application/json"
          }
        },
        budget
      );

      if (!res || !res.ok) return [];
      const json = await res.json();
      const quotes = json?.finance?.result?.[0]?.quotes || [];
      return quotes
        .filter((q) => String(q?.symbol || "").endsWith(".NS"))
        .map(mapYahooQuote)
        .filter((item) => isAllowedEquity(item));
    })
  );

  const merged = new Map();
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const item of r.value) {
      if (!merged.has(item.symbol)) {
        merged.set(item.symbol, item);
      }
    }
  }
  return Array.from(merged.values());
}

async function fetchSymbolNseAnnouncement(symbol, budget) {
  if (budget.used >= budget.max) return null;
  const cookieHeader = await getNseSessionCookie(budget);
  if (!cookieHeader) return null;

  const annUrl = new URL("/api/corporate-announcements", `https://${NSE_HOST}`);
  annUrl.searchParams.set("index", "equities");
  annUrl.searchParams.set("symbol", symbol);

  const res = await safeFetch(
    annUrl.toString(),
    { headers: { ...BROWSER_HEADERS, Cookie: cookieHeader } },
    budget
  );

  if (!res || !res.ok) return null;
  try {
    const list = await res.json();
    if (!Array.isArray(list)) return null;
    for (const item of list.slice(0, 5)) {
      const dtStr = String(item?.an_dt || item?.sort_date || "").trim();
      if (dtStr && !isFreshNews(dtStr)) continue;

      const subject = String(item?.desc || "").trim();
      const details = String(item?.attchmntText || "").trim();
      const combined = `${subject}: ${details}`;
      const sentiment = classifyNewsSentiment(combined, symbol);
      if (sentiment) {
        const pdfFile = String(item?.attchmntFile || "").trim();
        const link = pdfFile.startsWith("http")
          ? pdfFile
          : `https://${NSE_HOST}/companies-listing/corporate-filings-announcements?symbol=${encodeURIComponent(symbol)}`;
        const rawLabel = subject && subject.toLowerCase() !== "general updates"
          ? (details && details.length > subject.length ? `${subject} — ${details}` : subject)
          : (details || subject);
        const cleanLabel = `[NSE] ${rawLabel.replace(/\s+/g, " ").trim()}`;
        const fullTitle = cleanLabel.length > 220 ? `${cleanLabel.slice(0, 217)}...` : cleanLabel;
        return { title: fullTitle, link, sentiment };
      }
    }
  } catch (_) {}
  return null;
}

async function fetchClassifiedNews(symbol, companyName, preMatchedNewsMap, budget) {
  if (preMatchedNewsMap && preMatchedNewsMap.has(symbol)) {
    return preMatchedNewsMap.get(symbol);
  }

  const cacheKey = `classified_news_v1_5m_${symbol}`;
  const cached = await getEdgeCache(cacheKey);
  if (cached !== null) {
    return cached && cached.title && cached.link ? cached : null;
  }

  if (budget.used >= budget.max) {
    return null;
  }

  // 1. Check Official NSE Corporate Announcements for this specific ticker first
  const nseAnn = await fetchSymbolNseAnnouncement(symbol, budget);
  if (nseAnn) {
    await setEdgeCache(cacheKey, nseAnn, NEWS_CACHE_TTL_SECONDS);
    return nseAnn;
  }

  const cleanName = cleanCompanyBaseName(companyName || symbol);
  const matchesNameOrSym = (text) =>
    new RegExp(`\\b${symbol}\\b`, "i").test(text) ||
    (cleanName && cleanName.length >= 4 && new RegExp(`\\b${cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));

  // 2. Yahoo Finance Search
  const searchUrl = new URL("/v1/finance/search", `https://${YAHOO_HOST}`);
  searchUrl.searchParams.set("q", `${symbol}.NS`);
  searchUrl.searchParams.set("newsCount", "5");
  searchUrl.searchParams.set("quotesCount", "0");

  const yRes = await safeFetch(
    searchUrl.toString(),
    {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/json"
      }
    },
    budget
  );

  if (yRes && yRes.ok) {
    try {
      const json = await yRes.json();
      const newsList = json?.news || [];
      for (const item of newsList) {
        const title = String(item?.title || "").trim();
        const link = String(item?.link || "").trim();
        const pubTime = item?.providerPublishTime || 0;
        const sentiment = classifyNewsSentiment(title, symbol);
        if (title && link && isFreshNews(pubTime) && sentiment) {
          const fullTitle = title.length > 180 ? `${title.slice(0, 177)}...` : title;
          const newsObj = { title: fullTitle, link, sentiment };
          await setEdgeCache(cacheKey, newsObj, NEWS_CACHE_TTL_SECONDS);
          return newsObj;
        }
      }
    } catch (_) {}
  }

  // 3. Google News India RSS (Good + Bad catalysts)
  if (budget.used < budget.max) {
    const queryTerm = cleanName && cleanName.toUpperCase() !== symbol ? `"${cleanName}" OR ${symbol}` : `${symbol} NSE`;
    const gNewsUrl = new URL("/rss/search", `https://${GOOGLE_NEWS_HOST}`);
    gNewsUrl.searchParams.set("q", `(${queryTerm}) (order OR dividend OR profit OR loss OR penalty OR contract OR acquisition OR approval OR results OR deal OR probe) when:2d`);
    gNewsUrl.searchParams.set("hl", "en-IN");
    gNewsUrl.searchParams.set("gl", "IN");
    gNewsUrl.searchParams.set("ceid", "IN:en");

    const gRes = await safeFetch(
      gNewsUrl.toString(),
      {
        headers: {
          "User-Agent": BROWSER_HEADERS["User-Agent"],
          "Accept": "application/rss+xml, application/xml, text/xml"
        }
      },
      budget
    );

    if (gRes && gRes.ok) {
      try {
        const xml = await gRes.text();
        const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
        let itemMatch;
        while ((itemMatch = itemRegex.exec(xml)) !== null) {
          const block = itemMatch[1];
          const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
          const linkMatch = block.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
          const pubDateMatch = block.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);
          if (titleMatch && linkMatch) {
            const cleanTitle = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
            const pubDate = pubDateMatch ? decodeXmlEntities(pubDateMatch[1]).trim() : "";
            const cleanLink = decodeXmlEntities(linkMatch[1]).trim();
            const sentiment = classifyNewsSentiment(cleanTitle, symbol);

            if (cleanTitle && cleanLink.startsWith("http") && isFreshNews(pubDate) && matchesNameOrSym(cleanTitle) && sentiment) {
              const fullTitle = cleanTitle.length > 180 ? `${cleanTitle.slice(0, 177)}...` : cleanTitle;
              const newsObj = { title: fullTitle, link: cleanLink, sentiment };
              await setEdgeCache(cacheKey, newsObj, NEWS_CACHE_TTL_SECONDS);
              return newsObj;
            }
          }
        }
      } catch (_) {}
    }
  }

  // 4. Bing News RSS fallback
  if (budget.used < budget.max) {
    const queryTerm = cleanName && cleanName.toUpperCase() !== symbol ? `"${cleanName}" ${symbol}` : `${symbol} NSE`;
    const bingUrl = new URL("/news/search", `https://${BING_NEWS_HOST}`);
    bingUrl.searchParams.set("q", `${queryTerm} (order OR dividend OR profit OR loss OR penalty OR contract OR acquisition OR approval OR deal)`);
    bingUrl.searchParams.set("format", "rss");
    bingUrl.searchParams.set("cc", "IN");
    bingUrl.searchParams.set("qft", 'interval="7"');

    const bRes = await safeFetch(
      bingUrl.toString(),
      {
        headers: {
          "User-Agent": BROWSER_HEADERS["User-Agent"],
          "Accept": "application/rss+xml, application/xml, text/xml"
        }
      },
      budget
    );

    if (bRes && bRes.ok) {
      try {
        const xml = await bRes.text();
        const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
        let itemMatch;
        while ((itemMatch = itemRegex.exec(xml)) !== null) {
          const block = itemMatch[1];
          const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
          const linkMatch = block.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
          const pubDateMatch = block.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);
          if (titleMatch && linkMatch) {
            const cleanTitle = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
            const pubDate = pubDateMatch ? decodeXmlEntities(pubDateMatch[1]).trim() : "";
            let cleanLink = decodeXmlEntities(linkMatch[1]).trim();
            try {
              const parsedBing = new URL(cleanLink);
              const realUrl = parsedBing.searchParams.get("url");
              if (realUrl && realUrl.startsWith("http")) cleanLink = realUrl;
            } catch (_) {}

            const sentiment = classifyNewsSentiment(cleanTitle, symbol);
            if (cleanTitle && cleanLink.startsWith("http") && isFreshNews(pubDate) && matchesNameOrSym(cleanTitle) && sentiment) {
              const fullTitle = cleanTitle.length > 180 ? `${cleanTitle.slice(0, 177)}...` : cleanTitle;
              const newsObj = { title: fullTitle, link: cleanLink, sentiment };
              await setEdgeCache(cacheKey, newsObj, NEWS_CACHE_TTL_SECONDS);
              return newsObj;
            }
          }
        }
      } catch (_) {}
    }
  }

  await setEdgeCache(cacheKey, { none: true }, 180);
  return null;
}

async function fetchAllNseCandidates(env, indexName = DEFAULT_INDEX, budget) {
  const allEquities = await getAllNseEquities(env, budget);

  // 1. Scan Official NSE Corporate Announcements + Global RSS across ALL 2,400+ NSE EQ stocks
  const [nseOfficialHits, globalRssHits] = await Promise.all([
    scanOfficialNseAnnouncements(allEquities, env, budget),
    scanGlobalRssForNews(allEquities, env, budget)
  ]);

  const preMatchedNewsMap = new Map();
  for (const hit of nseOfficialHits) {
    preMatchedNewsMap.set(hit.symbol, { title: hit.title, link: hit.link, sentiment: hit.sentiment });
  }
  for (const hit of globalRssHits) {
    if (!preMatchedNewsMap.has(hit.symbol)) {
      preMatchedNewsMap.set(hit.symbol, { title: hit.title, link: hit.link, sentiment: hit.sentiment });
    }
  }

  const mergedMap = new Map();

  // 2. Fetch NSE index + Yahoo top gainers/actives + rotating batch of all NSE EQ
  const [indexResult, rotatedResult] = await Promise.all([
    (async () => {
      try {
        const nseList = await fetchFromNSEIndices(indexName, budget);
        if (nseList.length > 0) {
          return { items: nseList, baseLabel: `ALL NSE (${indexName})` };
        }
      } catch (_) {}
      const yahooList = await fetchYahooPositiveGainersPool(budget);
      return { items: yahooList, baseLabel: "ALL NSE EQ (0% to +3%, Drop >= -5%)" };
    })(),
    fetchRotatingNseQuotesViaYahoo(allEquities, budget)
  ]);

  for (const item of indexResult.items) {
    mergedMap.set(item.symbol, item);
  }
  for (const item of rotatedResult.quotes) {
    if (!mergedMap.has(item.symbol)) {
      mergedMap.set(item.symbol, item);
    }
  }

  // 3. Ensure every NSE-announcement / RSS-matched stock has live quote data (1 batched call max)
  const missingNewsSymbols = Array.from(preMatchedNewsMap.keys())
    .filter((sym) => !mergedMap.has(sym));

  if (missingNewsSymbols.length > 0 && budget.used < budget.max) {
    const extraQuotes = await fetchBatchYahooQuotesChunk(missingNewsSymbols.slice(0, BATCH_QUOTE_SIZE), budget);
    for (const q of extraQuotes) {
      if (!mergedMap.has(q.symbol)) {
        mergedMap.set(q.symbol, q);
      }
    }
  }

  // Filter: 0.0% to +3.0% daily gainers AND dropped >= -5.0% from today's high (-5%, -6%, -7%, -8%...)
  const allItems = Array.from(mergedMap.values());
  const stocks = allItems
    .filter((item) => isAllowedEquity(item) && isQualifiedPositiveGainer(item))
    .sort((a, b) => {
      const aHasNews = preMatchedNewsMap.has(a.symbol) ? 1 : 0;
      const bHasNews = preMatchedNewsMap.has(b.symbol) ? 1 : 0;
      if (bHasNews !== aHasNews) return bHasNews - aHasNews;
      return getBelowHighPct(a) - getBelowHighPct(b);
    });

  const universeCount = allEquities.length || allItems.length;
  const sourceLabel = `${indexResult.baseLabel} • Batch ${rotatedResult.batchRange}/${universeCount} NSE EQ`;

  return {
    source: sourceLabel,
    universeCount,
    liveScannedCount: allItems.length,
    nseAnnouncementsMatched: nseOfficialHits.length,
    stocks,
    preMatchedNewsMap
  };
}

function analyzeStock(stock, prevSnap) {
  const ltp = parseCleanNumber(stock.ltp);
  const pct = parseCleanNumber(stock.perChange);
  const open = parseCleanNumber(stock.open_price || ltp);
  const high = parseCleanNumber(stock.high_price || ltp);
  const low = parseCleanNumber(stock.low_price || ltp);
  const vol = parseCleanNumber(stock.trade_quantity);

  const belowHighPct = high > 0 ? ((ltp - high) / high) * 100 : 0;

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

  const isStrongIntradayMove = buyRatio >= 0.55;
  const isIntradayPick =
    ltp >= MIN_PRICE_INR &&
    isHighVol &&
    isStrongIntradayMove &&
    pct >= MIN_PCT_CHANGE;

  const yearHigh = parseCleanNumber(stock.yearHigh);
  const twoHundredDMA = parseCleanNumber(stock.twoHundredDayAvg);
  const pe = parseCleanNumber(stock.trailingPE);
  const mcapCr = parseCleanNumber(stock.marketCapCr);

  const aboveLongTrend =
    (twoHundredDMA > 0 && ltp > twoHundredDMA) ||
    (yearHigh > 0 && ltp >= yearHigh * 0.70) ||
    parseCleanNumber(stock.perChange365d) > 5;

  const healthyFundamentals =
    (mcapCr === 0 || mcapCr >= 500) &&
    (pe === 0 || (pe >= 5 && pe <= 65));

  const isLongTermPick =
    ltp >= MIN_PRICE_INR &&
    aboveLongTrend &&
    healthyFundamentals;

  return { vol, volBadge, flowStatus, ltp, belowHighPct, isHighVol, isIntradayPick, isLongTermPick };
}

function formatStockLine(stock, rank, analysis, newsObj, isStepUpRepeat = false) {
  const sym = escapeHtml(stock.symbol);
  const ltp = parseCleanNumber(stock.ltp).toFixed(2);
  const rawPct = parseCleanNumber(stock.perChange);
  const pctStr = `+${rawPct.toFixed(2)}%`;
  const prevClose = parseCleanNumber(stock.prev_price).toFixed(2);
  const high = parseCleanNumber(stock.high_price || stock.ltp).toFixed(2);
  const low = parseCleanNumber(stock.low_price || stock.ltp).toFixed(2);

  const belowPctVal = analysis.belowHighPct;
  const belowPctStr = belowPctVal < -0.005 ? `${belowPctVal.toFixed(2)}%` : "0.00%";

  let pickTag = "";
  if (analysis.isIntradayPick && analysis.isLongTermPick) {
    pickTag = " ⭐<b>INTRA+LONG</b>";
  } else if (analysis.isIntradayPick) {
    pickTag = " ⭐<b>INTRADAY</b>";
  } else if (analysis.isLongTermPick) {
    pickTag = " 🏛️<b>LONG</b>";
  }

  const hitTag = isStepUpRepeat ? " 🔁<b>HIT</b>" : "";
  const safeTitle = escapeHtml(newsObj.title);

  let newsPart = "";
  if (newsObj.sentiment === "GOOD") {
    newsPart = `🟢 <b>GOOD NEWS</b> • 📰 <a href="${newsObj.link}">${safeTitle} 🔗</a>`;
  } else if (newsObj.sentiment === "BAD") {
    newsPart = `🔴 <b>BAD NEWS</b> • 📰 <a href="${newsObj.link}">${safeTitle} 🔗</a>`;
  } else {
    newsPart = `⚪ <b>NO NEWS</b> • 📊 <a href="${newsObj.link}">${safeTitle} 🔗</a>`;
  }

  return (
    `${rank}. <b>${sym}</b>${pickTag}${hitTag} ₹${ltp} (<b>${pctStr}</b>) | 🔻 Drop from Top: <b>${belowPctStr}</b> | Top:${high} P:${prevClose} L:${low}\n` +
    `   Vol:${formatIndianVol(analysis.vol)}${analysis.volBadge} | ${analysis.flowStatus}\n` +
    `   ${newsPart}\n\n`
  );
}

function normalizeSentTodayMap(rawSentData) {
  if (!rawSentData) return {};
  if (Array.isArray(rawSentData)) {
    const obj = {};
    for (const sym of rawSentData) {
      if (sym) obj[String(sym)] = 0.0;
    }
    return obj;
  }
  if (typeof rawSentData === "object") {
    return { ...rawSentData };
  }
  return {};
}

async function buildTelegramMessages(stocks, prevStateMap = {}, sentTodayMap = {}, label = DEFAULT_INDEX, maxLimit = DEFAULT_LIMIT, preMatchedNewsMap, budget, isManualForce = false) {
  const timeIst = new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    day: "2-digit",
    month: "short"
  });

  const nextStateMap = { ...prevStateMap };
  const updatedSentTodayMap = { ...sentTodayMap };
  const alertedSymbols = [];
  const qualified = [];
  let lookups = 0;

  for (const s of stocks) {
    const analysis = analyzeStock(s, prevStateMap[s.symbol]);
    nextStateMap[s.symbol] = { vol: analysis.vol, ltp: analysis.ltp };

    const pct = parseCleanNumber(s.perChange);
    const hasPrevAlert = Object.prototype.hasOwnProperty.call(sentTodayMap, s.symbol);
    const prevAlertedPct = Number(sentTodayMap[s.symbol] || 0);

    // On scheduled cron runs, avoid repeating same-day alerts unless gain increases by >= +0.50%.
    // On manual /send-now?force=1 test runs, allow re-sending so Telegram always receives the test output.
    if (!isManualForce && hasPrevAlert && pct < prevAlertedPct + PCT_STEP_UP_FOR_REPEAT) {
      continue;
    }

    const hasPreMatched = preMatchedNewsMap.has(s.symbol);
    let newsObj = null;
    if (hasPreMatched || (lookups < MAX_NEWS_LOOKUPS_PER_RUN && budget.used < budget.max)) {
      if (!hasPreMatched) {
        lookups++;
      }
      newsObj = await fetchClassifiedNews(s.symbol, s.companyName, preMatchedNewsMap, budget);
    }

    // Fallback with explicit NO NEWS hint when no recent good/bad news is found
    if (!newsObj && (isManualForce || analysis.isHighVol)) {
      newsObj = {
        title: `NSE Pullback from Top (${analysis.belowHighPct.toFixed(2)}% Below Today High — Check NSE Filings)`,
        link: `https://www.nseindia.com/companies-listing/corporate-filings-announcements?symbol=${encodeURIComponent(s.symbol)}`,
        sentiment: "NONE"
      };
    }

    if (!newsObj) continue;

    qualified.push({
      stock: s,
      analysis,
      newsObj,
      isStepUpRepeat: hasPrevAlert && !isManualForce
    });
    alertedSymbols.push(s.symbol);
    updatedSentTodayMap[s.symbol] = Math.max(prevAlertedPct, Number(pct.toFixed(2)));

    if (qualified.length >= maxLimit) break;
  }

  const mainHeader = `📉 <b>ALL NSE ₹50+ (0% to +3% | -5%+ Drop from Top) [${escapeHtml(label)}]</b> • ${timeIst} IST\n\n`;
  const contHeader = `📉 <b>ALL NSE ₹50+ (0% to +3% | -5%+ Drop from Top) (Cont.)</b> • ${timeIst} IST\n\n`;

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
    qualified.forEach(({ stock, analysis, newsObj, isStepUpRepeat }, idx) => {
      appendBlock(formatStockLine(stock, idx + 1, analysis, newsObj, isStepUpRepeat));
    });
  } else {
    appendBlock(`⚪ No new ₹50+ NSE EQ stocks (0% to +3% gain, >= -5% drop from today top) right now.`);
  }

  if (currentMsg.trim().length > 0) {
    messages.push(currentMsg.trim());
  }

  return {
    messages,
    nextStateMap,
    updatedSentTodayMap,
    alertedSymbols,
    matchedCount: qualified.length
  };
}

async function sendTelegramMessages(env, messages, budget) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return [{ ok: false, error: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in Worker Secrets/Variables" }];
  }
  const tgUrl = new URL(`/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, `https://${TG_HOST}`).toString();
  const results = [];

  for (const text of messages) {
    const res = await safeFetch(
      tgUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: env.TELEGRAM_CHAT_ID,
          text,
          parse_mode: "HTML",
          disable_web_page_preview: true
        })
      },
      budget
    );
    if (res) {
      try {
        results.push(await res.json());
      } catch (_) {}
    } else {
      results.push({ ok: false, error: "Telegram fetch skipped due to subrequest budget" });
    }
  }

  return results;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/send-now") {
      const forceAll = url.searchParams.get("force") === "1";

      if (!forceAll) {
        const locked = await acquireRunLock("global_scan_lock", RUN_LOCK_SECONDS);
        if (!locked) {
          return Response.json({
            status: "skipped",
            reason: "Another scan ran within 30s. Use ?force=1 to bypass."
          });
        }
      }

      const scanBudget = { used: 0, max: 30 };
      const tailBudget = { used: 0, max: 15 };
      try {
        const indexName = url.searchParams.get("index") || DEFAULT_INDEX;
        const limit = Math.min(Number(url.searchParams.get("limit") || DEFAULT_LIMIT), 50);

        const { source, universeCount, liveScannedCount, nseAnnouncementsMatched, stocks, preMatchedNewsMap } = await fetchAllNseCandidates(env, indexName, scanBudget);

        if (!stocks.length) {
          let telegram = [];
          if (forceAll) {
            telegram = await sendTelegramMessages(
              env,
              [`⚪ <b>Test Scan OK</b> • No ₹50+ NSE EQ stocks (0% to +3% gain, >= -5% drop from today top) found in this batch.`],
              tailBudget
            );
          }
          return Response.json({
            status: "empty",
            mode: "all-nse-inr50plus-0to3-drop5plus-from-top",
            source,
            nseUniverseScanned: universeCount,
            liveQuotesScanned: liveScannedCount,
            nseAnnouncementsMatched,
            subrequestsUsed: scanBudget.used + tailBudget.used,
            telegramSent: telegram.length > 0,
            telegram,
            message: "No clean ₹50+ NSE EQ stocks (0% to +3% gain, >= -5% drop from today top) in this batch"
          });
        }

        const todayKey = getTodayISTKey();
        const prevStateMap = (await safeKvGet(env, "prev_snap", tailBudget)) || {};
        const rawSentToday = await safeKvGet(env, todayKey, tailBudget);
        const sentTodayMap = normalizeSentTodayMap(rawSentToday);

        const { messages, nextStateMap, updatedSentTodayMap, alertedSymbols, matchedCount } = await buildTelegramMessages(
          stocks,
          prevStateMap,
          sentTodayMap,
          source,
          limit,
          preMatchedNewsMap,
          scanBudget,
          forceAll
        );

        await safeKvPut(env, "prev_snap", nextStateMap, null, tailBudget);
        if (alertedSymbols.length > 0) {
          await safeKvPut(env, todayKey, updatedSentTodayMap, EQUITY_LIST_TTL_SECONDS, tailBudget);
        }

        let telegram = [];
        if (matchedCount > 0 || forceAll) {
          telegram = await sendTelegramMessages(env, messages, tailBudget);
        }

        return Response.json({
          status: "ok",
          version: "v48-all-nse-inr50plus-0to3-drop5plus-good-bad-nonews",
          mode: "ALL NSE ₹50+ (0% to +3% GAIN | >= -5% DROP FROM TODAY TOP)",
          source,
          nseUniverseScanned: universeCount,
          liveQuotesScanned: liveScannedCount,
          nseAnnouncementsMatched,
          candidatesInRange: stocks.map((s) => `${s.symbol}(+${s.perChange.toFixed(2)}%, TopDrop:${getBelowHighPct(s).toFixed(2)}%, ₹${s.ltp.toFixed(1)})`),
          matchedCount,
          newlyOrStepUpAlerted: alertedSymbols,
          kvBound: Boolean(env.MARKET_KV),
          subrequestsUsed: scanBudget.used + tailBudget.used,
          parts: messages.length,
          telegramSent: matchedCount > 0 || forceAll,
          telegram
        });
      } catch (err) {
        return Response.json({ status: "error", subrequestsUsed: scanBudget.used + tailBudget.used, error: String(err) }, { status: 500 });
      }
    }

    return Response.json({
      status: "ok",
      version: "v48-all-nse-inr50plus-0to3-drop5plus-good-bad-nonews",
      mode: "ALL NSE ₹50+ (0% to +3% GAIN | >= -5% DROP FROM TODAY TOP)",
      defaultIndex: DEFAULT_INDEX,
      kvBound: Boolean(env.MARKET_KV),
      usage: "/send-now or /send-now?force=1"
    });
  },

  async scheduled(event, env, ctx) {
    if (!isMarketOpenIST()) return;

    ctx.waitUntil(
      (async () => {
        const locked = await acquireRunLock("global_scan_lock", RUN_LOCK_SECONDS);
        if (!locked) return;

        const scanBudget = { used: 0, max: 30 };
        const tailBudget = { used: 0, max: 15 };
        try {
          const { source, stocks, preMatchedNewsMap } = await fetchAllNseCandidates(env, DEFAULT_INDEX, scanBudget);

          if (stocks.length) {
            const todayKey = getTodayISTKey();
            const prevStateMap = (await safeKvGet(env, "prev_snap", tailBudget)) || {};
            const rawSentToday = await safeKvGet(env, todayKey, tailBudget);
            const sentTodayMap = normalizeSentTodayMap(rawSentToday);

            const { messages, nextStateMap, updatedSentTodayMap, alertedSymbols, matchedCount } = await buildTelegramMessages(
              stocks,
              prevStateMap,
              sentTodayMap,
              source,
              DEFAULT_LIMIT,
              preMatchedNewsMap,
              scanBudget,
              false
            );

            await safeKvPut(env, "prev_snap", nextStateMap, null, tailBudget);
            if (alertedSymbols.length > 0) {
              await safeKvPut(env, todayKey, updatedSentTodayMap, EQUITY_LIST_TTL_SECONDS, tailBudget);
            }

            if (matchedCount > 0) {
              await sendTelegramMessages(env, messages, tailBudget);
            }
          }
        } catch (err) {
          console.error("Cron run failed:", err);
        }
      })()
    );
  }
};
