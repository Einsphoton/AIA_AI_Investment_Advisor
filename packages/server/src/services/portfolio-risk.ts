/** Pure, currency-local analytics. No providers, model calls or ledger writes. */
import type { PaperAccount, PaperBook, PaperOrder, PaperRisk, Persona, PositionCorrelation,
  RiskLimits, RiskPerformance } from '@aia/shared';
import { round } from '../agent/positions.js';

// Initial simulator policy, not fitted estimates or promises of attainable volatility.
export const RISK_LIMITS: Record<Persona, RiskLimits> = {
  steady:     { singlePct: 15, investedPct: 70, drawdownPct: 8,  volatilityPct: 12 },
  income:     { singlePct: 18, investedPct: 85, drawdownPct: 12, volatilityPct: 16 },
  balanced:   { singlePct: 20, investedPct: 90, drawdownPct: 15, volatilityPct: 20 },
  value:      { singlePct: 25, investedPct: 95, drawdownPct: 20, volatilityPct: 24 },
  shortterm:  { singlePct: 20, investedPct: 80, drawdownPct: 10, volatilityPct: 28 },
  aggressive: { singlePct: 25, investedPct: 98, drawdownPct: 25, volatilityPct: 35 },
};
export const PAPER_FEE = 0.001;
const YEAR = Math.sqrt(252);
const MIN_SAMPLES = 20;
const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
const valid = (n: number) => Number.isFinite(n) && n > 0;
function sd(a: number[]) {
  const m = mean(a);
  return Math.sqrt(a.reduce((v, r) => v + (r - m) ** 2, 0) / (a.length - 1));
}
const returns = (prices: number[]) => prices.slice(1).map((v, i) => v / prices[i] - 1);
export function annualVolatility(prices: number[]): number | null {
  return prices.length > MIN_SAMPLES && prices.every(valid) ? sd(returns(prices)) * YEAR * 100 : null;
}

/** Daily simple returns. Zero risk-free rate and minimum acceptable return.
 * An initial fill's cost enters drawdown / cumulative return, not a fictitious extra day. */
export function performance(initial: number, history: PaperAccount['history']): RiskPerformance {
  const unavailable: RiskPerformance = { samples: 0, volatilityPct: null, trackingErrorPct: null,
    sharpe: null, sortino: null, informationRatio: null, maxDrawdownPct: null, currentDrawdownPct: null };
  if (!history.length || !valid(initial)) return unavailable;
  let peak = initial, maximum = 0, current = 0;
  for (const [i, h] of history.entries()) {
    if (!valid(h.equity) || !valid(h.benchmark) || !h.date || (i && h.date <= history[i - 1].date)) return unavailable;
    peak = Math.max(peak, h.equity);
    current = 100 * (1 - h.equity / peak);
    maximum = Math.max(maximum, current);
  }
  const base = { ...unavailable, samples: history.length - 1, currentDrawdownPct: round(current), maxDrawdownPct: round(maximum) };
  if (base.samples < MIN_SAMPLES) return base;
  const daily = returns(history.map(h => h.equity));
  const index = returns(history.map(h => h.benchmark));
  const active = daily.map((r, i) => r - index[i]);
  const volatility = sd(daily), tracking = sd(active);
  const downside = Math.sqrt(mean(daily.map(r => Math.min(0, r) ** 2)));
  const ratio = (n: number, d: number) => d > 1e-12 && Number.isFinite(n / d) ? round(YEAR * n / d) : null;
  return { ...base, volatilityPct: round(volatility * YEAR * 100), trackingErrorPct: round(tracking * YEAR * 100),
    sharpe: ratio(mean(daily), volatility), sortino: ratio(mean(daily), downside), informationRatio: ratio(mean(active), tracking) };
}

type Prices = Map<string, Map<string, number>>;
/** Largest Pearson correlation over aligned one-session returns. A missing close breaks
 * both adjoining pairs; never turn a multi-day move into a one-day return. */
export function strongestPair(account: PaperAccount, prices: Prices, calendar: string[]): PositionCorrelation | null {
  const asOf = account.history.at(-1)?.date;
  if (!asOf || account.positions.length < 2) return null;
  const days = calendar.filter(d => d <= asOf).slice(-61);
  if (days.at(-1) !== asOf || days.length <= MIN_SAMPLES) return null;
  const series = account.positions.map(p => {
    const bars = prices.get(`${p.type}:${p.code}`);
    return days.slice(1).map((d, i) => {
      const a = bars?.get(days[i]), b = bars?.get(d);
      return a && b && valid(a) && valid(b) ? b / a - 1 : null;
    });
  });
  let best: PositionCorrelation | null = null;
  for (let i = 0; i < series.length; i++) for (let j = i + 1; j < series.length; j++) {
    const x: number[] = [], y: number[] = [];
    for (let k = 0; k < series[i].length; k++) {
      const a = series[i][k], b = series[j][k];
      if (a !== null && b !== null) { x.push(a); y.push(b); }
    }
    if (x.length < MIN_SAMPLES) continue;
    const mx = mean(x), my = mean(y), sx = sd(x), sy = sd(y);
    if (sx < 1e-12 || sy < 1e-12) continue;
    const r = x.reduce((s, a, k) => s + (a - mx) * (y[k] - my), 0) / ((x.length - 1) * sx * sy);
    const value = round(Math.max(-1, Math.min(1, r)));
    if (!best || value > best.value) best = { codes: [account.positions[i].code, account.positions[j].code], value, samples: x.length, asOf };
  }
  return best;
}

/** Outstanding sells cannot free risk budget before they actually fill. */
function exposure(book: PaperBook, account: PaperAccount) {
  const equity = account.history.at(-1)?.equity ?? account.initial;
  const sizes = new Map<string, number>();
  let invested = 0;
  const add = (code: string, amount: number) => sizes.set(code, (sizes.get(code) ?? 0) + amount);
  for (const p of account.positions) {
    invested += p.shares * p.price;
    add(p.code, p.shares * p.price);
  }
  let committed = invested;
  for (const o of book.orders) {
    if (o.market !== account.market || o.status !== 'pending' || o.action !== 'buy') continue;
    const amount = o.shares * o.limit;
    committed += amount;
    add(o.code, amount);
  }
  return { equity, sizes, invested, committed };
}

/** A rolling high-water mark keeps a fully de-risked account from being locked forever. */
function buyBlock(account: PaperAccount, limits: RiskLimits, today: string): string | null {
  const last = account.history.at(-1);
  if (!valid(last?.equity ?? account.initial)) return '模拟权益不可用';
  if (account.positions.length && (!last || account.positions.some(p => !valid(p.price)))) return '持仓估值缺失';
  if (!last) return null;
  const age = Date.parse(today) - Date.parse(last.date);
  if (!Number.isFinite(age) || age < 0 || age > 4 * 86400000) return '估值过旧，请先刷新模拟';
  const marks = account.history.slice(-61);
  if (marks.some((h, i) => !valid(h.equity) || !valid(h.benchmark) || !Number.isFinite(Date.parse(h.date)) ||
    (i > 0 && h.date <= marks[i - 1].date))) return '近期估值记录异常';
  const recent = marks.map(h => h.equity);
  const peak = Math.max(...recent, account.history.length <= 61 ? account.initial : 0);
  if (100 * (1 - last.equity / peak) >= limits.drawdownPct - 1e-9) return `近 60 期回撤达到 ${limits.drawdownPct}%`;
  if ((annualVolatility(recent) ?? 0) > limits.volatilityPct) return `近期年化波动超过 ${limits.volatilityPct}%`;
  return null;
}

/** Shared by the pre-trade quote and the authoritative reservation. */
export function buyingRoom(book: PaperBook, account: PaperAccount, code: string, day: string) {
  const limits = RISK_LIMITS[book.persona];
  const block = buyBlock(account, limits, day);
  const { equity, sizes, committed } = exposure(book, account);
  const room = (cap: number, taken: number) => Math.max(0, equity * cap / 100 - taken);
  const nameRoom = room(limits.singlePct, sizes.get(code) ?? 0);
  const grossRoom = room(limits.investedPct, committed);
  return { block, nameRoom, grossRoom, limits, max: block ? 0 : Math.min(nameRoom, grossRoom) };
}

export function checkRisk(book: PaperBook, account: PaperAccount, order: PaperOrder): string | null {
  if (order.action === 'sell') return null;
  const { block, nameRoom, grossRoom, limits, max } = buyingRoom(book, account, order.code, order.submitted);
  if (block) return `暂停模拟加仓：${block}，仍可减仓`;
  if (order.limit * order.shares <= max + 1e-8) return null;
  const rule = nameRoom <= grossRoom ? `单标的上限 ${limits.singlePct}%` : `市场总仓位上限 ${limits.investedPct}%`;
  return `超过该性格${rule}，按限价最多 ${Math.floor((max + 1e-8) / order.limit)} 股（另须满足交易单位）`;
}

export function paperRisk(book: PaperBook, account: PaperAccount, today: string): PaperRisk {
  const limits = RISK_LIMITS[book.persona];
  const stats = performance(account.initial, account.history);
  const { equity, sizes, invested, committed } = exposure(book, account);
  const pct = (v: number) => valid(equity) ? round(100 * v / equity) : null;
  const biggest = [...sizes].sort((a, b) => b[1] - a[1])[0];
  const fills = book.orders.filter(o => o.market === account.market && o.status === 'filled');
  const turnover = fills.reduce((s, o) => s + o.shares * (o.price ?? 0), 0);
  const avg = account.history.length ? mean(account.history.map(h => h.equity)) : 0;
  const block = buyBlock(account, limits, today);
  const reviewBlocks: string[] = [];
  if (block) reviewBlocks.push(block);
  if (stats.maxDrawdownPct === null || stats.volatilityPct === null) reviewBlocks.push('风险样本不足或无效');
  if (stats.maxDrawdownPct !== null && stats.maxDrawdownPct >= limits.drawdownPct) reviewBlocks.push('最大回撤未达标');
  if (stats.volatilityPct !== null && stats.volatilityPct > limits.volatilityPct) reviewBlocks.push('年化波动未达标');
  if (biggest && biggest[1] > equity * limits.singlePct / 100 + 1e-8) reviewBlocks.push('单标的超限');
  if (committed > equity * limits.investedPct / 100 + 1e-8) reviewBlocks.push('总仓位超限');
  if (!fills.some(o => o.action === 'buy')) reviewBlocks.push('缺少模拟买入成交');
  return { performance: stats, buyBlock: block, reviewBlocks, investedPct: pct(invested), committedPct: pct(committed),
    largest: biggest && valid(equity) ? { code: biggest[0], weightPct: pct(biggest[1])! } : null,
    correlation: account.correlation ?? null, fills: fills.length, fees: round(fills.reduce((s, o) => s + (o.fee ?? 0), 0)),
    turnoverPct: avg > 0 ? round(50 * turnover / avg) : null };
}
