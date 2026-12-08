# 🚆 Realtime PNR Tracker

Free Indian Railways **PNR status tracker with Telegram alerts**. Send the bot your PNR and it messages you when your waitlist, RAC or chart status changes. No signup, no app, runs entirely on free tiers.

> Not affiliated with IRCTC or Indian Railways. Status comes from a third-party API and can lag behind the official site. Always confirm on IRCTC before travelling.

**Try it:** [@realtimepnrtracker_bot](https://t.me/realtimepnrtracker_bot)

## Features

- Alerts **only when something changes** (WL → RAC → CNF, seat/berth assigned, chart prepared)
- Per-PNR check interval: 1, 2, 3, 6 or 12 hours
- Auto-stops when all seats are confirmed with the chart prepared, when cancelled, or 12 hours after the journey date
- One API call per PNR no matter how many people track it (shared cache)
- Hard monthly API cap and a per-user lookup limit so the free quota can't be drained
- No passenger names stored, PNR masked in messages

## Bot commands

| Command | What it does |
|---|---|
| `/track 1234567890 [hours]` | Start tracking (default every 3h). Sending just the PNR also works |
| `/status 1234567890` | Current status of a PNR you track |
| `/list` | Your tracked PNRs |
| `/interval 1234567890 6` | Change how often it's checked |
| `/stop 1234567890` / `/stop all` | Stop tracking and delete |
| `/privacy` | What is stored |

## How it works

```
Telegram ──webhook──▶ Cloudflare Worker ──▶ D1 (subscriptions, cache, usage)
                           ▲                      │
   Cron Trigger (hourly) ──┘── due PNRs ──▶ RapidAPI PNR status ──▶ compare ──▶ Telegram alert (only if changed)
```

Stack: Cloudflare Workers + D1 + Cron Triggers and a Telegram bot, with two interchangeable PNR data sources: [irctc.dev](https://irctc.dev) first and a RapidAPI PNR status API as automatic backup. All free tiers. Each source has its own budget, and if one is down, out of credits or rejects the key, the next one is used.

## Self-host in about 15 minutes

You need: Node 18+, Git, a free [Cloudflare](https://dash.cloudflare.com/sign-up) account, a Telegram bot token from [@BotFather](https://t.me/BotFather), and a key for at least one data source: [irctc.dev](https://irctc.dev) (sign in with Google for free credits) and/or a RapidAPI PNR status API (free plan). Set only the keys you have.

```bash
git clone https://github.com/realjaine/realtimepnrtracker.git
cd realtimepnrtracker
npm install
npx wrangler login
```

**1. Create the database.** Run `npm run db:create`, then copy the printed `database_id` into `wrangler.toml`. Then create the tables:

```bash
npm run db:init
```

**2. Set the API host.** In the RapidAPI playground, open the code snippet and copy the `x-rapidapi-host` value into `RAPIDAPI_HOST` in `wrangler.toml`. Also set `MONTHLY_API_LIMIT` a little **below** your plan's monthly quota.

**3. Deploy.**

```bash
npm run deploy
```

This prints your URL, e.g. `https://realtimepnrtracker.<your-subdomain>.workers.dev`.

**4. Add secrets** (you'll be prompted to paste each value; they are never stored in the repo):

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put IRCTCDEV_KEY      # main data source (optional if you use RapidAPI)
npx wrangler secret put RAPIDAPI_KEY      # backup data source (optional if you use irctc.dev)
npx wrangler secret put WEBHOOK_SECRET    # any long random string
```

**5. Connect Telegram to your Worker** (PowerShell shown; on macOS/Linux use `export`):

```powershell
$env:BOT_TOKEN="123456:your-token"
$env:WEBHOOK_SECRET="the-same-random-string-as-above"
$env:WORKER_URL="https://realtimepnrtracker.<your-subdomain>.workers.dev"
npm run set-webhook
```

**6. Test.** Open your bot in Telegram and send a PNR.

### Configuration (`wrangler.toml` → `[vars]`)

| Variable | Default | Meaning |
|---|---|---|
| `RAPIDAPI_HOST` | – | Host from the RapidAPI code snippet |
| `MONTHLY_API_LIMIT` | 90 | RapidAPI: stop after this many calls in a calendar month |
| `IRCTCDEV_CREDIT_LIMIT` | 9000 | irctc.dev: stop after this many credits in total (the free bonus is one-time) |
| `IRCTCDEV_CREDITS_PER_CALL` | 1 | Credits one PNR check costs (check your irctc.dev dashboard) |
| `MAX_PNRS_PER_CHAT` | 3 | PNRs one person can track |
| `LOOKUPS_PER_CHAT_PER_HOUR` | 5 | Fresh API lookups one person can trigger per hour |
| `MAX_PNRS_PER_RUN` | 15 | PNRs checked per hourly run (keeps within free-plan limits; the rest are handled next hour) |

### Check API usage

```bash
npx wrangler d1 execute realtimepnrtracker-db --remote --command "SELECT * FROM api_usage"
# rows: "2026-12" = RapidAPI calls this month, "irctcdev-total" = irctc.dev credits used so far
```

## Develop and test

```bash
npm test
```

The tests run the bot and the hourly job against an in-memory SQLite stand-in for D1 and a fake RapidAPI/Telegram, covering change detection, intervals, caching, budgets, auto-stop and blocked users.

## Privacy

Stored: Telegram chat ID, PNR, check interval, last status seen, and a short-lived cache of the normalized status. No passenger names. A PNR's data is deleted when the user runs `/stop` or 12 hours after the journey date. Messages show only the last 4 digits of a PNR, and the code never logs PNRs.

## License

MIT
