/**
 * 危机预警 UI 的渲染与口径断言（owner: crisis-web）— 与 `render.test.tsx` 同一套无头范式。
 *
 * 渲染方式：`react-dom/server` 的 `renderToString`，无 DOM、无真实服务端。
 * 数据获取发生在 `useEffect` 里（SSR 不执行），因此这里通过 `CrisisPage` 的
 * `initial*` props 注入 fixtures —— 生产路径不传这些 props，仍然走真实 api。
 *
 * 覆盖：
 *   ① 仪表盘 / 指标贡献 / 市场压力 / AI 评估 / 情景 / 措施 / 历史趋势 七大区块都能渲染；
 *   ② 已触发措施置顶 + `is-active` 高亮、未触发显示触发条件、概率合计校验；
 *   ③ 从未评估 / 快照缺失 / 趋势点不足 的降级文案；
 *   ④ crisisView 纯函数（格式化、排序、夹紧、tone）；
 *   ⑤ 接线契约：client / agentActivity / Dashboard / SettingsSchedules / settingsDraft / styles.css。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type {
  CrisisAssessment,
  CrisisAssessmentSummary,
  CrisisPayload,
  CrisisSnapshot,
  CrisisTrendPoint,
} from '@aia/shared';
import { AgentActivityProvider } from '../src/api/agentActivity';
import { ToastProvider } from '../src/components/ui';
import { CrisisPage } from '../src/pages/Crisis';
import {
  CRISIS_CATEGORY_ORDER,
  categoryLabel,
  clampPercent,
  countActiveMeasures,
  drawdownText,
  formatProbability,
  formatScore,
  ma200DeviationText,
  measureCategoryLabel,
  measurePriorityLabel,
  measureTriggerText,
  probabilityPercent,
  regimeGuidance,
  regimeLabel,
  regimeTone,
  scenarioShare,
  scenarioSum,
  scenarioSumOk,
  scenarioSumText,
  scoreChangeText,
  scoreChangeTone,
  scorePercent,
  signalDirectionIcon,
  signalDirectionLabel,
  signalRiskPercent,
  signalValueText,
  sortMeasures,
  thresholdLegend,
  volatilityText,
} from '../src/pages/crisisView';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function readSource(...segments: string[]): string {
  return fs.readFileSync(path.join(SRC_DIR, ...segments), 'utf8');
}

function renderPage(node: ReactElement): string {
  return (
    renderToString(
      <MemoryRouter>
        <ToastProvider>
          <AgentActivityProvider>{node}</AgentActivityProvider>
        </ToastProvider>
      </MemoryRouter>,
    )
      // renderToString 会在相邻文本节点之间插入 <!-- --> 水合标记（例如「贡献 <!-- -->9.7 分」），
      // 断言前先剥掉，否则测的是 React 的内部标记而不是用户看到的文案。
      .replace(/<!--[^>]*-->/g, '')
  );
}

/* ─────────────────────────────── fixtures ─────────────────────────────── */

const snapshot: CrisisSnapshot = {
  asOf: '2026-10-31T08:05:00+08:00',
  score: 68.4,
  regime: 'contraction',
  probability: 0.725,
  horizonMonths: 6,
  drivers: ['pmi', 'm1m2'],
  signals: [
    {
      id: 'pmi',
      label: '制造业 PMI',
      category: 'growth',
      value: 48.6,
      prevValue: 49.2,
      unit: '',
      period: '2026-09',
      risk: 0.62,
      contribution: 9.7,
      weight: 0.5,
      direction: 'down',
      note: '',
      source: '国家统计局',
    },
    {
      id: 'm1m2',
      label: 'M1-M2 剪刀差',
      category: 'liquidity',
      value: null,
      prevValue: null,
      unit: 'pct',
      period: '2026-09',
      risk: 0.35,
      contribution: 0,
      weight: 0,
      direction: 'unknown',
      note: 'M1 同比本期未披露',
      source: '东方财富',
    },
    {
      id: 'csi300',
      label: '沪深300 相对 MA200',
      category: 'market',
      value: -6.2,
      prevValue: -4.1,
      unit: '%',
      period: '2026-10-30',
      risk: 0.58,
      contribution: 8.1,
      weight: 0.4,
      direction: 'down',
      note: 'ETF 代理：无',
      source: '腾讯行情',
    },
  ],
  indices: [
    {
      label: '沪深300指数（000300）',
      code: '000300',
      market: 'CN',
      proxy: false,
      price: 4123.45,
      drawdownPct: 9.7,
      volatilityPct: 18.3,
      ma200DeviationPct: -5.4,
      period: '2026-10-30',
      source: '腾讯行情',
    },
    {
      label: '盈富基金（恒指代理）',
      code: '02800',
      market: 'HK',
      proxy: true,
      price: 20.12,
      drawdownPct: 12.4,
      volatilityPct: 21.6,
      ma200DeviationPct: -7.8,
      period: '2026-10-30',
      source: '腾讯行情',
    },
    {
      label: 'SPY（标普500代理）',
      code: 'SPY',
      market: 'US',
      proxy: true,
      price: 612.3,
      drawdownPct: 4.2,
      volatilityPct: 15.1,
      ma200DeviationPct: 2.3,
      period: '2026-10-30',
      source: '腾讯行情',
    },
  ],
  thresholds: { slowdown: 35, contraction: 55, crisis: 75 },
  warnings: ['港股宏观数据缺失，外部冲击维度覆盖度偏低'],
  notes: ['宏观指标按月更新，市场压力按日更新'],
};

const assessment: CrisisAssessment = {
  id: 'crisis_1',
  createdAt: '2026-10-31T08:30:00+08:00',
  runId: 'run_crisis_12345678',
  title: '2026Q4 危机雷达：衰退风险抬升，先控仓位再谈进攻',
  snapshot,
  prediction:
    '## 一、结论\n\n**结论**：未来 6 个月进入衰退概率偏高，优先防守。\n\n- 增长动能走弱\n- 流动性缺口扩大\n',
  probability: 0.725,
  scenarios: [
    {
      id: 's1',
      label: '软着陆',
      probability: 0.5,
      horizonMonths: 6,
      description: '增长放缓但不衰退，风险资产震荡。',
      triggers: ['PMI 回到 50 以上', '政策宽松'],
      portfolioImpact: '回撤有限，可维持核心仓位。',
    },
    {
      id: 's2',
      label: '温和衰退',
      probability: 0.3,
      horizonMonths: 6,
      description: '盈利下修，权益市场二次探底。',
      triggers: ['PMI 连续 3 个月 < 48'],
      portfolioImpact: '权益回撤 10–15%，现金为王。',
    },
    {
      id: 's3',
      label: '深度危机',
      probability: 0.2,
      horizonMonths: 6,
      description: '信用事件扩散，流动性危机。',
      triggers: ['信用利差走阔', '海外市场暴跌'],
      portfolioImpact: '需对冲与现金保护。',
    },
  ],
  transmission: ['增长走弱 → 盈利下修 → 风险溢价上升', '流动性收紧 → 估值压缩'],
  measures: [
    {
      id: 'm1',
      category: 'cash',
      priority: 1,
      title: '把现金比例提到 30%',
      action: '分两批减仓高波动品种，先降到 20%，再降到 30%。',
      rationale: '衰退情景下现金是期权。',
      trigger: { kind: 'score_at_least', threshold: 55 },
      active: true,
      target: '现金占组合 ≥30%',
      guardrail: '保留至少一个月的应急现金，不受预算约束影响。',
    },
    {
      id: 'm2',
      category: 'position',
      priority: 2,
      title: '单市场仓位压到 40% 以下',
      action: 'A 股仓位超标部分分批减。',
      rationale: '降低单一市场风险敞口。',
      trigger: { kind: 'drawdown_at_least', threshold: 10, market: 'CN' },
      active: false,
      target: '单市场仓位 ≤40%',
      guardrail: '不追跌卖出，按预设节奏执行。',
    },
    {
      id: 'm3',
      category: 'discipline',
      priority: 3,
      title: '建立每周复核机制',
      action: '每周五复盘风险分与措施触发情况。',
      rationale: '避免情绪化操作。',
      trigger: { kind: 'manual' },
      active: false,
      target: '每周一次复核记录',
      guardrail: '复核不改变长期配置目标。',
    },
  ],
  confidence: 0.68,
  sources: ['国家统计局', '腾讯行情'],
  warnings: ['港股宏观覆盖不足，结论对美股冲击的敏感度偏低'],
  nextReviewAt: '2026-11-07T08:00:00+08:00',
};

const history: CrisisAssessmentSummary[] = [
  {
    id: 'crisis_1',
    createdAt: '2026-10-31T08:30:00+08:00',
    runId: 'run_crisis_12345678',
    title: assessment.title,
    score: 68.4,
    regime: 'contraction',
    probability: 0.725,
    confidence: 0.68,
    measureCount: 3,
    activeMeasureCount: 1,
  },
  {
    id: 'crisis_0',
    createdAt: '2026-09-30T08:30:00+08:00',
    runId: null,
    title: '2026Q3 危机雷达：风险温和',
    score: 42.1,
    regime: 'slowdown',
    probability: 0.31,
    confidence: 0.6,
    measureCount: 2,
    activeMeasureCount: 0,
  },
];

const trend: CrisisTrendPoint[] = [
  { at: '2026-10-31T08:30:00+08:00', score: 68.4, probability: 0.725, regime: 'contraction' },
  { at: '2026-09-30T08:30:00+08:00', score: 42.1, probability: 0.31, regime: 'slowdown' },
  { at: '2026-08-31T08:30:00+08:00', score: 33.5, probability: 0.22, regime: 'expansion' },
];

const payload: CrisisPayload = {
  latest: assessment,
  history,
  trend,
  warnings: [],
  updatedAt: '2026-10-31T08:30:00+08:00',
};

/* ─────────────────────────── ① 整页渲染 ─────────────────────────── */

test('危机页：仪表盘 / 指标 / 市场压力 / AI 评估 / 情景 / 措施 / 历史趋势全部渲染', () => {
  const html = renderPage(<CrisisPage initialPayload={payload} initialSnapshot={snapshot} initialLastRun={null} />);

  // ① 仪表盘
  assert.ok(html.includes('实时风险仪表盘'), '顶部必须有实时风险仪表盘');
  assert.ok(html.includes('68.4'), '风险分大字要显示（不四舍五入掉小数）');
  assert.ok(html.includes('衰退期'), '阶段徽标按 CRISIS_REGIME_LABELS 显示中文');
  assert.ok(html.includes('crisis-regime-contraction'), '阶段要有风险语义色 class');
  assert.ok(html.includes('72.5%'), '进入衰退/危机的概率要显示百分比');
  assert.ok(html.includes('以防守为主'), '阶段操作基调必须来自 CRISIS_REGIME_GUIDANCE');
  assert.ok(html.includes('扩张 &lt; 35') || html.includes('扩张 < 35'), '要给出风险分分档解释');
  assert.ok(html.includes('港股宏观数据缺失'), '快照 warnings 必须显示（降级不能静默）');
  assert.ok(html.includes('宏观指标按月更新'), '口径 notes 必须可见');

  // ② 指标贡献：按维度分组 + 缺失值如实说
  assert.ok(html.includes('指标贡献'), '必须有指标贡献面板');
  assert.ok(html.includes('增长动能') && html.includes('市场压力'), '指标要按维度分组显示');
  assert.ok(html.includes('制造业 PMI'), '指标名称要显示');
  assert.ok(html.includes('主要驱动'), 'drivers 里的指标要有「主要驱动」标记');
  assert.ok(html.includes('数据缺失：M1 同比本期未披露'), '缺失指标必须写明原因，不能显示成 0');
  assert.ok(html.includes('贡献 9.7 分'), '要显示指标对风险分的贡献');

  // ③ 市场压力
  assert.ok(html.includes('市场压力'), '市场压力区块要显示');
  assert.ok(html.includes('沪深300指数'), '沪深300 指数卡要显示');
  assert.ok(html.includes('盈富基金'), '港股代理 ETF 要显示');
  assert.ok(html.includes('SPY'), '美股代理 ETF 要显示');
  assert.ok(html.includes('代理'), '代理指数必须标注「代理」');
  assert.ok(html.includes('距 52 周高点回撤'), '回撤口径要写清楚');
  assert.ok(html.includes('9.7%'), '回撤数字要显示');

  // ④ 最近一次 AI 评估
  assert.ok(html.includes('最近一次 AI 评估'), '必须有 AI 评估区块');
  assert.ok(html.includes(assessment.title), '评估标题要显示');
  assert.ok(html.includes('md'), '预测正文必须走 Markdown 渲染器');
  assert.ok(html.includes('传导路径'), '传导路径要显示');
  assert.ok(html.includes('下次复核'), '复核时间要显示');

  // ⑤ 情景推演
  assert.ok(html.includes('情景推演'), '必须有情景推演区块');
  assert.ok(html.includes('软着陆') && html.includes('温和衰退') && html.includes('深度危机'), '各档情景都要显示');
  assert.ok(html.includes('crisis-bar'), '情景概率必须有横向条');
  assert.ok(html.includes('合计 100.0% · 校验通过'), '概率合计必须可见并做 ≈100% 校验');

  // ⑥ 应对措施：已触发置顶 + 高亮 + 未触发给触发条件
  assert.ok(html.includes('应对措施'), '必须有应对措施区块');
  assert.ok(html.includes('已触发 1 / 共 3 条'), '措施计数要显示');
  assert.ok(html.includes('is-active'), '已触发措施必须有高亮 class');
  const activeIndex = html.indexOf('把现金比例提到 30%');
  const pendingIndex = html.indexOf('建立每周复核机制');
  assert.ok(activeIndex > 0 && pendingIndex > activeIndex, '已触发措施必须排在未触发措施之前');
  assert.ok(html.includes('触发条件：风险分 ≥ 55'), '已触发措施也要显示触发条件');
  assert.ok(html.includes('触发条件：回撤 ≥ 10% · 仅 A股'), '未触发措施要显示阈值 + 限定市场');
  assert.ok(html.includes('现金占组合 ≥30%'), '量化目标要显示');
  assert.ok(html.includes('保留至少一个月的应急现金'), '护栏要显示');

  // ⑦ 历史 + 趋势
  assert.ok(html.includes('历史评估与风险分趋势'), '必须有历史与趋势区块');
  assert.ok(html.includes('2026Q3 危机雷达'), '历史评估列表要显示');
  assert.ok(html.includes('风险分（实线）'), '趋势图要有说明');
  assert.ok(/class="chart chart-md"/.test(html), '趋势点足够时必须渲染 EChart');
});

/* ───────────────────────── ② 降级 / 空态 ───────────────────────── */

test('危机页：从未评估时给引导文案与 AI 入口，不白屏', () => {
  const emptyPayload: CrisisPayload = { latest: null, history: [], trend: [], warnings: [], updatedAt: '2026-10-31T00:00:00+08:00' };
  const html = renderPage(<CrisisPage initialPayload={emptyPayload} initialSnapshot={null} initialLastRun={null} />);
  assert.ok(html.includes('尚未进行危机评估'), '空态必须给「尚未进行危机评估」引导');
  assert.ok(html.includes('AI 危机预测'), '空态必须提供 AI 危机预测按钮');
  assert.ok(html.includes('历史评估与风险分趋势'), '空态也要有历史区块骨架');
  assert.ok(html.includes('趋势点不足'), '趋势点不足时隐藏图表并说明');
  assert.ok(!/class="chart chart-md"/.test(html), '没有趋势时不得渲染空图表');
});

test('危机页：实时快照缺失时回退到最近一次评估的冻结快照，并明确标注', () => {
  const html = renderPage(<CrisisPage initialPayload={payload} initialSnapshot={null} />);
  assert.ok(html.includes('冻结快照（非实时）'), '回退到 latest.snapshot 时必须标注冻结快照');
  assert.ok(html.includes('68.4'), '冻结快照仍要显示风险分');
  assert.ok(html.includes('软着陆'), '评估区块不受快照缺失影响');
});

test('危机页：历史详情可注入渲染（点击历史加载的同一组件）', () => {
  const html = renderPage(<CrisisPage initialPayload={payload} initialSnapshot={snapshot} initialDetail={assessment} />);
  assert.ok(html.includes('crisis-history-detail'), '历史详情容器要渲染');
  assert.ok(html.includes('已触发措施 1/3'), '历史详情要显示当时的措施触发数');
  assert.ok(html.includes('md'), '历史详情正文必须走 Markdown 渲染器');
});

/* ───────────────────────── ③ crisisView 纯函数 ───────────────────────── */

test('crisisView：风险分 / 概率 / 方向 / 阶段的格式化与夹紧', () => {
  assert.equal(scorePercent(68.4), 68.4);
  assert.equal(scorePercent(-5), 0, '负数夹到 0');
  assert.equal(scorePercent(120), 100, '越界夹到 100');
  assert.equal(scorePercent(null), 0);
  assert.equal(scorePercent(Number.NaN), 0);
  assert.equal(clampPercent(42), 42);
  assert.ok(Math.abs(probabilityPercent(0.725) - 72.5) < 1e-9);
  assert.equal(probabilityPercent(1.5), 100, '概率越界夹紧，避免撑破卡片');
  assert.equal(formatProbability(0.725), '72.5%');
  assert.equal(formatProbability(0.5, 0), '50%');
  assert.equal(formatProbability(null), '—', '缺失概率不能显示成 0%');
  assert.equal(formatScore(68.44), '68.4');
  assert.equal(formatScore(null), '—');

  assert.equal(regimeTone('crisis'), 'crisis');
  assert.equal(regimeTone('shortage'), 'expansion', '未知阶段回落到中性色');
  assert.equal(regimeLabel('contraction'), '衰退期');
  assert.equal(regimeLabel(null), '阶段未知');
  assert.ok(regimeGuidance('contraction').includes('防守'), '阶段基调来自 CRISIS_REGIME_GUIDANCE');
  assert.ok(regimeGuidance(null).includes('尚未评估'));

  assert.equal(signalDirectionLabel('up'), '上行');
  assert.equal(signalDirectionLabel('down'), '下行');
  assert.equal(signalDirectionLabel('flat'), '持平');
  assert.equal(signalDirectionLabel('unknown'), '未知');
  assert.equal(signalDirectionIcon('down'), '▼');

  assert.equal(signalValueText({ value: 48.6, unit: '' }), '48.6');
  assert.equal(signalValueText({ value: null, unit: '%' }), '数据缺失');
  assert.ok(Math.abs(signalRiskPercent({ risk: 0.62 }) - 62) < 1e-9);
  assert.equal(categoryLabel('growth'), '增长动能');
  assert.equal(categoryLabel('unknown'), 'unknown', '未知维度原样返回');
  assert.deepEqual(CRISIS_CATEGORY_ORDER, ['growth', 'inflation', 'liquidity', 'market', 'global']);

  assert.equal(drawdownText({ drawdownPct: 9.7 }), '9.7%');
  assert.equal(ma200DeviationText({ ma200DeviationPct: -6.2 }), '-6.2%');
  assert.equal(ma200DeviationText({ ma200DeviationPct: 2.3 }), '+2.3%');
  assert.equal(volatilityText({ volatilityPct: 18.3 }), '18.3%');
  assert.ok(thresholdLegend().includes('危机 ≥ 75'));
});

test('crisisView：触发条件 / 情景概率合计 / 风险分变化', () => {
  assert.equal(measureTriggerText({ kind: 'immediate' }), '立即');
  assert.equal(measureTriggerText({ kind: 'manual' }), '人工判断');
  assert.equal(measureTriggerText({ kind: 'score_at_least', threshold: 60 }), '风险分 ≥ 60');
  assert.equal(measureTriggerText({ kind: 'score_at_least' }), '风险分 ≥ 阈值未给出');
  assert.equal(measureTriggerText({ kind: 'drawdown_at_least', threshold: 12.5 }), '回撤 ≥ 12.5%');
  assert.equal(measureTriggerText({ kind: 'score_at_least', threshold: 55, market: 'HK', note: '仅港股持仓' }), '风险分 ≥ 55 · 仅 港股 · 仅港股持仓');
  assert.equal(measureTriggerText(assessment.measures[1]), '回撤 ≥ 10% · 仅 A股');

  assert.equal(measurePriorityLabel(1), '立即执行');
  assert.equal(measurePriorityLabel(2), '条件触发');
  assert.equal(measurePriorityLabel(9), '优先级未知');
  assert.equal(measureCategoryLabel('cash'), '现金与流动性');

  assert.equal(scenarioShare(0.5), 50);
  assert.equal(scenarioSum(assessment.scenarios), 100);
  assert.ok(scenarioSumOk(100));
  assert.ok(scenarioSumOk(92));
  assert.ok(!scenarioSumOk(85), '±10% 之外判为偏离');
  assert.ok(scenarioSumText(assessment.scenarios).includes('校验通过'));
  assert.equal(scenarioSumText([{ probability: 0.5 }, { probability: 0.3 }]), '合计 80.0% · 偏离 100%（100%±10%）');
  assert.equal(scenarioSum([]), 0);

  assert.equal(scoreChangeText(3.24), '+3.2 分');
  assert.equal(scoreChangeText(-2), '-2 分');
  assert.equal(scoreChangeText(0), '持平', '0 是「与上次持平」，不是缺失');
  assert.equal(scoreChangeText(null), '—', '没有上一次评估要显示 —');
  assert.equal(scoreChangeTone(3.2), 'pos', '风险上升用警示色');
  assert.equal(scoreChangeTone(-1), 'neg');
  assert.equal(scoreChangeTone(null), 'flat');
});

test('crisisView：已触发措施置顶、按 priority 升序，且不原地修改入参', () => {
  const pendingFirst = [
    { ...assessment.measures[2], id: 'p3', active: false, priority: 3 as const },
    { ...assessment.measures[0], id: 'p1', active: true, priority: 1 as const },
    { ...assessment.measures[1], id: 'p2', active: true, priority: 2 as const },
    { ...assessment.measures[2], id: 'p0', active: false, priority: 1 as const },
  ];
  const before = pendingFirst.map((measure) => measure.id);
  const sorted = sortMeasures(pendingFirst);
  assert.deepEqual(
    sorted.map((measure) => measure.id),
    ['p1', 'p2', 'p0', 'p3'],
    'active 置顶；同 active 状态下 priority 升序；同级按标题排序',
  );
  assert.deepEqual(pendingFirst.map((measure) => measure.id), before, '不得原地修改入参数组');
  assert.equal(countActiveMeasures(pendingFirst), 2);
});

/* ───────────────────────── ④ 接线契约 ───────────────────────── */

test('危机前端接线：client / entity 文案 / Dashboard / 定时任务 / settingsDraft', () => {
  const client = readSource('api', 'client.ts');
  assert.ok(/crisis:\s*\{/.test(client), 'client 必须有 api.crisis 域');
  assert.ok(client.includes("request<CrisisPayload>('/crisis')"), '必须实现 GET /api/crisis');
  assert.ok(client.includes('/crisis/snapshot'), '必须实现快照接口');
  assert.ok(client.includes('force'), '快照接口必须支持 force 刷新');
  assert.ok(client.includes("request<CrisisAssessment>(`/crisis/${encodeURIComponent(id)}`)"), '必须实现详情接口');
  assert.ok(client.includes("method: 'DELETE'"), '必须实现删除接口');
  assert.ok(client.includes('/crisis/analyze/last'), '必须实现最近一次运行接口');
  assert.ok(client.includes("'/crisis/analyze'"), '必须保留 AI 分析入口路径');

  const activity = readSource('api', 'agentActivity.tsx');
  assert.ok(/AGENT_ENTITY_LABELS/.test(activity), 'agentActivity 必须导出实体文案表');
  assert.ok(/crisis:\s*'危机评估'/.test(activity), 'entity 文案必须补 crisis → 危机评估');
  assert.ok(/agentEntityLabel/.test(activity), '必须提供 agentEntityLabel() 供面板/页面复用');

  const dashboard = readSource('pages', 'Dashboard.tsx');
  assert.ok(/payload\?\.crisis/.test(dashboard), 'Dashboard 必须从 payload.crisis 读，且容忍缺字段');
  assert.ok(dashboard.includes('危机风险'), 'Dashboard 必须有危机风险小卡');
  assert.ok(dashboard.includes('尚未进行危机评估'), 'crisis 为 null / undefined 时必须显示「尚未进行危机评估」');
  assert.ok(dashboard.includes('to="/crisis"'), '小卡必须能跳转 /crisis');
  assert.ok(dashboard.includes('regimeLabel(') && dashboard.includes('formatProbability('), '小卡文案必须复用 crisisView 同口径');

  const schedules = readSource('pages', 'SettingsSchedules.tsx');
  assert.ok(schedules.includes('经济危机预测'), '定时任务编辑必须有「经济危机预测」复选框');
  assert.ok(schedules.includes('runCrisisAnalysis'), '复选框必须绑定 runCrisisAnalysis');
  assert.ok(/依赖 LLM|轻量/.test(schedules), '说明文字要写清依赖 LLM 且比其它步骤轻量');

  const draft = readSource('pages', 'settingsDraft.ts');
  assert.ok(/runCrisisAnalysis:\s*boolean/.test(draft), '草稿模型必须含 runCrisisAnalysis');
  assert.ok(/runCrisisAnalysis:\s*DEFAULT_SCHEDULE_TASK\.runCrisisAnalysis === true/.test(draft), '新建任务默认关（false）');
  assert.ok(/runCrisisAnalysis:\s*task\.runCrisisAnalysis === true/.test(draft), '老任务缺字段按 false 处理');
  assert.ok(/runCrisisAnalysis:\s*draft\.runCrisisAnalysis/.test(draft), '保存时必须原样下发');
});

test('危机前端样式：crisis-* 类只追加在末尾，且窄屏不溢出', () => {
  const styles = readSource('styles.css');
  for (const className of [
    '.crisis-hero',
    '.crisis-gauge',
    '.crisis-score',
    '.crisis-regime-expansion',
    '.crisis-regime-crisis',
    '.crisis-signal-grid',
    '.crisis-index-grid',
    '.crisis-scenario',
    '.crisis-bar',
    '.crisis-measure.is-active',
    '.crisis-history-row',
    '.crisis-mini',
  ]) {
    assert.ok(styles.includes(className), `styles.css 缺少 ${className}`);
  }
  assert.ok(styles.includes('overflow-wrap: anywhere'), '大字号数字 / 长文案必须可换行');
  assert.ok(styles.includes('minmax(min(100%,'), '栅格必须用 minmax(min(100%, Npx), 1fr)，窄屏不溢出');
  assert.ok(styles.includes('@media (max-width: 640px)'), '必须有 ≤640 断点');
  assert.ok(styles.includes('@media (max-width: 420px)'), '必须有 ≤420 断点');
  // 追加在文件末尾：crisis 段落必须出现在既有 prefers-reduced-motion 块之后，不改既有规则。
  assert.ok(styles.lastIndexOf('.crisis-hero') > styles.indexOf('prefers-reduced-motion'), 'crisis 样式必须追加在文件末尾');
});