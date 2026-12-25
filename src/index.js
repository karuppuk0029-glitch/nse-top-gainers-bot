const DEFAULT_INDEX = "NIFTY TOTAL MARKET";
const DEFAULT_LIMIT = 50; // Sends Ranks 1 to 50 clean EQ gainers
const CHUNK_SIZE = 15;    // 15 stocks per message (~2,300 chars) so HTML never truncates at byte 4096
const HIGH_VOL_THRESHOLD = 500000; // 5 Lakh shares = High Volume (🟢), below = Low Volume (🔴)

const BLOCKED_SERIES = new Set([
  "BE", "BL", "BT", "BZ", "GC", "IL", "IQ", "IT",
  "N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "NO",
  "P1", "P2", "RR", "SM", "ST", "SZ", "W1", "Y1"
]);

const NSE_HOST = "www.nseindia.com";
const YAHOO_HOST = "query1.finance.yahoo.com";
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

function parseCleanNumber(val) {
  if (val === null || val === undefined) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const cleaned = String(val).replace(/,/g, "").trim();
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : 0;
}

function isAllowedEquity(item) {
  const symbol = String(item?.symbol || "").trim().toUpperCase();
  if (!symbol || symbol.includes(" ")) return false;

  // Block suffixed symbols (-ST, -SM, -BE, -BL, -BT, -BZ, -RR, -NO, -N3, etc.) while keeping BAJAJ-AUTO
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

// Primary Source: NSE equity-stockIndices (750 stocks -> Ranks 1 to 50 clean EQ gainers + real volume)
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
    .filter((item) => item?.priority !== 1 && isAllowedEquity(item) && parseCleanNumber(item.pChange) > 0)
    .map((item) => ({
      symbol: item.symbol,
      ltp: parseCleanNumber(item.lastPrice),
      perChange: parseCleanNumber(item.pChange),
      prev_price: parseCleanNumber(item.previousClose),
      open_price: parseCleanNumber(item.open || item.lastPrice),
      high_price: parseCleanNumber(item.dayHigh || item.lastPrice),
      low_price: parseCleanNumber(item.dayLow || item.lastPrice),
      trade_quantity: parseCleanNumber(item.totalTradedVolume)
    }))
    .sort((a, b) => b.perChange - a.perChange)
    .slice(0, maxCount);
}

// Fallback Source: Yahoo Finance India Top Gainers (Combines day_gainers_in + NSI POST screener to guarantee 1 to 50)
async function fetchFromYahooIndia(maxCount) {
  const yahooUrl = new URL("/v1/finance/screener/predefined/saved", `https://${YAHOO_HOST}`);
  yahooUrl.searchParams.set("formatted", "false");
  yahooUrl.searchParams.set("lang", "en-IN");
  yahooUrl.searchParams.set("region", "IN");
  yahooUrl.searchParams.set("scrIds", "day_gainers_in");
  yahooUrl.searchParams.set("count", "250");

  const res = await fetch(yahooUrl.toString(), {
    headers: {
      "User-Agent": BROWSER_HEADERS["User-Agent"],
      "Accept": "application/json"
    }
  });

  if (!res.ok) throw new Error(`Yahoo fallback HTTP ${res.status}`);

  const json = await res.json();
  let quotes = json?.finance?.result?.[0]?.quotes || [];

  // Query Yahoo's NSE (NSI) equity screener directly to guarantee 50+ gainers when day_gainers_in caps at 30
  if (quotes.length < maxCount + 25) {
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
              { operator: "gt", operands: ["percentchange", 0] }
            ]
          }
        })
      });

      if (customRes.ok) {
        const customJson = await customRes.json();
        const customQuotes = customJson?.finance?.result?.[0]?.quotes || [];
        if (customQuotes.length > quotes.length) {
          quotes = customQuotes;
        }
      }
    } catch (e) {
      console.warn("Custom Yahoo screener fallback skipped:", e.message);
    }
  }

  return quotes
    .filter((q) => String(q?.symbol || "").endsWith(".NS"))
    .map((q) => ({
      symbol: q.symbol.replace(/\.NS$/i, ""),
      series: "EQ",
      ltp: parseCleanNumber(q.regularMarketPrice),
      perChange: parseCleanNumber(q.regularMarketChangePercent),
      prev_price: parseCleanNumber(q.regularMarketPreviousClose),
      open_price: parseCleanNumber(q.regularMarketOpen || q.regularMarketPrice),
      high_price: parseCleanNumber(q.regularMarketDayHigh || q.regularMarketPrice),
      low_price: parseCleanNumber(q.regularMarketDayLow || q.regularMarketPrice),
      trade_quantity: parseCleanNumber(q.regularMarketVolume)
    }))
    .filter((item) => isAllowedEquity(item) && item.perChange > 0)
    .sort((a, b) => b.perChange - a.perChange)
    .slice(0, maxCount);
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

function analyzeVolumeAndFlow(stock, prevSnap) {
  const ltp = parseCleanNumber(stock.ltp);
  const open = parseCleanNumber(stock.open_price || ltp);
  const high = parseCleanNumber(stock.high_price || ltp);
  const low = parseCleanNumber(stock.low_price || ltp);
  const vol = parseCleanNumber(stock.trade_quantity);

  const isHighVol = vol >= HIGH_VOL_THRESHOLD;
  const volBadge = isHighVol ? "🟢 High Vol" : "🔴 Low Vol";

  const range = high - low;
  const buyRatio = range > 0 ? (ltp - low) / range : (ltp >= open ? 0.75 : 0.25);
  const buyVol = Math.round(vol * buyRatio);
  const sellVol = Math.max(0, vol - buyVol);

  let flowStatus = "";
  if (prevSnap && prevSnap.vol > 0) {
    const deltaVol = Math.max(0, vol - prevSnap.vol);
    const priceUp = ltp >= prevSnap.ltp;

    if (priceUp && deltaVol > 0) {
      flowStatus = `Buy ▲ 🟢 (+${deltaVol.toLocaleString("en-IN")}) | Sell ▼ 🔴`;
    } else if (!priceUp && deltaVol > 0) {
      flowStatus = `Sell ▲ 🔴 (+${deltaVol.toLocaleString("en-IN")}) | Buy ▼ 🔴`;
    } else {
      flowStatus = buyVol >= sellVol ? "Buy ▲ 🟢 | Sell ▼ 🔴" : "Sell ▲ 🔴 | Buy ▼ 🔴";
    }
  } else {
    if (buyVol >= sellVol) {
      flowStatus = `Buy ▲ 🟢 (${Math.round(buyRatio * 100)}%) | Sell ▼ 🔴 (${Math.round((1 - buyRatio) * 100)}%)`;
    } else {
      flowStatus = `Sell ▲ 🔴 (${Math.round((1 - buyRatio) * 100)}%) | Buy ▼ 🔴 (${Math.round(buyRatio * 100)}%)`;
    }
  }

  return { vol, volBadge, flowStatus, ltp };
}

function buildMessages(gainers, prevStateMap = {}, label = DEFAULT_INDEX, chunkSize = CHUNK_SIZE) {
  const timeIst = new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    day: "2-digit",
    month: "short"
  });

  const messages = [];
  const nextStateMap = {};
  const totalPages = Math.ceil(gainers.length / chunkSize);

  for (let i = 0; i < gainers.length; i += chunkSize) {
    const chunk = gainers.slice(i, i + chunkSize);
    const page = Math.floor(i / chunkSize) + 1;
    const startRank = i + 1;
    const endRank = i + chunk.length;

    let text = `🟢 <b>NSE Top 1–${gainers.length} Gainers (#${startRank}–#${endRank}) [${escapeHtml(label)}] (${page}/${totalPages})</b> • ${timeIst} IST\n\n`;

    chunk.forEach((s, idx) => {
      const rank = i + idx + 1;
      const sym = escapeHtml(s.symbol);
      const ltp = parseCleanNumber(s.ltp).toFixed(2);
      const pct = parseCleanNumber(s.perChange).toFixed(2);
      const prevClose = parseCleanNumber(s.prev_price).toFixed(2);
      const netChange = (parseCleanNumber(s.ltp) - parseCleanNumber(s.prev_price)).toFixed(2);
      const high = parseCleanNumber(s.high_price || s.ltp).toFixed(2);
      const low = parseCleanNumber(s.low_price || s.ltp).toFixed(2);

      const analysis = analyzeVolumeAndFlow(s, prevStateMap[s.symbol]);
      nextStateMap[s.symbol] = { vol: analysis.vol, ltp: analysis.ltp };

      const block =
        `${rank}. <b>${sym}</b> | <b>₹${ltp}</b> (+₹${netChange} / <b>+${pct}%</b>)\n` +
        `   Prev: ₹${prevClose} | H: ₹${high} | L: ₹${low}\n` +
        `   Vol: <b>${analysis.vol.toLocaleString("en-IN")}</b> (${analysis.volBadge}) | ${analysis.flowStatus}\n`;

      if (text.length + block.length > 3800) {
        messages.push(text);
        text = `🟢 <b>NSE Top 1–${gainers.length} Gainers (cont.)</b> • ${timeIst} IST\n\n` + block;
      } else {
        text += block;
      }
    });

    if (text.trim()) {
      messages.push(text);
    }
  }

  return { messages, nextStateMap };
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
        const limit = Math.min(Number(url.searchParams.get("limit") || DEFAULT_LIMIT), 200);
        const { source, gainers } = await fetchTopGainers(limit, indexName);

        if (!gainers.length) {
          return Response.json({ status: "empty", source, message: "No clean EQ gainers returned" });
        }

        const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
        const { messages, nextStateMap } = buildMessages(gainers, prevStateMap, source, CHUNK_SIZE);

        if (env.MARKET_KV) {
          await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
        }

        const telegram = await sendTelegramMessages(env, messages);
        return Response.json({ status: "ok", version: "v4-ranks-1-to-50", source, count: gainers.length, parts: messages.length, telegram });
      } catch (err) {
        return Response.json({ status: "error", error: String(err) }, { status: 500 });
      }
    }

    return Response.json({
      status: "ok",
      version: "v4-ranks-1-to-50",
      defaultIndex: DEFAULT_INDEX,
      defaultLimit: DEFAULT_LIMIT,
      usage: "/send-now?limit=50"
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
            const { messages, nextStateMap } = buildMessages(gainers, prevStateMap, source, CHUNK_SIZE);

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
