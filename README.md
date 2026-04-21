# XAU/USD Liquidity Sweep Scanner

Background-running XAU/USD scanner using a session liquidity sweep + reclaim model.

## Locked strategy
- Market: XAU/USD only
- H1 directional filter (not an overly strict cage)
- M15 key-level context
- M5 sweep/reclaim trigger
- Pending order ideas only: Buy Stop / Sell Stop
- TP1 = 1.5R, TP2 = 3.0R
- TP1 first = WIN, SL first = LOSS

## Locked schedule (UK time)
- 07:00–08:00 light pre-session scan every 5 minutes
- 08:00–10:30 active scan every 1 minute
- 13:30–16:30 active scan every 1 minute
- 16:30–22:00 monitor mode every 1 hour
- Overnight and weekends off

## Setup
1. Run `supabase/sql/schema.sql` in Supabase.
2. Add the env vars from `.env.example` in Netlify.
3. Deploy from GitHub to Netlify.

## API routes
- `/api/state`
- `/api/manual-scan`
- `/api/settings`
- `/api/save-settings`
- `/api/reset-settings`
