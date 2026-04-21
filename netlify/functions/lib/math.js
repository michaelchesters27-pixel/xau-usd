function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function round(value, digits = 5) {
  if (value == null || !Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function ema(values, length) {
  if (!values || values.length < length) return [];
  const k = 2 / (length + 1);
  const out = [];
  let prev = values.slice(0, length).reduce((a, b) => a + b, 0) / length;
  for (let i = 0; i < values.length; i += 1) {
    if (i < length - 1) {
      out.push(null);
      continue;
    }
    if (i === length - 1) {
      out.push(prev);
      continue;
    }
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function atr(candles, length = 14) {
  if (!candles || candles.length < length + 1) return [];
  const trs = candles.map((c, idx) => {
    if (idx === 0) return c.high - c.low;
    const prevClose = candles[idx - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  return ema(trs, length).map((v) => (v == null ? null : v));
}

function pipSize(pair = 'EUR/USD') {
  return pair.includes('JPY') ? 0.01 : 0.0001;
}

function pipsBetween(a, b, pair = 'EUR/USD') {
  const size = pipSize(pair);
  return Math.abs(a - b) / size;
}

function percentRetrace(start, end, pullback) {
  const impulse = Math.abs(end - start);
  if (!impulse) return 0;
  return Math.abs(end - pullback) / impulse;
}

module.exports = {
  toNum,
  clamp,
  round,
  ema,
  atr,
  pipSize,
  pipsBetween,
  percentRetrace,
};
