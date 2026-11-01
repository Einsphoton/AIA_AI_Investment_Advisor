/**
 * 经济危机预测的展示口径（/crisis 页与 Dashboard 风险小卡共用）— owner: crisis-web.
 *
 * 拆出来的原因与 `ipoView.ts` 相同：危机页与 Dashboard 都要回答「现在多危险、
 * 概率多大、哪些措施已经触发」，两边必须用同一套格式化与同一套颜色语义，
 * 否则同一份评估在 Dashboard 显示「+3.2」、在危机页显示「+3.20 分」，用户就没法比。
 *
 * 颜色语义（重要）：
 *   · 阶段色 = **风险语义**（扩张绿 → 危机红），不是行情红涨绿跌；
 *   · 风险分变化 = 正数（风险上升）用 `--pos`（红，警示），负数（风险下降）用 `--neg`（绿）；
 *     这里刻意复用现有 token，但不要把它当成「涨跌」来理解。
 *
 * 所有函数都是纯函数，不依赖 React / DOM，可单测（见 crisis-web.test.tsx）。
 */
import {
  CRISIS_MEASURE_CATEGORY_LABELS,
  CRISIS_MEASURE_PRIORITY_LABELS,
  CRISIS_REGIME_GUIDANCE,
  CRISIS_REGIME_LABELS,
  CRISIS_SIGNAL_CATEGORY_LABELS,
  CRISIS_THRESHOLDS,
  CRISIS_TRIGGER_LABELS,
  MARKET_LABELS,
} from '@aia/shared';
import type {
  CrisisIndexStress,
  CrisisMeasure,
  CrisisMeasureTrigger,
  CrisisRegime,
  CrisisScenario,
  CrisisSignal,
  CrisisSignalCategory,
} from '@aia/shared';
import { fmtNum } from '../format';

/** 阶段顺序：徽标 / 分档解释 / 颜色都按这个顺序。 */
export const CRISIS_REGIME_ORDER: CrisisRegime[] = ['expansion', 'slowdown', 'contraction', 'crisis'];

/** 指标维度顺序（与 `CRISIS_CATEGORY_WEIGHTS` 的声明顺序一致）。 */
export const CRISIS_CATEGORY_ORDER: CrisisSignalCategory[] = ['growth', 'inflation', 'liquidity', 'market', 'global'];

/**
 * 把任意数值夹到 0-100。
 *
 * 用途：风险分 / 概率条宽度 / 贡献条。上游偶尔给出越界值（例如概率 > 1），
 * 直接乘进 `width: %` 会让元素撑破卡片，所以展示层统一夹紧，但**原始数字照原样显示**。
 */
export function clampPercent(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** 综合风险分（0-100）→ 进度条百分比（夹紧，坏值当 0）。 */
export function scorePercent(score: number | null | undefined): number {
  return clampPercent(score);
}

/** 概率（0-1）→ 百分比数值（0-100，夹紧）。 */
export function probabilityPercent(probability: number | null | undefined): number {
  if (typeof probability !== 'number' || !Number.isFinite(probability)) return 0;
  return clampPercent(probability * 100);
}

/** 阶段 → CSS tone 后缀（`crisis-regime-{tone}`）。未知阶段回落到扩张（中性）。 */
export function regimeTone(regime: CrisisRegime | string | null | undefined): string {
  return regime === 'slowdown' || regime === 'contraction' || regime === 'crisis' ? regime : 'expansion';
}

/** 阶段中文名；未知值原样返回，绝不显示 `undefined`。 */
export function regimeLabel(regime: CrisisRegime | string | null | undefined): string {
  if (!regime) return '阶段未知';
  return CRISIS_REGIME_LABELS[regime as CrisisRegime] ?? String(regime);
}

/** 阶段一句话操作基调（Dashboard 小卡与危机页顶部共用）。 */
export function regimeGuidance(regime: CrisisRegime | string | null | undefined): string {
  if (!regime) return '尚未评估，无法给出操作基调。';
  return CRISIS_REGIME_GUIDANCE[regime as CrisisRegime] ?? '阶段未知，按「控制仓位、保留现金」的保守口径处理。';
}

/**
 * 概率（0-1）→ `72.5%`；缺失/非有限值 → `—`。
 *
 * 不把缺失显示成 0%：0% 是「几乎不会发生」的强判断，与「没算出来」完全不同。
 */
export function formatProbability(probability: number | null | undefined, digits = 1): string {
  if (typeof probability !== 'number' || !Number.isFinite(probability)) return '—';
  return `${probabilityPercent(probability).toFixed(digits)}%`;
}

/** 风险分展示：保留 1 位小数（`68.4`）；缺失 → `—`。 */
export function formatScore(score: number | null | undefined, digits = 1): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '—';
  return fmtNum(score, digits);
}

/** 指标方向 → 中文（`上行/下行/持平/未知`）。 */
export function signalDirectionLabel(direction: CrisisSignal['direction'] | string | null | undefined): string {
  switch (direction) {
    case 'up':
      return '上行';
    case 'down':
      return '下行';
    case 'flat':
      return '持平';
    default:
      return '未知';
  }
}

/** 指标方向 → 图标（与文字成对出现，避免只靠颜色/箭头表达）。 */
export function signalDirectionIcon(direction: CrisisSignal['direction'] | string | null | undefined): string {
  switch (direction) {
    case 'up':
      return '▲';
    case 'down':
      return '▼';
    case 'flat':
      return '→';
    default:
      return '·';
  }
}

/** 指标值 + 单位；缺失值如实写「数据缺失」，绝不当成 0。 */
export function signalValueText(signal: Pick<CrisisSignal, 'value' | 'unit'>): string {
  if (signal.value === null || !Number.isFinite(signal.value)) return '数据缺失';
  const digits = Math.abs(signal.value) >= 100 ? 0 : Math.abs(signal.value) >= 10 ? 1 : 2;
  return `${fmtNum(signal.value, digits)}${signal.unit ?? ''}`;
}

/** 单条指标的风险条宽度（0-100）。`risk` 契约是 0-1。 */
export function signalRiskPercent(signal: Pick<CrisisSignal, 'risk'>): number {
  if (!Number.isFinite(signal.risk)) return 0;
  return clampPercent(signal.risk * 100);
}

/** 指标对综合分的贡献文案（`12.4 分`）。 */
export function contributionText(signal: Pick<CrisisSignal, 'contribution'>): string {
  if (!Number.isFinite(signal.contribution)) return '—';
  return `${fmtNum(signal.contribution, 1)} 分`;
}

/** 维度权重文案（`28%`）。 */
export function categoryWeightText(weight: number | null | undefined): string {
  if (typeof weight !== 'number' || !Number.isFinite(weight)) return '—';
  return `${fmtNum(weight * 100, 0)}%`;
}

/** 指标维度标签；未知维度原样返回。 */
export function categoryLabel(category: CrisisSignalCategory | string): string {
  // `CRISIS_SIGNAL_CATEGORY_LABELS` 的键是受控联合类型；这里按 string 索引做一次安全回退。
  return (CRISIS_SIGNAL_CATEGORY_LABELS as Record<string, string>)[category] ?? String(category);
}

/** 应对措施优先级标签（1 立即执行 / 2 条件触发 / 3 结构性安排）。 */
export function measurePriorityLabel(priority: CrisisMeasure['priority'] | number): string {
  if (priority === 1 || priority === 2 || priority === 3) return CRISIS_MEASURE_PRIORITY_LABELS[priority];
  return '优先级未知';
}

/** 应对措施类别标签。 */
export function measureCategoryLabel(category: CrisisMeasure['category'] | string): string {
  return CRISIS_MEASURE_CATEGORY_LABELS[category as CrisisMeasure['category']] ?? String(category);
}

/**
 * 触发条件文案：`CRISIS_TRIGGER_LABELS` + threshold + 限定市场 + 备注。
 *
 * 已触发的措施也要显示触发条件 —— 用户需要知道「为什么它现在算触发」，
 * 而不是只看到一个「已触发」徽标。条件缺失时如实写「阈值未给出」。
 */
export function measureTriggerText(measure: Pick<CrisisMeasure, 'trigger'> | CrisisMeasureTrigger): string {
  const trigger = 'trigger' in measure ? measure.trigger : measure;
  if (!trigger || !trigger.kind) return '触发条件未知';
  const label = CRISIS_TRIGGER_LABELS[trigger.kind] ?? String(trigger.kind);
  const parts: string[] = [];
  if (trigger.kind === 'score_at_least') {
    parts.push(typeof trigger.threshold === 'number' ? `${label} ${fmtNum(trigger.threshold, 0)}` : `${label} 阈值未给出`);
  } else if (trigger.kind === 'drawdown_at_least') {
    parts.push(
      typeof trigger.threshold === 'number' ? `${label} ${fmtNum(trigger.threshold, 1)}%` : `${label} 阈值未给出`,
    );
  } else {
    parts.push(label);
  }
  if (trigger.market) parts.push(`仅 ${MARKET_LABELS[trigger.market] ?? trigger.market}`);
  if (trigger.note) parts.push(trigger.note);
  return parts.join(' · ');
}

/** 单档情景的概率条宽度（0-100）。 */
export function scenarioShare(probability: number | null | undefined): number {
  return probabilityPercent(probability);
}

/** 情景概率合计（0-100，1 位小数）；空数组 = 0。 */
export function scenarioSum(scenarios: Pick<CrisisScenario, 'probability'>[]): number {
  const sum = scenarios.reduce((total, item) => {
    const value = probabilityPercent(item.probability);
    return total + (Number.isFinite(value) ? value : 0);
  }, 0);
  return Math.round(sum * 10) / 10;
}

/** 概率合计是否在 100% ± 10% 容差内（与服务端保存校验同一口径）。 */
export function scenarioSumOk(sum: number, tolerance = 10): boolean {
  return Number.isFinite(sum) && Math.abs(sum - 100) <= tolerance;
}

/** 概率合计校验文案：`合计 98.0% · 校验通过（100%±10%）`。 */
export function scenarioSumText(scenarios: Pick<CrisisScenario, 'probability'>[], tolerance = 10): string {
  const sum = scenarioSum(scenarios);
  const ok = scenarioSumOk(sum, tolerance);
  return `合计 ${sum.toFixed(1)}% · ${ok ? '校验通过' : '偏离 100%'}（100%±${tolerance}%）`;
}

/**
 * 风险分变化文案（`scoreChange`：正数 = 风险上升）。
 *
 * `0` 是真实的「与上次持平」，必须和 `null`（没有上一次评估）区分开。
 */
export function scoreChangeText(change: number | null | undefined): string {
  if (typeof change !== 'number' || !Number.isFinite(change)) return '—';
  if (Math.abs(change) < 0.05) return '持平';
  return `${change > 0 ? '+' : ''}${fmtNum(change, 1)} 分`;
}

/**
 * 风险分变化的颜色 tone。
 *
 * 正数 = 风险上升 → `pos`（红，警示）；负数 = 风险下降 → `neg`（绿）；持平/未知 → `flat`。
 * 复用 A 股 token 只是为了避免再造一套颜色，语义请按「风险」而不是「涨跌」理解。
 */
export function scoreChangeTone(change: number | null | undefined): 'pos' | 'neg' | 'flat' {
  if (typeof change !== 'number' || !Number.isFinite(change) || Math.abs(change) < 0.05) return 'flat';
  return change > 0 ? 'pos' : 'neg';
}

/**
 * 应对措施排序（导出以便单测）：**已触发的置顶**，其次按 priority 升序，再按标题稳定排序。
 *
 * 不原地修改入参数组（React state 不能被悄悄改写）。没有 `active` 字段的老数据按待触发处理。
 */
export function sortMeasures(measures: CrisisMeasure[]): CrisisMeasure[] {
  const rank = (measure: CrisisMeasure): number => (measure.active === true ? 0 : 1);
  const priority = (measure: CrisisMeasure): number => (measure.priority === 1 ? 1 : measure.priority === 2 ? 2 : 3);
  return [...measures].sort((left, right) => {
    const byActive = rank(left) - rank(right);
    if (byActive !== 0) return byActive;
    const byPriority = priority(left) - priority(right);
    if (byPriority !== 0) return byPriority;
    return String(left.title ?? '').localeCompare(String(right.title ?? ''), 'zh-Hans-CN');
  });
}

/** 已触发措施条数。 */
export function countActiveMeasures(measures: CrisisMeasure[]): number {
  return measures.filter((measure) => measure.active === true).length;
}

/** 分档解释：`扩张 < 35 · 放缓 < 55 · 衰退 < 75 · 危机 ≥ 75`。 */
export function thresholdLegend(thresholds = CRISIS_THRESHOLDS): string {
  return `扩张 < ${fmtNum(thresholds.slowdown, 0)} · 放缓 < ${fmtNum(thresholds.contraction, 0)} · 衰退 < ${fmtNum(
    thresholds.crisis,
    0,
  )} · 危机 ≥ ${fmtNum(thresholds.crisis, 0)}`;
}

/* ─────────────────────────── 市场压力（代理指数） ─────────────────────────── */

/**
 * 回撤文案。契约里 `drawdownPct` 是**正数 = 回撤幅度**，所以这里显示成
 * `12.3%（距 52 周高点）` 而不是 `-12.3%` —— 避免用户把它当成当日涨跌。
 */
export function drawdownText(index: Pick<CrisisIndexStress, 'drawdownPct'>): string {
  if (!Number.isFinite(index.drawdownPct)) return '—';
  return `${fmtNum(Math.abs(index.drawdownPct), 1)}%`;
}

/** 均线偏离文案（带符号，正 = 在均线上方）。 */
export function ma200DeviationText(index: Pick<CrisisIndexStress, 'ma200DeviationPct'>): string {
  if (!Number.isFinite(index.ma200DeviationPct)) return '—';
  const value = index.ma200DeviationPct;
  return `${value > 0 ? '+' : ''}${fmtNum(value, 1)}%`;
}

/** 波动率文案。 */
export function volatilityText(index: Pick<CrisisIndexStress, 'volatilityPct'>): string {
  if (!Number.isFinite(index.volatilityPct)) return '—';
  return `${fmtNum(index.volatilityPct, 1)}%`;
}