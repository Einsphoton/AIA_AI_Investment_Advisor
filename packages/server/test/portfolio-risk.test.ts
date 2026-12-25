import assert from 'node:assert/strict';
import test from 'node:test';
import type { PaperAccount, PaperBook, PaperOrder, RiskReplayInput } from '@aia/shared';
import { performance, paperRisk, strongestPair } from '../src/services/portfolio-risk.js';
import { holdingMemory } from '../src/services/advice.js';
import { reserve, report } from '../src/services/paper.js';
import { compareProfiles, replayPath, riskReplay } from '../src/services/risk-replay.js';

const day = (n: number) => new Date(Date.UTC(2025, 0, n + 1)).toISOString().slice(0, 10);
const makeBook = (): PaperBook => ({ persona: 'balanced', orders: [],
  accounts: [{ market: 'US', cash: 10000, initial: 10000, history: [], positions: [] }] });
const order = (code: string, shares: number, action: 'buy' | 'sell' = 'buy'): PaperOrder => ({ id: code, runId: 'r',
  market: 'US', type: 'stock', code, name: code, action, limit: 100, shares, submitted: day(30),
  reason: 'risk-test', quote: { price: 100, source: 'test', asOf: day(30) }, status: 'pending' });
const flat = (n: number) => Array.from({ length: n }, (_, i) => ({ date: day(i), equity: 10000, benchmark: 100 }));

test('绩效：样本不足、恒定收益、无下行和零跟踪误差不能伪造比率', () => {
  assert.equal(performance(10000, []).maxDrawdownPct, null);
  assert.equal(performance(10000, flat(20)).volatilityPct, null);
  const p = performance(10000, flat(21));
  assert.equal(p.samples, 20);
  assert.equal(p.volatilityPct, 0);
  assert.equal(p.sharpe, null);
  assert.equal(p.sortino, null);
  assert.equal(p.informationRatio, null);
  const bad = flat(22); bad[5].date = bad[4].date;
  assert.equal(performance(10000, bad).samples, 0);
  bad[5].date = day(5); bad[6].benchmark = 0;
  assert.equal(performance(10000, bad).volatilityPct, null);
});

test('绩效：交替 +2% / -1% 的样本波动率、全样本下行差和主动收益可手算复现', () => {
  const marks = flat(21);
  for (let i = 1; i < marks.length; i++) marks[i].equity = marks[i-1].equity * (i % 2 ? 1.02 : 0.99);
  const p = performance(10000, marks);
  const annual = Math.sqrt(252), sigma = 0.015 * Math.sqrt(20 / 19);
  assert.ok(Math.abs(p.volatilityPct! - sigma * annual * 100) < 0.0001);
  assert.ok(Math.abs(p.sharpe! - 0.005 * annual / sigma) < 0.0001);
  assert.ok(Math.abs(p.sortino! - 0.005 * annual / Math.sqrt(0.00005)) < 0.0001);
  assert.equal(p.sharpe, p.informationRatio);
  assert.equal(p.trackingErrorPct, p.volatilityPct);
  assert.equal(p.maxDrawdownPct, 1);
  assert.equal(p.currentDrawdownPct, 1);
  assert.equal(performance(10000, marks.map(h => ({ ...h, benchmark: h.equity }))).informationRatio, null);
});

test('风控：买单合计占用仓位，挂卖不能释放；降价加仓不能重估原仓', () => {
  const book = makeBook(), a = book.accounts[0];
  for (const code of ['A', 'B', 'C', 'D']) assert.equal(reserve(book, order(code, 20)), null);
  assert.match(reserve(book, order('E', 11))!, /总仓位上限 90%.*10 股/);
  assert.equal(reserve(book, order('E', 10)), null);
  assert.equal(paperRisk(book, a, day(30)).committedPct, 90);
  assert.equal(paperRisk(book, a, day(30)).investedPct, 0);
  book.orders = [];
  a.positions = [{ code: 'A', type: 'stock', shares: 19, price: 100 }];
  a.cash = 8100; a.history = flat(30);
  assert.match(reserve(book, { ...order('A', 3), limit: 50 })!, /单标的上限 20%.*2 股/);
  assert.equal(reserve(book, order('A', 19, 'sell')), null);
  assert.equal(paperRisk(book, a, day(30)).committedPct, 19);
});

test('近 60 期回撤、波动和过期估值分别制动，但不阻止退出；全期回撤继续约束复核', () => {
  const book = makeBook(), a = book.accounts[0];
  a.positions = [{ code: 'A', type: 'stock', shares: 10, price: 100 }];
  a.history = flat(30);
  a.history.at(-1)!.equity = 8500;
  assert.match(reserve(book, order('B', 1))!, /回撤/);
  assert.equal(reserve(book, order('A', 10, 'sell')), null);
  a.history = flat(30).map((h,i) => ({ ...h, equity: i%2 ? 10500 : 10000 }));
  assert.match(reserve(book, order('B', 1))!, /波动/);
  a.history = flat(24);
  assert.match(reserve(book, order('B', 1))!, /过旧/);
  a.history = flat(100).map((h,i) => ({ ...h, equity: i === 1 ? 12500 : 10000 }));
  const risk = paperRisk(book, a, day(100));
  assert.equal(risk.buyBlock, null);
  assert.ok(risk.reviewBlocks.includes('最大回撤未达标'));
});

test('成交成本与双边换手：待撮合、过期及其他市场的金额不得混入', () => {
  const book = makeBook(), a = book.accounts[0];
  a.history = flat(30);
  const fill = { ...order('A', 10), status: 'filled' as const, price: 100, fee: 1, filledAt: day(2) };
  book.orders.push(fill, { ...fill, action: 'sell' }, { ...fill, market: 'HK' }, { ...fill, status: 'expired' }, order('B', 10));
  const risk = report(book, [], new Date(day(30))).evaluation[0].risk;
  assert.equal(risk.fills, 2);
  assert.equal(risk.fees, 2);
  assert.equal(risk.turnoverPct, 10);
});

test('相关性：使用同日收益、排除缺口两侧及未来样本；常数序列不可度量', () => {
  const a: PaperAccount = makeBook().accounts[0];
  a.history = flat(30);
  a.positions = ['A','B','C'].map(code => ({ code, price: 10, type:'stock', shares: 10 }));
  const dates = flat(40).map(h => h.date);
  const x = new Map(dates.map((d,i) => [d, 100 + i%3]));
  const y = new Map(dates.map((d,i) => [d, i >= 30 ? 50 : 200 + 2*(i%3)]));
  y.delete(day(13));
  const z = new Map(dates.map(d => [d, 10]));
  const prices = new Map([['stock:A', x], ['stock:B',y], ['stock:C',z]]);
  assert.deepEqual(strongestPair(a, prices, dates), { codes:['A','B'], value:1, samples:27, asOf:day(29) });
  prices.delete('stock:B');
  assert.equal(strongestPair(a, prices, dates), null);
});

const input: RiskReplayInput = { market: 'US', type: 'stock', code: 'TEST', capital: 100000, feeBps: 10 };
const bars = Array.from({length: 320}, (_, i) => ({ date: day(i), close: 100 + i/10, benchmark: 230 + i/5 }));
const index = bars.map(b => ({date:b.date, close:b.benchmark}));

test('历史验证：信号在 t 日确定，t+1 成交计费；未来变化不能改写先前路径', () => {
  const series = bars.map(b => ({ ...b, close: 100 }));
  series[61].close = 110;
  const result = replayPath(input, series, 'balanced');
  assert.equal(result.path[0].shares, 0);
  assert.equal(result.path[1].shares, 200);
  assert.equal(result.path[1].equity, 99978);
  const changed = series.map((b,i) => i < 258 ? b : { ...b, close: 10 + i%2 });
  assert.deepEqual(replayPath(input, changed, 'balanced').path.slice(0,198), result.path.slice(0,198));
  const compare = compareProfiles(input, series, index, day(320));
  const alt = compareProfiles(input, changed, index, day(320));
  assert.equal(compare.rows.length, 6);
  assert.equal(compare.holdoutStart, day(256));
  assert.deepEqual(compare.rows.map(r => r.rollingWins), alt.rows.map(r => r.rollingWins));
  assert.notEqual(compare.rows[0].holdoutPct, alt.rows[0].holdoutPct);
  assert.ok(compare.rows.every(r => r.rollingWindows === 7));
});

test('历史验证：禁止用当日数据，数据缺口不进行未来填充，异常及重复日线拒绝回放', () => {
  const view = compareProfiles(input, bars, index, day(280));
  assert.equal(view.end, day(279));
  assert.throws(() => compareProfiles(input, bars.slice(0, 100), index, day(100)), /至少 187/);
  assert.throws(() => compareProfiles(input, bars.filter(b => b.date !== day(300)), index, day(320)), /连续对齐/);
  assert.throws(() => compareProfiles(input, [...bars,bars[0]], index, day(320)), /重复/);
  assert.throws(() => compareProfiles(input, [{ date: day(0), close: NaN }], index, day(320)), /无效/);
  const tiny = compareProfiles({ ...input, market:'CN', code:'600001', capital:1000 }, bars, index, day(320));
  assert.ok(tiny.rows.every(row => row.trades === 0 && row.fees === 0 && row.returnPct === 0));
  assert.match(tiny.warnings.join(''), /最小交易单位/);
});

test('历史验证：仅请求标的与基准各一次，不按性格重复请求', async () => {
  const calls: string[] = [];
  const result = await riskReplay(input, async q => {
    calls.push(q.code);
    const points = (q.code === input.code ? bars : index).map(p => ({ ...p, high:p.close, low:p.close, open:p.close, volume:10 }));
    return { value: { ...q, type:q.type ?? 'stock', kind:'kline', currency:'USD', name:'mock', points, sources:['tencent'], warnings:[] },
      sources:['tencent'], warnings:[] };
  }, new Date('2026-01-01T00:00Z'));
  assert.deepEqual(calls, ['TEST','SPY']);
  assert.deepEqual(result.sources,['tencent']);
  assert.equal(result.rows.length, 6);
});

test('决策记忆只回看仍持有标的最近一次买入成交，隔离挂单与其他市场，最多 8 条', () => {
  const book = makeBook();
  const fill = { ...order('A', 1), status: 'filled' as const, filledAt: day(10), price: 100,
    reason: '需求改善', counterEvidence: '库存上升', invalidation: '需求下降时复查' };
  book.accounts[0].positions.push({ code:'A', type:'stock', shares:1, price:110 });
  book.orders.push({ ...fill, reason: '旧判断' }, fill, { ...fill, market:'HK' }, { ...fill, code:'EXIT' }, order('A', 1));
  assert.deepEqual(holdingMemory(book), [{ 标的:'US:stock:A', 最近买入:day(10), 成交后价格变化百分比:10,
    原判断:'需求改善', 反证:'库存上升', 失效条件:'需求下降时复查' }]);
  for (let i = 0; i < 10; i++) {
    book.orders.push({ ...fill, code:`A${i}` });
    book.accounts[0].positions.push({ code:`A${i}`, type:'stock', shares:1, price:100 });
  }
  assert.equal(holdingMemory(book).length, 8);
});

test('空账户可开始模拟，风险指标缺样本不视为超标；损坏的近期历史不可放行买入', () => {
  const book = makeBook(), a = book.accounts[0];
  const risk = paperRisk(book, a, day(30));
  assert.equal(risk.buyBlock, null);
  assert.ok(risk.reviewBlocks.some(reason => reason.includes('样本不足')));
  assert.ok(!risk.reviewBlocks.some(reason => reason.includes('未达标')));
  a.history = flat(30);
  a.history[2].equity = 0;
  assert.match(reserve(book, order('B', 1))!, /估值记录异常/);
});

test('核价试算与最终风控共用额度：挂单、费用、整手、回撤与可卖持仓', async () => {
  const { quoteCapacity } = await import('../src/services/paper.js');
  const book = makeBook(), account = book.accounts[0];
  const cap = (price = 100) => quoteCapacity(book, 'US', 'stock', 'A', price, day(30))!;
  assert.equal(cap().buyMax, 20);
  assert.equal(book.orders.length, 0);
  account.cash = 1000;
  assert.equal(cap().buyMax, 9);
  assert.equal(reserve(book, order('B', 5)), null);
  assert.equal(cap().buyMax, 4);
  assert.equal(reserve(book, order('A', 4)), null);
  assert.equal(cap().buyMax, 0);
  book.orders.length = 0;
  account.positions.push({ code: 'A', type: 'stock', shares: 5, price: 100 });
  assert.equal(cap().sellMax, 5);
  assert.equal(cap().buyMax, 0);
  account.history = flat(31);
  account.history[30].equity = 8000;
  assert.match(cap().block!, /回撤/);
  assert.equal(cap().sellMax, 5);
  account.market = 'CN'; account.history = []; account.positions = []; account.cash = 10000;
  assert.equal(quoteCapacity(book, 'CN', 'stock', '600001', 11, day(30))!.buyMax, 100);
  assert.equal(quoteCapacity(book, 'CN', 'stock', '688001', 11, day(30))!.buyMax, 0);
});

test('模拟预占分币种显示，未成交的卖单不能释放买入额度', async () => {
  const { orderReceipt } = await import('../src/services/paper.js');
  const text = orderReceipt([{...order('601899',200),market:'CN',limit:24.86},
    {...order('00151',2000),market:'HK',limit:2.355}, {...order('00001',100,'sell'),market:'HK',limit:40}]);
  assert.match(text,/4976\.97 CNY/);
  assert.match(text,/4714\.71 HKD/);
  assert.doesNotMatch(text,/9691|合计/);
});
