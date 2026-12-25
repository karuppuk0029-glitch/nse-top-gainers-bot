// Change this to match your NSE website dropdown:
// "NIFTY" | "NIFTYNEXT50" | "FOSec" | "SecGtr20" | "allSec"
const BUCKET_KEY = "allSec";
const HIGH_VOL_THRESHOLD = 500000; // 5 Lakh shares = High Volume (🟢), below = Low Volume (🔴)

// Explicit list of blocked NSE series/suffixes
const BLOCKED_SERIES = new Set([
  "BE", "BL", "BT", "BZ", "GC", "IL", "IQ", "IT",
  "N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "NO",
  "P1", "P2", "RR", "SM", "ST", "SZ", "W1", "Y1"
]);

const NSE_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Referer": "https://www.nseindia.com/market-data/top-gainers-losers"
};

function isAllowedEquity(item) {
  const symbol = String(item?.symbol || "").trim().toUpperCase();
  if (!symbol) return false;

  // Block suffixed symbols (-ST, -SM, -BE, -NO, -N3, -BZ, -RR) while keeping BAJAJ-AUTO
  if (/-(ST|SM|BE|BL|BT|BZ|RR|NO|N\d|P\d|W\d|Y\d)$/i.test(symbol)) return false;

  // Allow only regular 'EQ' mainboard equity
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

async function fetchTopGainers(maxCount = 50, bucket = BUCKET_KEY) {
  // 1. Get fresh NSE session cookie
  const homeRes = await fetch("https://www.nseindia.com", { headers: NSE_HEADERS });
  const rawCookies = homeRes.headers.get("set-cookie") || "";
  const cookieHeader = rawCookies
    .split(",")
    .map((c) => c.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");

  // 2. Fetch NSE Live Top Gainers
  const apiUrl = "https://www.nseindia.com/api/live-analysis-variations?index=gainers";
  const res = await fetch(apiUrl, {
    headers: { ...NSE_HEADERS, Cookie: cookieHeader }
  });

  if (!res.ok) {
    throw new Error(`NSE API error: ${res.status}`);
  }

  const json = await res.json();
  const list = json?.[bucket]?.data || [];

  return list
    .filter((item) => isAllowedEquity(item) && Number(item.perChange) > 0)
    .sort((a, b) => Number(b.perChange) - Number(a.perChange))
    .slice(0, maxCount);
}

function analyzeVolumeAndFlow(stock, prevSnap) {
  const ltp = Number(stock.ltp || 0);
  const open = Number(stock.open_price || ltp);
  const high = Number(stock.high_price || ltp);
  const low = Number(stock.low_price || ltp);
  const vol = Number(stock.trade_quantity || stock.totalTradedVolume || 0);

  // 1. High vs Low Volume Badge
  const isHighVol = vol >= HIGH_VOL_THRESHOLD;
  const volBadge = isHighVol ? "🟢 High Vol" : "🔴 Low Vol";

  // 2. Estimate Buy vs Sell split from intraday price position (Close Location Value)
  const range = high - low;
  const buyRatio = range > 0 ? (ltp - low) / range : (ltp >= open ? 0.75 : 0.25);
  const buyVol = Math.round(vol * buyRatio);
  const sellVol = Math.max(0, vol - buyVol);

  // 3. Compare with previous 1-minute snapshot (if MARKET_KV is bound)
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
    // First run or no KV bound: show intraday Buy vs Sell dominance
    if (buyVol >= sellVol) {
      flowStatus = `Buy ▲ 🟢 (${Math.round(buyRatio * 100)}%) | Sell ▼ 🔴 (${Math.round((1 - buyRatio) * 100)}%)`;
    } else {
      flowStatus = `Sell ▲ 🔴 (${Math.round((1 - buyRatio) * 100)}%) | Buy ▼ 🔴 (${Math.round(buyRatio * 100)}%)`;
    }
  }

  return { vol, volBadge, flowStatus, ltp };
}

function buildMessages(gainers, prevStateMap = {}, bucket = BUCKET_KEY, chunkSize = 25) {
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

    let text = `🟢 <b>NSE Clean EQ Top Gainers [${bucket}] (${page}/${totalPages})</b> • ${timeIst} IST\n\n`;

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
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const results = [];

  for (const text of messages) {
    const res = await fetch(url, {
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
  // Manual HTTP test endpoint: /send-now?bucket=allSec&limit=50
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/send-now") {
      try {
        const bucket = url.searchParams.get("bucket") || BUCKET_KEY;
        const limit = Math.min(Number(url.searchParams.get("limit") || 50), 200);
        const gainers = await fetchTopGainers(limit, bucket);
        if (!gainers.length) {
          return Response.json({ status: "empty", bucket, message: "No clean EQ gainers returned" });
        }

        const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
        const { messages, nextStateMap } = buildMessages(gainers, prevStateMap, bucket, 25);
        if (env.MARKET_KV) {
          await env.MARKET_KV.put("prev_snap", JSON.stringify(nextStateMap));
        }

        const telegram = await sendTelegramMessages(env, messages);
        return Response.json({ status: "ok", bucket, count: gainers.length, telegram });
      } catch (err) {
        return Response.json({ status: "error", error: String(err) }, { status: 500 });
      }
    }

    return Response.json({
      status: "ok",
      defaultBucket: BUCKET_KEY,
      marketOpenIST: isMarketOpenIST(),
      usage: "/send-now?bucket=allSec&limit=50"
    });
  },

  // Automatic 1-Minute Cron Trigger
  async scheduled(event, env, ctx) {
    if (!isMarketOpenIST()) return;

    ctx.waitUntil(
      (async () => {
        try {
          const gainers = await fetchTopGainers(50, BUCKET_KEY);
          if (gainers.length) {
            const prevStateMap = env.MARKET_KV ? (await env.MARKET_KV.get("prev_snap", "json")) || {} : {};
            const { messages, nextStateMap } = buildMessages(gainers, prevStateMap, BUCKET_KEY, 25);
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
