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
 
