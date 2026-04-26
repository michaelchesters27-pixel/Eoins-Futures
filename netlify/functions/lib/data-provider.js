const { DateTime } = require('luxon');
const { safeNumber } = require('./math');

const PROVIDER = (process.env.MARKET_DATA_PROVIDER || 'demo').toLowerCase();
const BASE_URL = process.env.MARKET_DATA_BASE_URL || '';
const API_KEY = process.env.MARKET_DATA_API_KEY || '';

function providerLabel() {
  if (PROVIDER === 'generic_json') return 'GENERIC_JSON';
  return 'DEMO';
}

function parseRows(rows = []) {
  return rows
    .map((row) => ({
      datetime: row.datetime || row.timestamp || row.time || row.ts,
      open: safeNumber(row.open),
      high: safeNumber(row.high),
      low: safeNumber(row.low),
      close: safeNumber(row.close),
      volume: safeNumber(row.volume, 1),
    }))
    .filter((row) => row.datetime && row.open != null && row.high != null && row.low != null && row.close != null)
    .sort((a, b) => new Date(a.datetime).getTime() - new Date(b.datetime).getTime());
}

async function fetchGenericJsonSeries(symbol, interval, limit = 200) {
  if (!BASE_URL) throw new Error('MARKET_DATA_BASE_URL is missing for generic_json provider');
  const url = new URL(`${BASE_URL.replace(/\/$/, '')}/candles`);
  url.searchParams.set('symbol', symbol);
  url.searchParams.set('interval', interval);
  url.searchParams.set('limit', String(limit));
  const headers = {};
  if (API_KEY) {
    headers['authorization'] = `Bearer ${API_KEY}`;
    headers['x-api-key'] = API_KEY;
  }
  const res = await fetch(url.toString(), { headers });
  if (!res.ok) throw new Error(`Data provider HTTP ${res.status}`);
  const json = await res.json();
  const rows = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.candles) ? json.candles : [];
  return parseRows(rows);
}

function pseudo(seed) {
  const x = Math.sin(seed) * 10000;
  return x - Math.floor(x);
}

function generateDemoSeries(symbol, interval, limit = 200) {
  const minutes = Number(String(interval).replace(/[^0-9]/g, '') || 3);
  const now = DateTime.utc().startOf('minute');
  const last = now.minus({ minutes: now.minute % minutes, seconds: now.second, milliseconds: now.millisecond });
  const symbolBias = symbol.toUpperCase().includes('NQ') ? 21250 : 5950;
  const amp = symbol.toUpperCase().includes('NQ') ? 22 : 6;
  const phase = symbol.toUpperCase().includes('NQ') ? 0.2 : 1.05;
  const out = [];
  for (let i = limit; i >= 1; i -= 1) {
    const dt = last.minus({ minutes: minutes * i });
    const t = dt.toSeconds() / 60;
    const wave = Math.sin((t / 17) + phase) * amp + Math.cos((t / 7) - phase) * amp * 0.35;
    const drift = Math.sin((t / 59) + phase) * amp * 0.7;
    const noise = (pseudo(t + phase) - 0.5) * amp * 0.3;
    const mid = symbolBias + wave + drift + noise;
    const body = (pseudo(t * 1.17 + phase) - 0.5) * amp * 0.45;
    const prevClose = out.length ? out[out.length - 1].close : mid - body;
    const open = prevClose;
    const close = mid + body;
    const high = Math.max(open, close) + Math.abs((pseudo(t * 1.51 + phase) - 0.5) * amp * 0.4);
    const low = Math.min(open, close) - Math.abs((pseudo(t * 1.91 + phase) - 0.5) * amp * 0.4);
    out.push({
      datetime: dt.toISO(),
      open,
      high,
      low,
      close,
      volume: Math.floor(100 + pseudo(t * 2.31 + phase) * 900),
    });
  }
  return out;
}

async function fetchSeries(symbol, interval, limit = 200) {
  if (PROVIDER === 'generic_json') return fetchGenericJsonSeries(symbol, interval, limit);
  return generateDemoSeries(symbol, interval, limit);
}

module.exports = {
  fetchSeries,
  providerLabel,
};
