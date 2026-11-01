/**
 * 经济危机预测：只读接口（契约见 docs/API.md §14）。
 *
 * Owner: server-core（数据层与只读接口）。
 *
 * 读取的都是**已落库的历史评估**（AI 写回，见 `agent/tools.ts` 的
 * `save_crisis_assessment`）与**确定性指标快照**（`services/crisis.ts`）。
 * 评估是历史事实：本文件不提供「更新评估」的接口，只增、只删。
 *
 * 约定：
 *  - `GET /api/crisis/snapshot` 失败**不返回 500**：上游/引擎异常时给中性 50 分
 *    的空快照 + warnings（与整个仓库「降级可观测」一致），避免危机页整页打不开；
 *  - `/api/crisis/snapshot` 必须注册在 `/api/crisis/:id` 之前（虽然 Fastify 的
 *    静态路由优先匹配，显式排序让语义不依赖框架实现细节）。
 */
import type { FastifyInstance } from 'fastify';

import { CRISIS_HISTORY_LIMIT, type CrisisAssessment, type CrisisPayload, type CrisisSnapshot } from '@aia/shared';

import { notFound } from '../errors.js';
import { getRepo } from '../registry.js';
import { nowIso, safeMessage } from '../db/util.js';
import { computeCrisisSnapshot, emptyCrisisSnapshot } from '../services/crisis.js';
import { toCrisisAssessment, toCrisisAssessmentSummary, toCrisisTrendPoint } from '../services/crisis-store.js';

/** `?force=1|true|yes`（其余一律 false，不因为随手传个值就绕过缓存打上游）。 */
function isTruthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value !== 'string') return false;
  const text = value.trim().toLowerCase();
  return text === '1' || text === 'true' || text === 'yes';
}

export async function registerCrisisRoutes(app: FastifyInstance): Promise<void> {
  /* ── 已落库的评估 + 趋势（新 → 旧） ──────────────────────────────────── */

  app.get('/api/crisis', async (): Promise<CrisisPayload> => {
    const repo = getRepo();
    const latest = repo.getLatestCrisisAssessment();
    // 历史列表与趋势用同一批（默认 30 条）行，避免两处口径/排序不一致。
    const rows = repo.listCrisisAssessments({ limit: CRISIS_HISTORY_LIMIT });
    return {
      latest: latest ? toCrisisAssessment(latest) : null,
      history: rows.map(toCrisisAssessmentSummary),
      trend: rows.map(toCrisisTrendPoint),
      warnings: [],
      updatedAt: nowIso(),
    };
  });

  /* ── 实时确定性快照（30 分钟缓存，?force=1 跳过缓存） ───────────────────── */

  // 注意：必须排在 `/api/crisis/:id` 之前，否则 `snapshot` 会被当成评估 id。
  app.get('/api/crisis/snapshot', async (request): Promise<CrisisSnapshot> => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    try {
      return await computeCrisisSnapshot(getRepo(), { force: isTruthyFlag(query.force) });
    } catch (error) {
      // 降级而不是 500：指标引擎/上游数据源失败时，页面仍要能展示「不可判断」
      // 与失败原因（emptyCrisisSnapshot 给中性 50 分，绝不伪装成 0 风险）。
      return emptyCrisisSnapshot([`危机指标计算失败：${safeMessage(error)}`]);
    }
  });

  /* ── 单条评估详情 ──────────────────────────────────────────────────────── */

  app.get<{ Params: { id: string } }>('/api/crisis/:id', async (request): Promise<CrisisAssessment> => {
    const repo = getRepo();
    const row = repo.getCrisisAssessment(request.params.id);
    if (!row) throw notFound(`危机评估不存在：${request.params.id}`);
    return toCrisisAssessment(row);
  });

  /* ── 删除一条历史评估（评估是历史事实，没有 update） ─────────────────────── */

  app.delete<{ Params: { id: string } }>('/api/crisis/:id', async (request): Promise<{ ok: true; id: string }> => {
    const repo = getRepo();
    const row = repo.getCrisisAssessment(request.params.id);
    if (!row) throw notFound(`危机评估不存在：${request.params.id}`);
    repo.deleteCrisisAssessment(row.id);
    return { ok: true, id: row.id };
  });
}