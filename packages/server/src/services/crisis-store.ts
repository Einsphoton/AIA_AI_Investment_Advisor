/**
 * 危机评估：库行 ↔ 线上结构 / Dashboard 小卡的映射。
 *
 * Owner: server-core（数据层只读接口）。
 *
 * 落库的是 `CrisisAssessmentRow`（多一列派生的 `score` / `regime`，便于列表与趋势排序），
 * 对外 API 是 `@aia/shared` 的 `CrisisAssessment`（风险分冻结在 `snapshot` 里）。
 * 读接口（routes/crisis.ts）、Dashboard 风险卡（routes/dashboard.ts）与备份导出
 * （services/backup.ts）共用这里的映射，避免三处各写一套口径。
 */
import {
  CRISIS_REGIMES,
  CRISIS_THRESHOLDS,
  type CrisisMeasure,
  type CrisisRegime,
  type CrisisScenario,
  type CrisisSnapshot,
  type CrisisAssessment,
  type CrisisAssessmentSummary,
  type CrisisTrendPoint,
  type DashboardCrisis,
} from '@aia/shared';

import { round4, toNumber } from '../db/util.js';
import type { CrisisAssessmentRow } from '../types/models.js';

const REGIMES = new Set<string>(CRISIS_REGIMES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const valueText = text(value);
  return valueText === '' ? null : valueText;
}

function toRegime(value: unknown, fallback: CrisisRegime = 'expansion'): CrisisRegime {
  return typeof value === 'string' && REGIMES.has(value) ? (value as CrisisRegime) : fallback;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function toRecordArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter(isRecord) as unknown as T[]) : [];
}

/* ─────────────────────────────── 库行 → 线上 ─────────────────────────────── */

/** `crisis_assessments` 一行 → `CrisisAssessment`（API / 备份线上结构）。 */
export function toCrisisAssessment(row: CrisisAssessmentRow): CrisisAssessment {
  return {
    id: row.id,
    createdAt: row.createdAt,
    runId: row.runId,
    title: row.title,
    snapshot: row.snapshot,
    prediction: row.prediction,
    probability: row.probability,
    scenarios: row.scenarios,
    transmission: row.transmission,
    measures: row.measures,
    confidence: row.confidence,
    sources: row.sources,
    warnings: row.warnings,
    nextReviewAt: row.nextReviewAt,
  };
}

/** 历史列表摘要（不携带正文与快照，列表轮询更轻）。 */
export function toCrisisAssessmentSummary(row: CrisisAssessmentRow): CrisisAssessmentSummary {
  const measures = row.measures ?? [];
  return {
    id: row.id,
    createdAt: row.createdAt,
    runId: row.runId,
    title: row.title,
    score: row.score,
    regime: row.regime,
    probability: row.probability,
    confidence: row.confidence,
    measureCount: measures.length,
    activeMeasureCount: measures.filter((measure) => measure.active === true).length,
  };
}

/** 风险分趋势点（与 history 同序：新 → 旧）。 */
export function toCrisisTrendPoint(row: CrisisAssessmentRow): CrisisTrendPoint {
  return {
    at: row.createdAt,
    score: row.score,
    probability: row.probability,
    regime: row.regime,
  };
}

/**
 * Dashboard 危机风险卡。
 *
 * `scoreChange` 是最近一次与**上一次**评估的差值（正 = 风险上升）；没有上一次评估
 * 时为 null（不能拿 0 冒充「持平」，那样界面会显示一个假的趋势）。
 */
export function toDashboardCrisis(
  latest: CrisisAssessmentRow,
  previous: CrisisAssessmentRow | null,
): DashboardCrisis {
  const measures = latest.measures ?? [];
  return {
    assessmentId: latest.id,
    title: latest.title,
    createdAt: latest.createdAt,
    score: latest.score,
    regime: latest.regime,
    probability: latest.probability,
    nextReviewAt: latest.nextReviewAt,
    measureCount: measures.length,
    activeMeasureCount: measures.filter((measure) => measure.active === true).length,
    scoreChange: previous ? round4(latest.score - previous.score) : null,
  };
}

/* ─────────────────────────────── 备份入参 → 库行 ─────────────────────────── */

/**
 * 备份里的 `CrisisAssessment` → `crisis_assessments` 行。
 *
 * 关键点：线上结构**没有**顶层的 `score` / `regime`，两者一律从冻结的 `snapshot`
 * 取（备份恢复后历史趋势才不会与快照脱节）。结构不合法（无 id / 无 snapshot）
 * 的条目返回 null，由调用方计入 `skipped`。
 */
export function crisisAssessmentRowFromPayload(input: unknown, fallbackCreatedAt: string): CrisisAssessmentRow | null {
  if (!isRecord(input)) return null;
  const id = text(input.id).trim();
  if (id === '') return null;
  if (!isRecord(input.snapshot)) return null;
  const snapshot = input.snapshot as unknown as CrisisSnapshot;
  if (!Array.isArray(snapshot.signals) || !Array.isArray(snapshot.indices)) return null;

  const score = toNumber(snapshot.score, toNumber((input as Record<string, unknown>).score));
  const regime = toRegime(snapshot.regime, toRegime((input as Record<string, unknown>).regime));

  return {
    id,
    runId: nullableText(input.runId),
    createdAt: text(input.createdAt) || fallbackCreatedAt,
    title: text(input.title),
    // 冻结快照 + 冗余列，两者在导入时保持同一口径。
    snapshot: { ...snapshot, score, regime, thresholds: isRecord(snapshot.thresholds) ? snapshot.thresholds : CRISIS_THRESHOLDS },
    prediction: text(input.prediction),
    probability: toNumber(input.probability, toNumber(snapshot.probability)),
    scenarios: toRecordArray<CrisisScenario>(input.scenarios),
    transmission: toStringArray(input.transmission),
    measures: toRecordArray<CrisisMeasure>(input.measures),
    confidence: toNumber(input.confidence),
    sources: toStringArray(input.sources),
    warnings: toStringArray(input.warnings),
    nextReviewAt: nullableText(input.nextReviewAt),
    score,
    regime,
  };
}