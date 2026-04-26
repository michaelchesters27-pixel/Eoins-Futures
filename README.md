# EQuinn HSMT Background Scanner

Same-layout frontend scanner package for GitHub / Netlify / Supabase.

## Locked baseline for this package
- Strategy basis: EQuinn / HSMT intermarket divergence scanner
- Markets: NQ + ES futures
- Timeframes: M3 primary, M5 secondary / context
- New York timezone base
- Active setup windows: 03:15-06:00 ET and 09:45-12:30 ET
- Default active scan cadence: every 1 minute
- Monitor window: 06:00-17:00 ET with active sessions overriding monitor mode
- Default monitor cadence: every 5 minutes
- Same frontend layout as the previous scanner
- Runtime settings panel with Save Changes + Reset to Default
- Background scanning only: the scanner keeps running even if the laptop is closed

## Important note about live data
This package is deliberately provider-agnostic because the live feed has not been locked yet.

It ships with:
- `MARKET_DATA_PROVIDER=demo` fallback so the dashboard works immediately after deploy
- a generic JSON adapter scaffold for a future live provider

When you confirm the real feed, replace the adapter logic in `netlify/functions/lib/data-provider.js`
or point `MARKET_DATA_PROVIDER=generic_json` at a compatible endpoint.

## Expected generic JSON endpoints
If you use `MARKET_DATA_PROVIDER=generic_json`, the package expects:
- `GET {MARKET_DATA_BASE_URL}/candles?symbol=NQM2026&interval=3min&limit=200`
- `GET {MARKET_DATA_BASE_URL}/candles?symbol=ESM2026&interval=3min&limit=200`

The endpoint should return either:
- an array of candles, or
- `{ "data": [...] }`, or
- `{ "candles": [...] }`

Each candle should include:
- `timestamp` or `datetime`
- `open`
- `high`
- `low`
- `close`
- optional `volume`

## Deploy steps
1. Push this folder to a new GitHub repo.
2. Create a Netlify site from that repo.
3. In Netlify environment variables, add:
   - `APP_TIMEZONE`
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - optional live-feed vars: `MARKET_DATA_PROVIDER`, `MARKET_DATA_BASE_URL`, `MARKET_DATA_API_KEY`
4. In Supabase SQL editor, run `supabase/sql/schema.sql`.
5. Deploy the site.
6. Open the site. The scanner dashboard and settings panel will load from Supabase.

## Notes
- The frontend is only a dashboard and settings surface.
- Netlify scheduled functions do the scanning in the background.
- Active windows allow new setup creation.
- Monitor mode tracks existing ideas until the configured market-close end time.
- Demo provider mode is clearly labelled in summary / reasoning so it is not mistaken for a live feed.
