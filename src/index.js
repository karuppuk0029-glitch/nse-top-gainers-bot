const BUCKET_KEY = "allSec";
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
  "Referer": `https://${NSE_HOST}/market-data/top-gainers-losers`
};

function isAllowedEquity(item) {
  const symbol = String(item?.symbol || "").trim().toUpperCase();
  if (!symbol) return false;

  // Block suffixed symbols (-ST, -SM, -BE, -BL, -BT, -BZ, -RR, -NO, -N3, etc.) while keeping BAJAJ-AUTO
  if (/-(ST|SM|BE|BL|BT|BZ|RR|NO|N\d|P\d|W\d|Y\d)$/i.test(symbol)) return false;

  const series = String(item?.series || "EQ").trim().toUpperCase();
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

// Primary Source: NSE Direct API with full cookie handshake
async function fetchFromNSE(maxCount, bucket) {
  const warmUrl = new URL("/market-data/top-gainers-losers", `https://${NSE_HOST}`).toString();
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

  const apiUrl = new URL("/api/live-analysis-variations", `https://${NSE_HOST}`);
  apiUrl.searchParams.set("index", "gainers");

  const res = await fetch(apiUrl.toString(), {
    headers: { ...BROWSER_HEADERS, Cookie: cookieHeader }
  });

  if (!res.ok) throw new Error(`NSE 403/HTTP ${res.status}`);

  const json = await res.json();
  const list = json?.[bucket]?.data || [];

  return list
    .filter((item) => isAllowedEquity(item) && Number(item.perChange) > 0)
    .map((item) => ({
      symbol: item.symbol,
      ltp: Number(item.ltp || 0),
      perChange: Number(item.perChange || 0),
      prev_price: Number(item.prev_price || 0),
      open_price: Number(item.open_price || item.ltp || 0),
      high_price: Number(item.high_price || item.ltp || 0),
      low_price: Number(item.low_price || item.ltp || 0),
      trade_quantity: Number(item.trade_quantity || item.totalTradedVolume || 0)
    }))
    .sort((a, b) => b.perChange - a.perChange)
    .slice(0, maxCount);
}

// Fallback Source: Yahoo Finance India Top Gainers (Never 403s on Cloudflare, returns up to 100+ NSE stocks)
async function fetchFromYahooIndia(maxCount) {
  const fetchCount = Math.min(maxCount + 30, 150);
  const yahooUrl = new URL("/v1/finance/screener/predefined/saved", `https://${YAHOO_HOST}`);
  yahooUrl.searchParams.set("formatted", "false");
  yahooUrl.searchParams.set("lang", "en-IN");
  yahooUrl.searchParams.set("region", "IN");
  yahooUrl.searchParams.set("scrIds", "day_gainers_in");
  yahooUrl.searchParams.set("count", String(fetchCount));

  const res = await fetch(yahooUrl.toString(), {
    headers: {
      "User-Agent": BROWSER_HEADERS["User-Agent"],
      "Accept": "application/json"
    }
  });

  if (!res.ok) throw new Error(`Yahoo fallback HTTP ${res.status}`);

  const json = await res.json();
  const quotes = json?.finance?.result?.[0]?.quotes || [];

  return quotes
    .filter((q) => String(q?.symbol || "").endsWith(".NS"))
    .map((q) => ({
      symbol: q.symbol.replace(/\.NS$/i, ""),
      series: "EQ",
      ltp: Number(q.regularMarketPrice || 0),
      perChange: Number(q.regularMarketChangePercent || 0),
      prev_price: Number(q.regularMarketPreviousClose || 0),
      open_price: Number(q.regularMarketOpen || q.regularMarketPrice || 0),
      high_price: Number(q.regularMarketDayHigh || q.regularMarketPrice || 0),
      low_price: Number(q.regularMarketDayLow || q.regularMarketPrice || 0),
      trade_quantity: Number(q.regularMarketVolume || 0)
    }))
    .filter((item) => isAllowedEquity(item) && item.perChange > 0)
    .sort((a, b) => b.perChange - a.perChange)
    .slice(0, maxCount);
}

async function fetchTopGainers(maxCount = 50, bucket = BUCKET_KEY) {
  try {
    const nseList = await fetchFromNSE(maxCount, bucket);
    if (nseList.length > 0) {
      return { source: "NSE Direct", gainers: nseList };
    }
  } catch (err) {
    console.warn("Primary NSE blocked/failed, switching to fallback:", err.message);
  }

  const fallbackList = await fetchFromYahooIndia(maxCount);
  return { source: "NSE via Yahoo Feed", gainers: fallbackList };
}

function analyzeVolumeAndFlow(stock, prevSnap) {
  const ltp = Number(stock.ltp || 0);
  const open = Number(stock.open_price || ltp);
  const high = Number(stock.high_price || ltp);
  const low = Number(stock.low_price || ltp);
  const vol = Number(stock.trade_quantity || 0);

  const isHighVol = vol >= HIGH_VOL_THRESHOLD;
  const volBadge = isHighVol ? "🟢 High Vol" : "🔴 Low Vol";

  const range = high - low;
  const buyRatio = range > 0 ? (ltp - low) / range : (ltp >= open ? 0.75 : 0.25);
  const buyVol = Math.round(vol * buyRatio);
  const sellVol = Math.max(0, vol - buyVol);

  let flowStatus = "";
  if (prevSnap) {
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

function buildMessages(gainers, prevStateMap = {}, label = BUCKET_KEY, chunkSize = 25) {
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

    let text = `🟢 <b>NSE Clean EQ Top Gainers [${label}] (${page}/${totalPages})</b> • ${timeIst} IST\n\n`;

    chunk.forEach((s, idx) => {
      const rank = i + idx + 1;
      const ltp = Number(s.ltp || 0).toFixed(2);
      const pct = Number(s.perChange || 0).toFixed(2);
      const prevClose = Number(s.prev_price || 0).toFixed(2);
      const netChange = (Number(s.ltp || 0) - Number(s.prev_price || 0)).toFixed(2);
      const high = Number(s.high_price || s.ltp || 0).toFixed(2);
      const low = Number(s.low_price || s.ltp || 0).toFixed(2);

      const analysis = analyzeVolumeAndFlow(s, prevStateMap[s.symbol]);
      nextStateMap[s.symbol] = { vol: analysis.vol, ltp: analysis.ltp };

      text += `${rank}. <b>${s.symbol}</b> | <b>₹${ltp}</b> (+₹${netChange} / <b>+${pct}%</b>)\n`;
      text += `   Prev: ₹${prevClose} | H: ₹${high} | L: ₹${low}\n`;
      text += `   Vol: <b>${analysis.vol.toLocaleString("en-IN")}</b> (${analysis.volBadge}) | ${analysis.flowStatus}\n`;
    });

    messages.push(text.slice(0, 4096));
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
        const bucket = url.searchParams.get("bucket") || BUCKET_KEY;
        const limit = Math.min(Number(url.searchParams.get("limit") || 50), 100);
        const { source, gainers } = await fetchTopGainers(limit, bucket);

        if (!gainers.length) {
          return Response.json({ status: "empty", source, message: "No clean EQ gainers returned" });
        }

        const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
        const { messages, nextStateMap } = buildMessages(gainers, prevStateMap, source, 25);

        if (env.MARKET_KV) {
          await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
        }

        const telegram = await sendTelegramMessages(env, messages);
        return Response.json({ status: "ok", source, count: gainers.length, telegram });
      } catch (err) {
        return Response.json({ status: "error", error: String(err) }, { status: 500 });
      }
    }

    return Response.json({ status: "ok", usage: "/send-now?bucket=allSec&limit=50" });
  },

  async scheduled(event, env, ctx) {
    if (!isMarketOpenIST()) return;

    ctx.waitUntil(
      (async () => {
        try {
          const { source, gainers } = await fetchTopGainers(50, BUCKET_KEY);
          if (gainers.length) {
            const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
            const { messages, nextStateMap } = buildMessages(gainers, prevStateMap, source, 25);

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
