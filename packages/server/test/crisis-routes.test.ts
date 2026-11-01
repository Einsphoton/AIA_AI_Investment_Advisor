/**
 * 经济危机 HTTP 路由测试（契约：GET /api/crisis、GET /api/crisis/snapshot、
 * GET/DELETE /api/crisis/:id，以及 Dashboard 的危机风险小卡）。
 *
 * 全部离线：真实临时 SQLite + Fastify `inject`，不启动服务、不触网。
 * `services/crisis.ts` 的实时快照在测试里用「fetch 必失败」模拟上游全挂：
 * 无论引擎内部降级还是 LEAD-STUB 直接抛错，路由都必须 **200 + 空快照 + warnings**，
 * 绝不能 500（这是本文件守的关键契约）。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';

import {
  CRISIS_HORIZON_MONTHS,
  CRISIS_REGIMES,
  CRISIS_THRESHOLDS,
  type CrisisMeasure,
  type CrisisScenario,
  type CrisisSnapshot,
  type DashboardPayload,
} from '@aia/shared';

import { createRepo } from '../src/db/repo.js';
import { AppError } from '../src/errors.js';
import { setServices } from '../src/registry.js';
import { registerCrisisRoutes } from '../src/routes/crisis.js';
import { registerDashboardRoutes } from '../src/routes/dashboard.js';
import type { AgentRuntime } from '../src/types/agent.js';
import type { NewCrisisAssessment } from '../src/types/models.js';
import type { Repo } from '../src/types/repo.js';

/* ─────────────────────────────── 测试装配 ───────────────────────────────── */

const previousOffline = process.env.AIA_OFFLINE;
let app: FastifyInstance;
let repo: Repo;
let repoDir: string | null = null;

const agentStub: AgentRuntime = {
  isConfigured: () => false,
  tools: () => [],
  run: async () => {
    throw new Error('stub');
  },
  resume: async () => {
    throw new Error('stub');
  },
};

function useRepo(): Repo {
  if (repoDir) {
    repo.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-crisis-routes-'));
  repo = createRepo(path.join(repoDir, 'advisor.db'));
  setServices({ repo, agent: agentStub });
  return repo;
}

before(async () => {
  // 只影响 FX/行情桥的离线降级，避免 Dashboard 用例真的去请求汇率。
  process.env.AIA_OFFLINE = '1';
  app = Fastify({ logger: false });
  // 复刻 app.ts 的 AppError 分支：否则 AppError 会被 Fastify 当成 500。
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, details: error.details } });
      return;
    }
    reply.code(error.statusCode ?? 500).send({ error: { code: 'INTERNAL_ERROR', message: error.message } });
  });
  await registerCrisisRoutes(app);
  await registerDashboardRoutes(app);
  await app.ready();
});

after(async () => {
  await app.close();
  // Windows 上文件句柄不关就 rm 会 EPERM：先关库再删目录。
  try {
    repo.close();
  } catch {
    /* already closed */
  }
  if (repoDir) fs.rmSync(repoDir, { recursive: true, force: true });
  if (previousOffline === undefined) delete process.env.AIA_OFFLINE;
  else process.env.AIA_OFFLINE = previousOffline;
});

/* ─────────────────────────────── 样例构造 ───────────────────────────────── */

function sampleSnapshot(over: Partial<CrisisSnapshot> = {}): CrisisSnapshot {
  return {
    asOf: '2026-10-31T12:00:00.000+08:00',
    score: 62.5,
    regime: 'contraction',
    probability: 0.68,
    horizonMonths: CRISIS_HORIZON_MONTHS,
    drivers: ['pmi_manufacturing'],
    signals: [],
    indices: [],
    thresholds: { ...CRISIS_THRESHOLDS },
    warnings: [],
    notes: [],
    ...over,
  };
}

function sampleScenarios(): CrisisScenario[] {
  return [
    {
      id: 'base',
      label: '基准情景',
      probability: 0.6,
      horizonMonths: CRISIS_HORIZON_MONTHS,
      description: '缓慢放缓。',
      triggers: ['PMI < 50'],
      portfolioImpact: '回撤 5%-10%。',
    },
    {
      id: 'stress',
      label: '压力情景',
      probability: 0.4,
      horizonMonths: CRISIS_HORIZON_MONTHS,
      description: '信用利差走阔。',
      triggers: ['PPI < -3%'],
      portfolioImpact: '回撤 15%-25%。',
    },
  ];
}

function sampleMeasures(): CrisisMeasure[] {
  return [
    {
      id: 'm-cash',
      category: 'cash',
      priority: 1,
      title: '提高现金比例',
      action: '把现金比例提高到 30% 以上。',
      rationale: '保留流动性。',
      trigger: { kind: 'immediate' },
      active: true,
      target: '现金 30%',
      guardrail: '单日减仓不超过 10%。',
    },
    {
      id: 'm-drawdown',
      category: 'position',
      priority: 2,
      title: '回撤触发减仓',
      action: '沪深300 回撤 15% 时执行第二档减仓。',
      rationale: '避免一次性卖在低点。',
      trigger: { kind: 'drawdown_at_least', threshold: 15 },
      active: false,
      target: '回撤 15%',
      guardrail: '不加杠杆。',
    },
  ];
}

function sampleAssessment(over: Partial<NewCrisisAssessment> & { id?: string } = {}): NewCrisisAssessment {
  return {
    id: over.id ?? 'crisis-1',
    runId: over.runId ?? 'run-1',
    createdAt: over.createdAt ?? '2026-10-20T09:00:00.000+08:00',
    title: over.title ?? '经济危机预测：衰退风险升温',
    snapshot: over.snapshot ?? sampleSnapshot(),
    prediction: over.prediction ?? '## 一、当前阶段\n风险分上行。',
    probability: over.probability ?? 0.68,
    scenarios: over.scenarios ?? sampleScenarios(),
    transmission: over.transmission ?? ['PMI 下行 → 盈利下修'],
    measures: over.measures ?? sampleMeasures(),
    confidence: over.confidence ?? 0.62,
    sources: over.sources ?? ['eastmoney-macro'],
    warnings: over.warnings ?? [],
    nextReviewAt: over.nextReviewAt ?? null,
    score: over.score,
    regime: over.regime,
  };
}

/** 上游全挂：任何 fetch 都失败（不触网的确定性模拟）。 */
function stubFailingFetch(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network disabled in tests');
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

/* ─────────────────────────────── 空库形状 ───────────────────────────────── */

test('GET /api/crisis：空库返回 latest=null，history/trend 空数组，updatedAt 有效', async () => {
  useRepo();
  const response = await app.inject({ method: 'GET', url: '/api/crisis' });
  assert.equal(response.statusCode, 200, response.body);
  const payload = json<{
    latest: unknown;
    history: unknown[];
    trend: unknown[];
    warnings: string[];
    updatedAt: string;
  }>(response);
  assert.equal(payload.latest, null);
  assert.deepEqual(payload.history, []);
  assert.deepEqual(payload.trend, []);
  assert.deepEqual(payload.warnings, []);
  assert.match(payload.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
});

/* ───────────────────── 实时快照：失败必须 200 + 空快照 ───────────────────── */

test('GET /api/crisis/snapshot：上游/引擎失败 → 200 + 中性空快照（绝不 500）', async (t) => {
  useRepo();
  const restore = stubFailingFetch();
  t.after(restore);

  for (const url of ['/api/crisis/snapshot', '/api/crisis/snapshot?force=1']) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, 200, `${url} 不得返回 500：${response.body}`);
    const snapshot = json<CrisisSnapshot>(response);
    assert.equal(typeof snapshot.score, 'number');
    assert.ok(snapshot.score >= 0 && snapshot.score <= 100, `score 越界：${snapshot.score}`);
    assert.ok(CRISIS_REGIMES.includes(snapshot.regime), `regime 非法：${snapshot.regime}`);
    assert.equal(typeof snapshot.probability, 'number');
    assert.equal(snapshot.horizonMonths, CRISIS_HORIZON_MONTHS);
    assert.ok(Array.isArray(snapshot.signals));
    assert.ok(Array.isArray(snapshot.indices));
    assert.ok(snapshot.thresholds && typeof snapshot.thresholds.crisis === 'number');
    // 空快照必须把失败原因写进 warnings，界面不能静默显示「无风险」。
    assert.ok(snapshot.warnings.length > 0, `${url} 失败必须留下 warnings`);
    // /api/crisis/snapshot 不能被 /api/crisis/:id 抢走（否则会是 404）。
    assert.equal('error' in (snapshot as unknown as Record<string, unknown>), false);
  }
});

/* ─────────────────────────── 列表 / 详情 / 删除 ─────────────────────────── */

test('GET /api/crisis：latest 为最近一次，history/trend 新→旧且带摘要统计', async () => {
  const repo = useRepo();
  repo.createCrisisAssessment(
    sampleAssessment({
      id: 'older',
      createdAt: '2026-10-01T09:00:00.000+08:00',
      title: '旧评估',
      score: 50,
      regime: 'slowdown',
      snapshot: sampleSnapshot({ score: 50, regime: 'slowdown' }),
    }),
  );
  repo.createCrisisAssessment(
    sampleAssessment({
      id: 'newer',
      createdAt: '2026-10-30T09:00:00.000+08:00',
      title: '新评估',
    }),
  );

  const response = await app.inject({ method: 'GET', url: '/api/crisis' });
  assert.equal(response.statusCode, 200, response.body);
  const payload = json<{
    latest: {
      id: string;
      title: string;
      prediction: string;
      snapshot: CrisisSnapshot;
      measures: CrisisMeasure[];
      runId: string | null;
    };
    history: Array<{
      id: string;
      title: string;
      score: number;
      regime: string;
      probability: number;
      measureCount: number;
      activeMeasureCount: number;
    }>;
    trend: Array<{ at: string; score: number; probability: number; regime: string }>;
  }>(response);

  assert.equal(payload.latest.id, 'newer');
  assert.equal(payload.latest.title, '新评估');
  assert.equal(payload.latest.runId, 'run-1');
  assert.ok(payload.latest.prediction.includes('风险分上行'), 'latest 必须是完整评估（含正文）');
  assert.equal(payload.latest.snapshot.score, 62.5);
  assert.equal(payload.latest.measures.length, 2);

  assert.deepEqual(
    payload.history.map((item) => item.id),
    ['newer', 'older'],
  );
  assert.deepEqual(
    payload.trend.map((item) => item.score),
    [62.5, 50],
  );
  assert.deepEqual(
    payload.history.map((item) => item.score),
    [62.5, 50],
  );
  assert.equal(payload.history[0]?.measureCount, 2);
  assert.equal(payload.history[0]?.activeMeasureCount, 1, '只有 immediate 措施处于已触发');
  assert.equal(payload.history[0]?.regime, 'contraction');
  assert.deepEqual(
    payload.trend.map((item) => item.at),
    ['2026-10-30T09:00:00.000+08:00', '2026-10-01T09:00:00.000+08:00'],
  );
});

test('GET /api/crisis/:id：存在返回完整评估；不存在 404 NOT_FOUND', async () => {
  const repo = useRepo();
  repo.createCrisisAssessment(sampleAssessment({ id: 'detail-me' }));

  const found = await app.inject({ method: 'GET', url: '/api/crisis/detail-me' });
  assert.equal(found.statusCode, 200, found.body);
  const detail = json<{ id: string; title: string; scenarios: CrisisScenario[]; transmission: string[] }>(found);
  assert.equal(detail.id, 'detail-me');
  assert.equal(detail.scenarios.length, 2);
  assert.deepEqual(detail.transmission, ['PMI 下行 → 盈利下修']);

  const missing = await app.inject({ method: 'GET', url: '/api/crisis/nope' });
  assert.equal(missing.statusCode, 404, missing.body);
  const error = json<{ error: { code: string; message: string } }>(missing);
  assert.equal(error.error.code, 'NOT_FOUND');
  assert.ok(error.error.message.includes('nope'));
});

test('DELETE /api/crisis/:id：删除返回 { ok, id }；再删/不存在 404', async () => {
  const repo = useRepo();
  repo.createCrisisAssessment(sampleAssessment({ id: 'del-me' }));

  const deleted = await app.inject({ method: 'DELETE', url: '/api/crisis/del-me' });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(json<{ ok: boolean; id: string }>(deleted), { ok: true, id: 'del-me' });
  assert.equal(repo.getCrisisAssessment('del-me'), undefined);

  const again = await app.inject({ method: 'DELETE', url: '/api/crisis/del-me' });
  assert.equal(again.statusCode, 404, again.body);
  const error = json<{ error: { code: string } }>(again);
  assert.equal(error.error.code, 'NOT_FOUND');
});

/* ───────────────────────────── Dashboard 风险卡 ─────────────────────────── */

test('GET /api/dashboard：没有评估时 crisis=null，且页面其余字段照常返回', async () => {
  useRepo();
  const response = await app.inject({ method: 'GET', url: '/api/dashboard' });
  assert.equal(response.statusCode, 200, response.body);
  const payload = json<DashboardPayload>(response);
  assert.equal(payload.crisis, null);
  assert.ok(payload.portfolio);
  assert.ok(Array.isArray(payload.indices));
});

test('GET /api/dashboard：危机卡读最近一次评估，scoreChange 与措施统计正确；仅一次时 scoreChange=null', async () => {
  const firstRepo = useRepo();
  firstRepo.createCrisisAssessment(
    sampleAssessment({
      id: 'dash-old',
      createdAt: '2026-10-01T09:00:00.000+08:00',
      score: 48,
      regime: 'slowdown',
      snapshot: sampleSnapshot({ score: 48, regime: 'slowdown' }),
    }),
  );
  firstRepo.createCrisisAssessment(
    sampleAssessment({
      id: 'dash-new',
      createdAt: '2026-10-30T09:00:00.000+08:00',
      title: '最新危机评估',
      nextReviewAt: '2026-11-30T00:00:00.000+08:00',
    }),
  );

  const withTwo = await app.inject({ method: 'GET', url: '/api/dashboard' });
  assert.equal(withTwo.statusCode, 200, withTwo.body);
  const card = json<DashboardPayload>(withTwo).crisis!;
  assert.equal(card.assessmentId, 'dash-new');
  assert.equal(card.title, '最新危机评估');
  assert.equal(card.score, 62.5);
  assert.equal(card.regime, 'contraction');
  assert.equal(card.probability, 0.68);
  assert.equal(card.nextReviewAt, '2026-11-30T00:00:00.000+08:00');
  assert.equal(card.measureCount, 2);
  assert.equal(card.activeMeasureCount, 1);
  assert.equal(card.scoreChange, 14.5, '62.5 - 48 = +14.5');

  // 只有一次评估 → 没有「上一次」可比，scoreChange 必须为 null。
  const secondRepo = useRepo();
  secondRepo.createCrisisAssessment(sampleAssessment({ id: 'dash-only' }));
  const withOne = await app.inject({ method: 'GET', url: '/api/dashboard' });
  assert.equal(withOne.statusCode, 200, withOne.body);
  const onlyCard = json<DashboardPayload>(withOne).crisis!;
  assert.equal(onlyCard.assessmentId, 'dash-only');
  assert.equal(onlyCard.scoreChange, null);
});

test('GET /api/dashboard：读危机评估异常时 crisis 降级 null，不得让整个 Dashboard 500', async () => {
  const repo = useRepo();
  // 真实业务方法被注入故障：Dashboard 必须降级而不是 500。
  repo.listCrisisAssessments = () => {
    throw new Error('crisis table broken');
  };

  const response = await app.inject({ method: 'GET', url: '/api/dashboard' });
  assert.equal(response.statusCode, 200, response.body);
  const payload = json<DashboardPayload>(response);
  assert.equal(payload.crisis, null);
  assert.ok(Array.isArray(payload.topHoldings));
});