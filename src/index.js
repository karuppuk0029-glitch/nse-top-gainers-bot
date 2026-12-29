const DEFAULT_INDEX = "NIFTY TOTAL MARKET";
const DEFAULT_LIMIT = 50;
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

function mapNSEItem(item) {
  return {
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
  };
}

function mapYahooQuote(q) {
  return {
    symbol: q.symbol.replace(/\.NS$/i, ""),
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

async function fetchFromNSEIndices(indexName = DEFAULT_INDEX) {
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
  const list = (json?.data || [])
    .filter((item) => item?.priority !== 1 && isAllowedEquity(item))
    .map(mapNSEItem);

  const gainers = list
    .filter((item) => item.perChange > 0)
    .sort((a, b) => b.perChange - a.perChange);

  const losers = list
    .filter((item) => item.perChange < 0)
    .sort((a, b) => a.perChange - b.perChange);

  return { gainers, losers };
}

async function fetchYahooCustomScreener(sortType = "DESC", operator = "gt") {
  const customUrl = new URL("/v1/finance/screener", `https://${YAHOO_HOST}`);
  customUrl.searchParams.set("formatted", "false");
  customUrl.searchParams.set("lang", "en-IN");
  customUrl.searchParams.set("region", "IN");

  const res = await fetch(customUrl.toString(), {
    method: "POST",
    headers: {
      "User-Agent": BROWSER_HEADERS["User-Agent"],
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    body: JSON.stringify({
      size: 100,
      offset: 0,
      sortField: "percentchange",
      sortType,
      quoteType: "EQUITY",
      query: {
        operator: "AND",
        operands: [
          { operator: "eq", operands: ["region", "in"] },
          { operator: "eq", operands: ["exchange", "NSI"] },
          { operator, operands: ["percentchange", 0] }
        ]
      }
    })
  });

  if (!res.ok) throw new Error(`Yahoo custom screener HTTP ${res.status}`);
  const json = await res.json();
  const quotes = json?.finance?.result?.[0]?.quotes || [];

  return quotes
    .filter((q) => String(q?.symbol || "").endsWith(".NS"))
    .map(mapYahooQuote)
    .filter((item) => isAllowedEquity(item));
}

async function fetchFromYahooIndia() {
  const [gainersRes, losersRes] = await Promise.allSettled([
    fetchYahooCustomScreener("DESC", "gt"),
    fetchYahooCustomScreener("ASC", "lt")
  ]);

  let gainers = gainersRes.status === "fulfilled" ? gainersRes.value : [];
  let losers = losersRes.status === "fulfilled" ? losersRes.value : [];

  if (!gainers.length) {
    const yahooUrl = new URL("/v1/finance/screener/predefined/saved", `https://${YAHOO_HOST}`);
    yahooUrl.searchParams.set("formatted", "false");
    yahooUrl.searchParams.set("lang", "en-IN");
    yahooUrl.searchParams.set("region", "IN");
    yahooUrl.searchParams.set("scrIds", "day_gainers_in");
    yahooUrl.searchParams.set("count", "150");

    const res = await fetch(yahooUrl.toString(), {
      headers: {
        "User-Agent": BROWSER_HEADERS["User-Agent"],
        "Accept": "application/json"
      }
    });

    if (res.ok) {
      const json = await res.json();
      const quotes = json?.finance?.result?.[0]?.quotes || [];
      gainers = quotes
        .filter((q) => String(q?.symbol || "").endsWith(".NS"))
        .map(mapYahooQuote)
        .filter((item) => isAllowedEquity(item) && item.perChange > 0);
    }
  }

  gainers.sort((a, b) => b.perChange - a.perChange);
  losers.sort((a, b) => a.perChange - b.perChange);

  return { gainers, losers };
}

async function fetchLatestStockNews(symbol) {
  const fallbackSearchUrl = new URL("/search", `https://${GOOGLE_NEWS_HOST}`);
  fallbackSearchUrl.searchParams.set("q", `${symbol} NSE share news`);
  fallbackSearchUrl.searchParams.set("hl", "en-IN");
  fallbackSearchUrl.searchParams.set("gl", "IN");
  fallbackSearchUrl.searchParams.set("ceid", "IN:en");

  try {
    const rssUrl = new URL("/rss/search", `https://${GOOGLE_NEWS_HOST}`);
    rssUrl.searchParams.set("q", `${symbol} NSE stock`);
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
      const itemMatch = xml.match(/<item>([\s\S]*?)<\/item>/i);
      if (itemMatch) {
        const block = itemMatch[1];
        const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
        if (titleMatch && linkMatch) {
          const cleanTitle = decodeXmlEntities(titleMatch[1]).replace(/\s+-\s+[^-]+$/, "").trim();
          const cleanLink = decodeXmlEntities(linkMatch[1]).trim();
          if (cleanTitle && cleanLink.startsWith("http")) {
            const shortTitle = cleanTitle.length > 36 ? `${cleanTitle.slice(0, 33)}...` : cleanTitle;
            return { title: shortTitle, link: cleanLink };
          }
        }
      }
    }
  } catch (e) {
    // Fall through to Yahoo search
  }

  try {
    const searchUrl = new URL("/v1/finance/search", `https://${YAHOO_HOST}`);
    searchUrl.searchParams.set("q", `${symbol}.NS`);
    searchUrl.searchParams.set("newsCount", "1");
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
        return { title: shortTitle, link: String(topItem.link).trim() };
      }
    }
  } catch (e) {
    // Fall through to guaranteed link
  }

  return { title: `${symbol} News`, link: fallbackSearchUrl.toString() };
}

async function fetchMarketMovers(indexName = DEFAULT_INDEX) {
  try {
    const nseData = await fetchFromNSEIndices(indexName);
    if (nseData.gainers.length > 0 || nseData.losers.length > 0) {
      return { source: `NSE ${indexName}`, gainers: nseData.gainers, losers: nseData.losers };
    }
  } catch (err) {
    console.warn("Primary NSE blocked/failed, switching to Yahoo fallback:", err.message);
  }

  const fallbackData = await fetchFromYahooIndia();
  return { source: "NSE via Yahoo Feed", gainers: fallbackData.gainers, losers: fallbackData.losers };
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

async function buildSingleMessage(gainers, losers, prevStateMap = {}, label = DEFAULT_INDEX, maxLimit = DEFAULT_LIMIT) {
  const timeIst = new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    day: "2-digit",
    month: "short"
  });

  const nextStateMap = {};
  const perSideLimit = Math.max(5, Math.floor(maxLimit / 2));

  const filterQualified = (list) => {
    const qualified = [];
    for (const s of list) {
      const analysis = analyzeStock(s, prevStateMap[s.symbol]);
      nextStateMap[s.symbol] = { vol: analysis.vol, ltp: analysis.ltp };
      if (analysis.isIntradayPick || analysis.isLongTermPick) {
        qualified.push({ stock: s, analysis });
      }
      if (qualified.length >= perSideLimit) break;
    }
    return qualified;
  };

  const qualifiedGainers = filterQualified(gainers);
  const qualifiedLosers = filterQualified(losers);

  const allTargets = [...qualifiedGainers, ...qualifiedLosers].map((item) => item.stock.symbol);
  const uniqueSymbols = [...new Set(allTargets)].slice(0, 25);

  const newsMap = new Map();
  const newsResults = await Promise.all(
    uniqueSymbols.map(async (sym) => ({
      symbol: sym,
      news: await fetchLatestStockNews(sym)
    }))
  );
  for (const item of newsResults) {
    if (item.news) {
      newsMap.set(item.symbol, item.news);
    }
  }

  const header = `📊 <b>NSE Intraday & Long-Term Movers [${escapeHtml(label)}]</b> • ${timeIst} IST\n\n`;
  const maxBodyChars = 4080 - header.length;
  let body = "";

  if (qualifiedGainers.length > 0) {
    body += `🟢 <b>TOP GAINERS (+%)</b>\n`;
    qualifiedGainers.forEach(({ stock, analysis }, idx) => {
      const line = formatStockLine(stock, idx + 1, analysis, newsMap);
      if (body.length + line.length <= maxBodyChars) {
        body += line;
      }
    });
  }

  if (qualifiedLosers.length > 0) {
    const sectionHeader = qualifiedGainers.length > 0 ? `\n🔴 <b>TOP DECREASERS (-%)</b>\n` : `🔴 <b>TOP DECREASERS (-%)</b>\n`;
    if (body.length + sectionHeader.length <= maxBodyChars) {
      body += sectionHeader;
    }
    qualifiedLosers.forEach(({ stock, analysis }, idx) => {
      const line = formatStockLine(stock, idx + 1, analysis, newsMap);
      if (body.length + line.length <= maxBodyChars) {
        body += line;
      }
    });
  }

  if (!qualifiedGainers.length && !qualifiedLosers.length) {
    body = `⚪ No stocks currently meet the <b>INTRADAY</b> or <b>LONG</b> criteria.`;
  }

  const fullText = (header + body).slice(0, 4090);
  return {
    messages: [fullText],
    nextStateMap,
    newsAttached: newsMap.size,
    gainersCount: qualifiedGainers.length,
    losersCount: qualifiedLosers.length
  };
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
        const limit = Math.min(Number(url.searchParams.get("limit") || DEFAULT_LIMIT), 50);
        const { source, gainers, losers } = await fetchMarketMovers(indexName);

        if (!gainers.length && !losers.length) {
          return Response.json({ status: "empty", source, message: "No clean EQ movers returned" });
        }

        const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
        const { messages, nextStateMap, newsAttached, gainersCount, losersCount } = await buildSingleMessage(
          gainers,
          losers,
          prevStateMap,
          source,
          limit
        );

        if (env.MARKET_KV) {
          await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
        }

        const telegram = await sendTelegramMessages(env, messages);
        return Response.json({
          status: "ok",
          version: "v15-buy-left-sell-right-colors",
          source,
          gainersMatched: gainersCount,
          losersMatched: losersCount,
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
      version: "v15-buy-left-sell-right-colors",
      defaultIndex: DEFAULT_INDEX,
      defaultLimit: DEFAULT_LIMIT,
      usage: "/send-now"
    });
  },

  async scheduled(event, env, ctx) {
    if (!isMarketOpenIST()) return;

    ctx.waitUntil(
      (async () => {
        try {
          const { source, gainers, losers } = await fetchMarketMovers(DEFAULT_INDEX);
          if (gainers.length || losers.length) {
            const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
            const { messages, nextStateMap, gainersCount, losersCount } = await buildSingleMessage(
              gainers,
              losers,
              prevStateMap,
              source,
              DEFAULT_LIMIT
            );

            if (env.MARKET_KV) {
              await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
            }

            if (gainersCount > 0 || losersCount > 0) {
              await sendTelegramMessages(env, messages);
            }
          }
        } catch (err) {
          console.error("Cron run failed:", err);
        }
      })()
    );
  }
};
