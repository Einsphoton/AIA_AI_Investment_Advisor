/**
 * 经济危机「Agent 侧」工具契约测试：get_crisis_indicators / save_crisis_assessment。
 *
 * 全部离线：快照通过 `kv[CRISIS_SNAPSHOT_KV_KEY] = { at, snapshot }` 注入（与
 * services/crisis.ts 的缓存格式一致），因此工具命中缓存后**不会**重算上游、不会打网络。
 * 这里重点守住「机械可判定」的校验与**服务端覆盖**（score/regime/active/runId 由服务端
 * 决定，模型传什么都不算），以及写库后的行结构。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CRISIS_THRESHOLDS, type CrisisSnapshot } from '@aia/shared';

import {
  executeTool,
  riskOfTool,
  toolDescriptors,
  type AllowWrite,
  type ToolContext,
  type ToolExecution,
} from '../src/agent/tools.js';
import { createRepo } from '../src/db/repo.js';
import { clearHttpCache } from '../src/datasources/http.js';
import { CRISIS_SNAPSHOT_KV_KEY } from '../src/services/crisis.js';
import type { Repo } from '../src/types/repo.js';

const originalFetch = globalThis.fetch;
test.after(() => {
  globalThis.fetch = originalFetch;
});

/**
 * 把所有上游打成 502：用于验证「坏缓存 → 重算 → 上游全挂」时工具仍然**不抛**。
 * 每个用例必须 `restore()`，否则会污染同进程后续测试（ipo.test.ts 同款）。
 */
function stubFetchFailure(): () => void {
  globalThis.fetch = (async () =>
    new Response('<html><title>502 Bad Gateway</title></html>', { status: 502 })) as unknown as typeof fetch;
  clearHttpCache();
  return () => {
    globalThis.fetch = originalFetch;
    clearHttpCache();
  };
}

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

function tempRepo(): { repo: Repo; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-crisis-tools-'));
  const repo = createRepo(path.join(dir, 'advisor.db'));
  repo.migrate();
  return { repo, dir };
}

function cleanup(repo: Repo, dir: string): void {
  repo.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

function toolCtx(repo: Repo, allow: AllowWrite[] = ['crisis']): ToolContext {
  return {
    runId: 'run-crisis-1',
    kind: 'crisis-analysis',
    repo,
    logger: silentLogger as unknown as ToolContext['logger'],
    sink: () => undefined,
    allowWrites: new Set<AllowWrite>(allow),
    target: 'crisis:contraction',
    batchId: 'batch-crisis-1',
  };
}

/** 一份典型的确定性快照（score 62 → 衰退期；CN 代理回撤 18%）。 */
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
      {
        id: 'drawdown_cn',
        label: '沪深300·回撤',
        category: 'market',
        value: 18,
        prevValue: null,
        unit: '%',
        period: '2026-10-30',
        risk: 0.6,
        contribution: 12.8,
        weight: 0.1,
        direction: 'down',
        note: '距 52 周高点',
        source: 'eastmoney',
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
    warnings: ['CPI 数据缺失：上游未返回'],
    notes: ['覆盖度：可用信号 2/9'],
  };
  return { ...base, ...over };
}

/** 写入与 services/crisis.ts 相同格式的缓存（at + snapshot），让工具走「命中缓存」路径。 */
function seedSnapshot(repo: Repo, snapshot: CrisisSnapshot, at = Date.now()): void {
  repo.setKv(CRISIS_SNAPSHOT_KV_KEY, JSON.stringify({ at, snapshot }));
}

const PREDICTION = [
  '## 一、当前阶段诊断',
  '综合风险分 **62**，处于**衰退期**。制造业 PMI **48.6**（前值 49.2）连续两个月低于荣枯线，沪深300 距 52 周高点回撤 **18%**、20 日年化波动 **22%**、相对 200 日均线偏离 **-6%**。',
  '## 二、预测情景',
  '软着陆（**55%**）：政策托底下 PMI 回到 49 以上、指数回撤收窄；温和衰退（**45%**）：PMI 跌破 47 且指数回撤超过 25%，盈利下修。',
  '## 三、传导路径',
  '- 外需走弱 → 出口链盈利下修 → A 股制造业持仓承压；美元流动性收紧 → 港股估值承压。',
  '## 四、组合冲击',
  '持仓按市场/类型聚合后，A 股占比最高；盈利下修 10% 对应组合高个位数回撤。',
  '## 五、应对措施',
  '现金比例提高到 **30%**、单市场仓位上限 **20%**、分批减仓（每月不超过 10%）、暂停定投、用已持有股票做覆盖式卖 Call 降敞口。',
  '## 六、复审与失效条件',
  '下次复审 2026-11-14；若 PMI 回到 50 以上且信用利差收窄，本评估失效。',
].join('\n');

function validMeasures(): Array<Record<string, unknown>> {
  return [
    {
      category: 'cash',
      priority: 1,
      title: '现金比例提高到 30%',
      action: '把货币基金与活期现金补到组合市值的 30%，分两次各 15% 完成',
      rationale: '风险分 62 且市场波动率 22%，需要提高流动性缓冲',
      target: '现金占组合 ≥30%',
      guardrail: '保留 6 个月生活费后再动用；卖出不占用当月买入预算',
      trigger: { kind: 'immediate' },
      active: false,
    },
    {
      category: 'position',
      priority: 2,
      title: '单市场仓位上限 20%',
      action: '任一市场持仓市值占比超过 20% 时，分三批减到 20% 以内，每批不超过 7%',
      rationale: '集中度风险：单一市场回撤会直接放大组合波动',
      target: '单市场仓位 ≤20%',
      guardrail: 'A 股卖出按 100 股整数倍挂单，避免零股',
      // 阈值 70 > 当前 62 → 服务端应判 active=false（即使模型传 active=true）。
      trigger: { kind: 'score_at_least', threshold: 70, market: 'CN' },
      active: true,
    },
    {
      category: 'hedge',
      priority: 2,
      title: '分批卖 Call 降敞口',
      action: '对已持有且高波动的持仓卖出轻度虚值 covered call，收取权利金并降低净敞口',
      rationale: '回撤已达 18%，用卖权收权利金替代直接砍仓，保留上涨参与度',
      target: '覆盖 30% 的高波动持仓市值',
      guardrail: '只能卖出已持有标的的 Call（covered），不裸卖、不买 Put、不加杠杆',
      trigger: { kind: 'drawdown_at_least', threshold: 10, market: 'CN' },
      active: false,
    },
  ];
}

function validArgs(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '2026Q4 经济危机风险评估：衰退期',
    prediction: PREDICTION,
    probability: 0.55,
    confidence: 0.7,
    scenarios: [
      { label: '软着陆', probability: 0.55, description: '政策托底，PMI 回到荣枯线附近', portfolioImpact: '组合回撤约 5%' },
      { label: '温和衰退', probability: 0.45, description: 'PMI 跌破 47，盈利下修', portfolioImpact: '组合回撤 10%-15%' },
    ],
    transmission: ['外需走弱 → 出口链盈利下修 → A 股制造业持仓承压', '美元流动性收紧 → 港股估值承压'],
    measures: validMeasures(),
    nextReviewAt: '2026-11-14T08:00:00+08:00',
    ...over,
  };
}

function parse(result: ToolExecution): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

function expectBadRequest(result: ToolExecution, pattern: RegExp): void {
  assert.equal(result.ok, false, `应当被驳回，实际 ${result.content.slice(0, 300)}`);
  const payload = parse(result);
  assert.equal(payload.error, 'bad_request');
  assert.match(String(payload.message), pattern);
}

/* ───────────────────────── 工具表 / 风险等级 ───────────────────────── */

test('工具表：危机分析运行能看到两个危机工具，写入工具按 allowWrites 收敛', () => {
  const withWrite = toolDescriptors('crisis-analysis', ['crisis']);
  const names = withWrite.map((tool) => tool.name);
  assert.ok(names.includes('get_crisis_indicators'), '危机分析必须能看到只读快照工具');
  assert.ok(names.includes('save_crisis_assessment'), '危机分析必须能看到写入工具');
  assert.equal(withWrite.find((tool) => tool.name === 'get_crisis_indicators')?.risk, 'read');
  assert.equal(withWrite.find((tool) => tool.name === 'save_crisis_assessment')?.risk, 'write');
  assert.equal(riskOfTool('save_crisis_assessment'), 'write');

  // 未授予 crisis 写权限（例如 advice 运行）→ 写入工具不出现在工具表里。
  const withoutWrite = toolDescriptors('crisis-analysis', []).map((tool) => tool.name);
  assert.ok(!withoutWrite.includes('save_crisis_assessment'), '没授权时不得把写入工具交给模型');
  assert.ok(withoutWrite.includes('get_crisis_indicators'), '只读工具不受写权限影响');

  // 写入工具的 kinds 是 crisis-analysis / chat / custom：其它流水线不出现。
  for (const kind of ['asset-analysis', 'ipo-analysis', 'advice'] as const) {
    const list = toolDescriptors(kind, ['crisis']).map((tool) => tool.name);
    assert.ok(!list.includes('save_crisis_assessment'), `${kind} 不应看到危机写入工具`);
  }
  const chatNames = toolDescriptors('chat', ['crisis']).map((tool) => tool.name);
  assert.ok(chatNames.includes('save_crisis_assessment'), '用户明确要求时，Chat 也能写入评估');
});

/* ─────────────────────────── get_crisis_indicators ─────────────────────── */

test('get_crisis_indicators：命中 kv 快照，返回风险分/阶段/概率/精简信号（不联网）', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    const result = await executeTool('get_crisis_indicators', '{}', toolCtx(repo));
    assert.equal(result.ok, true, result.content.slice(0, 300));
    const payload = parse(result);
    assert.equal(payload.score, 62);
    assert.equal(payload.regime, 'contraction');
    assert.equal(payload.regimeLabel, '衰退期');
    assert.equal(payload.probability, 0.62);
    assert.equal(payload.horizonMonths, 6);
    assert.equal((payload.signals as unknown[]).length, 2);
    const signals = payload.signals as Array<Record<string, unknown>>;
    assert.equal(signals[0]?.id, 'pmi');
    assert.equal(signals[0]?.value, 48.6);
    assert.equal(signals[0]?.direction, 'down');
    assert.equal((payload.indices as Array<Record<string, unknown>>)[0]?.drawdownPct, 18);
    assert.deepEqual(payload.warnings, ['CPI 数据缺失：上游未返回']);
    assert.match(result.summary, /62/);
    assert.match(result.summary, /衰退期/);
    assert.match(result.summary, /62%/);
  } finally {
    cleanup(repo, dir);
  }
});

test('get_crisis_indicators：kv 里是坏 JSON 时不会崩（上游全挂则返回中性快照 + warnings）', async () => {
  const { repo, dir } = tempRepo();
  const restore = stubFetchFailure();
  try {
    repo.setKv(CRISIS_SNAPSHOT_KV_KEY, '{not-json');
    // 坏缓存 → 走 computeCrisisSnapshot；上游全部 502 → 引擎返回 emptyCrisisSnapshot
    // （中性 50 分 + 明确 warnings），绝不伪装成 0 风险，也绝不抛。
    const result = await executeTool('get_crisis_indicators', '{}', toolCtx(repo));
    assert.equal(result.ok, true, result.content.slice(0, 300));
    const payload = parse(result);
    assert.equal(payload.score, 50, '上游全挂时必须用中性 50 分兜底');
    assert.ok(Array.isArray(payload.warnings) && (payload.warnings as string[]).length > 0, '必须如实给出 warnings');
  } finally {
    restore();
    cleanup(repo, dir);
  }
});

/* ───────────────────────── save_crisis_assessment ────────────────────── */

test('save_crisis_assessment：写入一次评估，服务端覆盖 score/regime/active/runId', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    const ctx = toolCtx(repo);
    const args = validArgs({
      // 模型试图自己决定这些字段 —— 必须被服务端覆盖。
      score: 5,
      regime: 'expansion',
      runId: 'model-run',
      snapshot: { score: 5, regime: 'expansion' },
    });
    const result = await executeTool('save_crisis_assessment', JSON.stringify(args), ctx);
    assert.equal(result.ok, true, result.content.slice(0, 500));

    const rows = repo.listCrisisAssessments();
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.score, 62, 'score 必须来自服务端快照，而不是模型输入');
    assert.equal(row.regime, 'contraction');
    assert.equal(row.runId, ctx.runId, 'runId 必须是本次运行 id');
    assert.equal(row.snapshot.score, 62);
    assert.equal(row.title, args.title);
    assert.equal(row.probability, 0.55);
    assert.equal(row.confidence, 0.7);
    assert.equal(row.scenarios.length, 2);
    assert.equal(row.transmission.length, 2);
    assert.equal(row.measures.length, 3);

    // active 由 evaluateMeasureTriggers 按当前快照重算：immediate → true；
    // score_at_least 阈值 70 > 62 → false（模型传的 active:true 无效）；
    // drawdown_at_least 10 ≤ 18 → true。
    assert.deepEqual(
      row.measures.map((measure) => measure.active),
      [true, false, true],
    );
    // 措施 id 由服务端生成（UUID），模型不能指定。
    for (const measure of row.measures) assert.match(measure.id, /^[0-9a-f-]{36}$/);

    // sources 从快照回填（模型没给）；warnings 合并快照告警。
    assert.ok(row.sources.includes('eastmoney-macro'));
    assert.ok(row.sources.includes('eastmoney'));
    assert.ok(row.warnings.some((warning) => warning.includes('CPI 数据缺失')));
    assert.equal(row.nextReviewAt, new Date(Date.parse('2026-11-14T08:00:00+08:00')).toISOString());

    // SSE entity：前端据此刷新危机页。
    assert.deepEqual(result.entity, {
      action: 'created',
      entity: 'crisis',
      id: row.id,
      label: String(args.title),
    });
    assert.match(result.summary, /62/);
    assert.match(result.summary, /措施 3 条/);
    assert.match(result.summary, /已触发 2 条/);

    // 历史只增不改：第二次写入是新行，且能按时间取到最新一条。
    const second = await executeTool(
      'save_crisis_assessment',
      JSON.stringify(validArgs({ title: '2026Q4 经济危机风险评估（复审）' })),
      ctx,
    );
    assert.equal(second.ok, true, second.content.slice(0, 300));
    assert.equal(repo.listCrisisAssessments().length, 2);
    assert.equal(repo.getLatestCrisisAssessment()?.title, '2026Q4 经济危机风险评估（复审）');
  } finally {
    cleanup(repo, dir);
  }
});

test('save_crisis_assessment：未授予 crisis 写权限时拒绝，且不落库', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    const result = await executeTool('save_crisis_assessment', JSON.stringify(validArgs()), toolCtx(repo, ['advice']));
    assert.equal(result.ok, false);
    assert.equal(parse(result).error, 'not_allowed');
    assert.equal(repo.listCrisisAssessments().length, 0);
  } finally {
    cleanup(repo, dir);
  }
});

test('save_crisis_assessment：情景概率合计越界 / 档数不合规 → 驳回并指明字段', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    const ctx = toolCtx(repo);

    const sumArgs = validArgs();
    sumArgs.scenarios = [
      { label: '软着陆', probability: 0.5, description: '乐观', portfolioImpact: '小幅回撤' },
      { label: '温和衰退', probability: 0.3, description: '悲观', portfolioImpact: '明显回撤' },
    ];
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(sumArgs), ctx), /合计/);

    const countArgs = validArgs();
    countArgs.scenarios = [
      { label: '只有一档', probability: 1, description: '不该通过', portfolioImpact: '未知' },
    ];
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(countArgs), ctx), /2-4 档/);

    // 单档概率超出 0-1（写成百分数 55 也不行，要求 0-1）。
    const rangeArgs = validArgs();
    rangeArgs.scenarios = [
      { label: '软着陆', probability: 55, description: '乐观', portfolioImpact: '小幅回撤' },
      { label: '温和衰退', probability: 0.45, description: '悲观', portfolioImpact: '明显回撤' },
    ];
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(rangeArgs), ctx), /0-1/);

    // 情景缺少 portfolioImpact。
    const missingArgs = validArgs();
    missingArgs.scenarios = [
      { label: '软着陆', probability: 0.6, description: '乐观' },
      { label: '温和衰退', probability: 0.4, description: '悲观', portfolioImpact: '明显回撤' },
    ];
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(missingArgs), ctx), /组合的影响/);

    assert.equal(repo.listCrisisAssessments().length, 0, '被驳回的评估不得落库');
  } finally {
    cleanup(repo, dir);
  }
});

test('save_crisis_assessment：措施条数 / 字段 / trigger 阈值机械校验', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    const ctx = toolCtx(repo);

    // 少于 3 条。
    const tooFew = validArgs();
    tooFew.measures = validMeasures().slice(0, 2);
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(tooFew), ctx), /3-12 条/);

    // 超过 12 条。
    const tooMany = validArgs();
    tooMany.measures = Array.from({ length: 13 }, () => validMeasures()[0]!);
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(tooMany), ctx), /3-12 条/);

    // action 太短（<8 字）。
    const shortAction = validArgs();
    const shortMeasures = validMeasures();
    shortMeasures[1]!.action = '减仓';
    shortAction.measures = shortMeasures;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(shortAction), ctx), /action/);

    // 缺少 rationale。
    const noRationale = validArgs();
    const noRationaleMeasures = validMeasures();
    delete noRationaleMeasures[2]!.rationale;
    noRationale.measures = noRationaleMeasures;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(noRationale), ctx), /rationale/);

    // score_at_least 必须给 threshold。
    const noThreshold = validArgs();
    const noThresholdMeasures = validMeasures();
    noThresholdMeasures[1]!.trigger = { kind: 'score_at_least' };
    noThreshold.measures = noThresholdMeasures;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(noThreshold), ctx), /threshold/);

    // threshold 超出 0-100。
    const badThreshold = validArgs();
    const badThresholdMeasures = validMeasures();
    badThresholdMeasures[2]!.trigger = { kind: 'drawdown_at_least', threshold: 150 };
    badThreshold.measures = badThresholdMeasures;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(badThreshold), ctx), /0-100/);

    // illegal category / priority / trigger.kind。
    const badCategory = validArgs();
    const badCategoryMeasures = validMeasures();
    badCategoryMeasures[0]!.category = 'leverage';
    badCategory.measures = badCategoryMeasures;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(badCategory), ctx), /category/);

    const badPriority = validArgs();
    const badPriorityMeasures = validMeasures();
    badPriorityMeasures[0]!.priority = 4;
    badPriority.measures = badPriorityMeasures;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(badPriority), ctx), /priority/);

    const badKind = validArgs();
    const badKindMeasures = validMeasures();
    badKindMeasures[0]!.trigger = { kind: 'buy_put' };
    badKind.measures = badKindMeasures;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(badKind), ctx), /trigger\.kind/);

    assert.equal(repo.listCrisisAssessments().length, 0);
  } finally {
    cleanup(repo, dir);
  }
});

test('save_crisis_assessment：标题 / 正文 / 概率 / 置信度校验', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    const ctx = toolCtx(repo);

    expectBadRequest(
      await executeTool('save_crisis_assessment', JSON.stringify(validArgs({ title: '太短' })), ctx),
      /title/,
    );

    // 正文不足 200 字。
    expectBadRequest(
      await executeTool('save_crisis_assessment', JSON.stringify(validArgs({ prediction: '## 一、过于简略' })), ctx),
      /prediction/,
    );

    // 正文够长但没有 `##` 分段。
    expectBadRequest(
      await executeTool(
        'save_crisis_assessment',
        JSON.stringify(validArgs({ prediction: '没有分段。'.repeat(60) })),
        ctx,
      ),
      /##/,
    );

    // probability 写成百分数 / 超范围。
    expectBadRequest(
      await executeTool('save_crisis_assessment', JSON.stringify(validArgs({ probability: 55 })), ctx),
      /probability/,
    );
    expectBadRequest(
      await executeTool('save_crisis_assessment', JSON.stringify(validArgs({ confidence: -0.1 })), ctx),
      /confidence/,
    );
    // 缺少 confidence。
    const noConfidence = validArgs();
    delete noConfidence.confidence;
    expectBadRequest(await executeTool('save_crisis_assessment', JSON.stringify(noConfidence), ctx), /confidence/);

    // 非法复审时间。
    expectBadRequest(
      await executeTool('save_crisis_assessment', JSON.stringify(validArgs({ nextReviewAt: '下个月' })), ctx),
      /nextReviewAt/,
    );

    assert.equal(repo.listCrisisAssessments().length, 0);
  } finally {
    cleanup(repo, dir);
  }
});

test('save_crisis_assessment：数组也可以以 JSON 字符串传入（模型偶发行为）', async () => {
  const { repo, dir } = tempRepo();
  try {
    seedSnapshot(repo, makeSnapshot());
    const args = validArgs();
    args.scenarios = JSON.stringify(args.scenarios);
    args.measures = JSON.stringify(args.measures);
    args.transmission = JSON.stringify(args.transmission);
    const result = await executeTool('save_crisis_assessment', JSON.stringify(args), toolCtx(repo));
    assert.equal(result.ok, true, result.content.slice(0, 400));
    const row = repo.getLatestCrisisAssessment();
    assert.equal(row?.scenarios.length, 2);
    assert.equal(row?.measures.length, 3);
  } finally {
    cleanup(repo, dir);
  }
});
