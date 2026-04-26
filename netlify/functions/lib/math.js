function roundPrice(value, digits = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function safeNumber(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function ema(values, period) {
  const p = Math.max(1, Number(period || 1));
  const out = [];
  const k = 2 / (p + 1);
  let prev = null;
  for (const value of values) {
    const v = Number(value);
    if (!Number.isFinite(v)) {
      out.push(prev);
      continue;
    }
    prev = prev == null ? v : v * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function atr(candles, period = 14) {
  const p = Math.max(1, Number(period || 14));
  const trs = candles.map((c, i) => {
    if (i === 0) return Math.max(c.high - c.low, 0);
    const prevClose = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  return ema(trs, p);
}

function directionOf(candle) {
  if (!candle) return 0;
  if (candle.close > candle.open) return 1;
  if (candle.close < candle.open) return -1;
  return 0;
}

function priceDistanceTicks(a, b, tickSize) {
  const tick = Math.max(0.00001, Number(tickSize || 0.25));
  return Math.abs(Number(a) - Number(b)) / tick;
}

module.exports = {
  roundPrice,
  safeNumber,
  ema,
  atr,
  directionOf,
  priceDistanceTicks,
};
