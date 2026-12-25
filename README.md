# NSE Live Top Gainers Telegram Bot (Cloudflare Workers + GitHub)

## Folder Structure in GitHub
Place the downloaded files in your repository as follows:
- `wrangler.toml` (root folder)
- `package.json` (root folder)
- `src/index.js` (rename `index.js` and place inside `src/` folder)

## Deployment Steps
1. Push `wrangler.toml`, `package.json`, and `src/index.js` to your GitHub repository.
2. Open **Cloudflare Dashboard -> Workers & Pages -> Create -> Import a repository** and connect your GitHub repository.
3. Go to **Settings -> Variables and Secrets** on your Worker and add:
   - `TELEGRAM_BOT_TOKEN` (Encrypted)
   - `TELEGRAM_CHAT_ID` (Encrypted)
4. (Optional) Create a KV namespace named `MARKET_KV` in **Storage & Databases -> KV**, bind it to your Worker as `MARKET_KV`, and uncomment the `[[kv_namespaces]]` block in `wrangler.toml` for exact 1-minute volume delta tracking.
5. Test anytime by opening `https://<your-worker>.workers.dev/send-now?bucket=allSec&limit=50`.
# 📈 NSE Live Top Gainers Telegram Bot (Cloudflare Workers + GitHub)

An automated, serverless **NSE India Live Top Gainers Telegram Bot** built on **Cloudflare Workers** and **GitHub**. Every **1 minute** during live NSE market hours (**9:15 AM – 3:30 PM IST, Monday–Friday**), it fetches clean mainboard `EQ` top gainers priced between **₹100 and ₹700**, analyzes volume and 1-minute buy/sell pressure using **Cloudflare KV**, attaches clickable **Today & Yesterday** news links, and sends everything in **1 single Telegram message**.

---

## ✨ Key Features

- **1-Minute Live Cron Schedule:** Automatically runs every 1 minute during NSE market hours (`09:15–15:30 IST`, Mon–Fri) and stays paused on weekends/after-hours.
- **Dual-Feed Resilience (Zero `403` Downtime):** Fetches live quotes directly from NSE's `NIFTY TOTAL MARKET` index (`750` mainboard stocks) with an automatic fallback to Yahoo Finance India's NSE screener.
- **Clean `EQ`-Only Filter:** Automatically blocks restricted, SME, surveillance, and debt series suffixes (`-ST`, `-SM`, `-BE`, `-BL`, `-BT`, `-BZ`, `-RR`, `-NO`, `-N1`–`-N9`, etc.) while keeping valid hyphenated symbols like `BAJAJ-AUTO`.
- **Smart Price Band (`₹100 – ₹700`):** Skips sub-₹100 penny stocks and expensive stocks above ₹700 (`MIN_PRICE = 100`, `MAX_PRICE = 700`).
- **Volume & Buy/Sell Momentum Indicators:**
  - `🟢` **High Volume** (`≥ 5,00,000` shares) vs. `🔴` **Low Volume** (`< 5,00,000` shares) formatted in Indian units (`Cr`, `L`, `K`).
  - **1-Minute Volume Delta (`MARKET_KV`):** Tracks the previous minute's snapshot to display exact 1-minute buying/selling volume surges (`Buy▲🟢(+1.45L) Sell▼🔴`).
- **Inline Strategy Tags:**
  - `⭐INTRADAY`: High-volume `₹100–₹700` momentum setups closing near day highs (`+5%` to `+16%`).
  - `🏛️LONG`: Uptrending stocks trading above their 200-DMA / upper 52-week range with healthy fundamentals.
  - `⭐INTRA+LONG`: Stocks qualifying for both intraday momentum and long-term trend strength.
- **Today & Yesterday News Links (`📰 ... 🔗`):** Checks every filtered stock in parallel and embeds clickable news headlines published **Today** or **Yesterday** (IST) directly inline.
- **Single-Message Delivery:** Fits cleanly inside Telegram's **4,096-character limit** (`parts: 1`) with link previews disabled.

---

## 📁 Project Structure

```text
nse-top-gainers-bot/
├── .github/
│   └── workflows/
│       └── deploy.yml      # Auto-deploys to Cloudflare Workers on push to main
├── package.json            # Node & Wrangler configuration
├── wrangler.toml           # Worker settings, 1-min cron trigger & MARKET_KV binding
├── README.md               # Project documentation
└── src/
    └── index.js            # Main Cloudflare Worker script (v16-price-100-700-all-news-2d)
```

---

## 🚀 Setup & Deployment Guide

### 1. Create a Telegram Bot & Get Your Chat ID
1. Open Telegram, message **@BotFather**, run `/newbot`, and copy your **`TELEGRAM_BOT_TOKEN`**.
2. Open your new bot's chat and tap **Start** (or add the bot as an **Admin** in your Telegram group/channel).
3. Get your **`TELEGRAM_CHAT_ID`** via `@userinfobot` (or `https://api.telegram.org/bot<TOKEN>/getUpdates`).

### 2. Create `MARKET_KV` in Cloudflare
1. Log in to the [Cloudflare Dashboard](https://dash.cloudflare.com) → **Storage & Databases** → **KV**.
2. Click **Create a namespace**, name it **`MARKET_KV`**, and copy its **32-character Namespace ID**.
3. Open `wrangler.toml` in your repository and paste your ID:
   ```toml
   name = "nse-top-gainers-bot"
   main = "src/index.js"
   compatibility_date = "2026-12-01"

   [triggers]
   crons = ["* 3-10 * * 1-5"]

   [[kv_namespaces]]
   binding = "MARKET_KV"
   id = "YOUR_32_CHARACTER_KV_ID"
   ```

### 3. Configure Secrets
Add these secrets in **Cloudflare Dashboard → Workers & Pages → `nse-top-gainers-bot` → Settings → Variables and Secrets** (and in **GitHub → Settings → Secrets and variables → Actions** if using GitHub Actions):

| Secret Name | Description |
| :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Bot API token from `@BotFather` |
| `TELEGRAM_CHAT_ID` | Target Telegram user ID, group ID, or channel ID |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with *Workers Scripts Write* & *Workers KV Storage Write* *(for GitHub Actions)* |
| `CLOUDFLARE_ACCOUNT_ID` | Your 32-character Cloudflare Account ID *(for GitHub Actions)* |

---

## 🧪 Endpoints & Testing

| Endpoint | Description |
| :--- | :--- |
| `GET /` | Health check returning current Worker version (`v16-price-100-700-all-news-2d`) and active filters |
| `GET /send-now` | Immediately fetches live/closing top gainers (`₹100–₹700`) and sends a Telegram alert (works 24/7) |
| `GET /send-now?limit=20` | Sends a custom number of top gainers (up to `30`) |

---

## 📱 Sample Telegram Output

```text
🟢 NSE ₹100–₹700 Top Gainers [NSE via Yahoo Feed] • 25 Dec, 10:12:00 pm IST

1. CARLINDIA 🏛️LONG ₹503.80 (+18.54%) | P:425.00 H:526.00 L:495.05
   Vol:7.32Cr🟢 | Sell▲🔴 Buy▼🔴 | 📰 Carlton India debuts strong on NSE... (Yesterday) 🔗
2. TRUALT ⭐INTRADAY ₹337.70 (+15.04%) | P:293.55 H:347.40 L:281.35
   Vol:48.87L🟢 | Buy▲🟢 Sell▼🔴 | 📰 TruAlt Bioenergy shares jump 15%... (Yesterday) 🔗
3. JUBLINGREA ⭐INTRA+LONG ₹662.40 (+14.89%) | P:576.55 H:691.85 L:620.90
   Vol:3.34Cr🟢 | Buy▲🟢 Sell▼🔴 | 📰 Jubilant Ingrevia signs 15-year... (Yesterday) 🔗
```

---

## ⚙️ Customization (`src/index.js`)

You can adjust the screener thresholds at the top of `src/index.js` anytime:

```javascript
const DEFAULT_INDEX = "NIFTY TOTAL MARKET";
const DEFAULT_LIMIT = 30;
const MIN_PRICE = 100;           // Minimum share price (₹)
const MAX_PRICE = 700;           // Maximum share price (₹)
const HIGH_VOL_THRESHOLD = 500000; // 5 Lakh shares = 🟢 High Vol
```

---

> **Disclaimer:** This project is for informational and educational market tracking only and does not constitute SEBI-registered financial or investment advice.
