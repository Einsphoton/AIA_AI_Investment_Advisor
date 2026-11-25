/**
 * 「我的持仓」单元格的专项断言（owner: web-ai-pages）。
 *
 * 这一格的职责是把「AI 建议」放进用户自己的账本里看：
 *   买入 → 是否已持有（新开仓 / 加仓）、份额、成本、浮动盈亏、买入后总份额；
 *   卖出 → 可卖份额、成本、浮动盈亏、本次卖出占比与卖出后剩余；超过持仓必须标红。
 * 行情缺失（price=0）时绝不能显示 -100%：那是数据缺失，不是真实亏损。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToString } from 'react-dom/server';
import type { AdviceHolding, AdviceItem } from '@aia/shared';
import { AdviceHoldingCell } from '../src/pages/Advice';

const holding: AdviceHolding = {
  assetId: 'asset_1',
  shares: 120,
  avgCost: 12.34,
  cost: 1480.8,
  price: 13.5,
  marketValue: 1620,
  unrealizedPnl: 139.2,
  unrealizedPnlPct: 9.4,
  currency: 'CNY',
};

const buyAdvice: AdviceItem = {
  id: 'adv_buy_1',
  batchId: 'batch_1',
  assetId: 'asset_1',
  watchItemId: null,
  assetName: '示例科技',
  code: '600000',
  market: 'CN',
  type: 'stock',
  instrument: 'stock',
  action: 'buy',
  origin: 'holding',
  targetShares: 50,
  targetPrice: 13.6,
  amount: 680,
  currency: 'CNY',
  reason: '加仓',
  confidence: 0.8,
  status: 'pending',
  createdAt: '2026-11-20T10:00:00+08:00',
  decidedAt: null,
  executedShares: null,
  executedPrice: null,
  holding,
  option: null,
};

const sellAdvice: AdviceItem = { ...buyAdvice, id: 'adv_sell_1', action: 'sell', targetShares: 50 };
const overSellAdvice: AdviceItem = { ...sellAdvice, id: 'adv_sell_2', targetShares: 200 };

const renderCell = (item: AdviceItem): string =>
  renderToString(<AdviceHoldingCell item={item} />).replace(/<!-- -->/g, '');

test('买入建议 + 未持有：明确写「新开仓」，不编造成本 / 浮动盈亏', () => {
  const html = renderCell({ ...buyAdvice, holding: null });
  assert.ok(html.includes('未持有'), '未持有的标的必须明确写「未持有」');
  assert.ok(html.includes('新开仓'), '买入未持有应提示这是新开仓');
  assert.ok(html.includes('确认后自动写入我的资产'), '需要说明确认后会建仓');
  assert.ok(!html.includes('浮动'), '没有持仓时不能显示浮动盈亏');
});

test('买入建议 + 已持有：份额 / 成本 / 浮动盈亏 / 买入后总份额都在', () => {
  const html = renderCell(buyAdvice);
  assert.ok(html.includes('已持有'), '买入建议要回答「我的资产里是否已经有了」');
  assert.ok(html.includes('120'), '缺少持有份额');
  assert.ok(html.includes('12.34'), '缺少成本均价');
  assert.ok(html.includes('1,480.80'), '缺少持仓成本合计');
  assert.ok(html.includes('+¥139.20'), '缺少浮动盈亏金额');
  assert.ok(html.includes('+9.40%'), '缺少浮动盈亏比例');
  assert.ok(html.includes('本次买入 50 股，买入后共 170 股'), '缺少买入后的总份额');
  assert.ok(html.includes('120 股') && html.includes('50 股'), '份额与买入量必须带单位');
});

test('卖出建议 + 已持有：可卖份额、卖出占比、卖出后剩余都在', () => {
  const html = renderCell(sellAdvice);
  assert.ok(html.includes('持有'), '卖出建议要给出当前持仓');
  assert.ok(html.includes('120 股'), '缺少可卖份额');
  assert.ok(html.includes('成本 ¥12.34/股'), '缺少成本均价');
  assert.ok(html.includes('浮动 +¥139.20'), '缺少浮动盈亏');
  assert.ok(html.includes('本次卖出 50 股（占 41.7%），卖出后剩 70 股'), '缺少卖出占比与剩余份额');
});

test('卖出建议超过持仓：红色提示「无法执行」，不显示误导性的剩余份额', () => {
  const html = renderCell(overSellAdvice);
  assert.ok(html.includes('建议卖出 200 股，超过持仓 120 股'), '必须写明建议量超过持仓');
  assert.ok(html.includes('无法执行'), '超过持仓必须提示无法执行');
  assert.ok(html.includes('class="tiny neg"') || html.includes('neg'), '超卖必须用警示色');
  assert.ok(!html.includes('卖出后剩'), '超卖时不能给出「卖出后剩余」这种正常口径');
});

test('卖出建议 + 未持有：明确「没有可卖份额，确认时会被拦下」', () => {
  const html = renderCell({ ...sellAdvice, holding: null });
  assert.ok(html.includes('未持有'));
  assert.ok(html.includes('没有可卖份额'), '卖出未持有必须解释为什么不能卖');
  assert.ok(html.includes('账本校验拦下'), '需要指向后端的账本校验');
});

test('场外基金用「份」计量，且行情缺失时不显示 -100% 假亏损', () => {
  const fund = { ...buyAdvice, type: 'fund' as const, holding: { ...holding, price: 0, marketValue: 0, unrealizedPnl: -1480.8, unrealizedPnlPct: -100 } };
  const html = renderCell(fund);
  assert.ok(html.includes('120 份'), '场外基金应以「份」为单位');
  assert.ok(html.includes('浮动盈亏待行情刷新'), '行情缺失时必须说明待刷新');
  assert.ok(!html.includes('-100.00%'), '行情缺失不得当成 -100% 的真实亏损');
  assert.ok(!html.includes('-¥1,480.80'), '行情缺失不得把成本当成全部亏损');
});

test('已确认 / 已驳回：不再按「待执行」重复投影，避免把成交后的持仓再加一遍', () => {
  const confirmed = { ...sellAdvice, status: 'confirmed' as const, executedShares: 50, executedPrice: 13, decidedAt: '2026-11-21T10:00:00+08:00' };
  const confirmedHtml = renderCell(confirmed);
  assert.ok(confirmedHtml.includes('本次已成交 50 股'), '已确认的卖出必须显示实际成交');
  assert.ok(!confirmedHtml.includes('卖出后剩'), '已确认后 holding 已是成交后持仓，不能再算「卖出后剩」');

  const rejected = { ...buyAdvice, status: 'rejected' as const, decidedAt: '2026-11-21T10:00:00+08:00' };
  const rejectedHtml = renderCell(rejected);
  assert.ok(rejectedHtml.includes('建议未执行（已驳回）'), '已驳回必须说明建议没有执行');
  assert.ok(!rejectedHtml.includes('买入后共'), '已驳回不能给出「买入后共多少」的投影');

  // 卖光后的已确认建议：holding 会变成 null，不能说「没有可卖份额，确认时会被拦下」。
  const closed = { ...sellAdvice, status: 'confirmed' as const, executedShares: 120, executedPrice: 13, holding: null };
  const closedHtml = renderCell(closed);
  assert.ok(closedHtml.includes('已清仓'), '全部卖出后应显示已清仓');
  assert.ok(closedHtml.includes('本次已成交 120 股'), '已清仓仍要保留实际成交');
  assert.ok(!closedHtml.includes('账本校验拦下'), '已确认的建议不能再提示「确认时会被拦下」');
});
