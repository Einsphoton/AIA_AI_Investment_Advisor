import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepo } from '../src/db/repo.js';
import { dispatch, drive } from '../src/agent/turn-engine.js';
import { discovery } from '../src/agent/discovery.js';
import { firstView, modelContext } from '../src/agent/model-context.js';
import { researchPlan } from '../src/agent/research-plan.js';
import type { ChatResult, LlmMessage, LlmToolCall } from '../src/agent/llm.js';
import { estimateTokens } from '../src/agent/context.js';

const call = (id: string, name = 'read'): LlmToolCall => ({ id, type: 'function', function: { name, arguments: '{}' } });

test('滚动读取不受慢请求拖累；写入屏障与原始回执顺序不变', async () => {
  const log: string[] = [], saved: string[] = [];
  let release!: () => void; const slow = new Promise<void>(resolve => { release = resolve; });
  const calls = [call('1'), call('2'), call('3'), call('4', 'write'), call('5')];
  const flight = dispatch(calls, { concurrency: 2, limit: 5, remainingSteps: () => 9, cancelled: () => false,
    barrier: c => c.function.name === 'write',
    async invoke(c) {
      log.push(c.id);
      if (c.id === '1') await slow;
      return c.id;
    },
    record: (_, value) => saved.push(value),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log, ['1','2','3']);
  assert.deepEqual(saved, []);
  release();
  await flight;
  assert.deepEqual(log, ['1','2','3','4','5']);
  assert.deepEqual(saved, log);
});

test('跨屏障取消：已开始的读完成，后续写和读只配对不执行', async () => {
  const trace: string[] = [];
  let abort = false;
  await dispatch([call('1'), call('2','write'), call('3')], { concurrency: 3, limit: 3,
    cancelled: () => abort, remainingSteps: () => 4, barrier: c => c.function.name === 'write',
    async invoke(c) { assert.equal(c.id, '1'); abort = true; return 'ok'; },
    record: (c, _, skipped) => trace.push(`${c.id}:${skipped}`),
  });
  assert.deepEqual(trace, ['1:false', '2:true', '3:true']);
});

test('重复调用 ID 在任何工具执行前被拒绝', async () => {
  await assert.rejects(drive({ maxTurns: 2, remainingSteps: () => 5, completed: () => undefined,
    infer: async () => ({ toolCalls: [call('bad'),call('bad')] } as ChatResult), followUp: () => undefined,
    execute: async () => assert.fail(), append: () => assert.fail(),
  }), /ID 缺失或重复/);
});

test('工作集只追加：首看 K 线缩短，展开保留同一前缀和原始轨迹', () => {
  const raw = JSON.stringify({ latest: { date: '2026-12-23', close: 60 }, stats: { highest: 60 }, warnings: ['延迟'],
    recent: Array.from({length:60}, (_, i) => ({date: `day-${i}`, close: i+1})) });
  const saved: LlmMessage[] = [];
  const memory = modelContext('watchlist-analysis', [], 32000, 4096, m => saved.push(m));
  const plan = researchPlan({ kind: 'watchlist-analysis', goal: '筛选', title: '筛选' }, new Set(), []);
  memory.append({ role: 'system', content: '研究' });
  memory.append({ role: 'user', content: '筛选' });
  let prev: LlmMessage[] = [];
  for (const id of ['first','second']) {
    memory.append({ role: 'assistant', content: null, reasoning_content: '思考', tool_calls: [call(id, 'get_series')] });
    memory.append({ role: 'tool', tool_call_id: id, name: 'get_series', content: raw }, id === 'second');
    const frame = memory.prepare(plan, '', false);
    assert.deepEqual(frame.messages.slice(0, prev.length), prev);
    const view = JSON.parse(frame.messages.at(-1)!.content!);
    assert.equal(view.recent.明细.length, id === 'first' ? 12 : 60);
    assert.deepEqual(view.warnings, ['延迟']);
    assert.equal(saved.at(-1)!.content, raw);
    prev = structuredClone(frame.messages);
  }
  assert.ok(estimateTokens(firstView('get_series', raw)) < estimateTokens(raw) / 2);
});

test('资讯保持围栏、来源和前三条摘要；注入告警及畸形数据永不提炼', () => {
  const news = Array.from({ length: 6 }, (_, i) => ({ title: `n${i}`, url: `source${i}`, summary: '消息'.repeat(180) }));
  const raw = `<<UNTRUSTED_WEB_CONTENT>> 来源\n${JSON.stringify({ news })}\n<</UNTRUSTED_WEB_CONTENT>>`;
  const result = firstView('get_news', raw);
  const data = JSON.parse(result.split('\n')[1]);
  assert.equal(data.news.length, 6);
  assert.deepEqual(data.news.slice(0,3), news.slice(0,3));
  assert.equal(data.news[5].url, 'source5');
  assert.equal(data.news[5].summary, undefined);
  assert.ok(result.endsWith('<</UNTRUSTED_WEB_CONTENT>>'));
  for (const unsafe of [raw.replace('来源', '疑似提示注入'), raw.slice(0,-8)]) assert.equal(firstView('get_news', unsafe), unsafe);
});

test('主动发现：必须实际检索；新标的按品种检查前轮证据、质量分和跨续跑限额', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    repo.saveSettings({ watchlistCandidateLimit: 1 });
    const d = discovery(repo, []);
    const item = { code: '700', market: 'HK', type: 'stock', thesis: '依据', aiSummary: '风险', qualityScore: 91 };
    const name = 'upsert_watch_item';
    assert.ok(d.needsSearch());
    d.observe('market_search', {}, '{}', true, false);
    assert.ok(!d.needsSearch());
    assert.match(d.before(name, { ...item, qualityScore: 1 })!, /质量分/);
    d.observe('get_quote', item, JSON.stringify({ quote: { market: 'HK', code: '00700', updatedAt: new Date().toISOString(), price: 10 } }), true, false);
    d.observe('get_series', item, '{"pointCount":5,"latest":{}}', true, false);
    d.observe('get_financials', item, '{"financials":{"periods":["Q1"],"statements":{"income":{}}}}', true, false);
    assert.match(d.before(name, item)!, /get_financials/);
    d.advance();
    assert.equal(d.before(name, { ...item, code: '00700' }), undefined);
    assert.match(d.before(name, { ...item, type: 'etf' })!, /get_quote/);
    const receipt = '{"created":true,"id":"saved"}';
    d.observe(name, item, receipt, true, false);
    const tool = call('one', name); tool.function.arguments = JSON.stringify(item);
    const resumed = discovery(repo, [{role:'assistant', content:null, tool_calls:[tool]},
      {role:'tool', name, tool_call_id:tool.id, content:receipt}]);
    for (const run of [resumed,d]) assert.match(run.before(name, { ...item, code: '800' })!, /上限/);
  } finally { repo.close(); }
});

test('已提交终态回执在续跑时直接收敛，单独的文字和失败不能代替写入', () => {
  const name = 'save_crisis_assessment';
  const plan = (content: string) => researchPlan({ kind: 'crisis-analysis', title: '危机', goal: '' }, new Set(['crisis']), [
    { role: 'assistant', content: null, tool_calls: [call('c', name)] }, { role: 'tool', name, tool_call_id: 'c', content },
  ]);
  assert.equal(plan('{"id":"done","score":18}').completed(), '危机评估已写入');
  assert.equal(plan('{"error":"pending_approval"}').incomplete(), null);
  for (const raw of ['已提交', '{"error":"invalid","id":"failed","score":1}']) {
    assert.equal(plan(raw).completed(), undefined);
    assert.match(plan(raw).incomplete()!, /未提交评估/);
  }
});

test('发现回执按规范化业务键去重，只有纯写入整批成功才收尾；续跑不重写', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    const screen = discovery(repo, []);
    const name = 'upsert_watch_item';
    const item = { code: '700', market: 'HK', type: 'stock', aiSummary: '正文' };
    const receipt = JSON.stringify({ id: 'a', created: true, code: '00700', market: 'HK', qualityScore: 85 });
    screen.observe('market_search', {}, '{}', true, false);
    screen.observe(name, item, receipt, true, false);
    assert.match(screen.before(name, { ...item, code: '00700', aiSummary: '改写正文' })!, /已提交/);
    assert.match(screen.before('retire_watch_item', item)!, /已提交/);
    const write = call('saved', name); write.function.arguments = JSON.stringify(item);
    const seed: LlmMessage[] = [{ role: 'assistant', content: null, tool_calls: [write] },
      { role: 'tool', name, tool_call_id: write.id, content: receipt }];
    const resumed = discovery(repo, seed);
    assert.match(resumed.before(name, item)!, /已提交/);
    assert.match(resumed.completed()!, /新增.*00700/);
    for (const content of ['{}', '{"error":"bad_request"}', '[未执行]']) {
      const retry = discovery(repo, [seed[0], { ...seed[1], content }]);
      assert.equal(retry.completed(), undefined);
      assert.doesNotMatch(retry.before(name, item)!, /已提交/);
    }
    assert.equal(discovery(repo, [{ ...seed[0], tool_calls: [write, call('missing', name)] }, seed[1]]).completed(), undefined);
    assert.equal(discovery(repo, [{ ...seed[0], tool_calls: [{ ...write, function: { name, arguments:
      JSON.stringify({ ...item, continueReview: true }) } }] }, seed[1]]).completed(), undefined);
  } finally { repo.close(); }
});

test('输入实测按同一流水线、阶段和模型定价，不重复放大，校准后提前压缩', async () => {
  const { withPipelineUsage, promptPricing } = await import('../src/services/pipeline-usage.js');
  const price = () => promptPricing('asset-analysis', 'modelA');
  await withPipelineUsage('manual:test', async () => {
    price().observe(10000, 15000);
    price().observe(10000, 15000);
    price().observe(10000, 0);
    assert.ok(Math.abs(price().scale() - 1.545) < 0.001);
    assert.equal(promptPricing('asset-analysis', 'modelB').scale(), 1);
    assert.equal(promptPricing('ipo-analysis', 'modelA').scale(), 1);
    const memory = modelContext('asset-analysis', [], 16000, 4000, () => {}, 'modelA');
    const plan = researchPlan({ kind: 'asset-analysis', title: '研究', goal: '复核' }, new Set(), []);
    memory.append({ role: 'user', content: '复核' });
    memory.append({ role: 'assistant', content: null, tool_calls: [call('abc', 'get_asset')] });
    memory.append({ role: 'tool', tool_call_id: 'abc', name: 'get_asset', content: '测'.repeat(10000) });
    const frame = memory.prepare(plan, '', false);
    assert.ok(frame.compacted);
    assert.ok(frame.estimated + frame.output <= 16000);
    assert.equal(frame.messages[0].content, '复核');
    assert.equal(frame.overflowTokens, 0);
  });
  await withPipelineUsage('manual:test', async () => assert.equal(price().scale(), 1));
});

test('标的检索限制按规范化代码计数，取证四轮后只收变更，不再扫池', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    const screen = discovery(repo, []);
    const quote = (code:string) => screen.before('get_quote', { market:'HK', code });
    for (let i=1;i<=12;i++) assert.equal(quote(String(i)), undefined);
    assert.equal(quote('00001'), undefined);
    assert.match(quote('13')!, /12 个/);
    assert.equal(screen.deniedReads(),1);
    assert.match(screen.before('list_watchlist', {})!, /定向/);
    for (let i=1;i<=4;i++) {
      const note = screen.steer([call(String(i),'get_news')]);
      if (i === 4) assert.match(note!, /取证已结束/);
    }
    assert.match(quote('00001')!, /取证已结束/);
    assert.equal(screen.before('retire_watch_item',{code:'00001', market:'HK'}), undefined);
  } finally { repo.close(); }
});

test('追加式上下文：实报前缀不被历史最高比例重复放大，恢复请求不得复用锚点', () => {
  const memory = modelContext('advice', [], 16000, 4000, () => {});
  const plan = researchPlan({kind:'advice',title:'决策',goal:'测试'}, new Set(), []);
  memory.append({role:'user',content:'测'.repeat(2000)});
  const first = memory.prepare(plan,'',false);
  memory.observe(first.afterTokens,3900);
  memory.append({role:'assistant',content:null,tool_calls:[call('a')]});
  memory.append({role:'tool',tool_call_id:'a',name:'read',content:'价'.repeat(3200)});
  const second = memory.prepare(plan,'',false);
  memory.observe(second.afterTokens,5800);
  memory.append({role:'assistant',content:null,tool_calls:[call('b')]});
  memory.append({role:'tool',tool_call_id:'b',name:'read',content:'证'.repeat(1800)});
  const third = memory.prepare(plan,'',false);
  assert.deepEqual(third.messages.slice(0,second.messages.length), second.messages);
  assert.match(third.notice,/前缀实报 5800/);
  assert.ok(!third.compacted && third.estimated + third.output <= 16000);
  assert.doesNotMatch(memory.prepare(plan,'重新聚焦',true).notice,/前缀实报/);
});
