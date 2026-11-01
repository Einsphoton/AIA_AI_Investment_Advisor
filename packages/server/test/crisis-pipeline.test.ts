/**
 * 经济危机流水线 + 阶段开关 + 建议联动测试。
 *
 * 覆盖：
 *   · `planPipeline` / `mergeTaskFlags` / `taskStepLabels` 的 crisis 阶段（含老配置兼容：
 *     `runCrisisAnalysis` 缺失 = 不跑）；
 *   · `runCrisisAnalysis`：goal 必须带确定性快照、真实持仓敞口、预算、性格、上次评估，
 *     run 形状（kind / title / target / allowWrites）；
 *   · 快照全挂时的**降级**：不抛、用中性空快照继续跑，并要求模型写「数据缺失」；
 *   · `runAdvice` 的「危机风险」上下文：最近评估的分数/阶段/概率 + priority=1 且 active
 *     的措施，且明确「不得硬编码拦截买入」。
 *
 * 快照通过 `kv[CRISIS_SNAPSHOT_KV_KEY] = { at, snapshot }` 注入（与引擎缓存格式一致），
 * 因此流水线预取命中缓存、**不联网**；降级用例用 502 stub 代替上游。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CRISIS_REGIME_LABELS,
  CRISIS_THRESHOLDS,
  DEFAULT_SCHEDULE_TASK,
  type AgentRun,
  type CrisisSnapshot,
  type ScheduleTask,
} from '@aia/shared';

import { clearHttpCache } from '../src/datasources/http.js';
import { createRepo } from '../src/db/repo.js';
import { runAdvice, planPipeline } from '../src/services/advice.js';
import { compactExposure, runCrisisAnalysis } from '../src/services/crisis-pipeline.js';
import { CRISIS_SNAPSHOT_KV_KEY } from '../src/services/crisis.js';
import { mergeTaskFlags, taskStepLabels } from '../src/services/schedule.js';
import type { AgentRuntime, AgentRunRequest } from '../src/types/agent.js';
import type { Repo } from '../src/types/repo.js';

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

const originalFetch = globalThis.fetch;
test.after(() => {
  globalThis.fetch = originalFetch;
});

function tempRepo(): { repo: Repo; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-crisis-pipeline-'));
  const repo = createRepo(path.join(dir, 'advisor.db'));
  repo.migrate();
  return { repo, dir };
}

function cleanup(repo: Repo, dir: string): void {
  repo.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

function fakeRun(over: Partial<AgentRun> = {}): AgentRun {
  const now = new Date().toISOString();
  return {
    id: 'run-crisis',
    kind: 'crisis-analysis',
    status: 'done',
    target: 'crisis:contraction',
    title: 'AI 经济危机预测',
    summary: '危机评估完成',
    error: null,
    turns: 2,
    promptTokens: 0,
    completionTokens: 0,
    startedAt: now,
    finishedAt: now,
    steps: [],
    ...over,
  };
}

/** 捕获 run 请求的假 runtime（不跑 LLM、不调工具）。 */
function capturingAgent(requests: AgentRunRequest[]): AgentRuntime {
  return {
    isConfigured: () => true,
    tools: () => [],
    run: async (request) => {
      requests.push(request);
      return fakeRun({ kind: request.kind, title: request.title, target: request.target ?? null });
    },
    resume: async () => fakeRun(),
  };
}

function makeSnapshot(over: Partial<CrisisSnapshot> = {}): CrisisSnapshot {
  const base: CrisisSnapshot = {
    asOf: new Date().toISOString(),
    score: 62,
    regime: 'contraction',
    probability: 0.62,
    horizonMonths: 6,
    drivers: ['pmi', 'drawdown_cn'],
    signals: [
      {
        id: 'pmi',
        label: '制造业 PMI',
        category: 'growth',
        value: 48.6,
        prevValue: 49.2,
        unit: '',
        period: '2026-09',
        risk: 0.7,
        contribution: 16.4,
        weight: 0.28,
        direction: 'down',
        note: '连续两个月低于荣枯线',
        source: 'eastmoney-macro',
      },
    ],
    indices: [
      {
        label: '沪深300指数',
        code: '000300',
        market: 'CN',
        proxy: false,
        price: 3800,
        drawdownPct: 18,
        volatilityPct: 22,
        ma200DeviationPct: -6,
        period: '2026-10-30',
        source: 'eastmoney',
      },
    ],
    thresholds: CRISIS_THRESHOLDS,
    warnings: [],
    notes: ['覆盖度：可用信号 1/9'],
  };
  return { ...base, ...over };
}

function seedSnapshot(repo: Repo, snapshot: CrisisSnapshot): void {
  repo.setKv(CRISIS_SNAPSHOT_KV_KEY, JSON.stringify({ at: Date.now(), snapshot }));
}

/** 一件 A 股持仓：100 股 @ 成本 80，现价 100 → 市值 10,000。 */
function seedCnHolding(repo: Repo): void {
  const now = new Date().toISOString();
  repo.createAsset({
    id: 'asset-cn',
    name: '持仓A',
    code: '600519',
    market: 'CN',
    type: 'stock',
    source: 'manual',
    currency: 'CNY',
    note: '长期持有',
    price: 100,
    priceAt: now,
    prevClose: 98,
    dayChangePct: 2,
    spark: [],
    createdAt: now,
  });
  repo.addTransaction({
    id: 'tx-cn',
    assetId: 'asset-cn',
    kind: 'buy',
    shares: 100,
    price: 80,
    fee: 0,
    tradeDate: '2026-01-05',
    note: '',
    source: 'manual',
    createdAt: now,
  });
}

/** 一件美股 ETF：10 股 @ 成本 300，现价 400 → 市值 4,000。 */
function seedUsHolding(repo: Repo): void {
  const now = new Date().toISOString();
  repo.createAsset({
    id: 'asset-us',
    name: 'SPY',
    code: 'SPY',
    market: 'US',
    type: 'etf',
    source: 'manual',
    currency: 'USD',
    note: '',
    price: 400,
    priceAt: now,
    prevClose: 398,
    dayChangePct: 0.5,
    spark: [],
    createdAt: now,
  });
  repo.addTransaction({
    id: 'tx-us',
    assetId: 'asset-us',
    kind: 'buy',
    shares: 10,
    price: 300,
    fee: 0,
    tradeDate: '2026-02-05',
    note: '',
    source: 'manual',
    createdAt: now,
  });
}

function task(over: Partial<ScheduleTask> = {}): ScheduleTask {
  return { ...DEFAULT_SCHEDULE_TASK, id: 'sched_1', ...over };
}

/* ───────────────────── 阶段开关：planPipeline / mergeTaskFlags ───────────────────── */

test('planPipeline：crisis 阶段默认跑，skipCrisis 单独可控（不影响其它阶段）', () => {
  const on = { runWithPipeline: true };
  assert.equal(planPipeline({}, on).crisis, true, '手工流水线默认包含危机预测');
  assert.equal(planPipeline({ skipCrisis: true }, on).crisis, false);
  // 其它阶段的默认值不变。
  const plan = planPipeline({}, on);
  assert.deepEqual(plan, { asset: true, watchlist: true, crisis: true, ipo: true, option: true, advice: true });
  assert.equal(planPipeline({ skipCrisis: true }, on).advice, true, '跳过危机不影响建议阶段');
  assert.equal(planPipeline({ skipAdvice: true }, on).crisis, true);
});

test('mergeTaskFlags：runCrisisAnalysis === true 才跑；缺失/undefined 不跑（老配置行为不变）', () => {
  assert.equal(mergeTaskFlags([task({ runCrisisAnalysis: true })]).skipCrisis, false);
  assert.equal(mergeTaskFlags([task({ runCrisisAnalysis: false })]).skipCrisis, true);
  assert.equal(mergeTaskFlags([task()]).skipCrisis, true, '没有该字段的老任务不得跑危机预测');
  assert.equal(mergeTaskFlags([task({ runCrisisAnalysis: undefined })]).skipCrisis, true);
  // 多个任务到期取并集：任一任务要危机预测就跑一次。
  assert.equal(
    mergeTaskFlags([task({ id: 'a', runCrisisAnalysis: false }), task({ id: 'b', runCrisisAnalysis: true })]).skipCrisis,
    false,
  );
  assert.equal(mergeTaskFlags([]).skipCrisis, false, '空集合保守全跑');
});

test('taskStepLabels：危机预测排在与执行顺序一致的位置（标的之后、打新之前）', () => {
  const labels = taskStepLabels(task({ runCrisisAnalysis: true }));
  assert.ok(labels.includes('危机预测'));
  assert.ok(labels.indexOf('危机预测') > labels.indexOf('标的分析'));
  assert.ok(labels.indexOf('危机预测') < labels.indexOf('打新分析'));
  assert.ok(labels.indexOf('危机预测') < labels.indexOf('投资建议'));
  assert.ok(!taskStepLabels(task()).includes('危机预测'), '老任务（无该字段）日志里不出现危机预测');
  assert.ok(!taskStepLabels(task({ runCrisisAnalysis: false })).includes('危机预测'));
});

/* ───────────────────────────── runCrisisAnalysis ───────────────────────────── */

test('runCrisisAnalysis：goal 带确定性快照 + 真实敞口 + 预算 + 性格，run 形状正确', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedCnHolding(repo);
    seedUsHolding(repo);
    seedSnapshot(repo, makeSnapshot());
    const requests: AgentRunRequest[] = [];
    const run = await runCrisisAnalysis({ agent: capturingAgent(requests), repo, logger: silentLogger });

    assert.equal(requests.length, 1);
    const request = requests[0]!;
    assert.equal(request.kind, 'crisis-analysis');
    assert.equal(request.title, 'AI 经济危机预测');
    assert.equal(request.target, 'crisis:contraction', 'target 用确定性快照的阶段，不用模型判断');
    assert.deepEqual(request.allowWrites, ['crisis']);

    const goal = request.goal;
    // 快照事实。
    assert.match(goal, /"score":62/);
    assert.match(goal, /"regime":"contraction"/);
    assert.match(goal, /衰退期/);
    assert.match(goal, /制造业 PMI/);
    assert.match(goal, /000300/);
    // 真实持仓敞口：A 股 10,000 + 美股 4,000 = 14,000。
    assert.match(goal, /总市值/);
    assert.match(goal, /14000/);
    assert.match(goal, /"持仓数":2/);
    // 预算 / 性格 / 上次评估。
    assert.match(goal, /本月预算/);
    assert.match(goal, /投资性格/);
    assert.match(goal, /尚未进行危机评估/);
    // 能力边界与数据纪律必须在 goal 里再说一遍（系统提示词之外的双保险）。
    assert.match(goal, /不能建议买入 Put/);
    assert.match(goal, /数据缺失/);
    // 快照分数不高时要求解释矛盾（62 → 不触发 <35 的强提示，但普通提示在）。
    assert.match(goal, /当前综合风险分为 62/);

    assert.equal(run.kind, 'crisis-analysis');
  } finally {
    cleanup(repo, dir);
  }
});

test('runCrisisAnalysis：带上次评估摘要（分数变化方向可供模型引用）', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    repo.createCrisisAssessment({
      id: 'previous-assessment',
      createdAt: new Date(Date.now() - 7 * 86_400_000).toISOString(),
      runId: null,
      title: '上周评估：放缓期',
      snapshot: makeSnapshot({ score: 52, regime: 'slowdown', probability: 0.42 }),
      prediction: '## 一、诊断\n上周风险分 52。',
      probability: 0.42,
      scenarios: [],
      measures: [
        {
          id: 'm-prev',
          category: 'cash',
          priority: 1,
          title: '现金提高到 25%',
          action: '分批把现金补到组合的 25%',
          rationale: '放缓期保留流动性',
          trigger: { kind: 'immediate' },
          active: true,
          target: '现金 ≥25%',
          guardrail: '',
        },
      ],
      confidence: 0.6,
      sources: [],
      warnings: [],
      nextReviewAt: null,
    });

    const requests: AgentRunRequest[] = [];
    await runCrisisAnalysis({ agent: capturingAgent(requests), repo, logger: silentLogger });
    const goal = requests[0]!.goal;
    assert.match(goal, /本次较上次风险分变化/);
    assert.match(goal, /上周评估：放缓期/);
    assert.match(goal, /现金提高到 25%/);
    assert.match(goal, /说明本次风险分\/概率相对上次的变化方向/);
  } finally {
    cleanup(repo, dir);
  }
});

test('runCrisisAnalysis：快照上游全挂 → 降级为中性快照继续跑（不抛，并标注数据缺失）', async () => {
  const { repo, dir } = tempRepo();
  globalThis.fetch = (async () =>
    new Response('<html><title>502 Bad Gateway</title></html>', { status: 502 })) as unknown as typeof fetch;
  clearHttpCache();
  try {
    const requests: AgentRunRequest[] = [];
    const run = await runCrisisAnalysis({ agent: capturingAgent(requests), repo, logger: silentLogger });
    assert.equal(requests.length, 1, '降级也必须落一次 run');
    const request = requests[0]!;
    assert.equal(request.target, 'crisis:slowdown', '中性 50 分 → 放缓期');
    assert.match(request.goal, /快照不可用/);
    assert.match(request.goal, /数据缺失：危机快照/);
    assert.match(request.goal, /"score":50/);
    assert.equal(run.status, 'done');
  } finally {
    globalThis.fetch = originalFetch;
    clearHttpCache();
    cleanup(repo, dir);
  }
});

test('compactExposure：按市场/类型聚合市值与占比（模型只能引用这些真实数字）', () => {
  const { repo, dir } = tempRepo();
  try {
    seedCnHolding(repo);
    seedUsHolding(repo);
    const exposure = compactExposure(repo) as Record<string, unknown>;
    assert.equal(exposure['持仓数'], 2);
    assert.equal(exposure['总市值'], 14_000);
    const byMarket = exposure['按市场'] as Array<Record<string, unknown>>;
    assert.equal(byMarket.length, 2);
    assert.equal(byMarket[0]!['market'], 'CN', '按市值降序：A 股 10,000 在前');
    assert.equal(byMarket[0]!['市值'], 10_000);
    assert.ok(Math.abs(Number(byMarket[0]!['占比']) - 71.4) < 0.2);
    const byType = exposure['按类型'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      byType.map((entry) => entry['type']).sort(),
      ['etf', 'stock'],
    );
    // 空库：明确给 0 / 空数组，而不是省略字段（模型不能编造敞口）。
    const empty = compactExposure(createRepo(path.join(os.tmpdir(), `aia-empty-${Date.now()}.db`)));
    assert.equal(empty['持仓数'], 0);
    assert.equal(empty['总市值'], 0);
  } finally {
    cleanup(repo, dir);
  }
});

/* ───────────────────────── 建议联动：runAdvice 的危机上下文 ───────────────────────── */

function seedCrisisAssessment(
  repo: Repo,
  over: { score?: number; regime?: CrisisSnapshot['regime']; probability?: number } = {},
): void {
  const score = over.score ?? 78;
  const regime = over.regime ?? 'crisis';
  const probability = over.probability ?? 0.8;
  const snapshot = makeSnapshot({ score, regime, probability });
  repo.createCrisisAssessment({
    id: 'crisis-advice',
    createdAt: new Date().toISOString(),
    runId: null,
    title: '危机风险评估：危机期',
    snapshot,
    prediction: '## 一、诊断\n风险分 78，进入危机期。',
    probability,
    scenarios: [],
    measures: [
      {
        id: 'm-active-p1',
        category: 'cash',
        priority: 1,
        title: '现金比例提高到 35%',
        action: '把货币基金补到组合的 35%',
        rationale: '危机期保本',
        trigger: { kind: 'immediate' },
        active: true,
        target: '现金 ≥35%',
        guardrail: '',
      },
      {
        id: 'm-inactive-p1',
        category: 'position',
        priority: 1,
        title: '这条未触发不该出现',
        action: '不该出现的动作说明',
        rationale: '未触发',
        trigger: { kind: 'manual' },
        active: false,
        target: '',
        guardrail: '',
      },
      {
        id: 'm-active-p2',
        category: 'watch',
        priority: 2,
        title: '这条优先级 2 不该出现',
        action: '优先级 2 的动作说明',
        rationale: '条件触发',
        trigger: { kind: 'score_at_least', threshold: 60 },
        active: true,
        target: '',
        guardrail: '',
      },
    ],
    confidence: 0.7,
    sources: [],
    warnings: [],
    nextReviewAt: '2026-11-14T08:00:00+08:00',
  });
}

test('runAdvice：goal 带最近一次危机评估（分数/阶段/概率/复审 + priority=1 且 active 的措施）', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedCrisisAssessment(repo);
    const requests: AgentRunRequest[] = [];
    await runAdvice({ agent: capturingAgent(requests), repo, logger: silentLogger });
    assert.equal(requests.length, 1);
    const goal = requests[0]!.goal;
    assert.equal(requests[0]!.kind, 'advice');
    assert.deepEqual(requests[0]!.allowWrites, ['advice']);

    assert.match(goal, /危机风险/);
    assert.match(goal, /风险分 78/);
    assert.match(goal, /危机期/);
    assert.match(goal, /80%/);
    assert.match(goal, /2026-11-14/);
    assert.match(goal, /现金比例提高到 35%/, 'priority=1 且 active 的措施必须进入建议上下文');
    assert.ok(!goal.includes('这条未触发不该出现'), '未触发的措施不得进入上下文');
    assert.ok(!goal.includes('这条优先级 2 不该出现'), '只带 priority=1 的措施');
    // 联动要求存在，且明确「不硬编码拦截」。
    assert.match(goal, /危机风险联动/);
    assert.match(goal, /不会硬编码拦截买入/);
  } finally {
    cleanup(repo, dir);
  }
});

test('runAdvice：没有危机评估时写「尚未进行危机评估」，不阻断建议生成', async () => {
  const { repo, dir } = tempRepo();
  try {
    const requests: AgentRunRequest[] = [];
    const run = await runAdvice({ agent: capturingAgent(requests), repo, logger: silentLogger });
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.goal, /尚未进行危机评估/);
    assert.equal(run.kind, 'advice');
  } finally {
    cleanup(repo, dir);
  }
});

test('阶段标签：CRISIS_REGIME_LABELS 与快照阶段一致（界面/提示词同一口径）', () => {
  for (const regime of ['expansion', 'slowdown', 'contraction', 'crisis'] as const) {
    assert.ok(CRISIS_REGIME_LABELS[regime].length > 0);
  }
});
