const DEFAULT_INDEX = "NIFTY TOTAL MARKET";
const DEFAULT_LIMIT = 30;
const MIN_PRICE = 100; // Skip stocks below ₹100
const MAX_PRICE = 700; // Skip stocks above ₹700
const HIGH_VOL_THRESHOLD = 500000;

const BLOCKED_SERIES = new Set([
  "BE", "BL", "BT", "BZ", "GC", "IL", "IQ", "IT",
  "N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "NO",
  "P1", "P2", "RR", "SM", "ST", "SZ", "W1", "Y1"
]);

const NSE_HOST = "www.nseindia.com";
const YAHOO_HOST = "query1.finance.yahoo.com";
const GOOGLE_NEWS_HOST = "news.google.com";
const TG_HOST = "api.telegram.org";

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

// Check if published TODAY or YESTERDAY in IST (Asia/Kolkata)
function getTodayOrYesterdayLabelIST(pubDateMs) {
  if (!pubDateMs || Number.isNaN(pubDateMs)) return null;

  const now = new Date();
  const todayStr = now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const yesterdayStr = yesterday.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

  const pubStr = new Date(pubDateMs).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

  if (pubStr === todayStr) return "Today";
  if (pubStr === yesterdayStr) return "Yesterday";
  return null;
}

function isAllowedEquity(item) {
  const symbol = String(item?.symbol || "").trim().toUpperCase();
  if (!symbol || symbol.includes(" ")) return false;
  if (/-(ST|SM|BE|BL|BT|BZ|RR|NO|N\d|P\d|W\d|Y\d)$/i.test(symbol)) return false;

  const series = String(item?.series || item?.meta?.series || "EQ").trim().toUpperCase();
  if (BLOCKED_SERIES.has(series) || series !== "EQ") return false;

  return true;
}

function isAllowedPriceRange(ltp) {
  return ltp >= MIN_PRICE && ltp <= MAX_PRICE;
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

async function fetchFromNSEIndices(maxCount, indexName = DEFAULT_INDEX) {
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

  const apiUrl = new URL("/api/equity-stockIndices", `https://${NSE_HOST}`);
  apiUrl.searchParams.set("index", indexName);

  const res = await fetch(apiUrl.toString(), {
    headers: { ...BROWSER_HEADERS, Cookie: cookieHeader }
  });

  if (!res.ok) throw new Error(`NSE 403/HTTP ${res.status}`);

  const json = await res.json();
  const list = json?.data || [];

  return list
    .filter((item) => {
      const ltp = parseCleanNumber(item.lastPrice);
      return (
        item?.priority !== 1 &&
        isAllowedEquity(item) &&
        isAllowedPriceRange(ltp) &&
        parseCleanNumber(item.pChange) > 0
      );
    })
    .map((item) => ({
      symbol: item.symbol,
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
    }))
    .sort((a, b) => b.perChange - a.perChange)
    .slice(0, maxCount);
}

async function fetchFromYahooIndia(maxCount) {
  const yahooUrl = new URL("/v1/finance/screener/predefined/saved", `https://${YAHOO_HOST}`);
  yahooUrl.searchParams.set("formatted", "false");
  yahooUrl.searchParams.set("lang", "en-IN");
  yahooUrl.searchParams.set("region", "IN");
  yahooUrl.searchParams.set("scrIds", "day_gainers_in");
  yahooUrl.searchParams.set("count", "200");

  const res = await fetch(yahooUrl.toString(), {
    headers: {
      "User-Agent": BROWSER_HEADERS["User-Agent"],
      "Accept": "application/json"
    }
  });

  if (!res.ok) throw new Error(`Yahoo fallback HTTP ${res.status}`);

  const json = await res.json();
  let quotes = json?.finance?.result?.[0]?.quotes || [];

  if (quotes.length < 100) {
    try {
      const customUrl = new URL("/v1/finance/screener", `https://${YAHOO_HOST}`);
      customUrl.searchParams.set("formatted", "false");
      customUrl.searchParams.set("lang", "en-IN");
      customUrl.searchParams.set("region", "IN");

      const customRes = await fetch(customUrl.toString(), {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_HEADERS["User-Agent"],
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          size: 150,
          offset: 0,
          sortField: "percentchange",
          sortType: "DESC",
          quoteType: "EQUITY",
          query: {
            operator: "AND",
            operands: [
              { operator: "eq", operands: ["region", "in"] },
              { operator: "eq", operands: ["exchange", "NSI"] },
              { operator: "gt", operands: ["percentchange", 0] },
              { operator: "btwn", operands: ["intradayprice", MIN_PRICE, MAX_PRICE] }
            ]
          }
        })
      });

      if (customRes.ok) {
        const customJson = await customRes.json();
        const customQuotes = customJson?.finance?.result?.[0]?.quotes || [];
        if (customQuotes.length > 0) {
          quotes = [...quotes, ...customQuotes];
        }
      }
    } catch (e) {
      console.warn("Custom Yahoo screener fallback skipped:", e.message);
    }
  }

  const uniqueMap = new Map();
  for (const q of quotes) {
    if (!String(q?.symbol || "").endsWith(".NS")) continue;
    const sym = q.symbol.replace(/\.NS$/i, "");
    if (uniqueMap.has(sym)) continue;

    const mapped = {
      symbol: sym,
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

    if (isAllowedEquity(mapped) && isAllowedPriceRange(mapped.ltp) && mapped.perChange > 0) {
      uniqueMap.set(sym, mapped);
    }
  }

  return Array.from(uniqueMap.values())
    .sort((a, b) => b.perChange - a.perChange)
    .slice(0, maxCount);
}

// Fetch news published TODAY or YESTERDAY in IST for any stock
async function fetchTodayOrYesterdayNews(symbol) {
  // 1. Google News India RSS (`when:2d`) + exact IST Today/Yesterday check
  try {
    const rssUrl = new URL("/rss/search", `https://${GOOGLE_NEWS_HOST}`);
    rssUrl.searchParams.set("q", `${symbol} NSE stock when:2d`);
    rssUrl.searchParams.set("hl", "en-IN");
    rssUrl.searchParams.set("gl", "IN");
    rssUrl.searchParams.set("ceid", "IN:en");

    const res = await fetch(rssUrl.toString(), {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/rss+xml, application/xml, text/xml"
      }
    });

    if (res.ok) {
      const xml = await res.text();
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];

      for (const match of items) {
        const block = match[1];
        const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
        const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);

        if (titleMatch && linkMatch && pubMatch) {
          const pubMs = Date.parse(pubMatch[1].trim());
          const dayLabel = getTodayOrYesterdayLabelIST(pubMs);
          if (!dayLabel) continue;

          const cleanTitle = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
          const cleanLink = decodeXmlEntities(linkMatch[1]).trim();

          if (cleanTitle && cleanLink.startsWith("http")) {
            const shortTitle = cleanTitle.length > 28 ? `${cleanTitle.slice(0, 25)}...` : cleanTitle;
            return { title: `${shortTitle} (${dayLabel})`, link: cleanLink };
          }
        }
      }
    }
  } catch (e) {
    // Fall through to Yahoo Search check
  }

  // 2. Yahoo Finance Search API with strict Today/Yesterday IST check
  try {
    const searchUrl = new URL("/v1/finance/search", `https://${YAHOO_HOST}`);
    searchUrl.searchParams.set("q", `${symbol}.NS`);
    searchUrl.searchParams.set("newsCount", "3");
    searchUrl.searchParams.set("quotesCount", "0");

    const res = await fetch(searchUrl.toString(), {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/json"
      }
    });

    if (res.ok) {
      const json = await res.json();
      const newsList = json?.news || [];
      for (const item of newsList) {
        const pubMs = Number(item.providerPublishTime || 0) * 1000;
        const dayLabel = getTodayOrYesterdayLabelIST(pubMs);
        if (!dayLabel) continue;

        if (item?.title && item?.link) {
          const title = String(item.title).trim();
          const shortTitle = title.length > 28 ? `${title.slice(0, 25)}...` : title;
          return { title: `${shortTitle} (${dayLabel})`, link: String(item.link).trim() };
        }
      }
    }
  } catch (e) {
    // Ignore errors
  }

  return null;
}

async function fetchTopGainers(maxCount = DEFAULT_LIMIT, indexName = DEFAULT_INDEX) {
  try {
    const nseList = await fetchFromNSEIndices(maxCount, indexName);
    if (nseList.length > 0) {
      return { source: `NSE ${indexName}`, gainers: nseList };
    }
  } catch (err) {
    console.warn("Primary NSE blocked/failed, switching to Yahoo fallback:", err.message);
  }

  const fallbackList = await fetchFromYahooIndia(maxCount);
  return { source: "NSE via Yahoo Feed", gainers: fallbackList };
}

function analyzeStock(stock, prevSnap) {
  const ltp = parseCleanNumber(stock.ltp);
  const pct = parseCleanNumber(stock.perChange);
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
      flowStatus = `Sell▲🔴(+${formatIndianVol(deltaVol)}) Buy▼🔴`;
    } else {
      flowStatus = isBuyDominant ? "Buy▲🟢 Sell▼🔴" : "Sell▲🔴 Buy▼🔴";
    }
  } else {
    flowStatus = isBuyDominant ? "Buy▲🟢 Sell▼🔴" : "Sell▲🔴 Buy▼🔴";
  }

  const isIntradayPick =
    ltp >= MIN_PRICE &&
    ltp <= MAX_PRICE &&
    isHighVol &&
    buyRatio >= 0.60 &&
    pct >= 5.0 &&
    pct <= 16.0;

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
    ltp >= MIN_PRICE &&
    ltp <= MAX_PRICE &&
    isHighVol &&
    aboveLongTrend &&
    healthyFundamentals;

  return { vol, volBadge, flowStatus, ltp, isIntradayPick, isLongTermPick };
}

async function buildSingleMessage(gainers, prevStateMap = {}, label = DEFAULT_INDEX) {
  const timeIst = new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    day: "2-digit",
    month: "short"
  });

  const nextStateMap = {};
  const analyzedItems = [];

  gainers.forEach((s, idx) => {
    const rank = idx + 1;
    const analysis = analyzeStock(s, prevStateMap[s.symbol]);
    nextStateMap[s.symbol] = { vol: analysis.vol, ltp: analysis.ltp };
    analyzedItems.push({ stock: s, rank, analysis });
  });

  // Check Today/Yesterday news across ALL filtered stocks (up to 25)
  const newsMap = new Map();
  const newsResults = await Promise.all(
    analyzedItems.slice(0, 25).map(async ({ stock }) => ({
      symbol: stock.symbol,
      news: await fetchTodayOrYesterdayNews(stock.symbol)
    }))
  );
  for (const item of newsResults) {
    if (item.news) {
      newsMap.set(item.symbol, item.news);
    }
  }

  const header = `🟢 <b>NSE ₹${MIN_PRICE}–₹${MAX_PRICE} Top Gainers [${escapeHtml(label)}]</b> • ${timeIst} IST\n\n`;
  const maxBodyChars = 4080 - header.length;

  let body = "";
  for (const { stock: s, rank, analysis } of analyzedItems) {
    const sym = escapeHtml(s.symbol);
    const ltp = parseCleanNumber(s.ltp).toFixed(2);
    const pct = parseCleanNumber(s.perChange).toFixed(2);
    const prevClose = parseCleanNumber(s.prev_price).toFixed(2);
    const high = parseCleanNumber(s.high_price || s.ltp).toFixed(2);
    const low = parseCleanNumber(s.low_price || s.ltp).toFixed(2);

    let pickTag = "";
    if (analysis.isIntradayPick && analysis.isLongTermPick) {
      pickTag = " ⭐<b>INTRA+LONG</b>";
    } else if (analysis.isIntradayPick) {
      pickTag = " ⭐<b>INTRADAY</b>";
    } else if (analysis.isLongTermPick) {
      pickTag = " 🏛️<b>LONG</b>";
    }

    let newsPart = "";
    const stockNews = newsMap.get(s.symbol);
    if (stockNews && stockNews.title && stockNews.link) {
      const safeTitle = escapeHtml(stockNews.title);
      newsPart = ` | 📰 <a href="${stockNews.link}">${safeTitle} 🔗</a>`;
    }

    const line =
      `${rank}. <b>${sym}</b>${pickTag} ₹${ltp} (<b>+${pct}%</b>) | P:${prevClose} H:${high} L:${low}\n` +
      `   Vol:${formatIndianVol(analysis.vol)}${analysis.volBadge} | ${analysis.flowStatus}${newsPart}\n`;

    if (body.length + line.length <= maxBodyChars) {
      body += line;
    }
  }

  const fullText = (header + body).slice(0, 4090);
  return { messages: [fullText], nextStateMap, newsAttached: newsMap.size };
}

async function sendTelegramMessages(env, messages) {
  const tgUrl = new URL(`/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, `https://${TG_HOST}`).toString();
  const results = [];

  for (const text of messages) {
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
      try {
        const indexName = url.searchParams.get("index") || DEFAULT_INDEX;
        const limit = Math.min(Number(url.searchParams.get("limit") || DEFAULT_LIMIT), 30);
        const { source, gainers } = await fetchTopGainers(limit, indexName);

        if (!gainers.length) {
          return Response.json({
            status: "empty",
            source,
            priceRange: `₹${MIN_PRICE}-₹${MAX_PRICE}`,
            message: "No clean EQ gainers in ₹100–₹700 range"
          });
        }

        const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
        const { messages, nextStateMap, newsAttached } = await buildSingleMessage(gainers, prevStateMap, source);

        if (env.MARKET_KV) {
          await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
        }

        const telegram = await sendTelegramMessages(env, messages);
        return Response.json({
          status: "ok",
          version: "v16-price-100-700-all-news-2d",
          source,
          priceRange: `₹${MIN_PRICE}-₹${MAX_PRICE}`,
          count: gainers.length,
          newsAttached,
          parts: messages.length,
          telegram
        });
      } catch (err) {
        return Response.json({ status: "error", error: String(err) }, { status: 500 });
      }
    }

    return Response.json({
      status: "ok",
      version: "v16-price-100-700-all-news-2d",
      defaultIndex: DEFAULT_INDEX,
      priceRange: `₹${MIN_PRICE}-₹${MAX_PRICE}`,
      newsFilter: "TODAY_AND_YESTERDAY_IST_ALL_STOCKS",
      usage: "/send-now"
    });
  },

  async scheduled(event, env, ctx) {
    if (!isMarketOpenIST()) return;

    ctx.waitUntil(
      (async () => {
        try {
          const { source, gainers } = await fetchTopGainers(DEFAULT_LIMIT, DEFAULT_INDEX);
          if (gainers.length) {
            const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
            const { messages, nextStateMap } = await buildSingleMessage(gainers, prevStateMap, source);

            if (env.MARKET_KV) {
              await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
            }

            await sendTelegramMessages(env, messages);
          }
        } catch (err) {
          console.error("Cron run failed:", err);
        }
      })()
    );
  }
};
