/** Walk-forward comparison of position sizing rules, not a reconstruction of historical AI forecasts. */
import { PERSONAS, type Persona, type RiskReplay, type RiskReplayInput, type SeriesPoint } from '@aia/shared';
import { round } from '../agent/positions.js';
import { lotRuleFor } from '../agent/validation.js';
import { getSeries, normalizeCode } from '../datasources/registry.js';
import { badRequest } from '../errors.js';
import { OUTCOME_BENCHMARKS } from './advice-outcomes.js';
import { marketDay } from './paper.js';
import { annualVolatility, performance, RISK_LIMITS } from './portfolio-risk.js';

const LOOKBACK = 60, REBALANCE = 21, WINDOW = 63;
type Close = Pick<SeriesPoint, 'date' | 'close'>;
interface Bar extends Close { benchmark: number }
const pct = (from: number, to: number) => round(100 * (to / from - 1));

function indexBars(bars: Close[], today: string) {
  const result = new Map<string, number>();
  for (const { date, close } of bars) {
    if (date >= today) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date || !Number.isFinite(close) || close <= 0 || result.has(date)) {
      throw badRequest('日线中有无效日期、重复记录或无效收盘价，无法可靠回放');
    }
    result.set(date, close);
  }
  return result;
}

/** Use the latest uninterrupted suffix. No forward-filling of missing stock prices. */
function align(stock: Close[], index: Close[], today: string, warnings: string[]): Bar[] {
  const prices = indexBars(stock, today), benchmarks = indexBars(index, today);
  const days = [...new Set([...prices.keys(), ...benchmarks.keys()])].sort();
  const aligned: Bar[] = [];
  for (const date of days) {
    const close = prices.get(date), benchmark = benchmarks.get(date);
    if (!close || !benchmark || (aligned.length && Date.parse(date) - Date.parse(aligned.at(-1)!.date) > 14 * 86400000)) {
      aligned.length = 0;
      if (!close || !benchmark) continue;
    }
    aligned.push({ date, close, benchmark });
  }
  const min = LOOKBACK + WINDOW * 2 + 1;
  if (aligned.length < min) throw badRequest(`标的与基准最近连续对齐日线只有 ${aligned.length} 条，需要至少 ${min} 条。请检查上市时间、停牌及数据源。`);
  if (days.length > aligned.length) warnings.push('仅使用最近连续对齐的日线，已截去缺失或不匹配区段。');
  if (Date.parse(today) - Date.parse(aligned.at(-1)!.date) > 7 * 86400000) warnings.push('最新共同日线距今超过 7 天，仅供历史研究。');
  return aligned;
}

/** Every order size is fixed at t close. At t+1 close the order either fills as sized or
 * is rejected if the cash no longer covers the gap and fees. No hindsight resizing. */
export function replayPath(input: RiskReplayInput, bars: Bar[], persona: Persona, passive = false) {
  const limits = RISK_LIMITS[persona];
  const fee = input.feeBps / 10_000;
  const lot = lotRuleFor(input.market, input.type, input.code) ?? { size: 1, step: 1 };
  const lotSize = (n: number) => n < lot.size ? 0 : Math.floor(n / lot.step) * lot.step;
  let shares = 0, cash = input.capital, fees = 0, trades = 0, rejected = 0;
  const first = bars[LOOKBACK];
  const path = [{ date: first.date, equity: cash, benchmark: first.benchmark, shares }];
  for (let t = LOOKBACK; t < bars.length - 1; t++) {
    const signal = bars[t], fill = bars[t + 1];
    if (t === LOOKBACK || (!passive && (t - LOOKBACK) % REBALANCE === 0)) {
      const equity = path.at(-1)!.equity;
      const recent = path.slice(-LOOKBACK - 1).map(h => h.equity);
      const peak = Math.max(...recent);
      const vol = annualVolatility(bars.slice(t - LOOKBACK, t + 1).map(b => b.close))!;
      const scale = passive || vol <= limits.volatilityPct ? 1 : limits.volatilityPct / vol;
      const target = lotSize(equity * limits.singlePct / 100 * scale / signal.close);
      const change = target - shares;
      const paused = !passive && (100 * (1 - equity / peak) >= limits.drawdownPct ||
        (annualVolatility(recent) ?? 0) > limits.volatilityPct);
      const delta = change > 0 ? (paused ? 0 : lotSize(change)) : target === 0 ? -shares : -lotSize(-change);
      if (delta) {
        const notional = delta * fill.close, cost = Math.abs(notional) * fee;
        if (notional + cost <= cash) {
          cash -= notional + cost;
          fees += cost;
          shares += delta;
          trades++;
        } else rejected++;
      }
    }
    path.push({ date: fill.date, equity: cash + shares * fill.close, benchmark: fill.benchmark, shares });
  }
  return { path, fees, trades, rejected };
}

export function compareProfiles(input: RiskReplayInput, stock: Close[], index: Close[], today: string): RiskReplay {
  const warnings: string[] = [];
  const bars = align(stock, index, today, warnings);
  const start = bars[LOOKBACK], end = bars.at(-1)!, split = bars.length - 1 - WINDOW;
  const rows = PERSONAS.map(({ id: persona, label }) => {
    const { path, fees, trades, rejected } = replayPath(input, bars, persona);
    const passive = replayPath(input, bars, persona, true).path;
    const last = path.length - 1;
    // Reserve the final 63 returns. Earlier 63-session windows move by 21; they overlap.
    let rollingWins = 0, rollingWindows = 0;
    for (let i = last - WINDOW; i >= WINDOW; i -= REBALANCE) {
      const from = i - WINDOW;
      if (path[i].equity / path[from].equity > passive[i].equity / passive[from].equity) rollingWins++;
      rollingWindows++;
    }
    if (!trades) warnings.push(`${label}无成交，检查初始资金、仓位上限与最小交易单位。`);
    if (rejected) warnings.push(`${label}有 ${rejected} 笔因跳空后资金不足未成交。`);
    return { persona, trades, fees: round(fees), returnPct: pct(input.capital, path[last].equity),
      passivePct: pct(input.capital, passive[last].equity), holdoutPct: pct(path[last - WINDOW].equity, path[last].equity),
      rollingWins, rollingWindows, performance: performance(input.capital, path) };
  });
  return { input, sources: [], warnings, benchmark: OUTCOME_BENCHMARKS[input.market].name,
    start: start.date, end: end.date, holdoutStart: bars[split].date, rows,
    benchmarkPct: pct(start.benchmark, end.benchmark), benchmarkHoldoutPct: pct(bars[split].benchmark, end.benchmark),
    underlyingPct: pct(start.close, end.close) };
}

export async function riskReplay(raw: RiskReplayInput, load = getSeries, now = new Date()): Promise<RiskReplay> {
  const input = { ...raw, code: normalizeCode(raw.market, raw.code) };
  const { market, code } = input;
  const benchmark = OUTCOME_BENCHMARKS[market];
  if (market === 'CN' && code === benchmark.code) throw badRequest('沪深 300 为指数，请改用可交易的股票或 ETF 代码');
  const [asset, base] = await Promise.all([input, benchmark].map(item =>
    load({ market, code: item.code, type: item.type, range: '3y', interval: 'day' })));
  if (!asset || !base) throw badRequest('无法取得标的或基准日线，请检查代码和数据源');
  for (const [data, symbol] of [[asset.value, code], [base.value, benchmark.code]] as const) {
    if (data.market !== market || normalizeCode(market, data.code) !== symbol || data.interval !== 'day') {
      throw badRequest('返回的市场、代码或日线周期不匹配');
    }
  }
  const result = compareProfiles(input, asset.value.points, base.value.points, marketDay(market, now));
  result.sources = [...new Set([...asset.sources, ...base.sources])];
  result.warnings.push(...new Set([...asset.warnings, ...base.warnings]));
  return result;
}
