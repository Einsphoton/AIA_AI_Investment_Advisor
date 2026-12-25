/** Paper orders and marks are deliberately disjoint from advice, assets and transactions. */
import { MARKETS, MARKET_CURRENCY, PERSONA_MAP, type Market, type PaperAccount, type PaperBook,
  type PaperOrder, type PaperReport, type Persona, type SeriesPoint } from '@aia/shared';
import type { Repo } from '../types/repo.js';
import { mapLimit } from '../datasources/http.js';
import { getSeries } from '../datasources/registry.js';
import { OUTCOME_BENCHMARKS } from './advice-outcomes.js';
import { checkShareLot, lotRuleFor } from '../agent/validation.js';
import { buyingRoom, checkRisk, PAPER_FEE as feeRate, paperRisk, RISK_LIMITS, strongestPair } from './portfolio-risk.js';
import { buyBlock } from './research-evidence.js';
import { round } from '../agent/positions.js';

// Screening horizons only, not statistical proof or an automatic live-trading switch.
const sessions: Record<Persona, number> = { shortterm: 20, aggressive: 60, balanced: 120, steady: 120, value: 250, income: 250 };
const key = (persona: Persona) => `paper.v1.${persona}`;
export const marketDay = (market: Market, now = new Date()) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: market === 'US' ? 'America/New_York' : market === 'HK' ? 'Asia/Hong_Kong' : 'Asia/Shanghai',
}).format(now);

export function readBook(repo: Repo, persona: Persona): PaperBook {
  const stored = repo.getKv(key(persona));
  if (stored) return JSON.parse(stored) as PaperBook;
  const { budget } = repo.getSettings();
  return { persona, orders: [], accounts: MARKETS.map(market => ({ market, initial: budget[market],
    cash: budget[market], positions: [], history: [] })) };
}

function available(book: PaperBook, account: PaperAccount): number {
  return account.cash - book.orders.filter(o => o.market === account.market && o.status === 'pending' && o.action === 'buy')
    .reduce((sum, o) => sum + o.limit * o.shares * (1 + feeRate), 0);
}

/** Summarise this commit only. Proceeds from unfilled sales never fund buys. */
export function orderReceipt(orders: PaperOrder[], book?: PaperBook): string {
  const lines = ['## 模拟限价单回执（待撮合）'];
  for (const market of MARKETS) {
    const items = orders.filter(o => o.market === market);
    if (!items.length) continue;
    const buys = items.filter(o => o.action === 'buy').reduce((total, o) => total + o.limit * o.shares, 0);
    const currency = MARKET_CURRENCY[market];
    lines.push(`### ${market} · 本轮买单预占 ${(buys * (1 + feeRate)).toFixed(2)} ${currency}（含模拟费用）`);
    for (const o of items) {
      const account = book?.accounts.find(a => a.market === market);
      const held = account?.positions.find(p => p.code === o.code && p.type === o.type);
      const equity = account?.history.at(-1)?.equity ?? account?.initial;
      const action = o.action === 'sell' ? '卖出' : !account ? '买入' : held ? '加仓' : '新建仓';
      const size = (held ? held.price * held.shares : 0) + o.limit * o.shares;
      const weight = o.action === 'buy' && equity && equity > 0 ? `；该标的预占后权重 ${(100 * size / equity).toFixed(2)}%（按模拟权益，仓位不计费）` : '';
      lines.push(`- ${action} ${o.code} × ${o.shares}，限价 ${o.limit} ${currency}${weight}。`);
      if (o.intrinsicValue && o.valuationBasis) lines.push(`  - 估值假设：${o.intrinsicValue} ${currency}；含费限价安全边际 ${((1 - o.limit * (1 + feeRate) / o.intrinsicValue) * 100).toFixed(2)}%。${o.valuationBasis}`);
      lines.push(`  - 模型理由：${o.reason}`);
      if (o.counterEvidence) lines.push(`  - 反证：${o.counterEvidence}`);
      if (o.invalidation) lines.push(`  - 复查：${o.invalidation}`);
    }
  }
  return lines.join('\n');
}

/** A quote-time upper bound, not a recommended size. No draft or order is created.
 * Other quotes from the same read batch share the same cash, not additive limits. */
export function quoteCapacity(book: PaperBook, market: Market, type: PaperOrder['type'], code: string, price: number,
  day = marketDay(market)) {
  const account = book.accounts.find(a => a.market === market);
  if (!account || !Number.isFinite(price) || price <= 0) return;
  if (market === 'CN' && code === OUTCOME_BENCHMARKS.CN.code) return { buyMax: 0, sellMax: 0, block: '不可交易指数' };
  if (book.orders.some(o => o.market === market && o.code === code && o.status === 'pending')) {
    return { buyMax: 0, sellMax: 0, block: '已有挂单' };
  }
  const sellMax = account.positions.find(p => p.type === type && p.code === code)?.shares ?? 0;
  const { max, block } = buyingRoom(book, account, code, day);
  const cash = available(book, account);
  const room = Math.min(max + 1e-8, cash / (1 + feeRate));
  const lot = lotRuleFor(market, type, code) ?? { size: 1, step: 1 };
  const shares = Math.floor(room / price / lot.step) * lot.step;
  const buyMax = Number.isSafeInteger(shares) && shares >= lot.size ? shares : 0;
  return { buyMax, sellMax, block: block ?? (buyMax ? null : '现金或仓位不足最小申报量'),
    ...(market === 'HK' ? { note: '未核港股每手股数' } : {}) };
}

export function report(book: PaperBook, warnings: string[] = [], now = new Date()): PaperReport {
  const preset = PERSONA_MAP[book.persona];
  const evaluation = book.accounts.map(account => {
    const { market, history, initial } = account;
    const first = history[0], last = history.at(-1);
    const risk = paperRisk(book, account, marketDay(market, now));
    const observed = risk.performance.samples;
    const gain = last && initial > 0 ? 100 * (last.equity / initial - 1) : null;
    const excess = gain !== null && first && last ? gain - 100 * (last.benchmark / first.benchmark - 1) : null;
    if (observed < sessions[book.persona]) risk.reviewBlocks.unshift('观察期不足');
    if (gain !== null && gain <= 0) risk.reviewBlocks.push('累计收益未转正');
    if (excess !== null && excess <= 0) risk.reviewBlocks.push('超额收益未转正');
    return { market, currency: MARKET_CURRENCY[market], available: round(available(book, account)),
      benchmark: OUTCOME_BENCHMARKS[market].name, observed, returnPct: gain === null ? null : round(gain),
      excessPct: excess === null ? null : round(excess), drawdownPct: risk.performance.maxDrawdownPct,
      risk, reviewable: risk.reviewBlocks.length === 0 && (gain ?? 0) > 0 && (excess ?? 0) > 0 };
  });
  const reviewableIds = book.orders.filter(o => o.status === 'pending' && o.counterEvidence?.trim() && o.invalidation?.trim()
    && evaluation.some(e => e.market === o.market && e.reviewable)
    && o.submitted === marketDay(o.market, now)).map(o => o.id);
  return { ...book, limits: RISK_LIMITS[book.persona], reviewableIds, objective: preset.description,
    horizon: preset.horizon, sessions: sessions[book.persona], warnings, evaluation };
}

/** The UI and the manual endpoint share eligibility; an existing real suggestion is never duplicated. */
function awaitingReview(repo: Repo, order: PaperOrder, except?: string) {
  return repo.listPendingWritesByRun(order.runId).some(row => {
    if (row.tool !== 'create_advice' || row.id === except || row.status !== 'pending') return false;
    try {
      const args = JSON.parse(row.args);
      return !args.paperPersona && args.reviewId === order.id;
    } catch { return false; }
  });
}

export function paperDashboard(repo: Repo): PaperReport {
  return dashboardReport(repo, readBook(repo, repo.getSettings().persona));
}

function dashboardReport(repo: Repo, book: PaperBook, warnings: string[] = []): PaperReport {
  const view = report(book, warnings);
  view.reviewableIds = view.reviewableIds.filter(id => !repo.listAdvice({ batchId: `review:${id}` }).length
    && !awaitingReview(repo, view.orders.find(o => o.id === id)!)
    && !buyBlock(repo, book.persona, view.orders.find(o => o.id === id)!));
  return view;
}

/** Returns a rejection reason or reserves funds/shares on this private draft. */
export function reserve(book: PaperBook, order: PaperOrder): string | null {
  const { market, code, type, action, shares, limit } = order;
  const account = book.accounts.find(a => a.market === market);
  if (market === 'CN' && code === OUTCOME_BENCHMARKS.CN.code) return '沪深 300 是指数，不可作为股票或 ETF 下单';
  if (!account || !Number.isSafeInteger(shares) || shares <= 0 || !Number.isFinite(limit * shares) || limit <= 0) return '模拟数量或价格无效';
  if (book.orders.some(o => o.market === market && o.code === code && o.status === 'pending')) return '该标的已有待撮合模拟单，请勿重复或反向下单';
  const held = account.positions.find(p => p.code === code && p.type === type)?.shares ?? 0;
  if (action === 'sell' && shares > held) return `模拟可卖仅 ${held} 股，不能卖空`;
  const lot = checkShareLot({ market, code, type, shares, action, positionShares: held });
  if (lot) return lot.message;
  if (action === 'buy') {
    if (shares * limit * (1 + feeRate) > available(book, account)) return '模拟现金不足（含待撮合预占和单边 0.1% 模拟成本）';
    const risk = checkRisk(book, account, order);
    if (risk) return risk;
  }
  book.orders.push(order);
  return null;
}

/** Re-read inside the transaction: a concurrent refresh or approval can change available cash. */
export function commitOrders(repo: Repo, persona: Persona, orders: PaperOrder[]): string {
  if (!orders.length) return '';
  return repo.transaction(() => {
    if (repo.getSettings().persona !== persona) throw new Error('投资性格已变更，模拟计划未提交，请重新分析');
    const book = readBook(repo, persona);
    for (const order of orders) {
      const error = reserve(book, order) ?? buyBlock(repo, persona, order);
      if (error) throw new Error(error);
    }
    repo.setKv(key(persona), JSON.stringify(book));
    return orderReceipt(orders, book);
  });
}

type Close = Pick<SeriesPoint, 'date' | 'close'>;
type Prices = Map<string, Map<string, number>>;
const symbol = (i: Pick<PaperOrder, 'code' | 'type'>) => `${i.type}:${i.code}`;

/** Only completed market days, after submission. Never skip a missing position mark to fill a later day. */
export function advance(book: PaperBook, account: PaperAccount, benchmark: Close[], prices: Prices, today: string): string | null {
  const pending = book.orders.filter(o => o.market === account.market && o.status === 'pending');
  const start = account.history.at(-1)?.date ?? pending[0]?.submitted;
  if (!start) return null;
  const bars = benchmark.filter(b => b.date < today).sort((a,b) => a.date.localeCompare(b.date));
  const sessions = new Set<string>();
  for (const bar of bars) {
    if (!Number.isFinite(Date.parse(bar.date)) || new Date(bar.date).toISOString().slice(0, 10) !== bar.date ||
        !Number.isFinite(bar.close) || bar.close <= 0 || sessions.has(bar.date)) return '基准日线异常或重复，暂停撮合';
    sessions.add(bar.date);
  }
  // A traded instrument can reveal a missing benchmark session. Never fill on a later close instead.
  for (const series of prices.values()) {
    for (const date of series.keys()) {
      if (date > start && date < today && !sessions.has(date)) return `基准缺少 ${date} 日线，暂停撮合`;
    }
  }
  if (!bars.length || bars[0]!.date > start) return '基准历史覆盖不足，暂停撮合';
  for (const bar of bars) {
    if (bar.date <= (account.history.at(-1)?.date ?? start)) continue;
    const active = pending.filter(o => o.status === 'pending' && o.submitted < bar.date);
    const close = (i: Pick<PaperOrder, 'code' | 'type'>) => prices.get(symbol(i))?.get(bar.date);
    const missing = [...account.positions, ...active].find(p => !(Number.isFinite(close(p)) && close(p)! > 0));
    if (missing) return `${missing.code} 缺少 ${bar.date} 收盘价，暂停该市场估值`;
    for (const order of active) {
      const price = close(order)!;
      const buy = order.action === 'buy';
      if (buy ? price > order.limit : price < order.limit) { order.status = 'expired'; continue; }
      const amount = price * order.shares;
      const fee = amount * feeRate;
      const position = account.positions.find(p => symbol(p) === symbol(order));
      if ((buy && amount + fee > account.cash + 1e-8) || (!buy && (position?.shares ?? 0) < order.shares)) {
        order.status = 'expired'; continue;
      }
      Object.assign(order, { status: 'filled', filledAt: bar.date, price, fee });
      account.cash += (buy ? -amount : amount) - fee;
      if (position) position.shares += buy ? order.shares : -order.shares;
      else account.positions.push({ code: order.code, type: order.type, shares: order.shares, price });
    }
    account.positions = account.positions.filter(p => p.shares > 0);
    if (!account.history.length && !account.positions.length) continue;
    for (const p of account.positions) p.price = close(p)!;
    const equity = account.cash + account.positions.reduce((sum, p) => sum + p.shares * p.price, 0);
    account.history.push({ date: bar.date, equity: round(equity), benchmark: bar.close });
  }
  return null;
}

export async function refreshPaper(repo: Repo, persona: Persona): Promise<PaperReport> {
  const prior = repo.getKv(key(persona));
  const book = readBook(repo, persona);
  const warnings: string[] = [];
  const pending = book.orders.filter(o => o.status === 'pending');
  const markets = book.accounts.filter(a => a.history.length || pending.some(o => o.market === a.market));
  if (!markets.length) return dashboardReport(repo, book);
  const load = async (market: Market, item: { code: string; type: PaperOrder['type'] | 'fund' }) => {
    const data = await getSeries({ market, code: item.code, type: item.type, range: '1y', interval: 'day' });
    return data?.value.points ?? [];
  };
  for (const account of markets) {
    const { market } = account;
    const today = marketDay(market);
    const open = pending.filter(o => o.market === market);
    const start = account.history.at(-1)?.date ?? open[0]?.submitted;
    // No complete session can exist between yesterday's mark (or today's order) and today.
    if (!start || Date.parse(today) - Date.parse(start) <= 86400000) continue;
    try {
      const benchmark = await load(market, OUTCOME_BENCHMARKS[market]);
      const hasNewSession = benchmark.some(b => b.date > start && b.date < today && b.close > 0);
      const instruments = [...new Map([...account.positions, ...open.filter(o => o.submitted < today)]
        .map(i => [symbol(i), i] as const)).values()];
      const prices: Prices = new Map();
      if (hasNewSession) await mapLimit(instruments, 3, async item => {
        const bars = await load(market, item);
        const series = new Map<string, number>();
        for (const b of bars) series.set(b.date, series.has(b.date) ? NaN : b.close);
        prices.set(symbol(item), series);
      });
      const warning = advance(book, account, benchmark, prices, today);
      if (hasNewSession) {
        const calendar = [...new Set(benchmark.filter(b => b.close > 0).map(b => b.date))].sort();
        account.correlation = strongestPair(account, prices, calendar);
      }
      if (warning) warnings.push(`${market}：${warning}`);
    } catch { warnings.push(`${market}：行情不可用，保留上次估值`); }
  }
  return repo.transaction(() => {
    if (repo.getKv(key(persona)) !== prior) return dashboardReport(repo, readBook(repo, persona), ['模拟账户已变更，请重新刷新']);
    const updated = JSON.stringify(book);
    if (updated !== prior) repo.setKv(key(persona), updated);
    return dashboardReport(repo, book, warnings);
  });
}

/** A positive relative track record only opens manual review. It never creates a real trade. */
export function reviewCandidate(repo: Repo, id: string, now = new Date(), approvalId?: string): PaperOrder | null {
  const book = readBook(repo, repo.getSettings().persona);
  const order = book.orders.find(o => o.id === id);
  if (!order || buyBlock(repo, book.persona, order, now.getTime()) || !report(book, [], now).reviewableIds.includes(id)) return null;
  if (repo.listAdvice({ batchId: `review:${id}` }).length || awaitingReview(repo, order, approvalId)) return null;
  return order;
}
