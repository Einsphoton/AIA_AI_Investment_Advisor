import { seedResearch } from './research-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool, type ToolContext, setToolInterceptor } from '../src/agent/tools.js';
import type { PaperOrder, Quote } from '@aia/shared';
import { createRepo } from '../src/db/repo.js';
import { advance, commitOrders, marketDay, readBook, report, reserve, reviewCandidate } from '../src/services/paper.js';

function order(patch: Partial<PaperOrder> = {}): PaperOrder {
  return { id: 'order1', runId: 'run1', name: '测试', code: '600001', type: 'stock', market: 'CN',
    submitted: '2026-01-05', status: 'pending', shares: 100, limit: 30, action: 'buy', reason: '模拟', counterEvidence: '需求下行', invalidation: '下一季收入下降时复查',
    quote: { price: 30, source: 'test', asOf: '2026-01-05' }, ...patch };
}
const bars = [{ date: '2026-01-05', close: 100 }, { date: '2026-01-06', close: 100 }, { date: '2026-01-07', close: 105 }];
const prices = new Map([['stock:600001', new Map([['2026-01-05', 10], ['2026-01-06', 29], ['2026-01-07', 32]])]]);

test('模拟账户：批量预占、失败整批回滚、投资性格隔离，不写真实流水', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    const now = new Date().toISOString();
    seedResearch(repo, '600001', now);
    const first = order({ limit: 10, financialDate: now.slice(0, 10), quote: { price: 10, source: 'test', asOf: now } }), second = order({ id: 'two', code: '600002', limit: 40 });
    assert.throws(() => commitOrders(repo, 'balanced', [first, second]), /模拟现金不足/);
    assert.equal(readBook(repo, 'balanced').orders.length, 0);
    commitOrders(repo, 'balanced', [first]);
    assert.throws(() => commitOrders(repo, 'balanced', [first]), /重复/);
    assert.equal(readBook(repo, 'steady').orders.length, 0);
    assert.equal(reserve(readBook(repo, 'balanced'), order({ code: '600002', action: 'sell' }))?.includes('不能卖空'), true);
    assert.match(reserve(readBook(repo, 'steady'), first)!, /15%/);
    assert.equal(repo.listAdvice().length + repo.listTransactions().length + repo.listAssets().length, 0);
    assert.equal(reviewCandidate(repo, first.id, new Date('2026-01-05')), null);
    repo.saveSettings({ persona: 'value' });
    assert.throws(() => commitOrders(repo, 'balanced', [second]), /性格已变更/);
  } finally { repo.close(); }
});

test('撮合：不得使用提交日和当日未结束日线，费用、持仓、相对基准、重复刷新幂等', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    repo.saveSettings({ budget: { ...repo.getSettings().budget, CN: 20000 } });
    const book = readBook(repo, 'balanced'), cn = book.accounts[0]!;
    assert.equal(reserve(book, order()), null);
    advance(book, cn, bars, prices, '2026-01-06');
    assert.equal(cn.history.length, 0);
    assert.match(advance(book, cn, bars, new Map(), '2026-01-08')!, /缺少/);
    assert.equal(book.orders[0]!.status, 'pending');
    advance(book, cn, bars, prices, '2026-01-08');
    advance(book, cn, bars, prices, '2026-01-08');
    assert.equal(book.orders[0]!.filledAt, '2026-01-06');
    assert.equal(cn.positions[0]!.shares, 100);
    assert.equal(cn.history.length, 2);
    assert.equal(cn.history[1]!.equity, 20297.1);
    assert.equal(report(book).evaluation[0]!.excessPct, -3.5145);
    assert.equal(report(book).evaluation[0]!.reviewable, false);
    assert.match(reserve(book, order({ action: 'sell', shares: 200 }))!, /可卖/);
    assert.equal(reserve(book, order({ action: 'sell', submitted:'2026-01-07', id:'exit' })), null);
    prices.get('stock:600001')!.set('2026-01-08', 31);
    advance(book, cn, [...bars, {date:'2026-01-08',close:103}], prices, '2026-01-09');
    assert.equal(cn.positions.length, 0);
    assert.equal(cn.history.at(-1)!.equity, 20194);
  } finally { repo.close(); }
});

test('未达限价不得事后选择有利价格；市场日期按交易地计算', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    const book = readBook(repo, 'balanced');
    assert.equal(reserve(book, order({ limit: 8 })), null);
    advance(book, book.accounts[0]!, bars, prices, '2026-01-08');
    assert.equal(book.orders[0]!.status, 'expired');
    assert.equal(book.accounts[0]!.cash, 5000);
    assert.equal(marketDay('US', new Date('2026-01-06T01:00Z')), '2026-01-05');
    assert.equal(marketDay('CN', new Date('2026-01-06T01:00Z')), '2026-01-06');
  } finally { repo.close(); }
});

test('复核门槛：观察期、正收益和超额、当日新单、时效与重复复核', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    repo.saveSettings({ persona: 'shortterm' });
    const book = readBook(repo, 'shortterm');
    const cn = book.accounts[0]!;
    const now = new Date('2026-02-03T03:00Z');
    seedResearch(repo, '600001', now.toISOString());
    const candidate = order({ submitted: '2026-02-03', limit: 8, financialDate:'2025-12-31', quote: { price: 8, source: 'test', asOf: now.toISOString() } });
    assert.equal(reserve(book, candidate), null);
    cn.history = Array.from({length: 21}, (_, i) => ({ date: new Date(Date.UTC(2026,0,13+i)).toISOString().slice(0,10), equity: 5000 + i*10, benchmark: 100 }));
    repo.setKv('paper.v1.shortterm', JSON.stringify(book));
    assert.equal(reviewCandidate(repo, candidate.id, now), null, '没有买入成交时，只有收益曲线不能开放复核');
    book.orders.push(order({ id: 'history', code: '600003', limit: 5, status: 'filled', filledAt: '2026-01-13', price: 5, fee: 0.5 }));
    repo.setKv('paper.v1.shortterm', JSON.stringify(book));
    assert.equal(reviewCandidate(repo, candidate.id, now)?.id, candidate.id);
    assert.equal(reviewCandidate(repo, candidate.id, new Date('2026-02-04')), null);
    cn.history.at(-1)!.benchmark = 110;
    repo.setKv('paper.v1.shortterm', JSON.stringify(book));
    assert.equal(reviewCandidate(repo, candidate.id, now), null);
  } finally { repo.close(); }
});

test('模型不能自报报价；通过报价校验后仅暂存，提交不产生真实建议或流水', async () => {
  const repo = createRepo(':memory:'); repo.migrate();
  setToolInterceptor(null);
  try {
    repo.saveSettings({ budget: { ...repo.getSettings().budget, CN: 20000 } });
    const paper = readBook(repo, 'balanced');
    const quotes = new Map<string, Quote>();
    const ctx: ToolContext = { repo, paper, quotes, sink: () => {}, kind: 'advice', runId: 'paper-run',
      target: null, batchId: 'paper-test', allowWrites: new Set(['advice']),
      logger: { info() {}, debug() {}, warn() {}, error() {} } };
    const quote: Quote = { code: '600001', market: 'CN', name: '样本', currency: 'CNY', price: 29,
      prevClose: 30, open: 30, high: 31, low: 28, change: -1, changePct: -3.33, volume: 100, amount: 2900,
      turnoverRate: 0, marketCap: 0, floatMarketCap: 0, pe: 0, peTtm: 0, pb: 0, roe: 0, revenue: 0, industry: '',
      source: 'eastmoney', updatedAt: new Date().toISOString() };
    const args = JSON.stringify({ code: quote.code, market: 'CN', type: 'stock', action: 'buy', targetShares: 100,
      targetPrice: 30, reason: '测试报价依据', financialDate:quote.updatedAt.slice(0,10), paperFinancialDate:quote.updatedAt.slice(0,10), counterEvidence: '需求下滑', invalidation: '复查下季收入', paperQuote: quote });
    const submit = () => executeTool('create_advice', args, ctx);
    assert.match((await submit()).content, /quote_required/);
    quotes.set('CN:stock:600001', { ...quote, updatedAt: '2001-01-01' });
    assert.match((await submit()).content, /quote_required/);
    quotes.set('CN:stock:600001', quote);
    assert.match((await submit()).content, /research_block/);
    seedResearch(repo,quote.code,quote.updatedAt);
    assert.match((await submit()).content, /get_financials/);
    ctx.financialDates = new Map([['CN:stock:600001', quote.updatedAt.slice(0, 10)]]);
    assert.equal((await submit()).ok, true);
    assert.equal(paper.orders[0]?.quote?.price, 29);
    assert.equal(readBook(repo, 'balanced').orders.length, 0);
    commitOrders(repo, 'balanced', paper.orders);
    assert.equal(readBook(repo, 'balanced').orders.length, 1);
    assert.equal(repo.listAdvice().length + repo.listTransactions().length + repo.listAssets().length, 0);
  } finally { repo.close(); }
});

test('基准日线缺失、无效或重复时，不能用其后的价格撮合', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    const book = readBook(repo, 'balanced'), cn = book.accounts[0];
    assert.equal(reserve(book, order({ limit: 8 })), null);
    for (const damaged of [bars.filter((_, i) => i !== 1), [...bars, bars[1]], [bars[0], { ...bars[1], close: 0 }, bars[2]]]) {
      assert.match(advance(book, cn, damaged, prices, '2026-01-08')!, /基准/);
      assert.equal(book.orders[0].status, 'pending');
      assert.equal(cn.history.length, 0);
    }
  } finally { repo.close(); }
});
