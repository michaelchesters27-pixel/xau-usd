const { DateTime } = require('luxon');
const { createSupabaseAdmin } = require('./supabase');
const { DEFAULT_SETTINGS, mergeSettings } = require('./default-settings');
const { ema, atr, round } = require('./math');

const PAIR = 'XAU/USD';
const SCANNER_CODE = 'xauusd-liquidity-sweep-master';
const APP_TZ = process.env.APP_TIMEZONE || 'Europe/London';

function jsonHeaders() {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
}

function parseTimeToMinutes(text) {
  const [h, m] = String(text || '00:00').split(':').map((v) => Number(v || 0));
  return h * 60 + m;
}

function nowLocal() {
  return DateTime.now().setZone(APP_TZ);
}

function weekdayAllowed(settings, local) {
  if (settings.weekendScanning) return true;
  return local.weekday >= 1 && local.weekday <= 5;
}

function insideWindow(local, startText, endText) {
  const minutes = local.hour * 60 + local.minute;
  const start = parseTimeToMinutes(startText);
  const end = parseTimeToMinutes(endText);
  return minutes >= start && minutes < end;
}

function activeWindowMeta(local, sessions, intervalMin, label) {
  const hit = sessions.find((s) => insideWindow(local, s.start, s.end));
  if (!hit) return null;
  return { ...hit, intervalMin, label };
}

function getScheduleState(settings, local) {
  const weekday = weekdayAllowed(settings, local);
  if (!weekday) {
    return {
      mode: 'IDLE',
      lightWindow: false,
      activeWindow: false,
      monitorWindow: false,
      canScan: false,
      createIdeas: false,
      intervalMin: null,
    };
  }

  const light = activeWindowMeta(local, settings.lightSessions || [], Number(settings.lightScanIntervalMin || 5), 'PRESESSION');
  const active = activeWindowMeta(local, settings.activeSessions || [], Number(settings.activeScanIntervalMin || 1), 'ACTIVE');
  const monitorWindow = !!settings.monitorEnabled && insideWindow(local, settings.monitorStart, settings.monitorEnd);

  if (active) {
    return {
      mode: 'ACTIVE',
      lightWindow: false,
      activeWindow: true,
      monitorWindow: false,
      canScan: true,
      createIdeas: true,
      intervalMin: active.intervalMin,
      window: active,
    };
  }

  if (light) {
    return {
      mode: 'PRESESSION',
      lightWindow: true,
      activeWindow: false,
      monitorWindow: false,
      canScan: true,
      createIdeas: false,
      intervalMin: light.intervalMin,
      window: light,
    };
  }

  if (monitorWindow) {
    return {
      mode: 'MONITOR',
      lightWindow: false,
      activeWindow: false,
      monitorWindow: true,
      canScan: true,
      createIdeas: false,
      intervalMin: Number(settings.monitorScanIntervalMin || 60),
      window: { start: settings.monitorStart, end: settings.monitorEnd, intervalMin: Number(settings.monitorScanIntervalMin || 60), label: 'MONITOR' },
    };
  }

  return {
    mode: 'IDLE',
    lightWindow: false,
    activeWindow: false,
    monitorWindow: false,
    canScan: false,
    createIdeas: false,
    intervalMin: null,
  };
}

function isAlignedMinute(local, intervalMin) {
  const safe = Math.max(1, Number(intervalMin || 1));
  return local.minute % safe === 0;
}

function isDueTrigger(trigger, settings, local, force = false) {
  if (force || trigger === 'MANUAL') return true;
  const schedule = getScheduleState(settings, local);
  if (trigger === 'ACTIVE') return (schedule.activeWindow || schedule.lightWindow) && isAlignedMinute(local, schedule.intervalMin);
  if (trigger === 'MONITOR') return schedule.monitorWindow && isAlignedMinute(local, schedule.intervalMin);
  return schedule.canScan && isAlignedMinute(local, schedule.intervalMin);
}

function computeNextScanText(settings, local) {
  for (let i = 1; i <= 60 * 48; i += 1) {
    const candidate = local.plus({ minutes: i }).startOf('minute');
    const schedule = getScheduleState(settings, candidate);
    if (schedule.canScan && isAlignedMinute(candidate, schedule.intervalMin)) return candidate.toFormat('HH:mm');
  }
  return '--';
}

async function fetchSeries(symbol, interval, outputsize = 200) {
  const key = process.env.TWELVEDATA_API_KEY;
  if (!key) throw new Error('Missing TWELVEDATA_API_KEY');
  const url = new URL('https://api.twelvedata.com/time_series');
  url.searchParams.set('symbol', symbol);
  url.searchParams.set('interval', interval);
  url.searchParams.set('outputsize', String(outputsize));
  url.searchParams.set('timezone', 'UTC');
  url.searchParams.set('apikey', key);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}`);
  const json = await res.json();
  if (json.status === 'error') throw new Error(json.message || 'Twelve Data error');
  const values = Array.isArray(json.values) ? json.values.slice().reverse() : [];
  return values.map((row) => ({
    datetime: row.datetime,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume || 0),
  }));
}

function toUtcIso(sqlDatetime) {
  return DateTime.fromSQL(sqlDatetime, { zone: 'utc' }).toISO();
}

function toLocal(sqlDatetime) {
  return DateTime.fromSQL(sqlDatetime, { zone: 'utc' }).setZone(APP_TZ);
}

function localDateKey(sqlDatetime) {
  return toLocal(sqlDatetime).toFormat('yyyy-LL-dd');
}

function withPoint(settings) {
  return Number(settings.pointSize || 0.1);
}

function fmt(value) {
  return round(value, 2);
}

function between(value, a, b) {
  return value >= Math.min(a, b) && value <= Math.max(a, b);
}

function nearestDistance(value, level) {
  return Math.abs(Number(value) - Number(level));
}

function isNearLevel(value, level, tolerance) {
  return nearestDistance(value, level) <= Number(tolerance || 0);
}

function buildCacheEnvelope(values) {
  return {
    fetchedAt: DateTime.utc().toISO(),
    values,
  };
}

function shouldRefreshCache(cache, refreshMin, force = false) {
  if (force || !cache || !Array.isArray(cache.values) || !cache.values.length || !cache.fetchedAt) return true;
  const age = DateTime.utc().diff(DateTime.fromISO(cache.fetchedAt, { zone: 'utc' }), 'minutes').minutes;
  return age >= Math.max(1, Number(refreshMin || 1)) - 0.05;
}

async function getSeriesWithCache(stateRow, cacheKey, interval, outputsize, refreshMin, force = false) {
  const existing = stateRow?.raw_payload?.cache?.[cacheKey];
  if (!shouldRefreshCache(existing, refreshMin, force)) {
    return { values: existing.values, cache: existing };
  }
  const values = await fetchSeries(PAIR, interval, outputsize);
  return { values, cache: buildCacheEnvelope(values) };
}

function detectH1Filter(h1, settings) {
  const closes = h1.map((c) => c.close);
  const fastArr = ema(closes, settings.biasEmaFast);
  const slowArr = ema(closes, settings.biasEmaSlow);
  const latest = h1.at(-1);
  const fast = fastArr.at(-1);
  const slow = slowArr.at(-1);
  const atrArr = atr(h1, settings.atrLength);
  const atrNow = atrArr.at(-1) || 0;
  const separation = fast != null && slow != null ? Math.abs(fast - slow) : 0;
  const strongBullish = !!latest && !!fast && !!slow && latest.close > fast && fast > slow && separation >= atrNow * 0.08;
  const strongBearish = !!latest && !!fast && !!slow && latest.close < fast && fast < slow && separation >= atrNow * 0.08;
  const buyAllowed = !!latest && !!slow && (latest.close >= slow || fast >= slow || !strongBearish);
  const sellAllowed = !!latest && !!slow && (latest.close <= slow || fast <= slow || !strongBullish);
  const bias = strongBullish ? 'BULLISH' : strongBearish ? 'BEARISH' : 'NEUTRAL';
  return {
    bias,
    strongBullish,
    strongBearish,
    buyAllowed,
    sellAllowed,
    emaFast: fmt(fast),
    emaSlow: fmt(slow),
    separation: fmt(separation),
    atr: fmt(atrNow),
    latestClose: fmt(latest?.close),
  };
}

function computeKeyLevels(m15, settings, local) {
  const currentDay = local.toFormat('yyyy-LL-dd');
  const prevDay = local.minus({ days: 1 }).toFormat('yyyy-LL-dd');
  const asiaStartMin = parseTimeToMinutes(settings.asiaSessionStart || '00:00');
  const asiaEndMin = parseTimeToMinutes(settings.asiaSessionEnd || '08:00');
  const todays = m15.filter((c) => localDateKey(c.datetime) === currentDay);
  const prevBars = m15.filter((c) => localDateKey(c.datetime) === prevDay);
  const asiaBars = todays.filter((c) => {
    const lt = toLocal(c.datetime);
    const mins = lt.hour * 60 + lt.minute;
    return mins >= asiaStartMin && mins < Math.min(asiaEndMin, local.hour * 60 + local.minute + 1);
  });
  const price = m15.at(-1)?.close || 0;
  const step = Math.max(1, Number(settings.roundNumberStep || 50));
  const roundBelow = Math.floor(price / step) * step;
  const roundAbove = roundBelow + step;
  const asiaHigh = asiaBars.length ? Math.max(...asiaBars.map((c) => c.high)) : null;
  const asiaLow = asiaBars.length ? Math.min(...asiaBars.map((c) => c.low)) : null;
  const prevDayHigh = prevBars.length ? Math.max(...prevBars.map((c) => c.high)) : null;
  const prevDayLow = prevBars.length ? Math.min(...prevBars.map((c) => c.low)) : null;

  const levels = [
    asiaLow != null ? { key: 'ASIA_LOW', type: 'support', price: fmt(asiaLow) } : null,
    asiaHigh != null ? { key: 'ASIA_HIGH', type: 'resistance', price: fmt(asiaHigh) } : null,
    prevDayLow != null ? { key: 'PD_LOW', type: 'support', price: fmt(prevDayLow) } : null,
    prevDayHigh != null ? { key: 'PD_HIGH', type: 'resistance', price: fmt(prevDayHigh) } : null,
    { key: 'ROUND_BELOW', type: 'support', price: fmt(roundBelow) },
    { key: 'ROUND_ABOVE', type: 'resistance', price: fmt(roundAbove) },
  ].filter(Boolean);

  return {
    asiaHigh: fmt(asiaHigh),
    asiaLow: fmt(asiaLow),
    prevDayHigh: fmt(prevDayHigh),
    prevDayLow: fmt(prevDayLow),
    roundBelow: fmt(roundBelow),
    roundAbove: fmt(roundAbove),
    levels,
  };
}

function detectM15Context(m15, settings, keyLevels) {
  const latest = m15.at(-1);
  const prev = m15.at(-2);
  const lastBars = [latest, prev].filter(Boolean);
  const atrArr = atr(m15, settings.atrLength);
  const atrNow = atrArr.at(-1) || null;
  const tolerance = Number(settings.levelTolerance || 2);
  let bestLevel = null;
  for (const bar of lastBars) {
    for (const level of keyLevels.levels) {
      const interacted = between(level.price, bar.low - tolerance, bar.high + tolerance) || isNearLevel(bar.close, level.price, tolerance);
      if (!interacted) continue;
      const score = nearestDistance(bar.close, level.price);
      if (!bestLevel || score < bestLevel.score) {
        bestLevel = { ...level, score, barTime: toUtcIso(bar.datetime) };
      }
    }
  }
  return {
    valid: !!bestLevel,
    bestLevel,
    atr: fmt(atrNow),
    contextText: bestLevel ? `${bestLevel.key} in play` : 'No major level engaged yet',
  };
}

function makeTriggerBase(filter, settings, context) {
  return {
    direction: null,
    sweep: false,
    reclaim: false,
    bodyPct: null,
    wickPct: null,
    actionable: false,
    orderType: null,
    trigger: null,
    stop: null,
    riskPoints: null,
    levelKey: context.bestLevel?.key || null,
    levelPrice: context.bestLevel?.price || null,
    reason: null,
    filterPass: false,
  };
}

function detectM5Trigger(m5, settings, filter, keyLevels, context) {
  const latest = m5.at(-1);
  const prev = m5.at(-2);
  const history = m5.slice(-(Math.max(4, Number(settings.triggerSweepLookback || 8)) + 2), -1);
  const atrArr = atr(m5, settings.atrLength);
  const atrNow = atrArr.at(-1) || context.atr || 0;
  const tolerance = Number(settings.levelTolerance || 2);
  const minSweep = Number(settings.minSweepDistance || 0.6);
  const out = makeTriggerBase(filter, settings, context);
  if (!latest || !prev || !history.length) return out;

  const range = Math.max(latest.high - latest.low, 0.01);
  const bodyPct = Math.abs(latest.close - latest.open) / range;
  out.bodyPct = Number((bodyPct * 100).toFixed(1));

  const lowerWick = Math.min(latest.open, latest.close) - latest.low;
  const upperWick = latest.high - Math.max(latest.open, latest.close);
  const lowerWickPct = lowerWick / range;
  const upperWickPct = upperWick / range;

  const supportLevels = keyLevels.levels.filter((l) => l.type === 'support');
  const resistanceLevels = keyLevels.levels.filter((l) => l.type === 'resistance');

  const buySweep = supportLevels
    .map((level) => {
      const breach = level.price - latest.low;
      const reclaimed = latest.close > level.price + (settings.requireLevelReclaim ? 0 : -tolerance);
      const touched = breach >= minSweep || between(level.price, latest.low - tolerance, latest.low + tolerance);
      return {
        level,
        touched,
        reclaimed,
        breach,
        distance: nearestDistance(latest.close, level.price),
      };
    })
    .filter((x) => x.touched && x.reclaimed)
    .sort((a, b) => a.distance - b.distance)[0];

  const sellSweep = resistanceLevels
    .map((level) => {
      const breach = latest.high - level.price;
      const reclaimed = latest.close < level.price - (settings.requireLevelReclaim ? 0 : -tolerance);
      const touched = breach >= minSweep || between(level.price, latest.high - tolerance, latest.high + tolerance);
      return {
        level,
        touched,
        reclaimed,
        breach,
        distance: nearestDistance(latest.close, level.price),
      };
    })
    .filter((x) => x.touched && x.reclaimed)
    .sort((a, b) => a.distance - b.distance)[0];

  const bodyPass = bodyPct >= Number(settings.triggerBodyPctMin || 0.35);

  if (buySweep && (!sellSweep || buySweep.distance <= sellSweep.distance)) {
    out.direction = 'BUY';
    out.orderType = 'BUY_STOP';
    out.levelKey = buySweep.level.key;
    out.levelPrice = buySweep.level.price;
    out.sweep = true;
    out.reclaim = latest.close > latest.open && buySweep.reclaimed;
    out.wickPct = Number((lowerWickPct * 100).toFixed(1));
    out.filterPass = filter.buyAllowed;
    out.trigger = fmt(latest.high + Number(settings.entryBuffer || 0.2));
    const structureStop = latest.low - Number(settings.stopBuffer || 0.35);
    const maxRisk = atrNow * Math.max(0.4, Number(settings.stopAtrSanityMultiple || 0.8));
    const rawRisk = out.trigger - structureStop;
    out.stop = fmt(rawRisk <= maxRisk * 1.5 ? structureStop : out.trigger - maxRisk);
    out.riskPoints = fmt(out.trigger - out.stop);
    out.actionable = context.valid && out.filterPass && out.reclaim && bodyPass && lowerWickPct >= Number(settings.triggerWickPctMin || 0.25) && out.trigger > latest.close;
    out.reason = `${buySweep.level.key} swept and reclaimed upward`;
    return out;
  }

  if (sellSweep) {
    out.direction = 'SELL';
    out.orderType = 'SELL_STOP';
    out.levelKey = sellSweep.level.key;
    out.levelPrice = sellSweep.level.price;
    out.sweep = true;
    out.reclaim = latest.close < latest.open && sellSweep.reclaimed;
    out.wickPct = Number((upperWickPct * 100).toFixed(1));
    out.filterPass = filter.sellAllowed;
    out.trigger = fmt(latest.low - Number(settings.entryBuffer || 0.2));
    const structureStop = latest.high + Number(settings.stopBuffer || 0.35);
    const maxRisk = atrNow * Math.max(0.4, Number(settings.stopAtrSanityMultiple || 0.8));
    const rawRisk = structureStop - out.trigger;
    out.stop = fmt(rawRisk <= maxRisk * 1.5 ? structureStop : out.trigger + maxRisk);
    out.riskPoints = fmt(out.stop - out.trigger);
    out.actionable = context.valid && out.filterPass && out.reclaim && bodyPass && upperWickPct >= Number(settings.triggerWickPctMin || 0.25) && out.trigger < latest.close;
    out.reason = `${sellSweep.level.key} swept and rejected downward`;
    return out;
  }

  return out;
}

function buildTradeFromTrigger(triggerCtx, settings) {
  const tp1RR = Number(settings.tp1RR || 1.5);
  const tp2RR = Number(settings.tp2RR || 3.0);
  if (!triggerCtx.actionable || triggerCtx.trigger == null || triggerCtx.stop == null) {
    return {
      direction: triggerCtx.direction,
      orderType: triggerCtx.orderType,
      entry: null,
      stop: null,
      tp1: null,
      tp2: null,
      rrPrimary: tp1RR,
      rrExtended: tp2RR,
      actionable: false,
      validUntil: null,
      levelKey: triggerCtx.levelKey,
    };
  }
  const risk = Math.abs(triggerCtx.trigger - triggerCtx.stop);
  const bullish = triggerCtx.direction === 'BUY';
  const tp1 = bullish ? triggerCtx.trigger + risk * tp1RR : triggerCtx.trigger - risk * tp1RR;
  const tp2 = bullish ? triggerCtx.trigger + risk * tp2RR : triggerCtx.trigger - risk * tp2RR;
  return {
    direction: triggerCtx.direction,
    orderType: triggerCtx.orderType,
    entry: fmt(triggerCtx.trigger),
    stop: fmt(triggerCtx.stop),
    tp1: fmt(tp1),
    tp2: fmt(tp2),
    rrPrimary: tp1RR,
    rrExtended: tp2RR,
    actionable: true,
    validUntil: DateTime.utc().plus({ minutes: Number(settings.ideaValidityMinutes || 30) }).toISO(),
    levelKey: triggerCtx.levelKey,
  };
}

function buildChecklist(schedule, filter, keyLevels, context, triggerCtx, settings) {
  const directionKnown = triggerCtx.direction === 'BUY' || triggerCtx.direction === 'SELL';
  const items = [
    { key: 'window', label: 'Inside scheduled scan window', passed: schedule.canScan },
    { key: 'filter', label: 'H1 filter is not hostile', passed: directionKnown ? triggerCtx.filterPass : (filter.buyAllowed || filter.sellAllowed) },
    { key: 'level', label: 'Key level is mapped', passed: keyLevels.levels.length > 0 },
    { key: 'context', label: 'M15 context is meaningful', passed: context.valid },
    { key: 'sweep', label: 'M5 sweep is present', passed: triggerCtx.sweep },
    { key: 'reclaim', label: 'M5 reclaim / reject confirms', passed: triggerCtx.reclaim },
    { key: 'entry', label: 'Pending-order structure is valid', passed: triggerCtx.actionable },
  ];
  const passed = items.filter((item) => item.passed).length;
  const percent = Math.round((passed / items.length) * 100);
  return { items, passed, percent, building: percent >= Number(settings.buildingThresholdPct || 55) };
}

function buildScannerState(schedule, checklist, triggerCtx) {
  if (schedule.monitorWindow) return 'MONITORING';
  if (!schedule.canScan) return 'OFF_WINDOW';
  if (triggerCtx.actionable) return triggerCtx.direction === 'BUY' ? 'BUY_STOP_IDEA' : 'SELL_STOP_IDEA';
  if (checklist.building) return 'BUILDING';
  return 'NO_TRADE';
}

function buildSummary(state, schedule, filter, triggerCtx, context) {
  const bits = [`Mode ${schedule.mode}`];
  bits.push(`H1 ${filter.bias}`);
  if (context.bestLevel?.key) bits.push(`Level ${context.bestLevel.key}`);
  if (state === 'BUY_STOP_IDEA') return `Buy Stop idea ready. ${bits.join('. ')}. ${triggerCtx.reason}.`;
  if (state === 'SELL_STOP_IDEA') return `Sell Stop idea ready. ${bits.join('. ')}. ${triggerCtx.reason}.`;
  if (state === 'BUILDING') return `XAU structure is building around liquidity. ${bits.join('. ')}.`;
  if (state === 'MONITORING') return `Monitor mode only. Existing ideas are being tracked until 22:00 UK. ${bits.join('. ')}.`;
  if (schedule.mode === 'PRESESSION') return `Light pre-session scan. Building context before full trade creation. ${bits.join('. ')}.`;
  if (state === 'OFF_WINDOW') return `Scanner is outside the scheduled windows. ${bits.join('. ')}.`;
  return `No qualifying XAU sweep/reclaim setup on this scan. ${bits.join('. ')}.`;
}

function formatSessionLabel(schedule, local, settings) {
  if (schedule.lightWindow) return 'PRESESSION';
  if (schedule.activeWindow) return 'ACTIVE';
  if (schedule.monitorWindow) return 'MONITOR';
  if (!weekdayAllowed(settings, local)) return 'WEEKEND_OFF';
  return 'IDLE';
}

function buildReasoning(filter, keyLevels, context, triggerCtx, schedule) {
  const lines = [
    `Schedule mode: ${schedule.mode}`,
    `H1 filter: ${filter.bias}`,
    `Asia range: ${keyLevels.asiaLow != null && keyLevels.asiaHigh != null ? `${keyLevels.asiaLow}-${keyLevels.asiaHigh}` : 'building'}`,
    `Previous day range: ${keyLevels.prevDayLow != null && keyLevels.prevDayHigh != null ? `${keyLevels.prevDayLow}-${keyLevels.prevDayHigh}` : 'not ready'}`,
    `M15 context: ${context.contextText}`,
    `M5 sweep: ${triggerCtx.sweep ? 'yes' : 'no'}`,
    `M5 reclaim/reject: ${triggerCtx.reclaim ? 'yes' : 'no'}`,
    `Pending order valid: ${triggerCtx.actionable ? 'yes' : 'no'}`,
  ];
  return lines.join('. ');
}

async function ensureSettingsRow(supabase) {
  const { data } = await supabase.from('scanner_settings').select('*').eq('id', 1).maybeSingle();
  if (data) return data;
  const insert = {
    id: 1,
    scanner_code: SCANNER_CODE,
    settings: DEFAULT_SETTINGS,
    is_default_profile: true,
    updated_at: new Date().toISOString(),
  };
  await supabase.from('scanner_settings').upsert(insert, { onConflict: 'id' });
  return insert;
}

async function loadSettings(supabase) {
  const row = await ensureSettingsRow(supabase);
  return { row, settings: mergeSettings(row.settings || {}), isDefaultProfile: !!row.is_default_profile };
}

async function loadStateRow(supabase) {
  const { data } = await supabase.from('scanner_state').select('*').eq('id', 1).maybeSingle();
  return data || null;
}

async function saveSettingsToDb(supabase, incoming, reset = false) {
  const next = reset ? DEFAULT_SETTINGS : mergeSettings(incoming);
  const payload = {
    id: 1,
    scanner_code: SCANNER_CODE,
    settings: next,
    is_default_profile: reset ? true : JSON.stringify(next) === JSON.stringify(DEFAULT_SETTINGS),
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('scanner_settings').upsert(payload, { onConflict: 'id' });
  if (error) throw new Error(error.message);
  return payload;
}

function recentBarsSince(m1Bars, sinceIso) {
  if (!sinceIso) return m1Bars.slice(-240);
  const since = DateTime.fromISO(sinceIso, { zone: 'utc' }).minus({ minutes: 1 });
  return m1Bars.filter((bar) => DateTime.fromSQL(bar.datetime, { zone: 'utc' }) >= since);
}

function evaluateTradeRow(row, bars, nowUtcIso) {
  let status = row.status;
  let triggeredAt = row.triggered_at || null;
  let tp1HitAt = row.tp1_hit_at || null;
  let tp2HitAt = row.tp2_hit_at || null;
  let closedAt = row.closed_at || null;
  let outcomePrice = row.outcome_price || null;
  let outcomeNote = row.outcome_note || null;
  const isBuy = row.direction === 'BUY';
  const entry = Number(row.entry);
  const stop = Number(row.stop);
  const tp1 = Number(row.tp1);
  const tp2 = Number(row.tp2);
  const expiry = row.expiry_time ? DateTime.fromISO(row.expiry_time, { zone: 'utc' }) : null;

  for (const bar of bars) {
    const barTime = DateTime.fromSQL(bar.datetime, { zone: 'utc' });
    const touchedEntry = isBuy ? bar.high >= entry : bar.low <= entry;
    const touchedStop = isBuy ? bar.low <= stop : bar.high >= stop;
    const touchedTp1 = isBuy ? bar.high >= tp1 : bar.low <= tp1;
    const touchedTp2 = isBuy ? bar.high >= tp2 : bar.low <= tp2;

    if (status === 'WAITING') {
      if (expiry && barTime > expiry) {
        status = 'EXPIRED';
        closedAt = barTime.toISO();
        outcomeNote = 'Idea expired before trigger';
        break;
      }
      if (touchedEntry) {
        status = 'TRIGGERED';
        triggeredAt = barTime.toISO();
        outcomePrice = entry;
        if (touchedTp1) {
          status = 'WIN';
          tp1HitAt = barTime.toISO();
          if (touchedTp2) tp2HitAt = barTime.toISO();
          closedAt = barTime.toISO();
          outcomePrice = tp1;
          outcomeNote = touchedTp2 ? 'TP1 and TP2 reached after trigger' : 'TP1 hit first after trigger';
          break;
        }
        if (touchedStop) {
          status = 'LOSS';
          closedAt = barTime.toISO();
          outcomePrice = stop;
          outcomeNote = 'Stop loss hit after trigger';
          break;
        }
      } else if (touchedStop) {
        status = 'INVALIDATED';
        closedAt = barTime.toISO();
        outcomePrice = stop;
        outcomeNote = 'Setup invalidated before trigger';
        break;
      }
    } else if (status === 'TRIGGERED') {
      if (touchedTp1) {
        status = 'WIN';
        tp1HitAt = barTime.toISO();
        if (touchedTp2) tp2HitAt = barTime.toISO();
        closedAt = barTime.toISO();
        outcomePrice = tp1;
        outcomeNote = touchedTp2 ? 'TP1 and TP2 reached after trigger' : 'TP1 hit first after trigger';
        break;
      }
      if (touchedStop) {
        status = 'LOSS';
        closedAt = barTime.toISO();
        outcomePrice = stop;
        outcomeNote = 'Stop loss hit after trigger';
        break;
      }
    } else if (status === 'WIN') {
      if (!tp2HitAt && touchedTp2) {
        tp2HitAt = barTime.toISO();
        outcomeNote = 'TP1 hit first; TP2 later reached';
        break;
      }
    }
  }

  if (status === 'WAITING' && expiry && DateTime.fromISO(nowUtcIso, { zone: 'utc' }) > expiry) {
    status = 'EXPIRED';
    closedAt = nowUtcIso;
    outcomeNote = 'Idea expired before trigger';
  }

  return {
    status,
    triggered_at: triggeredAt,
    tp1_hit_at: tp1HitAt,
    tp2_hit_at: tp2HitAt,
    closed_at: closedAt,
    outcome_price: outcomePrice,
    outcome_note: outcomeNote,
    last_checked_at: nowUtcIso,
    updated_at: new Date().toISOString(),
  };
}

async function updateExistingTradeOutcomes(supabase, m1Bars, nowUtcIso) {
  const { data: rows, error } = await supabase.from('trade_ideas').select('*').in('status', ['WAITING', 'TRIGGERED', 'WIN']);
  if (error || !rows) return;
  for (const row of rows) {
    const bars = recentBarsSince(m1Bars, row.last_checked_at || row.scan_time);
    if (!bars.length) continue;
    const next = evaluateTradeRow(row, bars, nowUtcIso);
    const changed = Object.keys(next).some((key) => next[key] !== row[key]);
    if (changed) await supabase.from('trade_ideas').update(next).eq('id', row.id);
  }
}

function buildStats(rows) {
  const totalIdeas = rows.filter((r) => ['WAITING', 'TRIGGERED', 'WIN', 'LOSS', 'EXPIRED', 'INVALIDATED'].includes(r.status)).length;
  const wins = rows.filter((r) => r.status === 'WIN').length;
  const losses = rows.filter((r) => r.status === 'LOSS').length;
  const active = rows.filter((r) => ['WAITING', 'TRIGGERED'].includes(r.status)).length;
  const expired = rows.filter((r) => r.status === 'EXPIRED').length;
  const invalidated = rows.filter((r) => r.status === 'INVALIDATED').length;
  const building = rows.filter((r) => r.status === 'BUILDING').length;
  return {
    totalIdeas,
    wins,
    losses,
    active,
    expired,
    invalidated,
    building,
    winRate: wins + losses ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0,
  };
}

async function persistDashboard(supabase, payload, canStoreIdea) {
  const stateUpsert = {
    id: 1,
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: payload.state,
    direction: payload.trade.direction,
    order_type: payload.trade.orderType,
    bias: payload.bias,
    session: payload.session,
    entry: payload.trade.entry,
    stop: payload.trade.stop,
    tp1: payload.trade.tp1,
    tp2: payload.trade.tp2,
    rr_primary: payload.trade.rrPrimary,
    rr_extended: payload.trade.rrExtended,
    progress_percent: payload.progress.percent,
    summary: payload.summary,
    key_levels: payload.levels,
    checklist: payload.checklist,
    reasoning: payload.reasoning,
    last_scan_time: payload.scanTimeUtc,
    raw_payload: payload,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('scanner_state').upsert(stateUpsert, { onConflict: 'id' });
  if (error) throw new Error(error.message);

  const shouldStore = canStoreIdea && ['BUY_STOP_IDEA', 'SELL_STOP_IDEA', 'BUILDING'].includes(payload.state);
  if (shouldStore) {
    const candleKey = payload.latestM5CandleTimeUtc || payload.scanTimeUtc;
    const fingerprint = [payload.state, payload.trade.direction || 'NA', payload.trade.entry || 'NA', candleKey.slice(0, 16)].join('-');
    const { data: existing } = await supabase.from('trade_ideas').select('id').eq('fingerprint', fingerprint).maybeSingle();
    if (!existing) {
      const isIdea = payload.state === 'BUY_STOP_IDEA' || payload.state === 'SELL_STOP_IDEA';
      await supabase.from('trade_ideas').insert({
        scanner_code: SCANNER_CODE,
        pair: PAIR,
        state: payload.state,
        status: isIdea ? 'WAITING' : 'BUILDING',
        direction: payload.trade.direction,
        order_type: payload.trade.orderType,
        bias: payload.bias,
        session: payload.session,
        entry: payload.trade.entry,
        stop: payload.trade.stop,
        tp1: payload.trade.tp1,
        tp2: payload.trade.tp2,
        rr_primary: payload.trade.rrPrimary,
        rr_extended: payload.trade.rrExtended,
        progress_percent: payload.progress.percent,
        summary: payload.summary,
        checklist: payload.checklist,
        reasoning: payload.reasoning,
        fingerprint,
        latest_candle_time: payload.latestM5CandleTimeUtc,
        expiry_time: isIdea ? payload.trade.validUntil : null,
        last_checked_at: payload.scanTimeUtc,
        scan_time: payload.scanTimeUtc,
      });
    }
  }

  await supabase.from('scanner_runs').insert({
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: payload.state,
    progress_percent: payload.progress.percent,
    summary: payload.summary,
    scan_time: payload.scanTimeUtc,
  });

  const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(30);
  const { data: statsRows } = await supabase.from('trade_ideas').select('status');
  return { history: history || [], stats: buildStats(statsRows || []) };
}

function buildClosedDashboard(local, settings, isDefaultProfile, stateRow, history = [], stats = buildStats([])) {
  const schedule = getScheduleState(settings, local);
  const raw = stateRow?.raw_payload || {};
  return {
    ok: true,
    scanner: {
      name: 'XAU/USD Liquidity Sweep Scanner',
      code: SCANNER_CODE,
      pair: PAIR,
      state: stateRow?.state || (schedule.monitorWindow ? 'MONITORING' : 'OFF_WINDOW'),
      summary: stateRow?.summary || 'Scanner is outside the scheduled windows.',
      nextScanText: computeNextScanText(settings, local),
      marketOpen: weekdayAllowed(settings, local),
      activeWindow: schedule.activeWindow || schedule.lightWindow,
      monitorWindow: schedule.monitorWindow,
      canOpenNewTrades: schedule.createIdeas,
      bias: stateRow?.bias || '--',
      trendContext: raw.levels?.trendContext || '--',
      pullbackContext: raw.levels?.pullbackContext || '--',
      confirmationContext: raw.levels?.confirmationContext || '--',
      targetModel: `TP1 ${settings.tp1RR}R / TP2 ${settings.tp2RR}R`,
      lastScanAt: stateRow?.last_scan_time || null,
      price: raw.levels?.currentPrice ?? null,
      session: formatSessionLabel(schedule, local, settings),
      progressPercent: stateRow?.progress_percent ?? 0,
      checklist: stateRow?.checklist || [],
      trade: {
        direction: stateRow?.direction || null,
        orderType: stateRow?.order_type || null,
        entry: stateRow?.entry || null,
        stop: stateRow?.stop || null,
        tp1: stateRow?.tp1 || null,
        tp2: stateRow?.tp2 || null,
        rrPrimary: stateRow?.rr_primary || null,
        rrExtended: stateRow?.rr_extended || null,
        validUntil: raw.trade?.validUntil || null,
        actionable: ['BUY_STOP_IDEA', 'SELL_STOP_IDEA'].includes(stateRow?.state),
      },
      levels: stateRow?.key_levels || {},
      reasoning: stateRow?.reasoning || '--',
      stats,
      ideas: history,
      settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
    },
  };
}

function normaliseIncomingSettings(incoming = {}) {
  const clean = { ...incoming };
  const keys = [
    'lightScanIntervalMin','activeScanIntervalMin','monitorScanIntervalMin','biasEmaFast','biasEmaSlow','atrLength','h1RefreshIntervalMin','m15RefreshIntervalMin',
    'roundNumberStep','levelTolerance','minSweepDistance','triggerSweepLookback','triggerBodyPctMin','triggerWickPctMin','entryBuffer','stopBuffer','stopAtrSanityMultiple',
    'ideaValidityMinutes','tp1RR','tp2RR','buildingThresholdPct','pointSize'
  ];
  for (const key of keys) if (clean[key] !== undefined) clean[key] = Number(clean[key]);
  clean.monitorEnabled = !!clean.monitorEnabled;
  clean.requireLevelReclaim = !!clean.requireLevelReclaim;
  clean.weekendScanning = !!clean.weekendScanning;
  return clean;
}

async function runScan({ trigger = 'MANUAL', force = false } = {}) {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  const local = nowLocal();
  if (!isDueTrigger(trigger, settings, local, force)) {
    const stateRow = await loadStateRow(supabase);
    const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(30);
    const { data: statsRows } = await supabase.from('trade_ideas').select('status');
    return {
      ok: true,
      skipped: true,
      mode: trigger,
      message: 'Trigger fired but no scan was due at this time.',
      dashboard: buildClosedDashboard(local, settings, isDefaultProfile, stateRow, history || [], buildStats(statsRows || [])),
    };
  }

  const stateRow = await loadStateRow(supabase);
  const refreshAll = force || trigger === 'MANUAL';
  const [h1Pack, m15Pack, m5, m1] = await Promise.all([
    getSeriesWithCache(stateRow, 'h1', settings.filterTimeframe, 120, settings.h1RefreshIntervalMin, refreshAll),
    getSeriesWithCache(stateRow, 'm15', settings.contextTimeframe, 220, settings.m15RefreshIntervalMin, refreshAll),
    fetchSeries(PAIR, settings.triggerTimeframe, 220),
    fetchSeries(PAIR, settings.monitorTimeframe, 500),
  ]);

  const h1 = h1Pack.values;
  const m15 = m15Pack.values;
  const filter = detectH1Filter(h1, settings);
  const currentPrice = fmt(m1.at(-1)?.close ?? m5.at(-1)?.close ?? null);
  const keyLevels = computeKeyLevels(m15, settings, local);
  const context = detectM15Context(m15, settings, keyLevels);
  const triggerCtx = detectM5Trigger(m5, settings, filter, keyLevels, context);
  const trade = buildTradeFromTrigger(triggerCtx, settings);
  const schedule = getScheduleState(settings, local);
  const checklist = buildChecklist(schedule, filter, keyLevels, context, triggerCtx, settings);
  const state = buildScannerState(schedule, checklist, triggerCtx);
  const summary = buildSummary(state, schedule, filter, triggerCtx, context);
  const latestM5CandleTimeUtc = m5.at(-1)?.datetime ? toUtcIso(m5.at(-1).datetime) : null;
  const scanTimeUtc = DateTime.utc().toISO();

  await updateExistingTradeOutcomes(supabase, m1, scanTimeUtc);

  const payload = {
    ok: true,
    scanTimeUtc,
    latestM5CandleTimeUtc,
    state,
    summary,
    bias: filter.bias,
    session: formatSessionLabel(schedule, local, settings),
    progress: checklist,
    checklist: checklist.items,
    trade,
    levels: {
      currentPrice,
      h1EmaFast: filter.emaFast,
      h1EmaSlow: filter.emaSlow,
      asiaHigh: keyLevels.asiaHigh,
      asiaLow: keyLevels.asiaLow,
      prevDayHigh: keyLevels.prevDayHigh,
      prevDayLow: keyLevels.prevDayLow,
      roundBelow: keyLevels.roundBelow,
      roundAbove: keyLevels.roundAbove,
      atr: context.atr,
      sweptLevel: triggerCtx.levelKey || context.bestLevel?.key || '--',
      levelPrice: triggerCtx.levelPrice || context.bestLevel?.price || null,
      triggerPrice: trade.entry,
      trendContext: filter.strongBullish ? 'Higher timeframe broadly supportive for longs' : filter.strongBearish ? 'Higher timeframe broadly supportive for shorts' : 'Higher timeframe neutral / flexible',
      pullbackContext: context.contextText,
      confirmationContext: triggerCtx.reclaim ? 'M5 sweep and reclaim / reject confirmed' : 'Waiting for M5 reclaim / reject',
    },
    reasoning: buildReasoning(filter, keyLevels, context, triggerCtx, schedule),
    cache: {
      h1: h1Pack.cache,
      m15: m15Pack.cache,
    },
  };

  const { history, stats } = await persistDashboard(supabase, payload, schedule.createIdeas || schedule.lightWindow);
  return {
    ok: true,
    mode: force ? 'FORCED' : trigger,
    message: summary,
    dashboard: {
      ok: true,
      scanner: {
        name: 'XAU/USD Liquidity Sweep Scanner',
        code: SCANNER_CODE,
        pair: PAIR,
        state,
        summary,
        nextScanText: computeNextScanText(settings, local),
        marketOpen: weekdayAllowed(settings, local),
        activeWindow: schedule.activeWindow || schedule.lightWindow,
        monitorWindow: schedule.monitorWindow,
        canOpenNewTrades: schedule.createIdeas,
        bias: filter.bias,
        trendContext: payload.levels.trendContext,
        pullbackContext: payload.levels.pullbackContext,
        confirmationContext: payload.levels.confirmationContext,
        targetModel: `TP1 ${settings.tp1RR}R / TP2 ${settings.tp2RR}R`,
        lastScanAt: scanTimeUtc,
        price: currentPrice,
        session: payload.session,
        progressPercent: checklist.percent,
        checklist: checklist.items,
        trade: {
          direction: trade.direction,
          orderType: trade.orderType,
          entry: trade.entry,
          stop: trade.stop,
          tp1: trade.tp1,
          tp2: trade.tp2,
          rrPrimary: trade.rrPrimary,
          rrExtended: trade.rrExtended,
          validUntil: trade.validUntil,
          actionable: trade.actionable,
        },
        levels: payload.levels,
        reasoning: payload.reasoning,
        stats,
        ideas: history,
        settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
      },
    },
  };
}

async function loadDashboardState() {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  const local = nowLocal();
  const stateRow = await loadStateRow(supabase);
  const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(30);
  const { data: statsRows } = await supabase.from('trade_ideas').select('status');
  const stats = buildStats(statsRows || []);
  if (!stateRow) return buildClosedDashboard(local, settings, isDefaultProfile, null, history || [], stats);
  const raw = stateRow.raw_payload || {};
  const schedule = getScheduleState(settings, local);
  return {
    ok: true,
    scanner: {
      name: 'XAU/USD Liquidity Sweep Scanner',
      code: SCANNER_CODE,
      pair: PAIR,
      state: stateRow.state,
      summary: stateRow.summary,
      nextScanText: computeNextScanText(settings, local),
      marketOpen: weekdayAllowed(settings, local),
      activeWindow: schedule.activeWindow || schedule.lightWindow,
      monitorWindow: schedule.monitorWindow,
      canOpenNewTrades: schedule.createIdeas,
      bias: stateRow.bias,
      trendContext: raw.levels?.trendContext || '--',
      pullbackContext: raw.levels?.pullbackContext || '--',
      confirmationContext: raw.levels?.confirmationContext || '--',
      targetModel: `TP1 ${settings.tp1RR}R / TP2 ${settings.tp2RR}R`,
      lastScanAt: stateRow.last_scan_time,
      price: raw.levels?.currentPrice ?? null,
      session: stateRow.session,
      progressPercent: stateRow.progress_percent || 0,
      checklist: stateRow.checklist || [],
      trade: {
        direction: stateRow.direction,
        orderType: stateRow.order_type,
        entry: stateRow.entry,
        stop: stateRow.stop,
        tp1: stateRow.tp1,
        tp2: stateRow.tp2,
        rrPrimary: stateRow.rr_primary,
        rrExtended: stateRow.rr_extended,
        validUntil: raw.trade?.validUntil || null,
        actionable: ['BUY_STOP_IDEA', 'SELL_STOP_IDEA'].includes(stateRow.state),
      },
      levels: stateRow.key_levels || {},
      reasoning: stateRow.reasoning || raw.reasoning || '--',
      stats,
      ideas: history || [],
      settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
    },
  };
}

async function loadRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  return { ok: true, settings, defaults: DEFAULT_SETTINGS, isDefaultProfile };
}

async function saveRuntimeSettings(incoming) {
  const supabase = createSupabaseAdmin();
  const row = await saveSettingsToDb(supabase, normaliseIncomingSettings(incoming), false);
  return { ok: true, settings: mergeSettings(row.settings), defaults: DEFAULT_SETTINGS, isDefaultProfile: !!row.is_default_profile };
}

async function resetRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const row = await saveSettingsToDb(supabase, {}, true);
  return { ok: true, settings: mergeSettings(row.settings), defaults: DEFAULT_SETTINGS, isDefaultProfile: true };
}

module.exports = {
  jsonHeaders,
  runScan,
  loadDashboardState,
  loadRuntimeSettings,
  saveRuntimeSettings,
  resetRuntimeSettings,
};
