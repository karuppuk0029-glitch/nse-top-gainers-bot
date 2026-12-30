/**
 * Cloudflare Worker: Multi-Analysis NSE & BSE Stock Scanner (v30 - KV Persistence + Tunable Intraday Sensitivity)
 * Upgrades over v29:
 * 1. Hybrid KV + Cache Storage (`env.MARKET_KV` with automatic fallback to `caches.default`):
 *    Guarantees cursor position, 72h deduplication, EOD flag, and daily leaderboard persist globally across Cloudflare edge nodes.
 * 2. Tuned Intraday Pre-Filter Thresholds: Catches early movers (`pctChange >= 1.8%`, `relVol >= 1.3x`, `dist52 <= 4.0%`, or any BSE filing).
 * 3. Enhanced `/health` and `/run` diagnostics showing storage mode (`KV_GLOBAL` vs `EDGE_CACHE`) and live cursor progress.
 */

const CONFIG = {
  BATCH_SIZE: 100, // Scans 100 stocks/min via 2 batch-quote calls (~25 min full 2,473-stock sweep)
  MAX_SUBREQUESTS: 42, // Hard cap safely below Cloudflare Free Tier 50-subrequest limit
  CACHE_TTL_SECONDS: 259200, // 72-hour persistent deduplication
  NSE_EQUITY_CSV: "https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv",
  MIN_VOLUME_SPIKE: 1.3, // Tuned for early intraday volume accumulation
  BREAKOUT_PROXIMITY_PCT: 4.0, // Highlights stocks within 4% of 52W high
  MIN_INTRADAY_MOVE_PCT: 1.8, // Triggers deep technical + news check at +1.8% move
  MIN_QUANT_SCORE: 60, // Balanced composite threshold for actionable Telegram alerts
};

const SECTOR_MAP = {
  RELIANCE: { sector: "Energy & Telecom", cap: "Large Cap" },
  TCS: { sector: "IT Services", cap: "Large Cap" },
  HDFCBANK: { sector: "Banking & Finance", cap: "Large Cap" },
  INFY: { sector: "IT Services", cap: "Large Cap" },
  ICICIBANK: { sector: "Banking & Finance", cap: "Large Cap" },
  SBIN: { sector: "PSU Banking", cap: "Large Cap" },
  BHARTIARTL: { sector: "Telecom", cap: "Large Cap" },
  LT: { sector: "Infrastructure & Engg", cap: "Large Cap" },
  SUZLON: { sector: "Renewable Energy", cap: "Mid Cap" },
  KPEL: { sector: "Renewable Energy", cap: "Small Cap" },
  DOLLAR: { sector: "Textiles & Apparel", cap: "Small Cap" },
  SCPL: { sector: "Specialty Chemicals", cap: "Small Cap" },
  BAJAJHCARE: { sector: "Pharmaceuticals", cap: "Small Cap" },
};

const POSITIVE_KEYWORDS = [
  "order win", "bagged order", "contract", "acquisition", "merger", "dividend",
  "bonus", "stock split", "buyback", "profit jump", "net profit up", "revenue growth",
  "approval", "usfda", "expansion", "joint venture", "mou signed", "record high",
  "upgrade", "outperform", "debt free", "capacity addition"
];

const NEGATIVE_KEYWORDS = [
  "loss widens", "net loss", "sebi penalty", "fraud", "default", "downgrade",
  "resignation", "raid", "income tax search", "plant shutdown", "recall",
  "promoter pledge", "insolvency", "nclt", "fire incident"
];

export default {
  async scheduled(event, env, ctx) {
    try {
      const istNow = getISTDate();
      const hour = istNow.getUTCHours();
      const minute = istNow.getUTCMinutes();

      // Auto End-of-Day (EOD) Summary at 3:35 PM IST (15:35 - 15:40)
      if (hour === 15 && minute >= 35 && minute <= 40) {
        ctx.waitUntil(sendEODSummary(env));
      }

      ctx.waitUntil(runScannerCycle(env));
    } catch (err) {
      console.error("Scheduled error:", err?.message || err);
    }
  },

  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);

      // Telegram Webhook Handler
      if (request.method === "POST" && url.pathname === "/webhook") {
        const update = await request.json();
        ctx.waitUntil(handleTelegramCommand(update, env));
        return new Response("OK", { status: 200 });
      }

      // Manual Trigger Endpoint
      if (url.pathname === "/run") {
        const result = await runScannerCycle(env);
        return new Response(JSON.stringify(result, null, 2), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Health & Storage Diagnostics Endpoint
      if (url.pathname === "/health") {
        const storageMode = env?.MARKET_KV ? "KV_GLOBAL" : "EDGE_CACHE";
        const currentCursor = parseInt((await storeGet(env, "scanner:cursor")) || "0", 10);
        return new Response(
          JSON.stringify(
            {
              status: "ok",
              version: "v30",
              storageMode,
              currentCursor,
              istTime: getISTDate().toUTCString().replace("GMT", "IST"),
              telegramConfigured: Boolean(env?.TELEGRAM_BOT_TOKEN && env?.TELEGRAM_CHAT_ID),
              thresholds: {
                batchSize: CONFIG.BATCH_SIZE,
                minMovePct: CONFIG.MIN_INTRADAY_MOVE_PCT,
                minVolSpike: CONFIG.MIN_VOLUME_SPIKE,
                breakoutProximityPct: CONFIG.BREAKOUT_PROXIMITY_PCT,
                minQuantScore: CONFIG.MIN_QUANT_SCORE,
              },
            },
            null,
            2
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("NSE/BSE Multi-Analysis Scanner v30 Active", { status: 200 });
    } catch (err) {
      return new Response(
        JSON.stringify(
          {
            status: "error",
            message: err?.message || String(err),
            stack: err?.stack || "",
          },
          null,
          2
        ),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  },
};

// ============================================================================
// 1. HYBRID GLOBAL STORAGE LAYER (KV WITH EDGE CACHE FALLBACK)
// ============================================================================
async function storeGet(env, key) {
  if (env?.MARKET_KV) {
    try {
      return await env.MARKET_KV.get(key);
    } catch (_) {}
  }
  try {
    const cache = caches.default;
    const hit = await cache.match(new Request(`https://internal.scanner/${encodeURIComponent(key)}`));
    return hit ? await hit.text() : null;
  } catch (_) {
    return null;
  }
}

async function storePut(env, key, value, ttlSeconds = 86400) {
  const strVal = typeof value === "string" ? value : JSON.stringify(value);
  if (env?.MARKET_KV) {
    try {
      await env.MARKET_KV.put(key, strVal, { expirationTtl: Math.max(60, ttlSeconds) });
      return;
    } catch (_) {}
  }
  try {
    const cache = caches.default;
    await cache.put(
      new Request(`https://internal.scanner/${encodeURIComponent(key)}`),
      new Response(strVal, { headers: { "Cache-Control": `max-age=${ttlSeconds}` } })
    );
  } catch (_) {}
}

// ============================================================================
// 2. CORE SCANNER ENGINE (BATCH QUOTE PRE-FILTER + ZERO-SKIP KV CURSOR)
// ============================================================================
async function runScannerCycle(env) {
  let subrequestCount = 0;
  const trackSubreq = () => subrequestCount++;
  const canFetchMore = () => subrequestCount < CONFIG.MAX_SUBREQUESTS;

  const symbols = await getAllNSESymbols(env, trackSubreq);
  if (!symbols.length) {
    return { status: "error", message: "Failed to load NSE EQUITY_L.csv symbol list" };
  }

  let cursor = parseInt((await storeGet(env, "scanner:cursor")) || "0", 10) || 0;
  if (cursor >= symbols.length) cursor = 0;

  const batch = symbols.slice(cursor, cursor + CONFIG.BATCH_SIZE);

  // Fetch BSE Corporate Announcements (cached for 3 mins)
  const bseFilings = await getCachedBSEAnnouncements(env, trackSubreq);

  // Fast Batch Quote Pre-Filter (50 symbols per HTTP request = 2 subrequests for 100 stocks)
  const quoteMap = await fetchYahooBatchQuotes(
    batch.map((b) => `${b.symbol}.NS`),
    trackSubreq,
    canFetchMore
  );

  const alerts = [];
  const topCandidates = [];
  let actuallyScanned = 0;
  let deepAnalyzedCount = 0;

  for (const item of batch) {
    if (!canFetchMore()) break;

    actuallyScanned++;
    const quote = quoteMap.get(`${item.symbol}.NS`);

    // Check BSE Filings first (0 subrequests)
    const matchedFilings = bseFilings.filter((f) =>
      isStrictCompanyMatch(f.companyName, f.headline, item.symbol, item.name)
    );

    if (!quote && matchedFilings.length === 0) continue;

    // Tuned Intraday Pre-Filter
    const currentPrice = quote?.regularMarketPrice || 0;
    const pctChange = quote?.regularMarketChangePercent || 0;
    const avgVol = quote?.averageDailyVolume3Month || quote?.averageDailyVolume10Day || 0;
    const curVol = quote?.regularMarketVolume || 0;
    const relVol = avgVol > 0 ? curVol / avgVol : 1;
    const high52 = quote?.fiftyTwoWeekHigh || 0;
    const dist52 = high52 > 0 ? ((high52 - currentPrice) / high52) * 100 : 100;

    const passesPreFilter =
      matchedFilings.length > 0 ||
      relVol >= CONFIG.MIN_VOLUME_SPIKE ||
      dist52 <= CONFIG.BREAKOUT_PROXIMITY_PCT ||
      pctChange >= CONFIG.MIN_INTRADAY_MOVE_PCT;

    if (!passesPreFilter) continue;

    // Reserve at least 2 subrequests for deep chart + news check
    if (subrequestCount + 2 > CONFIG.MAX_SUBREQUESTS) {
      actuallyScanned--;
      break;
    }

    try {
      deepAnalyzedCount++;
      const analysis = await analyzeStockDeep(
        item.symbol,
        item.name,
        quote,
        matchedFilings,
        trackSubreq,
        canFetchMore
      );
      if (!analysis) continue;

      topCandidates.push(analysis);

      if (analysis.quant.compositeScore >= CONFIG.MIN_QUANT_SCORE || analysis.fundamental.hasFreshFiling) {
        const dedupKey = `dedup:${item.symbol}_${analysis.signalHash}_${getISTDateString()}`;
        const alreadySent = await storeGet(env, dedupKey);
        if (!alreadySent && canFetchMore()) {
          await storePut(env, dedupKey, "1", CONFIG.CACHE_TTL_SECONDS);
          alerts.push({
            symbol: analysis.symbol,
            score: analysis.quant.compositeScore,
            tag: analysis.technical.breakoutTag,
          });
          await sendTelegramAlert(env, formatStockAlert(analysis), trackSubreq);
        }
      }
    } catch (_) {}
  }

  // Zero-Skip Cursor Update
  const nextCursor = cursor + actuallyScanned >= symbols.length ? 0 : cursor + actuallyScanned;
  await storePut(env, "scanner:cursor", String(nextCursor), 86400);

  await updateDailyLeaderboard(env, topCandidates);

  return {
    status: "ok",
    version: "v30",
    storageMode: env?.MARKET_KV ? "KV_GLOBAL" : "EDGE_CACHE",
    scannedCount: actuallyScanned,
    deepAnalyzedCount,
    cursorRange: `${cursor}-${cursor + actuallyScanned}`,
    nextCursor,
    totalSymbols: symbols.length,
    bseFilingsLoaded: bseFilings.length,
    subrequestsUsed: subrequestCount,
    alertsSent: alerts.length,
    alerts,
  };
}

// ============================================================================
// 3. DEEP MULTI-DISCIPLINARY STOCK ANALYSIS
// ============================================================================
async function analyzeStockDeep(symbol, companyName, batchQuote, matchedFilings, trackSubreq, canFetchMore) {
  const chartData = await fetchYahooChartData(`${symbol}.NS`, trackSubreq);
  if (!chartData || !Array.isArray(chartData.closes) || chartData.closes.length < 30) {
    return null;
  }

  if (!chartData.marketCap && batchQuote?.marketCap) {
    chartData.marketCap = batchQuote.marketCap;
  }

  const technical = computeTechnicalIndicators(chartData);

  let strictNews = [];
  if (canFetchMore()) {
    const yahooNews = await fetchYahooNews(`${symbol}.NS`, trackSubreq);
    strictNews = yahooNews.filter((n) =>
      isStrictCompanyMatch(n.title, n.publisher, symbol, companyName)
    );
  }

  const headlines = [
    ...matchedFilings.map((f) => `[BSE Filing] ${f.headline}`),
    ...strictNews.map((n) => `[News] ${n.title}`),
  ];

  const fundamental = {
    hasFreshFiling: matchedFilings.length > 0,
    filings: matchedFilings.slice(0, 2),
    news: strictNews.slice(0, 2),
    headlines,
  };

  const sentiment = evaluateSentiment(headlines);
  const quant = computeQuantScore(technical, fundamental, sentiment);

  const meta = classifyMarketCapAndSector(symbol, chartData.marketCap);
  const signalHash = `${technical.breakoutTag}_${fundamental.hasFreshFiling ? "FILING" : "TECH"}`;

  return {
    symbol,
    companyName,
    meta,
    technical,
    fundamental,
    sentiment,
    quant,
    signalHash,
  };
}

// ============================================================================
// 4. TECHNICAL ANALYSIS MODULE
// ============================================================================
function computeTechnicalIndicators(data) {
  const { closes, highs, lows, volumes, currentPrice, prevClose, fiftyTwoWeekHigh, fiftyTwoWeekLow } = data;
  const n = closes.length;
  const safePrevClose = prevClose || closes[n - 2] || currentPrice;

  const pctChange = safePrevClose > 0 ? ((currentPrice - safePrevClose) / safePrevClose) * 100 : 0;

  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const sma200 = n >= 200 ? calculateSMA(closes, 200) : calculateSMA(closes, n);
  const rsi14 = calculateRSI(closes, 14);

  const ema12 = calculateEMA(closes, 12);
  const ema26 = calculateEMA(closes, 26);
  const macdLine = ema12 - ema26;
  const macdBullish = macdLine > 0;

  const atr14 = calculateATR(highs, lows, closes, 14);
  const atrPct = currentPrice > 0 ? (atr14 / currentPrice) * 100 : 0;

  const recentVols = volumes.slice(-21, -1);
  const avgVol20 = recentVols.reduce((a, b) => a + b, 0) / (recentVols.length || 1);
  const currentVol = volumes[n - 1] || 0;
  const relVolume = avgVol20 > 0 ? currentVol / avgVol20 : 1;

  const lastHigh = highs[n - 1] || currentPrice;
  const lastLow = lows[n - 1] || currentPrice;
  const typicalPrice = (lastHigh + lastLow + currentPrice) / 3;
  const aboveVWAP = currentPrice >= typicalPrice;

  const safe52High = fiftyTwoWeekHigh || Math.max(...highs);
  const distFrom52WHigh = safe52High > 0 ? ((safe52High - currentPrice) / safe52High) * 100 : 100;

  let breakoutTag = "CONSOLIDATING";
  if (safe52High > 0 && currentPrice >= safe52High * 0.998) {
    breakoutTag = "52W_HIGH_BREAKOUT";
  } else if (distFrom52WHigh <= CONFIG.BREAKOUT_PROXIMITY_PCT) {
    breakoutTag = "NEAR_52W_HIGH";
  } else if (currentPrice > ema20 && ema20 > ema50 && relVolume >= CONFIG.MIN_VOLUME_SPIKE) {
    breakoutTag = "MOMENTUM_BREAKOUT";
  }

  return {
    currentPrice: round2(currentPrice),
    pctChange: round2(pctChange),
    ema20: round2(ema20),
    ema50: round2(ema50),
    sma200: round2(sma200),
    rsi14: round2(rsi14),
    macdLine: round2(macdLine),
    macdBullish,
    atr14: round2(atr14),
    atrPct: round2(atrPct),
    relVolume: round2(relVolume),
    aboveVWAP,
    fiftyTwoWeekHigh: round2(safe52High),
    fiftyTwoWeekLow: round2(fiftyTwoWeekLow || Math.min(...lows)),
    distFrom52WHigh: round2(distFrom52WHigh),
    breakoutTag,
  };
}

// ============================================================================
// 5. STRICT COMPANY & EXCHANGE MATCHING
// ============================================================================
function isStrictCompanyMatch(textA, textB, symbol, companyName) {
  const combined = `${textA || ""} ${textB || ""}`.toLowerCase();
  const cleanCompany = (companyName || "")
    .toLowerCase()
    .replace(/\b(limited|ltd|india|industries|enterprises|corp|corporation)\b/g, "")
    .trim();

  if (cleanCompany.length >= 4 && combined.includes(cleanCompany)) {
    return true;
  }

  const rawCombined = `${textA || ""} ${textB || ""}`;
  const escapedSymbol = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tickerRegex = new RegExp(`\\b${escapedSymbol}\\b`);
  const hasIndianContext = /\b(nse|bse|sebi|rupee|rs\.|crore|lakh|india|mumbai)\b/i.test(rawCombined);

  return tickerRegex.test(rawCombined) && hasIndianContext;
}

// ============================================================================
// 6. QUANTITATIVE & SENTIMENT SCORING MODULE
// ============================================================================
function evaluateSentiment(headlines) {
  if (!headlines.length) {
    return { label: "NEUTRAL", score: 0, matchedTriggers: [] };
  }

  let score = 0;
  const matchedTriggers = [];

  for (const h of headlines) {
    const lower = h.toLowerCase();
    for (const kw of POSITIVE_KEYWORDS) {
      if (lower.includes(kw)) {
        score += 1;
        matchedTriggers.push(`+${kw}`);
      }
    }
    for (const kw of NEGATIVE_KEYWORDS) {
      if (lower.includes(kw)) {
        score -= 1.5;
        matchedTriggers.push(`-${kw}`);
      }
    }
  }

  let label = "NEUTRAL";
  if (score >= 1) label = "BULLISH";
  else if (score <= -1) label = "BEARISH";

  return {
    label,
    score: round2(score),
    matchedTriggers: [...new Set(matchedTriggers)].slice(0, 4),
  };
}

function computeQuantScore(tech, fund, sent) {
  let score = 0;

  if (tech.currentPrice > tech.ema20) score += 10;
  if (tech.ema20 > tech.ema50) score += 10;
  if (tech.currentPrice > tech.sma200) score += 5;

  if (tech.rsi14 >= 55 && tech.rsi14 <= 75) score += 15;
  else if (tech.rsi14 > 75) score += 8;
  if (tech.macdBullish) score += 5;

  if (tech.relVolume >= 2.2) score += 15;
  else if (tech.relVolume >= CONFIG.MIN_VOLUME_SPIKE) score += 10;

  if (tech.breakoutTag === "52W_HIGH_BREAKOUT") score += 15;
  else if (tech.breakoutTag === "NEAR_52W_HIGH") score += 10;
  else if (tech.breakoutTag === "MOMENTUM_BREAKOUT") score += 8;

  if (fund.hasFreshFiling) score += 15;
  if (sent.label === "BULLISH") score += 10;
  else if (sent.label === "BEARISH") score -= 15;

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  let rating = "WATCH";
  if (finalScore >= 80) rating = "STRONG_CONVICTION";
  else if (finalScore >= CONFIG.MIN_QUANT_SCORE) rating = "ACTIONABLE";

  return { compositeScore: finalScore, rating };
}

// ============================================================================
// 7. MARKET CAP & SECTOR CLASSIFICATION
// ============================================================================
function classifyMarketCapAndSector(symbol, marketCapInr) {
  if (SECTOR_MAP[symbol]) {
    return SECTOR_MAP[symbol];
  }

  const mcapCr = marketCapInr ? marketCapInr / 1e7 : 0;
  let cap = "Small Cap";
  if (mcapCr >= 20000) cap = "Large Cap";
  else if (mcapCr >= 5000) cap = "Mid Cap";

  return { sector: "NSE Listed Equity", cap };
}

// ============================================================================
// 8. TELEGRAM BOT COMMANDS & ALERT FORMATTING
// ============================================================================
async function handleTelegramCommand(update, env) {
  const message = update?.message;
  if (!message || !message.text) return;

  const chatId = message.chat.id;
  const text = message.text.trim();

  if (text.startsWith("/status")) {
    const istTime = getISTDate().toUTCString().replace("GMT", "IST");
    const cursor = (await storeGet(env, "scanner:cursor")) || "0";
    const storageMode = env?.MARKET_KV ? "KV_GLOBAL" : "EDGE_CACHE";
    await sendTelegramMessage(
      env,
      chatId,
      `Scanner Status: ONLINE (v30)\nStorage: ${storageMode} | Cursor: ${cursor}/2473\nIST Time: ${istTime}`
    );
  } else if (text.startsWith("/check")) {
    const parts = text.split(/\s+/);
    const symbol = (parts[1] || "").toUpperCase().replace(/[^A-Z0-9&-]/g, "");
    if (!symbol) {
      await sendTelegramMessage(env, chatId, "Usage: /check SYMBOL (e.g., /check RELIANCE)");
      return;
    }
    const bseFilings = await getCachedBSEAnnouncements(env, () => {});
    const matchedFilings = bseFilings.filter((f) =>
      isStrictCompanyMatch(f.companyName, f.headline, symbol, symbol)
    );
    const analysis = await analyzeStockDeep(symbol, symbol, null, matchedFilings, () => {}, () => true);
    if (!analysis) {
      await sendTelegramMessage(env, chatId, `Could not fetch sufficient NSE data for ${symbol}.`);
      return;
    }
    await sendTelegramMessage(env, chatId, formatStockAlert(analysis));
  } else if (text.startsWith("/top")) {
    const leaders = await getDailyLeaderboard(env);
    if (!leaders.length) {
      await sendTelegramMessage(env, chatId, "No scanned leaders cached yet for today. Run /run first.");
      return;
    }
    const lines = leaders.slice(0, 10).map(
      (s, idx) =>
        `${idx + 1}. ${s.symbol} | ₹${s.technical.currentPrice} (${s.technical.pctChange >= 0 ? "+" : ""}${s.technical.pctChange}%) | Quant: ${s.quant.compositeScore}/100`
    );
    await sendTelegramMessage(env, chatId, `Top Quant & Momentum Stocks Today:\n\n${lines.join("\n")}`);
  }
}

function formatStockAlert(a) {
  const sign = a.technical.pctChange >= 0 ? "+" : "";
  const headlinesText = a.fundamental.headlines.length
    ? a.fundamental.headlines.map((h) => `• ${h}`).join("\n")
    : "• Pure Technical / Quantitative Setup (No fresh filing)";

  return [
    `🚨 ${a.symbol} | ₹${a.technical.currentPrice} (${sign}${a.technical.pctChange}%)`,
    `🏷️ ${a.meta.cap} • ${a.meta.sector}`,
    `🎯 Tag: ${a.technical.breakoutTag} | Quant Score: ${a.quant.compositeScore}/100 (${a.quant.rating})`,
    ``,
    `📊 TECHNICALS`,
    `• Trend: EMA20 ₹${a.technical.ema20} | EMA50 ₹${a.technical.ema50} | SMA200 ₹${a.technical.sma200}`,
    `• Momentum: RSI(14) ${a.technical.rsi14} | MACD ${a.technical.macdBullish ? "Bullish" : "Bearish"} | VWAP ${a.technical.aboveVWAP ? "Above" : "Below"}`,
    `• Volume & Range: ${a.technical.relVolume}x Avg Vol | ATR ${a.technical.atrPct}% | 52W High ₹${a.technical.fiftyTwoWeekHigh} (-${a.technical.distFrom52WHigh}%)`,
    ``,
    `📰 FUNDAMENTAL & SENTIMENT (${a.sentiment.label})`,
    headlinesText,
  ].join("\n");
}

async function sendEODSummary(env) {
  const eodKey = `eod_sent:${getISTDateString()}`;
  if (await storeGet(env, eodKey)) return;

  const leaders = await getDailyLeaderboard(env);
  if (!leaders.length) return;

  const topGainers = [...leaders]
    .sort((a, b) => b.technical.pctChange - a.technical.pctChange)
    .slice(0, 5);

  const volLeaders = [...leaders]
    .sort((a, b) => b.technical.relVolume - a.technical.relVolume)
    .slice(0, 5);

  const summary = [
    `📈 END-OF-DAY MARKET SUMMARY (${getISTDateString()})`,
    ``,
    `🔥 Top Price Gainers:`,
    ...topGainers.map((s) => `• ${s.symbol}: +${s.technical.pctChange}% (₹${s.technical.currentPrice}) | Quant ${s.quant.compositeScore}`),
    ``,
    `📊 Volume Breakout Leaders:`,
    ...volLeaders.map((s) => `• ${s.symbol}: ${s.technical.relVolume}x Vol (${s.technical.breakoutTag})`),
  ].join("\n");

  await sendTelegramAlert(env, summary, () => {});
  await storePut(env, eodKey, "1", 86400);
}

// ============================================================================
// 9. DATA FETCHERS & LEADERBOARD PERSISTENCE
// ============================================================================
async function getAllNSESymbols(env, trackSubreq) {
  const cache = caches.default;
  const csvCacheKey = new Request("https://internal.scanner/nse_equity_list_v30");
  let csvText = "";

  try {
    const cached = await cache.match(csvCacheKey);
    if (cached) {
      csvText = await cached.text();
    }
  } catch (_) {}

  if (!csvText) {
    trackSubreq();
    const res = await fetch(CONFIG.NSE_EQUITY_CSV, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "text/csv,*/*",
      },
    });
    if (!res.ok) return [];
    csvText = await res.text();
    try {
      await cache.put(
        csvCacheKey,
        new Response(csvText, { headers: { "Cache-Control": "max-age=86400" } })
      );
    } catch (_) {}
  }

  const lines = csvText.split(/\r?\n/).slice(1);
  const parsed = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = line.split(",");
    if (cols.length >= 3 && cols[2].trim() === "EQ") {
      parsed.push({
        symbol: cols[0].trim(),
        name: cols[1].trim(),
      });
    }
  }
  return parsed;
}

async function fetchYahooBatchQuotes(yahooSymbols, trackSubreq, canFetchMore) {
  const quoteMap = new Map();
  const CHUNK_SIZE = 50;

  for (let i = 0; i < yahooSymbols.length; i += CHUNK_SIZE) {
    if (!canFetchMore()) break;
    const chunk = yahooSymbols.slice(i, i + CHUNK_SIZE);
    try {
      trackSubreq();
      const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(chunk.join(","))}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept: "application/json",
        },
      });
      if (!res.ok) continue;
      const json = await res.json();
      const results = json?.quoteResponse?.result || [];
      for (const q of results) {
        if (q.symbol) quoteMap.set(q.symbol, q);
      }
    } catch (_) {}
  }

  return quoteMap;
}

async function getCachedBSEAnnouncements(env, trackSubreq) {
  const bseKey = `bse_filings:${getISTDateString()}`;
  const cached = await storeGet(env, bseKey);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (_) {}
  }

  const filings = await fetchBSEAnnouncementsWithFallback(trackSubreq);
  if (filings.length > 0) {
    await storePut(env, bseKey, filings, 180);
  }
  return filings;
}

async function fetchBSEAnnouncementsWithFallback(trackSubreq) {
  const istYYYYMMDD = getISTDateString().replace(/-/g, "");

  try {
    trackSubreq();
    const apiUrl = `https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w?strCat=-1&strPrevDate=${istYYYYMMDD}&strScrip=&strSearch=P&strToDate=${istYYYYMMDD}&strType=C&subcategory=-1`;
    const res = await fetch(apiUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Referer: "https://www.bseindia.com/corporates/ann.html",
        Origin: "https://www.bseindia.com",
        Accept: "application/json, text/plain, */*",
      },
    });
    if (res.ok) {
      const text = await res.text();
      if (text.trim().startsWith("{")) {
        const json = JSON.parse(text);
        const rows = json?.Table || [];
        if (rows.length > 0) {
          return rows.map((row) => ({
            companyName: row.SLONGNAME || "",
            headline: row.NEWSSUB || row.HEADLINE || "",
            time: row.NEWS_DT || "",
          }));
        }
      }
    }
  } catch (_) {}

  try {
    trackSubreq();
    const rssUrl = "https://www.bseindia.com/data/xml/announcements.xml";
    const res = await fetch(rssUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "application/xml, text/xml, */*",
      },
    });
    if (res.ok) {
      const xml = await res.text();
      const items = [];
      const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
      let match;
      while ((match = itemRegex.exec(xml)) !== null) {
        const block = match[1];
        const titleMatch = block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/i);
        const descMatch = block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>|<description>([\s\S]*?)<\/description>/i);
        const title = (titleMatch?.[1] || titleMatch?.[2] || "").trim();
        const desc = (descMatch?.[1] || descMatch?.[2] || "").trim();
        if (title) {
          items.push({
            companyName: title.split("-")[0]?.trim() || title,
            headline: desc || title,
            time: istYYYYMMDD,
          });
        }
      }
      return items;
    }
  } catch (_) {}

  return [];
}

async function fetchYahooChartData(yahooSymbol, trackSubreq) {
  try {
    trackSubreq();
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=1y&interval=1d`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
    });
    if (!res.ok) return null;

    const json = await res.json();
    const result = json?.chart?.result?.[0];
    if (!result) return null;

    const meta = result.meta || {};
    const quote = result.indicators?.quote?.[0] || {};
    const closes = (quote.close || []).filter((v) => typeof v === "number");
    const highs = (quote.high || []).filter((v) => typeof v === "number");
    const lows = (quote.low || []).filter((v) => typeof v === "number");
    const volumes = (quote.volume || []).filter((v) => typeof v === "number");

    if (!closes.length) return null;

    return {
      closes,
      highs,
      lows,
      volumes,
      currentPrice: meta.regularMarketPrice || closes[closes.length - 1],
      prevClose: meta.chartPreviousClose || closes[closes.length - 2],
      fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh || Math.max(...highs),
      fiftyTwoWeekLow: meta.fiftyTwoWeekLow || Math.min(...lows),
      marketCap: meta.marketCap || 0,
    };
  } catch (_) {
    return null;
  }
}

async function fetchYahooNews(yahooSymbol, trackSubreq) {
  try {
    trackSubreq();
    const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(yahooSymbol)}&newsCount=5`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json?.news || []).map((n) => ({
      title: n.title || "",
      publisher: n.publisher || "",
      link: n.link || "",
    }));
  } catch (_) {
    return [];
  }
}

async function updateDailyLeaderboard(env, newItems) {
  if (!newItems.length) return;
  const key = `leaderboard:${getISTDateString()}`;
  let existing = [];
  const raw = await storeGet(env, key);
  if (raw) {
    try {
      existing = JSON.parse(raw);
    } catch (_) {}
  }

  const map = new Map();
  for (const item of [...existing, ...newItems]) {
    map.set(item.symbol, item);
  }
  const merged = Array.from(map.values())
    .sort((a, b) => b.quant.compositeScore - a.quant.compositeScore)
    .slice(0, 50);

  await storePut(env, key, merged, 86400);
}

async function getDailyLeaderboard(env) {
  const key = `leaderboard:${getISTDateString()}`;
  const raw = await storeGet(env, key);
  if (!raw) return [];
  try {
    return JSON.parse(raw);
  } catch (_) {
    return [];
  }
}

function calculateSMA(values, period) {
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / (slice.length || 1);
}

function calculateEMA(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function calculateRSI(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function calculateATR(highs, lows, closes, period = 14) {
  const trs = [];
  const len = Math.min(highs.length, lows.length, closes.length);
  for (let i = 1; i < len; i++) {
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
    trs.push(tr);
  }
  return calculateSMA(trs, period);
}

async function sendTelegramAlert(env, text, trackSubreq) {
  if (!env?.TELEGRAM_BOT_TOKEN || !env?.TELEGRAM_CHAT_ID) return;
  await sendTelegramMessage(env, env.TELEGRAM_CHAT_ID, text, trackSubreq);
}

async function sendTelegramMessage(env, chatId, text, trackSubreq) {
  try {
    if (trackSubreq) trackSubreq();
    const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
  } catch (_) {}
}

function getISTDate() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000);
}

function getISTDateString() {
  return getISTDate().toISOString().slice(0, 10);
}

function round2(num) {
  return Math.round((num + Number.EPSILON) * 100) / 100;
}
