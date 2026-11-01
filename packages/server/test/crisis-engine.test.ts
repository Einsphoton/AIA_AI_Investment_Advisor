/**
 * 危机确定性指标引擎单测（`services/crisis.ts`）。
 *
 * 覆盖重点（对应 task-2 验收）：
 *   · 风险映射边界：PMI 52/50/44、CPI 双向、PPI/剪刀差/M2/LPR/回撤/波动/均线/全球；
 *   · 维度缺失归一化：只剩 growth 时 score == growth 风险 ×100，缺失维度不拉低分数；
 *   · score → regime 阈值边界（34.9/35/54.9/55/74.9/75）；
 *   · probability 单调、52 分≈50%、夹在 [0.01,0.95]；
 *   · evaluateMeasureTriggers 四种触发（immediate / score_at_least / drawdown_at_least / manual，
 *     含 market 过滤的 drawdown）；
 *   · 缓存命中 / 过期 / 坏 JSON / force / 全部上游不可用兜底。
 *
 * 所有涉及网络的用例都 `stubFetch`（参考 `datasource-fallback.test.ts`），
 * **不打真实网络**：命中缓存时甚至把 fetch 换成直接抛错的桩来证明没有触网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CRISIS_HORIZON_MONTHS,
  CRISIS_THRESHOLDS,
  CRISIS_SNAPSHOT_TTL_MS,
  type CrisisIndexStress,
  type CrisisMeasure,
  type CrisisSnapshot,
  type SeriesPoint,
} from '@aia/shared';

import { clearHttpCache } from '../src/datasources/http.js';
import {
  CRISIS_SNAPSHOT_KV_KEY,
  computeCrisisSnapshot,
  computeIndexStress,
  directionOf,
  emptyCrisisSnapshot,
  evaluateMeasureTriggers,
  probabilityOf,
  regimeOf,
  riskOfCpi,
  riskOfDrawdown,
  riskOfGlobalAverageChange,
  riskOfGdpYoy,
  riskOfLpr,
  riskOfM1M2Spread,
  riskOfMa200Deviation,
  riskOfM2Yoy,
  riskOfNonManufacturingPmi,
  riskOfPmi,
  riskOfPpi,
  riskOfVolatility,
  scoreSignals,
} from '../src/services/crisis.js';
import type { Repo } from '../src/types/repo.js';

/* ───────────────────────────── 测试基础设施 ───────────────────────────── */

interface FakeRepo extends Repo {
  store: Map<string, string>;
}

/** 只实现 kv 的假仓储（缓存路径不碰其它方法）。 */
function fakeRepo(seed: Record<string, string> = {}): FakeRepo {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    store,
    getKv: (key: string) => store.get(key),
    setKv: (key: string, value: string) => {
      store.set(key, value);
    },
  } as unknown as FakeRepo;
}

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  clearHttpCache();
});

type FetchHandler = (url: string) => Response | null;

/** 路由每个上游 host 到脚本化响应；未路由的统一 404（不重试，测试保持毫秒级）。 */
function stubFetch(handler: FetchHandler): { urls: string[] } {
  const urls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    const response = handler(url);
    if (response) return response;
    return new Response('<html><title>404 Not Found</title></html>', { status: 404 });
  }) as unknown as typeof fetch;
  clearHttpCache();
  return { urls };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** 东财数据中心 `RPT_ECONOMY_*` 的响应形状。 */
function macroResponse(rows: Array<Record<string, unknown>>): Response {
  return jsonResponse({ success: true, result: { data: rows } });
}

/** 2026-10 实采形状的宏观 fixture（数值刻意选在阈值附近，便于断言风险档位）。 */
const MACRO_FIXTURES: Record<string, Array<Record<string, unknown>>> = {
  RPT_ECONOMY_PMI: [
    { REPORT_DATE: '2026-09-30 00:00:00', MAKE_INDEX: 49, NMAKE_INDEX: 51 },
    { REPORT_DATE: '2026-08-31 00:00:00', MAKE_INDEX: 53, NMAKE_INDEX: 51.5 },
  ],
  RPT_ECONOMY_CPI: [{ REPORT_DATE: '2026-09-30 00:00:00', NATIONAL_SAME: 0.5, NATIONAL_SEQUENTIAL: 0.2 }],
  RPT_ECONOMY_PPI: [{ REPORT_DATE: '2026-09-30 00:00:00', BASE_SAME: -2.5 }],
  RPT_ECONOMY_GDP: [{ REPORT_DATE: '2026-09-30 00:00:00', SUM_SAME: 4.5 }],
  RPT_ECONOMY_CURRENCY_SUPPLY: [
    {
      REPORT_DATE: '2026-09-30 00:00:00',
      CURRENCY: 600_000,
      CURRENCY_SAME: 4,
      BASIC_CURRENCY: 3_000_000,
      BASIC_CURRENCY_SAME: 7.5,
    },
  ],
  RPTA_WEB_RATE: [{ TRADE_DATE: '2026-09-20 00:00:00', LPR1Y: 3, LPR5Y: 3.5 }],
};

function macroHandler(url: string): Response | null {
  for (const [report, rows] of Object.entries(MACRO_FIXTURES)) {
    if (url.includes(`reportName=${report}`)) return macroResponse(rows);
  }
  return null;
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

/** 三个市场代理共用的 1 年日线：缓慢下跌，回撤小、波动低，便于断言“正常市场”。 */
const KLINE_CLOSES = Array.from({ length: 260 }, (_, index) => 100 - index * 0.01);

function klineResponse(closes: number[]): Response {
  const klines = closes.map((close, index) => {
    const date = isoDaysAgo(closes.length - 1 - index);
    return `${date},${close},${close},${close + 0.5},${close - 0.5},1000`;
  });
  return jsonResponse({ data: { code: 'stub', market: 0, name: 'stub-index', decimal: 2, klines } });
}

/** 全量桩：宏观六表 + 三个代理 K 线 + 全球指数快照。 */
function fullHandler(url: string): Response | null {
  const macro = macroHandler(url);
  if (macro) return macro;
  if (url.includes('push2his.eastmoney.com')) return klineResponse(KLINE_CLOSES);
  if (url.includes('push2.eastmoney.com/api/qt/ulist.np/get')) {
    return jsonResponse({
      data: {
        diff: [
          { f1: 2, f2: 390_000, f3: -150, f4: -5850, f12: '000001', f13: 1, f14: '上证指数' },
          { f1: 3, f2: 2_500_000, f3: -200, f4: -50_000, f12: 'HSI', f13: 100, f14: '恒生指数' },
          { f1: 2, f2: 550_000, f3: -100, f4: -5500, f12: 'SPX', f13: 100, f14: '标普500' },
        ],
      },
    });
  }
  return null;
}

function snapshotWith(score: number, indices: CrisisIndexStress[] = []): CrisisSnapshot {
  return {
    asOf: '2026-10-31T00:00:00.000Z',
    score,
    regime: regimeOf(score),
    probability: probabilityOf(score),
    horizonMonths: CRISIS_HORIZON_MONTHS,
    drivers: [],
    signals: [],
    indices,
    thresholds: CRISIS_THRESHOLDS,
    warnings: [],
    notes: [],
  };
}

function stress(
  overrides: Partial<Omit<CrisisIndexStress, 'market'>> & { market: CrisisIndexStress['market'] },
): CrisisIndexStress {
  const { market, ...rest } = overrides;
  return {
    label: `代理-${market}`,
    code: market === 'CN' ? '000300' : market === 'HK' ? '02800' : 'SPY',
    market,
    proxy: market !== 'CN',
    price: 100,
    drawdownPct: 0,
    volatilityPct: 15,
    ma200DeviationPct: 0,
    period: '2026-10-30',
    source: 'stub',
    ...rest,
  };
}

function measure(id: string, trigger: CrisisMeasure['trigger']): CrisisMeasure {
  return {
    id,
    category: 'cash',
    priority: 1,
    title: id,
    action: 'action',
    rationale: 'rationale',
    trigger,
    active: false,
    target: 'target',
    guardrail: 'guardrail',
  };
}

/* ═════════════════════════ 一、风险映射边界 ═════════════════════════ */

test('风险映射：制造业 PMI 52→0 / 50→0.25 / 44→1，且两端 clamp', () => {
  assert.equal(riskOfPmi(52), 0);
  assert.equal(riskOfPmi(50), 0.25, '荣枯线 50 只给临界收缩风险，避免刚跌破 50 就报衰退');
  assert.equal(riskOfPmi(44), 1);
  assert.equal(riskOfPmi(55), 0);
  assert.equal(riskOfPmi(40), 1);
  assert.equal(riskOfNonManufacturingPmi(53), 0);
  assert.equal(riskOfNonManufacturingPmi(45), 1);
});

test('风险映射：GDP / CPI 双向 / PPI / 剪刀差 / M2 / LPR', () => {
  assert.equal(riskOfGdpYoy(5), 0);
  assert.equal(riskOfGdpYoy(0), 1);
  assert.ok(Math.abs(riskOfGdpYoy(2.5) - 0.5) < 1e-12);

  // CPI 在 [1%, 3%] 是“舒适区”，通缩与高通胀取较大值。
  assert.equal(riskOfCpi(2), 0);
  assert.equal(riskOfCpi(1), 0);
  assert.equal(riskOfCpi(3), 0);
  assert.equal(riskOfCpi(0.5), 0.25, '通缩侧：(1 - 0.5) / 2 = 0.25');
  assert.equal(riskOfCpi(-1), 1);
  assert.equal(riskOfCpi(4), 0.5, '通胀侧：(4 - 3) / 2 = 0.5');
  assert.equal(riskOfCpi(5), 1);

  assert.equal(riskOfPpi(2), 0);
  assert.equal(riskOfPpi(0), 0);
  assert.ok(Math.abs(riskOfPpi(-3) - 0.5) < 1e-12);
  assert.equal(riskOfPpi(-6), 1);

  assert.equal(riskOfM1M2Spread(2), 0);
  assert.equal(riskOfM1M2Spread(0), 0);
  assert.equal(riskOfM1M2Spread(-8), 1);
  assert.ok(Math.abs(riskOfM1M2Spread(-4) - 0.5) < 1e-12);

  assert.equal(riskOfM2Yoy(9), 0);
  assert.equal(riskOfM2Yoy(7), 0);
  assert.ok(Math.abs(riskOfM2Yoy(5) - 0.5) < 1e-12);
  assert.equal(riskOfM2Yoy(3), 1);

  assert.equal(riskOfLpr(3.2), 0);
  assert.ok(Math.abs(riskOfLpr(4.35) - 0.5) < 1e-12);
  assert.equal(riskOfLpr(5.5), 1);
});

test('风险映射：市场回撤 / 波动 / 200 日均线偏离 / 全球平均涨跌', () => {
  assert.equal(riskOfDrawdown(0), 0);
  assert.equal(riskOfDrawdown(5), 0);
  assert.equal(riskOfDrawdown(30), 1);
  assert.ok(Math.abs(riskOfDrawdown(17.5) - 0.5) < 1e-12);

  assert.equal(riskOfVolatility(5), 0);
  assert.equal(riskOfVolatility(15), 0);
  assert.equal(riskOfVolatility(40), 1);
  assert.ok(Math.abs(riskOfVolatility(27.5) - 0.5) < 1e-12);

  // 均线偏离只惩罚负偏离：涨太多不算危机。
  assert.equal(riskOfMa200Deviation(10), 0);
  assert.equal(riskOfMa200Deviation(0), 0);
  assert.equal(riskOfMa200Deviation(-20), 1);
  assert.ok(Math.abs(riskOfMa200Deviation(-10) - 0.5) < 1e-12);

  assert.equal(riskOfGlobalAverageChange(1), 0);
  assert.equal(riskOfGlobalAverageChange(0), 0);
  assert.equal(riskOfGlobalAverageChange(-3), 1);
  assert.ok(Math.abs(riskOfGlobalAverageChange(-1.5) - 0.5) < 1e-12);
});

test('directionOf：5% 相对容差内 flat，无上一期为 unknown', () => {
  assert.equal(directionOf(50, null), 'unknown');
  assert.equal(directionOf(null, 50), 'unknown');
  assert.equal(directionOf(50.5, 50), 'flat');
  assert.equal(directionOf(45, 50), 'down');
  assert.equal(directionOf(55, 50), 'up');
});

/* ═════════════════════════ 二、维度加权与缺失归一化 ═════════════════════════ */

test('维度缺失归一化：只给 growth 时 score == growth 风险 ×100', () => {
  const breakdown = scoreSignals([
    { id: 'pmi_manufacturing', category: 'growth', weight: 0.45, risk: 0.25, present: true },
    { id: 'gdp_yoy', category: 'growth', weight: 0.3, risk: 0, present: false },
  ]);
  assert.equal(breakdown.score, 25, '缺失的 GDP 不参与分母：growth 风险 0.25 → 25 分');
  assert.deepEqual(breakdown.drivers, ['pmi_manufacturing']);
  assert.equal(breakdown.contributions.pmi_manufacturing, 25);
  assert.equal(breakdown.coverage.availableSignals, 1);
  assert.equal(breakdown.coverage.totalSignals, 2);
  assert.deepEqual(breakdown.coverage.availableCategories, ['growth']);
  assert.deepEqual(breakdown.coverage.missingCategories, ['inflation', 'liquidity', 'market', 'global']);
  assert.equal(breakdown.categoryWeights.growth, 1, '只剩一个维度时权重归一为 1');
});

test('维度缺失归一化：growth + market 可用时按剩余权重 (.28/.30) 重新归一', () => {
  const breakdown = scoreSignals([
    { id: 'growth', category: 'growth', weight: 0.5, risk: 0.5, present: true },
    { id: 'market', category: 'market', weight: 1, risk: 0.25, present: true },
  ]);
  // (0.28×0.5 + 0.30×0.25) / 0.58 × 100 = 37.07…
  assert.equal(breakdown.score, 37.1);
  assert.equal(breakdown.categoryWeights.growth, 0.4828);
  assert.equal(breakdown.categoryWeights.market, 0.5172);
  assert.equal(breakdown.categoryRisks.growth, 0.5);
  assert.equal(breakdown.categoryRisks.market, 0.25);
});

test('维度齐全时 Σ contribution ≈ score，drivers 取贡献最大 3 条', () => {
  const breakdown = scoreSignals([
    { id: 'pmi', category: 'growth', weight: 1, risk: 0.8, present: true },
    { id: 'cpi', category: 'inflation', weight: 1, risk: 0.4, present: true },
    { id: 'm1m2', category: 'liquidity', weight: 1, risk: 0.6, present: true },
    { id: 'cn_dd', category: 'market', weight: 1, risk: 0.5, present: true },
    { id: 'global', category: 'global', weight: 1, risk: 0.2, present: true },
  ]);
  const sum = Object.values(breakdown.contributions).reduce((total, value) => total + value, 0);
  assert.ok(Math.abs(sum - breakdown.score) <= 0.2, `Σcontribution=${sum} score=${breakdown.score}`);
  // 贡献 = 归一维度权重 × 1 × risk × 100：growth 22.4 / inflation 5.6 / liquidity 10.8 / market 15 / global 2。
  assert.deepEqual(breakdown.drivers, ['pmi', 'cn_dd', 'm1m2']);
  assert.equal(breakdown.score, 55.8);
});

/* ═════════════════════════ 三、stage / probability ═════════════════════════ */

test('score→regime 阈值边界：34.9/35/54.9/55/74.9/75', () => {
  assert.equal(regimeOf(34.9), 'expansion');
  assert.equal(regimeOf(35), 'slowdown');
  assert.equal(regimeOf(54.9), 'slowdown');
  assert.equal(regimeOf(55), 'contraction');
  assert.equal(regimeOf(74.9), 'contraction');
  assert.equal(regimeOf(75), 'crisis');
  assert.equal(regimeOf(Number.NaN), 'expansion');
});

test('probability：单调不减、52 分≈50%、夹在 [0.01,0.95]', () => {
  assert.ok(Math.abs(probabilityOf(52) - 0.5) < 0.005, '52 分应约等于 50%');
  const scores = [0, 20, 34.9, 35, 45, 52, 55, 65, 74.9, 75, 90, 100];
  const probabilities = scores.map((score) => probabilityOf(score));
  for (let index = 1; index < probabilities.length; index += 1) {
    assert.ok(probabilities[index]! >= probabilities[index - 1]!, `probability 必须单调：${scores[index - 1]}→${scores[index]}`);
  }
  assert.equal(probabilityOf(0), 0.01);
  assert.equal(probabilityOf(100), 0.95);
  assert.ok(probabilityOf(75) > 0.9);
  assert.ok(probabilityOf(35) < 0.2);
  assert.equal(probabilityOf(Number.NaN), 0);
});

/* ═════════════════════════ 四、措施触发求值 ═════════════════════════ */

test('evaluateMeasureTriggers：四种触发（含 market 过滤的 drawdown），且不修改入参', () => {
  const snapshot = snapshotWith(62, [
    stress({ market: 'CN', drawdownPct: 22 }),
    stress({ market: 'HK', drawdownPct: 8 }),
  ]);
  const measures = [
    measure('immediate', { kind: 'immediate' }),
    measure('manual', { kind: 'manual' }),
    measure('score-hit', { kind: 'score_at_least', threshold: 60 }),
    measure('score-miss', { kind: 'score_at_least', threshold: 70 }),
    measure('score-default', { kind: 'score_at_least' }),
    measure('dd-cn-hit', { kind: 'drawdown_at_least', threshold: 20, market: 'CN' }),
    measure('dd-hk-miss', { kind: 'drawdown_at_least', threshold: 20, market: 'HK' }),
    measure('dd-us-miss', { kind: 'drawdown_at_least', threshold: 5, market: 'US' }),
    measure('dd-any-hit', { kind: 'drawdown_at_least', threshold: 20 }),
  ];
  const evaluated = evaluateMeasureTriggers(measures, snapshot);
  assert.deepEqual(
    evaluated.map((entry) => entry.active),
    [true, true, true, false, true, true, false, false, true],
  );
  assert.equal(measures[0]!.active, false, '求值不得原地修改入参');
  assert.equal(evaluated.length, measures.length);
});

/* ═════════════════════════ 五、市场压力纯函数 ═════════════════════════ */

test('computeIndexStress：回撤 / 20 日年化波动 / 200 日均线偏离；样本不足返回 null', () => {
  const points: SeriesPoint[] = KLINE_CLOSES.map((close, index) => ({
    date: isoDaysAgo(KLINE_CLOSES.length - 1 - index),
    open: close,
    high: close + 0.5,
    low: close - 0.5,
    close,
    volume: 1000,
  }));
  const metrics = computeIndexStress(points);
  assert.ok(metrics, '260 个收盘价应能算出压力读数');
  assert.equal(metrics.drawdownPct, 2.59, '(100 - 97.41) / 100 = 2.59%');
  assert.ok(metrics.volatilityPct >= 0 && metrics.volatilityPct < 5);
  assert.ok(metrics.ma200DeviationPct < 0);
  assert.equal(metrics.period, isoDaysAgo(0));

  assert.equal(computeIndexStress(points.slice(-10)), null, '不足 21 个收盘价不得编造波动率');
  assert.equal(computeIndexStress([]), null);
});

/* ═════════════════════════ 六、快照引擎与缓存 ═════════════════════════ */

const SENTINEL: CrisisSnapshot = {
  asOf: '2026-01-01T00:00:00.000Z',
  score: 99,
  regime: 'crisis',
  probability: 0.95,
  horizonMonths: CRISIS_HORIZON_MONTHS,
  drivers: [],
  signals: [],
  indices: [],
  thresholds: CRISIS_THRESHOLDS,
  warnings: ['sentinel'],
  notes: [],
};

test('缓存：TTL 内命中且不触网；force 跳过缓存并重算/回写', async () => {
  const repo = fakeRepo({ [CRISIS_SNAPSHOT_KV_KEY]: JSON.stringify({ at: Date.now(), snapshot: SENTINEL }) });
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('缓存命中不得触网');
  }) as unknown as typeof fetch;

  const cached = await computeCrisisSnapshot(repo);
  assert.equal(cached.score, 99);
  assert.equal(fetchCalls, 0, '缓存命中时一次上游请求都不该发');

  // force：绕过缓存重新计算（宏观可用、K 线/全球指数 404 降级）。
  stubFetch(macroHandler);
  const fresh = await computeCrisisSnapshot(repo, { force: true });
  assert.notEqual(fresh.score, 99);
  assert.ok(fresh.warnings.length > 0, '不可用的上游必须进 warnings');
  assert.ok(fresh.signals.some((signal) => signal.value === null), '缺失信号保留在 signals 里并标 null');
  const persisted = JSON.parse(repo.store.get(CRISIS_SNAPSHOT_KV_KEY)!) as { at: number; snapshot: CrisisSnapshot };
  assert.equal(persisted.snapshot.score, fresh.score, 'force 重算后应回写缓存');
  assert.notEqual(persisted.snapshot.asOf, SENTINEL.asOf);
});

test('缓存：坏 JSON / 结构不可信 / 过期都退化为重算，不抛出', async () => {
  const seeds = [
    '{oops-not-json',
    JSON.stringify({ at: Date.now(), snapshot: { score: 120, asOf: '2026-01-01', regime: 'crisis' } }),
    JSON.stringify({ at: Date.now() - CRISIS_SNAPSHOT_TTL_MS - 1_000, snapshot: SENTINEL }),
    'null',
  ];
  for (const raw of seeds) {
    const repo = fakeRepo({ [CRISIS_SNAPSHOT_KV_KEY]: raw });
    stubFetch(macroHandler);
    const snapshot = await computeCrisisSnapshot(repo);
    assert.ok(Number.isFinite(snapshot.score), `坏缓存 ${raw.slice(0, 20)} 应退化为重算`);
    assert.notEqual(snapshot.score, 99);
    // 重算后缓存被修正为可解析的新结构。
    const rewritten = JSON.parse(repo.store.get(CRISIS_SNAPSHOT_KV_KEY)!) as { at: number; snapshot: CrisisSnapshot };
    assert.ok(Number.isFinite(rewritten.snapshot.score));
  }
});

test('computeCrisisSnapshot：全量桩 → 18 条信号 / 3 个指数代理 / 分数与贡献自洽', async () => {
  stubFetch(fullHandler);
  const repo = fakeRepo();
  const snapshot = await computeCrisisSnapshot(repo);

  assert.equal(snapshot.signals.length, 18, '8 条宏观 + 9 条市场压力 + 1 条全球冲击');
  assert.equal(snapshot.indices.length, 3);
  assert.equal(snapshot.signals.filter((signal) => signal.value === null).length, 0);
  assert.deepEqual(snapshot.warnings, []);

  // 指数代理：A 股用指数本身，港股/美股标 proxy。
  const cn = snapshot.indices.find((index) => index.code === '000300')!;
  assert.equal(cn.proxy, false);
  const hk = snapshot.indices.find((index) => index.code === '02800')!;
  const us = snapshot.indices.find((index) => index.code === 'SPY')!;
  assert.equal(hk.proxy, true);
  assert.equal(us.proxy, true);
  assert.ok(cn.drawdownPct > 0 && cn.drawdownPct < 5);
  assert.ok(cn.volatilityPct >= 0 && cn.volatilityPct < 5);
  assert.ok(cn.ma200DeviationPct < 0);

  // 方向：PMI 49 vs 上一期 53 → down；贡献之和 ≈ score。
  assert.equal(snapshot.signals.find((signal) => signal.id === 'pmi_manufacturing')!.direction, 'down');
  const contributionSum = snapshot.signals.reduce((sum, signal) => sum + signal.contribution, 0);
  assert.ok(Math.abs(contributionSum - snapshot.score) <= 1, `Σcontribution=${contributionSum} score=${snapshot.score}`);

  assert.equal(snapshot.drivers.length, 3);
  assert.equal(snapshot.regime, regimeOf(snapshot.score));
  assert.equal(snapshot.probability, probabilityOf(snapshot.score));
  assert.deepEqual(snapshot.thresholds, CRISIS_THRESHOLDS);
  assert.ok(snapshot.notes.some((note) => note.includes('覆盖度')));
  assert.ok(snapshot.notes.some((note) => note.includes('ETF 代理')));
  assert.ok(snapshot.notes.some((note) => note.includes('GDP 同比为季度数据')));

  // 缓存已写入。
  const persisted = JSON.parse(repo.store.get(CRISIS_SNAPSHOT_KV_KEY)!) as { at: number; snapshot: CrisisSnapshot };
  assert.equal(persisted.snapshot.score, snapshot.score);
});

test('维度缺失归一化（引擎级）：growth 整体缺失时分数不被拉向 0，coverage note 说明缺失', async () => {
  stubFetch((url) => {
    // PMI / GDP 报表 404 → growth 维度两条数据源都不可用。
    if (url.includes('reportName=RPT_ECONOMY_PMI') || url.includes('reportName=RPT_ECONOMY_GDP')) return null;
    return macroHandler(url);
  });
  const snapshot = await computeCrisisSnapshot(fakeRepo());

  const growthSignals = snapshot.signals.filter((signal) => signal.category === 'growth');
  assert.equal(growthSignals.length, 3, '缺失信号仍保留在数组里');
  assert.ok(growthSignals.every((signal) => signal.value === null && signal.weight === 0));
  assert.ok(snapshot.score > 0, '其余维度可用时分数不能被缺失维度拉向 0');
  assert.ok(snapshot.warnings.some((warning) => warning.includes('PMI')));
  assert.ok(snapshot.warnings.some((warning) => warning.includes('GDP')));
  assert.ok(snapshot.notes.some((note) => note.includes('缺失维度')));
  // 覆盖度口径：可用信号 5/18，可用维度 2/5（inflation + liquidity）。
  assert.ok(snapshot.notes.some((note) => note.includes('可用信号 5/18')));
});

test('宏观字段缺失：value=null / weight=0，进 warnings，不当作 0 风险', async () => {
  stubFetch((url) => {
    if (url.includes('reportName=RPT_ECONOMY_PMI')) {
      // PMI 报表存在但没有 MAKE_INDEX：字段级缺失，与“报表不可用”区别对待。
      return macroResponse([{ REPORT_DATE: '2026-09-30 00:00:00', NMAKE_INDEX: 51 }]);
    }
    return macroHandler(url);
  });
  const snapshot = await computeCrisisSnapshot(fakeRepo());
  const pmi = snapshot.signals.find((signal) => signal.id === 'pmi_manufacturing')!;
  assert.equal(pmi.value, null);
  assert.equal(pmi.weight, 0);
  assert.equal(pmi.risk, 0);
  assert.equal(pmi.contribution, 0);
  assert.ok(pmi.note.includes('数据缺失'));
  assert.ok(pmi.note.includes('MAKE_INDEX'));
  assert.ok(snapshot.warnings.some((warning) => warning.includes('制造业 PMI')));
});

test('上游全部不可用 → emptyCrisisSnapshot：50 分中性 + warnings + notes，不抛出且不缓存', async () => {
  stubFetch(() => null); // 所有 host 都 404
  const repo = fakeRepo();
  const snapshot = await computeCrisisSnapshot(repo);

  assert.equal(snapshot.score, 50);
  assert.equal(snapshot.regime, 'slowdown');
  assert.equal(snapshot.probability, 0.5);
  assert.deepEqual(snapshot.signals, []);
  assert.deepEqual(snapshot.indices, []);
  assert.deepEqual(snapshot.drivers, []);
  assert.ok(snapshot.warnings.length > 0);
  assert.ok(snapshot.warnings.some((warning) => warning.includes('宏观')));
  assert.ok(snapshot.warnings.some((warning) => warning.includes('市场压力')));
  assert.ok(snapshot.warnings.some((warning) => warning.includes('全球指数')));
  assert.ok(snapshot.notes.length > 0);
  assert.ok(snapshot.notes[0]!.includes('不可用'));
  assert.equal(repo.store.has(CRISIS_SNAPSHOT_KV_KEY), false, '“不可判断”的快照不得进缓存（上游恢复应立即重算）');
});

test('emptyCrisisSnapshot：50 分中性、带 warnings、明确“不可判断”', () => {
  const snapshot = emptyCrisisSnapshot(['上游不可用：X']);
  assert.equal(snapshot.score, 50);
  assert.equal(snapshot.regime, 'slowdown');
  assert.equal(snapshot.probability, 0.5);
  assert.deepEqual(snapshot.warnings, ['上游不可用：X']);
  assert.deepEqual(snapshot.signals, []);
  assert.deepEqual(snapshot.drivers, []);
  assert.ok(snapshot.notes[0]!.includes('不可用'));
});

test('kv 键与 TTL 契约：CRISIS_SNAPSHOT_KV_KEY 与 shared 常量一致', () => {
  assert.equal(CRISIS_SNAPSHOT_KV_KEY, 'crisis.snapshot');
  assert.equal(CRISIS_SNAPSHOT_TTL_MS, 30 * 60_000);
});
