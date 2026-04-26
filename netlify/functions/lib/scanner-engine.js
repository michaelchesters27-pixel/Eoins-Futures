const { DateTime } = require('luxon');
const { createSupabaseAdmin } = require('./supabase');
const { DEFAULT_SETTINGS, mergeSettings } = require('./default-settings');
const { roundPrice, atr, ema, directionOf, priceDistanceTicks } = require('./math');
const { fetchSeries, providerLabel } = require('./data-provider');

const SCANNER_CODE = 'equinn-hsmt-background';
const PAIR = 'NQ / ES';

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

function minutesInDay(dt) {
  return dt.hour * 60 + dt.minute;
}

function nowLocal(settings) {
  return DateTime.now().setZone(settings.timezoneBase || process.env.APP_TIMEZONE || 'America/New_York');
}

function weekdayAllowed(settings, local) {
  if (settings.weekendScanning) return true;
  return local.weekday >= 1 && local.weekday <= 5;
}

function insideWindow(local, startText, endText) {
  const minutes = minutesInDay(local);
  const start = parseTimeToMinutes(startText);
  const end = parseTimeToMinutes(endText);
  return minutes >= start && minutes < end;
}

function buildWindowOnDay(local, startText, endText) {
  const [sh, sm] = String(startText).split(':').map(Number);
  const [eh, em] = String(endText).split(':').map(Number);
  const start = local.startOf('day').set({ hour: sh, minute: sm, second: 0, millisecond: 0 });
  const end = local.startOf('day').set({ hour: eh, minute: em, second: 0, millisecond: 0 });
  return { start, end };
}

function getScheduleState(settings, local) {
  const activeSession = weekdayAllowed(settings, local)
    ? settings.activeSessions.find((s) => insideWindow(local, s.start, s.end)) || null
    : null;
  const monitorWindow = weekdayAllowed(settings, local) && !!settings.monitorEnabled && insideWindow(local, settings.monitorStart, settings.monitorEnd);
  return {
    activeWindow: !!activeSession,
    activeSession,
    monitorWindow,
    createIdeas: !!activeSession,
    canMonitor: monitorWindow,
    mode: activeSession ? 'ACTIVE' : monitorWindow ? 'MONITOR' : 'IDLE',
  };
}

function isAlignedToWindow(local, startText, intervalMin) {
  const interval = Math.max(1, Number(intervalMin || 1));
  const elapsed = minutesInDay(local) - parseTimeToMinutes(startText);
  if (elapsed < 0) return false;
  return elapsed % interval === 0;
}

function isDueTrigger(trigger, settings, local, force = false) {
  if (force) return true;
  const schedule = getScheduleState(settings, local);
  if (trigger === 'MANUAL') return true;
  if (trigger === 'ACTIVE') return schedule.activeWindow && isAlignedToWindow(local, schedule.activeSession.start, settings.activeScanIntervalMin);
  if (trigger === 'MONITOR') return schedule.monitorWindow && isAlignedToWindow(local, settings.monitorStart, settings.monitorScanIntervalMin);
  return schedule.activeWindow || schedule.monitorWindow;
}

function nextAlignedTimeInWindow(local, startDt, endDt, intervalMin) {
  const interval = Math.max(1, Number(intervalMin || 1));
  let candidate = local.plus({ minutes: 1 }).startOf('minute');
  if (candidate < startDt) candidate = startDt;
  const elapsed = Math.max(0, Math.floor(candidate.diff(startDt, 'minutes').minutes));
  const remainder = elapsed % interval;
  if (remainder !== 0) candidate = candidate.plus({ minutes: interval - remainder });
  return candidate < endDt ? candidate : null;
}

function computeNextScanText(settings, local) {
  const allCandidates = [];

  for (let dayOffset = 0; dayOffset < 8; dayOffset += 1) {
    const day = local.plus({ days: dayOffset }).startOf('day');
    if (!weekdayAllowed(settings, day)) continue;

    for (const s of settings.activeSessions) {
      const { start, end } = buildWindowOnDay(day, s.start, s.end);
      const candidate = nextAlignedTimeInWindow(local, start, end, settings.activeScanIntervalMin);
      if (candidate) allCandidates.push(candidate);
    }

    if (settings.monitorEnabled) {
      const { start, end } = buildWindowOnDay(day, settings.monitorStart, settings.monitorEnd);
      const candidate = nextAlignedTimeInWindow(local, start, end, settings.monitorScanIntervalMin);
      if (candidate) allCandidates.push(candidate);
    }
  }

  if (!allCandidates.length) return '--';
  allCandidates.sort((a, b) => a.toMillis() - b.toMillis());
  return allCandidates[0].toFormat('HH:mm');
}

function alignSeriesByTime(a, b) {
  const mapB = new Map(b.map((row) => [row.datetime, row]));
  return a
    .map((rowA, indexA) => {
      const rowB = mapB.get(rowA.datetime);
      if (!rowB) return null;
      return { datetime: rowA.datetime, a: rowA, b: rowB, indexA, indexB: b.findIndex((x) => x.datetime === rowA.datetime) };
    })
    .filter(Boolean);
}

function buildSessionVwap(candles, local, tz) {
  const dayStart = local.startOf('day');
  const rows = candles.filter((c) => DateTime.fromISO(c.datetime, { zone: 'utc' }).setZone(tz) >= dayStart);
  const sample = rows.length ? rows : candles.slice(-50);
  let pv = 0;
  let vol = 0;
  for (const c of sample) {
    const typical = (c.high + c.low + c.close) / 3;
    const v = c.volume && c.volume > 0 ? c.volume : 1;
    pv += typical * v;
    vol += v;
  }
  return vol ? pv / vol : sample.at(-1)?.close ?? null;
}

function candleRange(candle) {
  if (!candle) return 0;
  return Math.max(Number(candle.high) - Number(candle.low), 0);
}

function candleBodyPct(candle) {
  const range = candleRange(candle);
  if (!range) return 0;
  return Math.abs(Number(candle.close) - Number(candle.open)) / range;
}

function isSwingHigh(rows, idx, left, right) {
  if (idx < left || idx + right >= rows.length) return false;
  const current = rows[idx].a.high;
  for (let i = idx - left; i <= idx + right; i += 1) {
    if (i === idx) continue;
    if (!(current > rows[i].a.high)) return false;
  }
  return true;
}

function isSwingLow(rows, idx, left, right) {
  if (idx < left || idx + right >= rows.length) return false;
  const current = rows[idx].a.low;
  for (let i = idx - left; i <= idx + right; i += 1) {
    if (i === idx) continue;
    if (!(current < rows[i].a.low)) return false;
  }
  return true;
}

function deriveOrderBlock(focusSeries, alignedRows, divergence, settings) {
  if (!divergence?.found) return { candle: null, index: -1 };
  const pivotIndex = divergence.sampleIndex;
  const start = Math.max(0, pivotIndex - Math.max(2, Number(settings.orderBlockLookbackBars || 24)));
  const searchRows = focusSeries.slice(start, pivotIndex + 1);
  const wantBullishCandle = divergence.direction === 'SELL';
  for (let i = searchRows.length - 1; i >= 0; i -= 1) {
    const candle = searchRows[i];
    const bullish = candle.close > candle.open;
    const bearish = candle.close < candle.open;
    if ((wantBullishCandle && bullish) || (!wantBullishCandle && bearish)) {
      return { candle, index: start + i };
    }
  }
  return { candle: alignedRows[pivotIndex]?.a || null, index: pivotIndex };
}

function findMostRecentSwingDivergence(aligned, settings) {
  const lookback = Math.max(8, Number(settings.divergenceLookbackBars || 36));
  const left = Math.max(1, Number(settings.swingPivotLeft || 2));
  const right = Math.max(1, Number(settings.swingPivotRight || 2));
  const tick = Math.max(0.00001, Number(settings.tickSize || 0.25));
  const threshold = tick * Math.max(1, Number(settings.divergenceMinTicks || 4));
  const sample = aligned.slice(-lookback);
  const swingHighs = [];
  const swingLows = [];

  for (let i = 0; i < sample.length; i += 1) {
    if (isSwingHigh(sample, i, left, right)) swingHighs.push(i);
    if (isSwingLow(sample, i, left, right)) swingLows.push(i);
  }

  for (let pos = swingHighs.length - 1; pos >= 1; pos -= 1) {
    const currentIdx = swingHighs[pos];
    const prevIdx = swingHighs[pos - 1];
    const current = sample[currentIdx];
    const prev = sample[prevIdx];
    const focusHigherHigh = current.a.high >= prev.a.high + threshold;
    const confirmFailedHigh = current.b.high <= prev.b.high + threshold * 0.5;
    if (focusHigherHigh && confirmFailedHigh) {
      return {
        found: true,
        direction: 'SELL',
        type: 'BEARISH_SWING_DIVERGENCE',
        datetime: current.datetime,
        candle: current.a,
        confirmCandle: current.b,
        sampleIndex: aligned.findIndex((x) => x.datetime === current.datetime),
        focusLevel: current.a.high,
        previousFocusLevel: prev.a.high,
        confirmLevel: current.b.high,
        previousConfirmLevel: prev.b.high,
      };
    }
  }

  for (let pos = swingLows.length - 1; pos >= 1; pos -= 1) {
    const currentIdx = swingLows[pos];
    const prevIdx = swingLows[pos - 1];
    const current = sample[currentIdx];
    const prev = sample[prevIdx];
    const focusLowerLow = current.a.low <= prev.a.low - threshold;
    const confirmFailedLow = current.b.low >= prev.b.low - threshold * 0.5;
    if (focusLowerLow && confirmFailedLow) {
      return {
        found: true,
        direction: 'BUY',
        type: 'BULLISH_SWING_DIVERGENCE',
        datetime: current.datetime,
        candle: current.a,
        confirmCandle: current.b,
        sampleIndex: aligned.findIndex((x) => x.datetime === current.datetime),
        focusLevel: current.a.low,
        previousFocusLevel: prev.a.low,
        confirmLevel: current.b.low,
        previousConfirmLevel: prev.b.low,
      };
    }
  }

  return { found: false, direction: null, type: null, datetime: null, candle: null, confirmCandle: null, sampleIndex: -1 };
}

function hasBullishFvg(series, i) {
  if (i < 2) return false;
  return series[i - 2].high < series[i].low;
}

function hasBearishFvg(series, i) {
  if (i < 2) return false;
  return series[i - 2].low > series[i].high;
}

function detectImbalanceStructure(series, obIndex, direction, settings) {
  if (obIndex < 0) return { left: false, right: false, aligned: false };
  const window = Math.max(2, Number(settings.imbalanceWindowBars || 6));
  const matcher = direction === 'BUY' ? hasBullishFvg : hasBearishFvg;
  let left = false;
  for (let i = Math.max(2, obIndex - window); i <= Math.max(2, obIndex - 1); i += 1) {
    if (matcher(series, i)) {
      left = true;
      break;
    }
  }
  let right = false;
  for (let i = Math.max(obIndex + 1, 2); i <= Math.min(series.length - 1, obIndex + window); i += 1) {
    if (matcher(series, i)) {
      right = true;
      break;
    }
  }
  const aligned = settings.requireDualImbalance ? left && right : right || left;
  return { left, right, aligned };
}

function computeHtfBias(htfSeries, settings) {
  if (!Array.isArray(htfSeries) || htfSeries.length < 10) {
    return { bias: 'NEUTRAL', fast: null, slow: null, aligned: !settings.requireHtfBias, reason: 'HTF series missing' };
  }
  const closes = htfSeries.map((c) => c.close);
  const fastArr = ema(closes, Number(settings.htfEmaFast || 20));
  const slowArr = ema(closes, Number(settings.htfEmaSlow || 50));
  const fast = fastArr.at(-1);
  const slow = slowArr.at(-1);
  const prevFast = fastArr.at(-2);
  const prevSlow = slowArr.at(-2);
  const latest = htfSeries.at(-1);

  let bias = 'NEUTRAL';
  if (fast != null && slow != null && prevFast != null && prevSlow != null) {
    const bullish = fast > slow && fast >= prevFast && latest.close >= fast;
    const bearish = fast < slow && fast <= prevFast && latest.close <= fast;
    if (bullish) bias = 'BULLISH';
    else if (bearish) bias = 'BEARISH';
  }

  return {
    bias,
    fast: roundPrice(fast),
    slow: roundPrice(slow),
    latestClose: roundPrice(latest?.close),
    reason: bias === 'NEUTRAL' ? 'HTF EMA stack is neutral / flat' : `HTF ${bias.toLowerCase()} EMA stack confirmed`,
  };
}

function evaluateConfirmation(focusSeries, ob, direction, settings) {
  const latest = focusSeries.at(-1);
  if (!latest || !ob) {
    return {
      confirmation: false,
      retestedOrderBlock: false,
      bodyStrong: false,
      closeAwayConfirmed: false,
      closeThrough: false,
      bodyPct: 0,
      confirmText: 'Waiting for confirmation candle',
    };
  }

  const retestLookback = Math.max(1, Number(settings.retestLookbackBars || 3));
  const recent = focusSeries.slice(-retestLookback);
  const retestedOrderBlock = recent.some((c) => c.high >= ob.low && c.low <= ob.high);
  const bodyPct = candleBodyPct(latest);
  const bodyStrong = bodyPct >= Number(settings.confirmationBodyMinPct || 0.55);
  const closeAwayTicks = Math.max(0, Number(settings.confirmationCloseAwayTicks || 0));
  const awayDistance = Number(settings.tickSize || 0.25) * closeAwayTicks;
  const directionalCandle = direction === 'BUY' ? latest.close > latest.open : latest.close < latest.open;
  const closeThrough = direction === 'BUY'
    ? (settings.requireCloseThroughOb ? latest.close > ob.high : latest.high > ob.high)
    : (settings.requireCloseThroughOb ? latest.close < ob.low : latest.low < ob.low);
  const closeAwayConfirmed = direction === 'BUY'
    ? latest.close >= ob.high + awayDistance
    : latest.close <= ob.low - awayDistance;
  const confirmation = retestedOrderBlock && directionalCandle && bodyStrong && closeThrough && closeAwayConfirmed;

  return {
    confirmation,
    retestedOrderBlock,
    bodyStrong,
    closeAwayConfirmed,
    closeThrough,
    bodyPct: Number(bodyPct.toFixed(2)),
    confirmText: confirmation
      ? 'Retest + strong close through OB confirmed'
      : 'Retest / body strength / close-away confirmation still incomplete',
  };
}

async function loadIdeaGuards(supabase, settings, local, direction) {
  const cooldownMin = Math.max(0, Number(settings.cooldownMin || 0));
  const blockSameDirection = !!settings.blockSameDirectionDuringCooldown;
  const maxIdeasPerSession = Math.max(0, Number(settings.maxIdeasPerSession || 0));
  const schedule = getScheduleState(settings, local);

  let cooldownBlocked = false;
  let cooldownUntil = null;
  if (cooldownMin > 0) {
    const since = local.minus({ minutes: cooldownMin }).toUTC().toISO();
    let query = supabase
      .from('trade_ideas')
      .select('direction,scan_time,state')
      .in('state', ['BUY_IDEA', 'SELL_IDEA'])
      .gte('scan_time', since)
      .order('scan_time', { ascending: false })
      .limit(20);
    const { data: recentIdeas } = await query;
    const blocker = (recentIdeas || []).find((row) => !blockSameDirection || row.direction === direction);
    if (blocker) {
      cooldownBlocked = true;
      cooldownUntil = DateTime.fromISO(blocker.scan_time, { zone: 'utc' }).setZone(settings.timezoneBase || 'America/New_York').plus({ minutes: cooldownMin }).toISO();
    }
  }

  let sessionIdeasCount = 0;
  let sessionCapReached = false;
  if (maxIdeasPerSession > 0 && schedule.activeSession) {
    const { start, end } = buildWindowOnDay(local, schedule.activeSession.start, schedule.activeSession.end);
    const { data: sessionIdeas } = await supabase
      .from('trade_ideas')
      .select('id')
      .in('state', ['BUY_IDEA', 'SELL_IDEA'])
      .gte('scan_time', start.toUTC().toISO())
      .lt('scan_time', end.toUTC().toISO());
    sessionIdeasCount = (sessionIdeas || []).length;
    sessionCapReached = sessionIdeasCount >= maxIdeasPerSession;
  }

  return {
    cooldownBlocked,
    cooldownUntil,
    sessionIdeasCount,
    sessionCapReached,
    gateClear: !cooldownBlocked && !sessionCapReached,
  };
}

function buildSetup(series, aligned, secondarySeries, htfSeries, settings, schedule, local, guards) {
  const focusSeries = series;
  const latest = focusSeries.at(-1);
  const atrArr = atr(focusSeries, 14);
  const atrValue = atrArr.at(-1) || null;
  const divergence = findMostRecentSwingDivergence(aligned, settings);
  const derivedOb = deriveOrderBlock(focusSeries, aligned, divergence, settings);
  const ob = derivedOb.candle;
  const obIndex = derivedOb.index;
  const currentPrice = latest?.close ?? null;
  const vwap = buildSessionVwap(focusSeries, local, settings.timezoneBase);
  const vwapBand = atrValue != null ? atrValue * Number(settings.vwapBandAtrMultiplier || 0.5) : null;
  const imbalance = detectImbalanceStructure(focusSeries, obIndex, divergence.direction, settings);
  const htf = computeHtfBias(htfSeries, settings);
  const confirmation = evaluateConfirmation(focusSeries, ob, divergence.direction, settings);

  const setup = {
    provider: providerLabel(),
    htfBias: htf.bias,
    htfFast: htf.fast,
    htfSlow: htf.slow,
    htfBiasAligned: !settings.requireHtfBias || (divergence.direction === 'BUY' ? htf.bias === 'BULLISH' : divergence.direction === 'SELL' ? htf.bias === 'BEARISH' : false),
    htfReason: htf.reason,
    divergenceFound: !!divergence.found,
    divergenceDirection: divergence.direction,
    divergenceType: divergence.type,
    divergenceTime: divergence.datetime,
    orderBlockFound: !!ob,
    obHigh: ob ? roundPrice(ob.high) : null,
    obLow: ob ? roundPrice(ob.low) : null,
    vwap: roundPrice(vwap),
    vwapBand: roundPrice(vwapBand),
    imbalanceAligned: imbalance.aligned,
    leftImbalance: imbalance.left,
    rightImbalance: imbalance.right,
    vwapTouch: false,
    confirmation: confirmation.confirmation,
    retestedOrderBlock: confirmation.retestedOrderBlock,
    bodyStrong: confirmation.bodyStrong,
    closeAwayConfirmed: confirmation.closeAwayConfirmed,
    closeThrough: confirmation.closeThrough,
    bodyPct: confirmation.bodyPct,
    m5Agreement: !settings.requireM5Agreement,
    entry: null,
    stop: null,
    target: null,
    rr: Number(settings.minRR || 1.5),
    actionable: false,
    currentPrice: roundPrice(currentPrice),
    nqPrice: null,
    esPrice: null,
    latestTime: latest?.datetime || null,
    reasoningBits: [],
    cooldownBlocked: guards.cooldownBlocked,
    cooldownUntil: guards.cooldownUntil,
    sessionIdeasCount: guards.sessionIdeasCount,
    sessionCapReached: guards.sessionCapReached,
    gateClear: guards.gateClear,
  };

  if (!ob || !latest || !divergence.found) {
    setup.reasoningBits.push('No valid swing divergence / order block pair yet');
    return setup;
  }

  if (settings.useVwapConfluence && vwap != null && vwapBand != null) {
    const lowBand = vwap - vwapBand;
    const highBand = vwap + vwapBand;
    setup.vwapTouch = ob.low <= highBand && ob.high >= lowBand;
  } else {
    setup.vwapTouch = true;
  }

  if (divergence.direction === 'BUY') {
    setup.entry = roundPrice(ob.high + settings.tickSize * settings.entryBufferTicks);
    setup.stop = roundPrice(ob.low - settings.tickSize * settings.stopBufferTicks);
    const risk = setup.entry - setup.stop;
    setup.target = risk > 0 ? roundPrice(setup.entry + risk * setup.rr) : null;
    const chaseTicks = currentPrice != null && setup.entry != null ? priceDistanceTicks(currentPrice, setup.entry, settings.tickSize) : null;
    setup.actionable = setup.confirmation && risk > 0 && chaseTicks != null && chaseTicks <= Number(settings.maxChaseTicks || 6);
  } else {
    setup.entry = roundPrice(ob.low - settings.tickSize * settings.entryBufferTicks);
    setup.stop = roundPrice(ob.high + settings.tickSize * settings.stopBufferTicks);
    const risk = setup.stop - setup.entry;
    setup.target = risk > 0 ? roundPrice(setup.entry - risk * setup.rr) : null;
    const chaseTicks = currentPrice != null && setup.entry != null ? priceDistanceTicks(currentPrice, setup.entry, settings.tickSize) : null;
    setup.actionable = setup.confirmation && risk > 0 && chaseTicks != null && chaseTicks <= Number(settings.maxChaseTicks || 6);
  }

  if (settings.requireM5Agreement && Array.isArray(secondarySeries) && secondarySeries.length >= 3) {
    const sLatest = secondarySeries.at(-1);
    const sPrev = secondarySeries.at(-2);
    const sBodyStrong = candleBodyPct(sLatest) >= 0.5;
    if (divergence.direction === 'BUY') setup.m5Agreement = sLatest.close > sPrev.high && sLatest.close > sLatest.open && sBodyStrong;
    else setup.m5Agreement = sLatest.close < sPrev.low && sLatest.close < sLatest.open && sBodyStrong;
  }

  return setup;
}

function buildChecklist(schedule, setup, settings) {
  const items = [
    { key: 'window', label: 'Active setup session is valid', passed: schedule.activeWindow },
    { key: 'htf', label: settings.requireHtfBias ? 'HTF bias aligns with setup direction' : 'HTF bias filter disabled', passed: setup.htfBiasAligned },
    { key: 'divergence', label: 'Real swing divergence printed', passed: setup.divergenceFound },
    { key: 'ob', label: 'Order block identified', passed: setup.orderBlockFound },
    { key: 'imbalance', label: 'BISI / SIBI structure is aligned', passed: setup.imbalanceAligned },
    { key: 'vwap', label: settings.useVwapConfluence ? 'OB touches VWAP / band' : 'VWAP confluence filter disabled', passed: setup.vwapTouch },
    { key: 'confirm', label: 'Retest + strong close through OB', passed: setup.confirmation },
    { key: 'm5', label: 'Secondary timeframe agreement is valid', passed: setup.m5Agreement },
    { key: 'gate', label: 'Cooldown / session cap is clear', passed: setup.gateClear },
    { key: 'entry', label: 'Trade is actionable right now', passed: setup.actionable },
  ];
  const passed = items.filter((item) => item.passed).length;
  const percent = Math.round((passed / items.length) * 100);
  const closeEnough = settings.showCloseState && passed >= Number(settings.closeThresholdPassed || 7);
  return { items, passed, percent, closeEnough };
}

function buildState(schedule, setup, checklist) {
  if (schedule.monitorWindow && !schedule.activeWindow) return 'MONITORING';
  if (!schedule.activeWindow) return 'NO_TRADE';
  const full = setup.htfBiasAligned && setup.divergenceFound && setup.orderBlockFound && setup.imbalanceAligned && setup.vwapTouch && setup.confirmation && setup.m5Agreement && setup.gateClear && setup.actionable;
  if (setup.cooldownBlocked) return 'COOLDOWN';
  if (setup.sessionCapReached) return 'SESSION_CAP';
  if (full) return setup.divergenceDirection === 'BUY' ? 'BUY_IDEA' : 'SELL_IDEA';
  if (setup.htfBiasAligned && setup.divergenceFound && setup.orderBlockFound && setup.imbalanceAligned && setup.vwapTouch && setup.confirmation && setup.m5Agreement && setup.gateClear && !setup.actionable) return 'TRADE_PASSED';
  if (checklist.closeEnough) return 'WE_ARE_CLOSE';
  return 'NO_TRADE';
}

function buildSummary(state, schedule, setup) {
  const bits = [];
  bits.push(`Mode ${schedule.mode}`);
  bits.push(`Feed ${setup.provider}`);
  bits.push(`HTF ${setup.htfBias}`);
  if (setup.divergenceFound) bits.push(`${setup.divergenceType} ${setup.divergenceDirection}`);
  if (setup.obHigh != null && setup.obLow != null) bits.push(`OB ${setup.obLow}-${setup.obHigh}`);
  if (state === 'BUY_IDEA') return `Bullish HSMT v2 setup ready. ${bits.join('. ')}.`;
  if (state === 'SELL_IDEA') return `Bearish HSMT v2 setup ready. ${bits.join('. ')}.`;
  if (state === 'WE_ARE_CLOSE') return `HSMT v2 structure is building. ${bits.join('. ')}.`;
  if (state === 'TRADE_PASSED') return `Confirmed HSMT v2 setup formed but the entry is no longer actionable. ${bits.join('. ')}.`;
  if (state === 'COOLDOWN') return `Fresh setup conditions appeared, but the scanner is in cooldown until ${setup.cooldownUntil ? DateTime.fromISO(setup.cooldownUntil).toFormat('HH:mm') : 'later'}. ${bits.join('. ')}.`;
  if (state === 'SESSION_CAP') return `Fresh setup conditions appeared, but the session idea cap has already been reached. ${bits.join('. ')}.`;
  if (state === 'MONITORING') return `Monitor mode only. Existing trades are being tracked until the monitor window ends. ${bits.join('. ')}.`;
  return `No qualifying HSMT v2 setup on this scan. ${bits.join('. ')}.`;
}

function formatSessionLabel(schedule, local, settings) {
  if (schedule.activeWindow) return 'ACTIVE';
  if (schedule.monitorWindow) return 'MONITOR';
  if (!weekdayAllowed(settings, local)) return 'WEEKEND_OFF';
  return 'IDLE';
}

function buildReasoning(setup, schedule, settings) {
  const lines = [
    `Schedule mode: ${schedule.mode}`,
    `Feed: ${setup.provider}${setup.provider === 'DEMO' ? ' (placeholder until live provider is connected)' : ''}`,
    `HTF bias: ${setup.htfBias} (${setup.htfReason})`,
    `Divergence: ${setup.divergenceFound ? `${setup.divergenceType} at ${setup.divergenceTime}` : 'none printed recently'}`,
    `Order block: ${setup.orderBlockFound ? `${setup.obLow} - ${setup.obHigh}` : 'not identified'}`,
    `Imbalance: ${setup.imbalanceAligned ? `aligned (${setup.leftImbalance ? 'left' : 'no left'} / ${setup.rightImbalance ? 'right' : 'no right'})` : 'not aligned'}`,
    `VWAP confluence: ${settings.useVwapConfluence ? (setup.vwapTouch ? 'valid' : 'missing') : 'filter disabled'}`,
    `Confirmation: ${setup.confirmation ? `valid (body ${setup.bodyPct})` : `missing (body ${setup.bodyPct})`}`,
    `M5 agreement: ${setup.m5Agreement ? 'valid' : 'not confirmed'}`,
    `Cooldown gate: ${setup.gateClear ? 'clear' : setup.cooldownBlocked ? `blocked until ${setup.cooldownUntil ? DateTime.fromISO(setup.cooldownUntil).toFormat('HH:mm') : 'later'}` : 'session cap reached'}`,
    `Actionable: ${setup.actionable ? 'yes' : 'no'}`,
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
  const settings = mergeSettings(row.settings || {});
  return { row, settings, isDefaultProfile: !!row.is_default_profile };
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

async function updateExistingTradeOutcomes(supabase, price, local) {
  const { data: rows, error } = await supabase.from('trade_ideas').select('*').in('status', ['WAITING_ENTRY', 'ACTIVE']);
  if (error || !rows) return;
  for (const row of rows) {
    let next = row.status;
    if (row.status === 'WAITING_ENTRY') {
      if (row.direction === 'BUY' && price >= row.entry) next = 'ACTIVE';
      if (row.direction === 'SELL' && price <= row.entry) next = 'ACTIVE';
    }
    if (next === 'ACTIVE') {
      if (row.direction === 'BUY') {
        if (price >= row.target) next = 'WON';
        else if (price <= row.stop) next = 'LOST';
      }
      if (row.direction === 'SELL') {
        if (price <= row.target) next = 'WON';
        else if (price >= row.stop) next = 'LOST';
      }
    }
    const created = DateTime.fromISO(row.scan_time || row.created_at, { zone: 'utc' }).setZone(process.env.APP_TIMEZONE || 'America/New_York');
    const ageHours = local.diff(created, 'hours').hours;
    if (['WAITING_ENTRY', 'ACTIVE'].includes(next) && ageHours >= 12) next = row.status === 'WAITING_ENTRY' ? 'EXPIRED' : 'INVALIDATED';
    if (next !== row.status) {
      await supabase.from('trade_ideas').update({
        status: next,
        outcome_price: price,
        updated_at: new Date().toISOString(),
      }).eq('id', row.id);
    }
  }
}

function buildStats(rows) {
  const totalIdeas = rows.length;
  const wins = rows.filter((r) => r.status === 'WON').length;
  const losses = rows.filter((r) => r.status === 'LOST').length;
  const active = rows.filter((r) => ['WAITING_ENTRY', 'ACTIVE'].includes(r.status)).length;
  const passed = rows.filter((r) => r.status === 'PASSED').length;
  const expired = rows.filter((r) => ['EXPIRED', 'INVALIDATED'].includes(r.status)).length;
  const close = rows.filter((r) => r.state === 'WE_ARE_CLOSE' || r.status === 'BUILDING').length;
  return {
    totalIdeas,
    wins,
    losses,
    active,
    passed,
    expired,
    close,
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
    bias: payload.bias,
    session: payload.session,
    entry: payload.trade.entry,
    stop: payload.trade.stop,
    target: payload.trade.target,
    rr: payload.trade.rr,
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

  const shouldStore = canStoreIdea && ['BUY_IDEA', 'SELL_IDEA', 'WE_ARE_CLOSE', 'TRADE_PASSED'].includes(payload.state);
  if (shouldStore) {
    const candleKey = payload.latestCandleTimeUtc || payload.scanTimeUtc;
    const fingerprint = [payload.state, payload.trade.direction || 'NA', payload.trade.entry || 'NA', candleKey.slice(0, 16)].join('-');
    const { data: existing } = await supabase.from('trade_ideas').select('id').eq('fingerprint', fingerprint).maybeSingle();
    if (!existing) {
      const status = payload.state === 'BUY_IDEA' || payload.state === 'SELL_IDEA'
        ? 'WAITING_ENTRY'
        : payload.state === 'TRADE_PASSED'
          ? 'PASSED'
          : 'BUILDING';
      await supabase.from('trade_ideas').insert({
        scanner_code: SCANNER_CODE,
        pair: PAIR,
        state: payload.state,
        direction: payload.trade.direction,
        bias: payload.bias,
        session: payload.session,
        entry: payload.trade.entry,
        stop: payload.trade.stop,
        target: payload.trade.target,
        rr: payload.trade.rr,
        progress_percent: payload.progress.percent,
        summary: payload.summary,
        checklist: payload.checklist,
        status,
        fingerprint,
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

  const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(25);
  const { data: statsRows } = await supabase.from('trade_ideas').select('status,state');
  return { history: history || [], stats: buildStats(statsRows || []) };
}

function buildClosedDashboard(local, settings, isDefaultProfile, stateRow, history = [], stats = buildStats([])) {
  const schedule = getScheduleState(settings, local);
  const nextScanText = computeNextScanText(settings, local);
  const latest = stateRow?.raw_payload || {};
  return {
    ok: true,
    scanner: {
      name: settings.scannerName,
      code: SCANNER_CODE,
      pair: PAIR,
      state: stateRow?.state || (schedule.monitorWindow ? 'MONITORING' : 'NO_TRADE'),
      summary: stateRow?.summary || 'Scanner is outside the active HSMT v2 setup windows.',
      nextScanText,
      marketOpen: weekdayAllowed(settings, local),
      activeWindow: schedule.activeWindow,
      monitorWindow: schedule.monitorWindow,
      canOpenNewTrades: schedule.createIdeas,
      bias: stateRow?.bias || '--',
      trendContext: latest.reasoning || '--',
      pullbackContext: latest.levels?.obContext || '--',
      confirmationContext: latest.levels?.confirmationContext || '--',
      rrModel: `Min RR ${settings.minRR}`,
      lastScanAt: stateRow?.last_scan_time || null,
      price: latest.levels?.focusPrice ?? null,
      session: formatSessionLabel(schedule, local, settings),
      progressPercent: stateRow?.progress_percent ?? 0,
      checklist: stateRow?.checklist || [],
      trade: {
        direction: stateRow?.direction || null,
        entry: stateRow?.entry || null,
        stop: stateRow?.stop || null,
        target: stateRow?.target || null,
        rr: stateRow?.rr || null,
        actionable: false,
      },
      levels: latest.levels || {},
      reasoning: stateRow?.reasoning || '--',
      stats,
      ideas: history,
      settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
    }
  };
}

async function fetchBundle(settings) {
  const focusSymbol = settings.focusMarket === 'ES' ? settings.marketBSymbol : settings.marketASymbol;
  const [nq3, es3, nq5, es5, htfFocus] = await Promise.all([
    fetchSeries(settings.marketASymbol, settings.primaryTimeframe, 220),
    fetchSeries(settings.marketBSymbol, settings.primaryTimeframe, 220),
    fetchSeries(settings.marketASymbol, settings.secondaryTimeframe, 120),
    fetchSeries(settings.marketBSymbol, settings.secondaryTimeframe, 120),
    fetchSeries(focusSymbol, settings.htfTimeframe, 180),
  ]);
  return { nq3, es3, nq5, es5, htfFocus };
}

async function runScan({ trigger = 'MANUAL', force = false } = {}) {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  const local = nowLocal(settings);
  if (!isDueTrigger(trigger, settings, local, force)) {
    const stateRow = await loadStateRow(supabase);
    const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(25);
    const { data: statsRows } = await supabase.from('trade_ideas').select('status,state');
    return {
      ok: true,
      skipped: true,
      mode: trigger,
      message: 'Trigger fired but no scan was due at this time.',
      dashboard: buildClosedDashboard(local, settings, isDefaultProfile, stateRow, history || [], buildStats(statsRows || [])),
    };
  }

  const schedule = getScheduleState(settings, local);
  const bundle = await fetchBundle(settings);
  const focusSeries = settings.focusMarket === 'ES' ? bundle.es3 : bundle.nq3;
  const secondaryFocusSeries = settings.focusMarket === 'ES' ? bundle.es5 : bundle.nq5;
  const alignedPrimary = settings.focusMarket === 'ES'
    ? alignSeriesByTime(bundle.es3, bundle.nq3)
    : alignSeriesByTime(bundle.nq3, bundle.es3);
  const directionHint = findMostRecentSwingDivergence(alignedPrimary, settings).direction;
  const guards = await loadIdeaGuards(supabase, settings, local, directionHint);
  const setup = buildSetup(focusSeries, alignedPrimary, secondaryFocusSeries, bundle.htfFocus, settings, schedule, local, guards);
  setup.nqPrice = roundPrice(bundle.nq3.at(-1)?.close);
  setup.esPrice = roundPrice(bundle.es3.at(-1)?.close);

  const checklist = buildChecklist(schedule, setup, settings);
  const state = buildState(schedule, setup, checklist);
  const summary = buildSummary(state, schedule, setup);
  const payload = {
    ok: true,
    scanTimeUtc: DateTime.utc().toISO(),
    latestCandleTimeUtc: focusSeries.at(-1)?.datetime || null,
    state,
    summary,
    bias: settings.requireHtfBias ? setup.htfBias : (setup.divergenceDirection || 'NEUTRAL'),
    session: formatSessionLabel(schedule, local, settings),
    progress: checklist,
    checklist: checklist.items,
    trade: {
      direction: setup.divergenceDirection,
      entry: ['BUY_IDEA', 'SELL_IDEA', 'TRADE_PASSED', 'WE_ARE_CLOSE'].includes(state) ? setup.entry : null,
      stop: ['BUY_IDEA', 'SELL_IDEA', 'TRADE_PASSED', 'WE_ARE_CLOSE'].includes(state) ? setup.stop : null,
      target: ['BUY_IDEA', 'SELL_IDEA', 'TRADE_PASSED', 'WE_ARE_CLOSE'].includes(state) ? setup.target : null,
      rr: setup.rr,
      actionable: !!setup.actionable,
    },
    levels: {
      nqPrice: setup.nqPrice,
      esPrice: setup.esPrice,
      focusPrice: settings.focusMarket === 'ES' ? setup.esPrice : setup.nqPrice,
      obHigh: setup.obHigh,
      obLow: setup.obLow,
      vwap: setup.vwap,
      vwapBand: setup.vwapBand,
      trigger: setup.entry,
      stop: setup.stop,
      target: setup.target,
      htfFast: setup.htfFast,
      htfSlow: setup.htfSlow,
      htfBias: setup.htfBias,
      divergenceContext: setup.divergenceFound ? `${setup.divergenceType} ${setup.divergenceDirection}` : 'No divergence',
      obContext: setup.orderBlockFound ? `OB ${setup.obLow} - ${setup.obHigh}` : 'No valid order block yet',
      confirmationContext: setup.confirmation ? `Retest + strong close confirmed (body ${setup.bodyPct})` : `No valid retest/close yet (body ${setup.bodyPct})`,
      imbalanceContext: setup.imbalanceAligned ? 'BISI / SIBI aligned' : 'Imbalance structure missing',
      gateContext: setup.gateClear ? 'Cooldown clear' : setup.cooldownBlocked ? `Cooldown until ${setup.cooldownUntil ? DateTime.fromISO(setup.cooldownUntil).toFormat('HH:mm') : 'later'}` : `Session cap ${setup.sessionIdeasCount}/${settings.maxIdeasPerSession}`,
    },
    reasoning: buildReasoning(setup, schedule, settings),
  };

  await updateExistingTradeOutcomes(supabase, settings.focusMarket === 'ES' ? setup.esPrice : setup.nqPrice, local);
  const { history, stats } = await persistDashboard(supabase, payload, schedule.createIdeas);

  return {
    ok: true,
    mode: force ? 'FORCED' : trigger,
    message: summary,
    dashboard: {
      ok: true,
      scanner: {
        name: settings.scannerName,
        code: SCANNER_CODE,
        pair: PAIR,
        state,
        summary,
        nextScanText: computeNextScanText(settings, local),
        marketOpen: weekdayAllowed(settings, local),
        activeWindow: schedule.activeWindow,
        monitorWindow: schedule.monitorWindow,
        canOpenNewTrades: schedule.createIdeas,
        bias: settings.requireHtfBias ? setup.htfBias : (setup.divergenceFound ? setup.divergenceDirection : 'NEUTRAL'),
        trendContext: `${setup.htfBias} HTF bias / ${setup.divergenceFound ? setup.divergenceType : 'No divergence'}`,
        pullbackContext: payload.levels.obContext,
        confirmationContext: payload.levels.confirmationContext,
        rrModel: `Min RR ${settings.minRR}`,
        lastScanAt: payload.scanTimeUtc,
        price: settings.focusMarket === 'ES' ? setup.esPrice : setup.nqPrice,
        session: payload.session,
        progressPercent: checklist.percent,
        checklist: checklist.items,
        trade: payload.trade,
        levels: payload.levels,
        reasoning: payload.reasoning,
        stats,
        ideas: history,
        settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
      }
    }
  };
}

async function loadDashboardState() {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  const local = nowLocal(settings);
  const stateRow = await loadStateRow(supabase);
  const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(25);
  const { data: statsRows } = await supabase.from('trade_ideas').select('status,state');
  if (!stateRow) {
    return buildClosedDashboard(local, settings, isDefaultProfile, null, history || [], buildStats(statsRows || []));
  }
  return buildClosedDashboard(local, settings, isDefaultProfile, stateRow, history || [], buildStats(statsRows || []));
}

async function loadRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  return { ok: true, settings, defaults: DEFAULT_SETTINGS, isDefaultProfile };
}

async function saveRuntimeSettings(incoming) {
  const supabase = createSupabaseAdmin();
  const payload = await saveSettingsToDb(supabase, incoming, false);
  return { ok: true, settings: payload.settings, defaults: DEFAULT_SETTINGS, isDefaultProfile: !!payload.is_default_profile };
}

async function resetRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const payload = await saveSettingsToDb(supabase, {}, true);
  return { ok: true, settings: payload.settings, defaults: DEFAULT_SETTINGS, isDefaultProfile: !!payload.is_default_profile };
}

module.exports = {
  jsonHeaders,
  runScan,
  loadDashboardState,
  loadRuntimeSettings,
  saveRuntimeSettings,
  resetRuntimeSettings,
};
