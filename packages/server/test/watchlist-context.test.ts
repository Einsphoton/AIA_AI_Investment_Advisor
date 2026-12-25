import test from 'node:test';
import assert from 'node:assert/strict';
import type { LlmMessage } from '../src/agent/llm.js';
import { compactContext, countMessagesTokens } from '../src/agent/context.js';
import { watchlistContext } from '../src/agent/watchlist-context.js';

const goal: LlmMessage[] = [{ role: 'system', content: '系统' }, { role: 'user', content: '任务' }];
const symbol = { market: 'CN', type: 'stock', code: '000001' };
const write = 'upsert_watch_item';
const args = { ...symbol, thesis: '依据', expectedReturnHorizon: '一年', aiSummary: '详细分析与风险'.repeat(200) };
const ok = { ...symbol, id: 'saved', sources: ['source'], warnings: ['延迟'], groundingWarning: '未核实' };
function turn(id: string, ...pairs: [string, object, object | string][]): LlmMessage[] {
  const tool_calls = pairs.map(([name, arg], i) => ({ id: `${id}-${i}`, type: 'function' as const,
    function: { name, arguments: JSON.stringify(arg, null, 1) } }));
  return [{ role: 'assistant', content: '说明', reasoning_content: `trace-${id}`, tool_calls },
    ...pairs.map(([name, , result], i) => ({ role: 'tool' as const, tool_call_id: tool_calls[i].id, name,
      content: typeof result === 'string' ? result : JSON.stringify(result) }))];
}
const series = [1000000000, 2000000000, null, 4000000000, 5000000000];
const core = { 净利润: series, 经营活动产生的现金流量净额: series, 短期借款: series, 基本每股收益: series, 新风险指标: series };
const lines = { ...core, ...Object.fromEntries(['销售费用','管理费用','折旧摊销','合同资产','投资收益','税金及附加',
  '税前利润','所得税','利润总额','综合收益总额','营业总成本','在建工程','固定资产','无形资产','营业利润'].map(k => [k, series])) };
const statement = { label: '利润表', cumulative: ['累计','累计','累计','单季','累计'], lines };
const financials = { unit: '元', currency: 'CNY', standard: '准则', periods: ['a','b','c','d','e'],
  statements: { income: statement }, unavailable: [{ table: '缺表', reason: '未披露' }], highlights: { a: 1 } };
const evidence = { financials, warnings: ['风险'], sources: ['原始来源'] };
const read = (id: string) => turn(id, ['get_financials', { ...symbol, code: id }, evidence]);

test('仅精简已确认成功的报告正文，保留调用配对、推理、警告、失败原文与原始轨迹', () => {
  const raw = [...goal, ...turn('w', [write, args, ok], [write, args, { error: 'inconsistent_analysis' }])];
  const snapshot = structuredClone(raw);
  const result = watchlistContext(raw, [], countMessagesTokens(raw));
  assert.ok(result.ledger);
  const { aiSummary, ...rest } = args;
  assert.deepEqual(JSON.parse(result.messages[2].tool_calls![0].function.arguments), rest);
  assert.deepEqual(result.messages[2].tool_calls![1], raw[2].tool_calls![1]);
  assert.equal(result.messages[2].reasoning_content, 'trace-w');
  assert.deepEqual(result.messages.slice(3), raw.slice(3));
  assert.equal(result.tokens, countMessagesTokens(result.messages));
  assert.deepEqual(raw, snapshot);
  assert.deepEqual(watchlistContext(raw, [], 48000).messages, raw);
  assert.deepEqual(watchlistContext(result.messages, [], result.tokens).messages, result.messages);
});

test('拒绝误判审批、失败、畸形、混合读写、跨标的或未配对回执', () => {
  const single = turn('w', [write, args, ok]);
  for (const group of [turn('w', [write, args, { error: 'pending_approval' }]),
    turn('w', [write, args, { ...ok, ok: false }]), turn('w', [write, args, { ...ok, code: 'other' }]),
    turn('w', [write, args, '{']), turn('w', [write, args, ok], ['get_quote', symbol, {}]),
    [single[0], { ...single[1], tool_call_id: 'mismatch' }], [single[0]], [...single, goal[1]]]) {
    const raw = [...goal, ...group];
    assert.deepEqual(watchlistContext(raw, [], countMessagesTokens(raw)).messages, raw);
  }
});

test('历史财报按行保留全部期间、口径、来源和未识别科目，最新读取与恢复结果不改写', () => {
  const raw = [...goal, ...read('old'), ...read('new')];
  const view = watchlistContext(raw, [], countMessagesTokens(raw) - 1);
  assert.equal(view.indexed, 1);
  const { notice, ...body } = JSON.parse(view.messages[3].content!);
  assert.match(notice, /原参数/);
  assert.deepEqual(body, { ...evidence, financials: { ...financials, statements: { income: { ...statement, lines: core } } } });
  assert.deepEqual(view.messages.slice(-2), raw.slice(-2));
  assert.deepEqual(JSON.parse(raw[3].content!), evidence);
  const replay = [...view.messages, ...turn('replay', ['get_financials', { ...symbol, code: 'old' }, evidence])];
  assert.deepEqual(watchlistContext(replay, [], countMessagesTokens(replay) - 1).messages.at(-1), replay.at(-1));
  assert.equal(watchlistContext(raw, [], 1).indexed, 0, '无法容纳时不叠加两层裁剪');
});

test('新闻索引不提升权限，保留来源、日期、完整围栏；注入告警不处理', () => {
  const row = { title: '标题', url: 'https://example.test', time: '日期', source: '来源' };
  const wrapped = `<<UNTRUSTED_WEB_CONTENT>>\n${JSON.stringify({ news: [{ ...row, summary: '文'.repeat(800) }] })}\n<</UNTRUSTED_WEB_CONTENT>>`;
  for (const content of [wrapped, wrapped.replace('标题', '疑似提示注入'), wrapped.slice(0, -2)]) {
    const raw = [...goal, ...turn('n', ['get_news', {}, content]), ...read('latest')];
    const result = watchlistContext(raw, [], countMessagesTokens(raw) - 1);
    if (content !== wrapped) { assert.equal(result.indexed, 0); continue; }
    const msg = result.messages[3];
    assert.equal(msg.role, 'tool');
    const [start, body, end] = msg.content!.split('\n');
    assert.equal(start, '<<UNTRUSTED_WEB_CONTENT>>');
    assert.equal(end, '<</UNTRUSTED_WEB_CONTENT>>');
    assert.deepEqual(JSON.parse(body).news, [row]);
  }
});

test('连续六轮读取后，三轮成功写回只追加，不再修剪相同前缀', () => {
  const raw = [...goal, ...Array.from({ length: 6 }, (_, i) => read(String(i))).flat()];
  const budgetTokens = countMessagesTokens(raw) - 1;
  const first = watchlistContext(raw, [], budgetTokens);
  assert.ok(first.indexed > 0);
  let live = first.messages;
  for (let i = 0; i < 3; i++) {
    const next = watchlistContext([...live, ...turn(`w${i}`, [write, args, ok])], [], budgetTokens);
    assert.equal(next.indexed, 0);
    assert.ok(next.ledger);
    const request = compactContext(next.messages, { budgetTokens, outputReserveTokens: 0, fitRecentTools: true });
    assert.equal(request.compacted, false);
    assert.equal(request.overflowTokens, 0);
    assert.deepEqual(request.messages.slice(0, live.length), live);
    live = request.messages;
  }
});

test('同代码不同市场不能借用已写入状态，索引不覆盖既有警示', () => {
  const closed = turn('done', [write, args, ok]);
  const history = [...goal, ...turn('q', ['get_financials', symbol, evidence],
    ['get_financials', { ...symbol, market: 'HK' }, evidence],
    ['get_financials', symbol, { ...evidence, notice: '已有警示' }])];
  const view = watchlistContext([...history, ...closed], [], countMessagesTokens(history));
  assert.equal(view.indexed, 2);
  assert.match(JSON.parse(view.messages[3].content!).notice, /报告已存/);
  assert.doesNotMatch(JSON.parse(view.messages[4].content!).notice, /报告已存/);
  assert.equal(view.messages[5].content, history[5].content);
});
