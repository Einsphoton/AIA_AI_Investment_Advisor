import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRun } from '@aia/shared';
import { createRepo } from '../src/db/repo.js';
import { runAssetAnalysis, type PipelineContext } from '../src/services/analytics.js';
import { runAdvice, runFullPipeline, PipelineFailureError } from '../src/services/advice.js';
import type { AgentRunRequest } from '../src/types/agent.js';
import { countMessagesTokens, estimateTokens } from '../src/agent/context.js';
import { goalBudget, outputBudget, requestFrame } from '../src/agent/request-budget.js';
import { executeTool } from '../src/agent/tools.js';

function fixture(count: number, window: number, failBatch = 0) {
  const repo = createRepo(':memory:'); repo.migrate();
  const now = new Date().toISOString();
  repo.saveSettings({ llm: { contextTokens: window, maxTokens: 8192 } });
  for (let i = 0; i < count; i++) {
    const id = `asset${i}`;
    repo.createAsset({ id, name: `持仓${i}`, code: String(600000 + i), market: 'CN', type: 'stock', source: 'manual',
      currency: 'CNY', note: '备注'.repeat(1200), price: 100, priceAt: now, prevClose: 98, dayChangePct: 2, spark: [], createdAt: now });
    repo.updateAsset(id, { aiSummary: '历史分析'.repeat(1500) });
    repo.addTransaction({ id: `tx${i}`, assetId: id, kind: 'buy', shares: 100, price: 80, fee: 0,
      tradeDate: '2026-01-05', note: '', source: 'manual', createdAt: now });
  }
  const requests: AgentRunRequest[] = [];
  const ctx: PipelineContext = { repo, logger: { info() {}, warn() {}, error() {}, debug() {} }, agent: {
    tools: () => [], isConfigured: () => true, resume: async () => { throw Error('unexpected resume'); },
    async run(request) {
      requests.push(request);
      const { systemPrompt, tools } = requestFrame(request.kind, repo.getSettings(), request.allowWrites!);
      const tokens = countMessagesTokens([{ role: 'system', content: systemPrompt }, { role: 'user', content: request.goal }], tools);
      assert.ok(tokens + outputBudget(window, 8192) <= window, `${tokens} input exceeds ${window}`);
      assert.ok(estimateTokens(request.goal) <= goalBudget(repo, request.kind, request.allowWrites!));
      const failed = requests.length === failBatch;
      return { id: `r${requests.length}`, kind: request.kind, title: request.title, target: request.target ?? null,
        status: failed ? 'error' : 'done', error: failed ? '数据源超时' : null, summary: '分析'.repeat(1000),
        turns: 1, promptTokens: tokens, completionTokens: 0, startedAt: now, finishedAt: now, steps: [] };
    },
  } };
  return { ctx, repo, requests };
}

for (const window of [16_384, 48_000]) test(`资产分批：${window} 窗口，37 个长历史持仓和超长单份财报均只处理一次`, async () => {
  const { ctx, repo, requests } = fixture(37, window);
  let macro = 0, reads = 0;
  try {
    const run = await runAssetAnalysis(ctx, undefined, {
      async collectMacro() { macro++; return { items: ['数据'] }; },
      async collectInstrumentData(asset) {
        reads++;
        return { data: { quote: { code: asset.code, market: asset.market, price: 100, updatedAt: new Date().toISOString() }, financials: '报'.repeat(asset.code === '600000' ? 90000 : 1600) }, warnings: [] };
      },
    });
    assert.equal(run.status, 'done');
    assert.equal(macro, 1); assert.equal(reads, 37);
    assert.ok(requests.length >= Math.ceil(37 / 3));
    assert.match(requests[0].goal, window === 16_384 ? /每轮仅写回一份/ : /每轮最多 2 份/);
    const batches = requests.map(r => JSON.parse(r.goal.split('\n').at(-1)!));
    assert.ok(batches.every(b => b.持仓明细.length <= 3));
    const rows = batches.flatMap(b => b.持仓明细);
    assert.deepEqual(rows.map(row => row.标的信息.id), repo.listAssets().map(a => a.id));
    assert.ok(rows.every(r => r.市场数据.quote.price === 100));
    assert.ok(rows.find(r => r.标的信息.code === '600000').数据缺失.length);
    assert.ok(requests.slice(0, -1).every(r => !r.allowWrites?.includes('briefing')));
    assert.ok(requests.at(-1)!.allowWrites?.includes('briefing'));
    assert.equal(batches.at(-1).全组合概览.find((r: {market:string}) => r.market === 'CN').数量, 37);
    assert.ok(batches.at(-1).前批摘要.length);
  } finally { repo.close(); }
});

test('中间批失败保留失败状态，后批不覆盖组合简报，不漏报失败批次', async () => {
  const { ctx, repo, requests } = fixture(26, 48000, 2);
  const runs: AgentRun[] = [];
  try {
    const result = await runAssetAnalysis(ctx, r => runs.push(r), {
      async collectMacro() { return {}; }, async collectInstrumentData() { return { data: {}, warnings: [] }; },
    });
    assert.equal(requests.length, 9);
    assert.deepEqual(runs.filter(r => r.status === 'error').map(r => r.id), ['r2']);
    assert.equal(runs.at(-1)!.status, 'done');
    assert.equal(result.status, 'error');
    assert.ok(requests.every(r => !r.allowWrites?.includes('briefing')));
    assert.equal(repo.getKv('dashboard.briefing'), undefined);
  } finally { repo.close(); }
});

test('大组合决策保持单个模拟账本，180 项用完整紧凑索引，持仓分页返回合法 JSON', async () => {
  const { ctx, repo, requests } = fixture(180, 48000);
  try {
    await runAdvice(ctx);
    assert.equal(requests.length, 1);
    const index = JSON.parse(requests[0].goal.split('持仓（含成本与盈亏）：')[1].split('\n')[0]);
    assert.equal(index.省略数, 0);
    assert.equal(index.明细.length, 180);
    let offset: number | null = 0;
    const ids: string[] = [];
    do {
      const response = await executeTool('list_assets', JSON.stringify({ offset }), { repo, logger: ctx.logger, kind: 'advice',
        runId: 'page', batchId: 'page', sink() {}, allowWrites: new Set(), target: null });
      const page = JSON.parse(response.content);
      ids.push(...page.holdings.map((r: {id:string}) => r.id));
      assert.ok(page.nextOffset === null || page.nextOffset > offset);
      offset = page.nextOffset;
    } while (offset !== null);
    assert.deepEqual(ids, repo.listAssets().map(r => r.id));
  } finally { repo.close(); }
});

test('中等候选池超过完整明细上限后，仍能逐项核对逻辑、价格、收益和期限', async () => {
  const { ctx, repo, requests } = fixture(0, 48000);
  const now = new Date().toISOString();
  try {
    for (let i = 0; i < 8; i++) {
      const id = `watch-${i}`;
      repo.createWatchItem({ id, name: `测试${i}`, code: String(600000 + i), market: 'CN', type: 'stock', source: 'ai',
        initialPrice: 10, initialPriceAt: now, price: 10, priceAt: now, prevClose: 10, dayChangePct: 0,
        spark: [], note: '', createdAt: now });
      repo.updateWatchItem(id, { targetPrice: 11 + i, expectedReturn: 10 + 10 * i, expectedReturnHorizon: '一年',
        thesis: `逻辑${i}，` + '待核实'.repeat(60), aiSummaryAt: now });
    }
    await runAdvice(ctx);
    const raw = requests[0].goal.split('自选标的：')[1];
    const table = JSON.parse(raw);
    assert.ok(estimateTokens(raw) <= 1200);
    assert.equal(table.省略数, 0);
    assert.equal(table.明细.length, 8);
    for (const row of table.明细) {
      const field = (key: string) => row[table.字段.indexOf(key)];
      const i = Number(field('code')) - 600000;
      assert.equal(field('targetPrice'), 11 + i);
      assert.equal(field('expectedReturn'), 10 + 10 * i);
      assert.equal(field('expectedReturnHorizon'), '一年');
      assert.equal(field('priceAt'), now);
      assert.equal(field('aiSummaryAt'), now);
      assert.ok(field('thesis').startsWith(`逻辑${i}，`));
    }
  } finally { repo.close(); }
});

test('流水增长不膨胀默认持仓查询；按需分页可核对全量交易和持仓计算', async () => {
  const { ctx, repo } = fixture(1, 48000);
  const read = async (args: object) => {
    const response = await executeTool('get_asset', JSON.stringify({ id: 'asset0', ...args }), {
      repo, logger: ctx.logger, kind: 'advice', runId: 'ledger', batchId: 'ledger', sink() {}, allowWrites: new Set(), target: null });
    assert.equal(response.ok, true);
    return JSON.parse(response.content);
  };
  try {
    const before = await read({});
    for (let i = 0; i < 300; i++) repo.addTransaction({ id: `more-${i}`, assetId: 'asset0', kind: 'buy',
      shares: 1, price: 80, fee: 0, tradeDate: '2026-01-06', note: i === 30 ? '长'.repeat(8000) : '',
      source: 'manual', createdAt: new Date(1000 * i).toISOString() });
    const after = await read({});
    assert.equal(after.transactions, undefined);
    assert.equal(after.asset.transactionCount, 301);
    assert.equal(after.asset.shares, 400);
    assert.equal(after.asset.avgCost, 80);
    assert.ok(JSON.stringify(after).length < JSON.stringify(before).length + 100);
    const ids = [];
    let offset = 0;
    do {
      const page = await read({ offset });
      assert.deepEqual(page.asset, after.asset);
      ids.push(...page.transactions.map((t: {id: string}) => t.id));
      assert.ok(page.nextOffset === null || page.nextOffset > offset);
      offset = page.nextOffset;
    } while (offset !== null);
    assert.deepEqual(ids, repo.listTransactions('asset0').map(t => t.id));
  } finally { repo.close(); }
});


test('预算保护是整次任务的停止条件，不会继续刷新标的或启动模拟决策', async () => {
  const { ctx, repo, requests } = fixture(0, 48000);
  try {
    const run = ctx.agent.run;
    ctx.agent.run = async request => ({ ...await run(request), status: 'error', error: '流水线 Token 预算不足' });
    await assert.rejects(runFullPipeline(ctx), PipelineFailureError);
    assert.deepEqual(requests.map(r => r.kind), ['asset-analysis']);
  } finally { repo.close(); }
});

test('跨阶段共用只读工具前缀，末批简报权限只追加，普通批不获得写权限', () => {
  const { repo } = fixture(0, 48000);
  try {
    const settings = repo.getSettings();
    const first = requestFrame('asset-analysis',settings,['asset']).tools;
    const last = requestFrame('asset-analysis',settings,['asset','briefing']).tools;
    assert.deepEqual(last.slice(0,-1),first);
    assert.equal(last.at(-1)?.function.name,'save_dashboard_briefing');
    for (const tools of [requestFrame('watchlist-analysis',settings,['watchlist']).tools,
      requestFrame('advice',settings,['advice']).tools]) {
      assert.deepEqual(tools.slice(0,11),first.slice(0,11));
      assert.ok(!tools.some(t=>t.function.name==='save_asset_analysis'));
    }
  } finally { repo.close(); }
});

test('跨阶段只读估值：18.64 重算盈亏与目标空间，旧自选不覆盖最新持仓结论，账本不变', async () => {
  const { seedResearch } = await import('./research-fixture.js');
  const { researchSnapshot } = await import('../src/services/research-evidence.js');
  const { ctx, repo, requests } = fixture(1, 48000);
  try {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 48 * 86400000).toISOString();
    const watch = seedResearch(repo, '600000', old);
    repo.updateWatchItem(watch.id, { targetPrice: 23.5, expectedReturn: 26.28 });
    repo.updateAsset('asset0', { price: 18.93, priceAt: old, aiSummaryAt: now, aiSummary: '## 结论：持有，不加仓',
      targetPrice: 21.5, qualityScore: 72, expectedReturn: 15.1 });
    ctx.snapshot = researchSnapshot();
    await runAssetAnalysis(ctx, undefined, { async collectMacro() { return {}; }, async collectInstrumentData() {
      return { data: { quote: { code: '600000', market:'CN', price:18.64, updatedAt:now, source:'tencent' } }, warnings:[] };
    } });
    const batch = JSON.parse(requests[0].goal.split('\n').at(-1)!);
    const h = batch.持仓明细[0].标的信息;
    assert.equal(h.price, 18.64);
    assert.equal(h.marketValue, 1864);
    assert.equal(h.unrealizedPnlPct, -76.7); // fixture cost 80
    assert.equal(h.targetPrice, undefined, '先独立估值，未提供上轮目标价');
    assert.equal(batch.全组合概览.find((a: { market: string }) => a.market === 'CN').市值, 1864);
    await runAdvice(ctx);
    const goal = requests.at(-1)!.goal;
    const [row] = JSON.parse(goal.split('持仓（含成本与盈亏）：')[1].split('\n')[0]);
    assert.equal(row.price, 18.64);
    assert.equal(row.目标空间, 15.34);
    assert.match(row.aiSummary, /不加仓/);
    assert.match(row.禁买, /目标价冲突.*持仓结论限制买入/);
    const [candidate] = JSON.parse(goal.split('自选标的：')[1]);
    assert.equal(candidate.targetPrice, 21.5);
    assert.equal(candidate.buyMax, 0);
    assert.equal(repo.getAsset('asset0')!.price, 18.93);
    assert.equal(repo.getWatchItem(watch.id)!.priceAt, old);
    assert.ok(requests.at(-1)!.complexDecision);
  } finally { repo.close(); }
});
