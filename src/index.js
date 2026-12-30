export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScanner(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/webhook") {
      try {
        const update = await request.json();
        await handleTelegramUpdate(update, env);
        return new Response("OK", { status: 200 });
      } catch (err) {
        return new Response("Error: " + err.message, { status: 500 });
      }
    }

    if (url.pathname === "/scan") {
      const result = await runScanner(env);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/eod") {
      const result = await sendEodSummary(env);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("NSE/BSE Stock Scanner v28 Active", { status: 200 });
  },
};

const WATCHLIST = [
  { symbol: "KPEL", name: "K.P. Energy Limited", bseCode: "539686", sector: "Renewable Energy", cap: "Small Cap" },
  { symbol: "SUZLON", name: "Suzlon Energy Limited", bseCode: "532667", sector: "Renewable Energy", cap: "Mid Cap" },
  { symbol: "RELIANCE", name: "Reliance Industries Limited", bseCode: "500325", sector: "Energy & Telecom", cap: "Large Cap" },
  { symbol: "TCS", name: "Tata Consultancy Services", bseCode: "532540", sector: "IT Services", cap: "Large Cap" },
  { symbol: "INFY", name: "Infosys Limited", bseCode: "500209", sector: "IT Services", cap: "Large Cap" },
  { symbol: "HDFCBANK", name: "HDFC Bank Limited", bseCode: "500180", sector: "Banking", cap: "Large Cap" },
  { symbol: "TATAMOTORS", name: "Tata Motors Limited", bseCode: "500570", sector: "Automobiles", cap: "Large Cap" },
  { symbol: "IREDA", name: "Indian Renewable Energy Dev Agency", bseCode: "544026", sector: "Financials / Green", cap: "Mid Cap" },
  { symbol: "RVNL", name: "Rail Vikas Nigam Limited", bseCode: "542649", sector: "Railways & Infra", cap: "Mid Cap" },
  { symbol: "HAL", name: "Hindustan Aeronautics Limited", bseCode: "541154", sector: "Defence", cap: "Large Cap" }
];

const GOOD_NEWS_KEYWORDS = [
  "order", "contract", "bagged", "awarded", "wins", "won", "approval", "approved",
  "surge", "soars", "jumps", "profit", "growth", "dividend", "bonus", "split",
  "partnership", "mou", "acquisition", "expansion", "commission", "commissioned",
  "record", "upgrade", "outperform", "buyback", "patent", "launch", "allotment"
];

const BAD_NEWS_KEYWORDS = [
  "loss", "decline", "falls", "drops", "slumps", "penalty", "fine", "raid",
  "sebi", "notice", "investigation", "fraud", "default", "downgrade", "resign",
  "resignation", "delay", "cancel", "cancelled", "termination", "fire", "accident",
  "shutdown", "litigation", "tax demand", "show cause", "weak", "miss"
];

function classifyNewsSentiment(headlines) {
  if (!headlines || headlines.length === 0) {
    return {
      status: "NO_NEWS",
      label: "⚪ NO NEWS",
      hint: "No specific company news or BSE corporate announcements found. Price move may be technical or sector-driven."
    };
  }

  let goodScore = 0;
  let badScore = 0;
  const matchedGood = [];
  const matchedBad = [];

  for (const item of headlines) {
    const lower = item.title.toLowerCase();
    for (const kw of GOOD_NEWS_KEYWORDS) {
      if (lower.includes(kw)) {
        goodScore++;
        if (!matchedGood.includes(kw)) matchedGood.push(kw);
      }
    }
    for (const kw of BAD_NEWS_KEYWORDS) {
      if (lower.includes(kw)) {
        badScore++;
        if (!matchedBad.includes(kw)) matchedBad.push(kw);
      }
    }
  }

  if (goodScore > badScore) {
    return {
      status: "GOOD_NEWS",
      label: "🟢 GOOD NEWS",
      hint: `Positive catalysts detected (${matchedGood.slice(0, 3).join(", ")}). Bullish fundamental/news trigger.`
    };
  } else if (badScore > goodScore) {
    return {
      status: "BAD_NEWS",
      label: "🔴 BAD NEWS",
      hint: `Negative risk factors detected (${matchedBad.slice(0, 3).join(", ")}). Exercise caution on downside risk.`
    };
  } else if (goodScore > 0 && goodScore === badScore) {
    return {
      status: "MIXED_NEWS",
      label: "🟡 MIXED NEWS",
      hint: `Both positive (${matchedGood[0]}) and negative (${matchedBad[0]}) triggers present. Review details before acting.`
    };
  } else {
    return {
      status: "NEUTRAL_NEWS",
      label: "🔵 ROUTINE NEWS",
      hint: "General corporate update or routine filing found without strong bullish/bearish keywords."
    };
  }
}

async function fetchYahooQuote(symbol) {
  const ticker = `${symbol}.NS`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=5d`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" }
  });
  if (!res.ok) return null;
  const data = await res.json();
  const result = data?.chart?.result?.[0];
  if (!result) return null;

  const meta = result.meta;
  const price = meta.regularMarketPrice;
  const prevClose = meta.chartPreviousClose || meta.previousClose;
  const changePct = prevClose ? ((price - prevClose) / prevClose) * 100 : 0;
  const high52 = meta.fiftyTwoWeekHigh || 0;
  const low52 = meta.fiftyTwoWeekLow || 0;
  const volumes = result.indicators?.quote?.[0]?.volume || [];
  const latestVol = volumes[volumes.length - 1] || 0;
  const avgVol = volumes.length > 1
    ? volumes.slice(0, -1).reduce((a, b) => a + (b || 0), 0) / (volumes.length - 1)
    : latestVol;

  return {
    symbol,
    price,
    prevClose,
    changePct,
    high52,
    low52,
    is52WBreakout: high52 > 0 && price >= high52 * 0.995,
    volumeSpike: avgVol > 0 ? latestVol / avgVol : 1
  };
}

async function fetchStockNews(stock) {
  const headlines = [];

  // 1. Google News RSS filtered strictly by company name + NSE/BSE
  try {
    const query = encodeURIComponent(`"${stock.name}" OR "${stock.symbol}" stock NSE BSE`);
    const rssUrl = `https://news.google.com/rss/search?q=${query}&hl=en-IN&gl=IN&ceid=IN:en`;
    const rssRes = await fetch(rssUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (rssRes.ok) {
      const xml = await rssRes.text();
      const itemRegex = /<item>[\s\S]*?<title><!\[CDATA\[(.*?)\]\]><\/title>[\s\S]*?<link>(.*?)<\/link>[\s\S]*?<pubDate>(.*?)<\/pubDate>[\s\S]*?<\/item>/g;
      let match;
      while ((match = itemRegex.exec(xml)) !== null && headlines.length < 4) {
        const title = match[1].trim();
        const link = match[2].trim();
        const pubDate = new Date(match[3]);
        const ageHours = (Date.now() - pubDate.getTime()) / (1000 * 60 * 60);
        // Ensure headline explicitly mentions symbol or first two words of company name to avoid false matches (e.g. Suzlon vs KPEL)
        const shortName = stock.name.split(" ")[0].toLowerCase();
        if (ageHours <= 48 && (title.toLowerCase().includes(stock.symbol.toLowerCase()) || title.toLowerCase().includes(shortName))) {
          headlines.push({ source: "News", title, link });
        }
      }
    }
  } catch (_) {}

  // 2. BSE Corporate Announcements API
  try {
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const bseUrl = `https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w?pageno=1&strCat=-1&strPrevDate=${today}&strScrip=${stock.bseCode}&strSearch=P&strToDate=${today}&strType=C&subcategory=-1`;
    const bseRes = await fetch(bseUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Referer": "https://www.bseindia.com/"
      }
    });
    if (bseRes.ok) {
      const bseData = await bseRes.json();
      const table = bseData?.Table || [];
      for (const row of table.slice(0, 3)) {
        if (row.NEWSSUB) {
          headlines.push({
            source: "BSE Filing",
            title: row.NEWSSUB.trim(),
            link: row.ATTACHMENTNAME
              ? `https://www.bseindia.com/xml-data/corpfiling/AttachLive/${row.ATTACHMENTNAME}`
              : "https://www.bseindia.com/"
          });
        }
      }
    }
  } catch (_) {}

  return headlines;
}

function formatAlertMessage(stock, quote, headlines, sentiment) {
  const arrow = quote.changePct >= 0 ? "📈" : "📉";
  const sign = quote.changePct >= 0 ? "+" : "";
  const breakoutTag = quote.is52WBreakout ? " | 🚀 52W HIGH BREAKOUT" : "";
  const volTag = quote.volumeSpike >= 1.5 ? ` | 🔥 Vol ${quote.volumeSpike.toFixed(1)}x` : "";

  let msg = `${arrow} *${stock.symbol}* (${stock.name})
`;
  msg += `🏷️ ${stock.cap} • ${stock.sector}${breakoutTag}${volTag}
`;
  msg += `💰 Price: *₹${quote.price.toFixed(2)}* (${sign}${quote.changePct.toFixed(2)}%)
`;
  msg += `📊 52W Range: ₹${quote.low52.toFixed(2)} – ₹${quote.high52.toFixed(2)}

`;

  msg += `*News Status:* ${sentiment.label}
`;
  msg += `💡 *Hint:* ${sentiment.hint}
`;

  if (headlines.length > 0) {
    msg += `
📰 *Latest Headlines & Filings:*
`;
    for (const h of headlines.slice(0, 3)) {
      msg += `• [${h.source}] ${h.title}
`;
    }
  } else {
    msg += `
📰 *Headlines:* No recent news or BSE announcements in last 48h.
`;
  }

  return msg;
}

async function runScanner(env) {
  const triggered = [];

  for (const stock of WATCHLIST) {
    const quote = await fetchYahooQuote(stock.symbol);
    if (!quote) continue;

    const isMover = Math.abs(quote.changePct) >= 2.0 || quote.is52WBreakout || quote.volumeSpike >= 2.0;
    if (!isMover) continue;

    // Deduplicate alert per symbol per day using KV if bound
    const todayKey = `alert:${stock.symbol}:${new Date().toISOString().slice(0, 10)}`;
    if (env.SCANNER_KV) {
      const alreadySent = await env.SCANNER_KV.get(todayKey);
      if (alreadySent) continue;
    }

    const headlines = await fetchStockNews(stock);
    const sentiment = classifyNewsSentiment(headlines);
    const message = formatAlertMessage(stock, quote, headlines, sentiment);

    await sendTelegramMessage(env, message);
    if (env.SCANNER_KV) {
      await env.SCANNER_KV.put(todayKey, "1", { expirationTtl: 86400 });
    }

    triggered.push({
      symbol: stock.symbol,
      price: quote.price,
      changePct: quote.changePct,
      newsStatus: sentiment.label,
      hint: sentiment.hint,
      headlinesCount: headlines.length
    });
  }

  return { scanned: WATCHLIST.length, alertsSent: triggered.length, triggered };
}

async function sendEodSummary(env) {
  const results = [];
  for (const stock of WATCHLIST) {
    const quote = await fetchYahooQuote(stock.symbol);
    if (!quote) continue;
    const headlines = await fetchStockNews(stock);
    const sentiment = classifyNewsSentiment(headlines);
    results.push({ stock, quote, sentiment });
  }

  results.sort((a, b) => b.quote.changePct - a.quote.changePct);

  let msg = `📋 *END-OF-DAY MARKET & NEWS SUMMARY*

`;
  for (const r of results) {
    const sign = r.quote.changePct >= 0 ? "+" : "";
    msg += `• *${r.stock.symbol}*: ₹${r.quote.price.toFixed(2)} (${sign}${r.quote.changePct.toFixed(2)}%) — ${r.sentiment.label}
`;
  }

  await sendTelegramMessage(env, msg);
  return { count: results.length };
}

async function handleTelegramUpdate(update, env) {
  const text = update?.message?.text?.trim();
  const chatId = update?.message?.chat?.id;
  if (!text || !chatId) return;

  if (text === "/status") {
    await sendTelegramMessage(env, `✅ *Scanner Online*
Tracking ${WATCHLIST.length} NSE/BSE stocks with Good/Bad/No News & Hint engine.`, chatId);
  } else if (text === "/top") {
    await sendEodSummary(env);
  } else if (text.startsWith("/check")) {
    const parts = text.split(/\s+/);
    const sym = (parts[1] || "").toUpperCase();
    const stock = WATCHLIST.find(s => s.symbol === sym) || {
      symbol: sym,
      name: sym,
      bseCode: "",
      sector: "Custom Query",
      cap: "NSE"
    };
    const quote = await fetchYahooQuote(sym);
    if (!quote) {
      await sendTelegramMessage(env, `❌ Could not fetch quote for *${sym}*.`, chatId);
      return;
    }
    const headlines = await fetchStockNews(stock);
    const sentiment = classifyNewsSentiment(headlines);
    const msg = formatAlertMessage(stock, quote, headlines, sentiment);
    await sendTelegramMessage(env, msg, chatId);
  }
}

async function sendTelegramMessage(env, text, overrideChatId = null) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = overrideChatId || env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;

  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "Markdown",
      disable_web_page_preview: true
    })
  });
}
