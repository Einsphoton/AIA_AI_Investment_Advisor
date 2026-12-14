/**
 * 经济危机预测流水线（Crisis Radar · ARCHITECTURE.md §4.3）。
 *
 * 与「资产/标的/打新」不同，这条流水线的**数据由确定性引擎预取**：
 * `services/crisis.ts#computeCrisisSnapshot` 把宏观指标 + 市场压力代理算成 0-100 风险分与
 * 阶段/概率，本模块只负责把它和**用户自己的敞口事实**（持仓、现金预算、投资性格、
 * 上次评估）拼成 goal 交给共享 Agent Loop；模型用 `save_crisis_assessment` 写回，
 * 而快照 / score / regime / active / runId 由工具层服务端覆盖 —— 模型改不了分数。
 *
 * 关键取舍：
 *   · 快照失败**不抛**：降级为 `emptyCrisisSnapshot([原因])` 继续跑（ARCHITECTURE §5
 *     「降级可观测」），模型必须写「数据缺失：…」，而不是整条流水线失败；
 *   · 危机阶段排在「投资建议」之前（见 services/advice.ts 的 runFullPipeline），
 *     这样建议阶段能看到最新风险档位；
 *   · 历史评估只增不改：goal 里带上次评估的分数/阶段/概率，便于写「风险分较上次 ±X」。
 *
 * Owner: agent-engine.
 */
import {
  CRISIS_REGIME_LABELS,
  INSTRUMENT_TYPE_LABELS,
  MARKET_LABELS,
  PERSONA_MAP,
  type AgentRun,
  type CrisisSnapshot,
  type Market,
} from '@aia/shared';
import type { CrisisAssessmentRow } from '../types/models.js';
import type { Repo } from '../types/repo.js';
import { budgetLine, computeBudgetStatus } from '../agent/budget.js';
import { estimateTokens } from '../agent/context.js';
import { fitIndex, goalBudget } from '../agent/request-budget.js';
import { compactHolding, transactionsByAsset, round } from '../agent/positions.js';
import { safeSettings, trimForPrompt, type PipelineContext } from './analytics.js';
import { computeCrisisSnapshot, emptyCrisisSnapshot } from './crisis.js';

/** 预取快照失败时使用的降级说明（写进 warnings，模型必须如实转述）。 */
function fallbackSnapshot(reason: string): CrisisSnapshot {
  return emptyCrisisSnapshot([`危机快照预取失败：${reason}`]);
}

/** 提示词里的快照：保留全部可引用字段，去掉展示用冗余（token 优先）。 */
function compactSnapshotForPrompt(snapshot: CrisisSnapshot): Record<string, unknown> {
  return {
    asOf: snapshot.asOf,
    score: snapshot.score,
    regime: snapshot.regime,
    regimeLabel: CRISIS_REGIME_LABELS[snapshot.regime] ?? snapshot.regime,
    probability: snapshot.probability,
    horizonMonths: snapshot.horizonMonths,
    thresholds: snapshot.thresholds,
    drivers: snapshot.drivers,
    signals: snapshot.signals.map((signal) => ({
      id: signal.id,
      label: signal.label,
      category: signal.category,
      value: signal.value,
      prevValue: signal.prevValue,
      unit: signal.unit,
      period: signal.period,
      risk: signal.risk,
      contribution: signal.contribution,
      direction: signal.direction,
      note: signal.note,
      source: signal.source,
    })),
    indices: snapshot.indices.map((index) => ({
      label: index.label,
      code: index.code,
      market: index.market,
      proxy: index.proxy,
      price: index.price,
      drawdownPct: index.drawdownPct,
      volatilityPct: index.volatilityPct,
      ma200DeviationPct: index.ma200DeviationPct,
      period: index.period,
      source: index.source,
    })),
    warnings: snapshot.warnings,
    notes: snapshot.notes,
  };
}

/**
 * 用户持仓敞口摘要：按市场 / 类型聚合市值与占比（模型写「组合冲击」只许引用这里的
 * 真实数字；没有持仓时明确给 `holdings: []`，避免模型编造敞口）。
 */
export function compactExposure(repo: Repo): Record<string, unknown> {
  const assets = repo.listAssets();
  const byAsset = transactionsByAsset(repo.listTransactions());
  const holdings = assets
    .map((asset) => compactHolding(asset, byAsset.get(asset.id) ?? []))
    .filter((holding) => !holding.closed);

  const totalMarketValue = round(holdings.reduce((sum, holding) => sum + holding.marketValue, 0));
  const totalCost = round(holdings.reduce((sum, holding) => sum + holding.cost, 0));
  const pctOf = (value: number): number => (totalMarketValue > 0 ? round((value / totalMarketValue) * 100, 1) : 0);

  const groupBy = <K extends string>(key: (holding: (typeof holdings)[number]) => K): Array<{ key: K; marketValue: number; pct: number; count: number }> => {
    const map = new Map<K, { marketValue: number; count: number }>();
    for (const holding of holdings) {
      const k = key(holding);
      const entry = map.get(k) ?? { marketValue: 0, count: 0 };
      entry.marketValue += holding.marketValue;
      entry.count += 1;
      map.set(k, entry);
    }
    return [...map.entries()]
      .map(([k, entry]) => ({ key: k, marketValue: round(entry.marketValue), pct: pctOf(entry.marketValue), count: entry.count }))
      .sort((a, b) => b.marketValue - a.marketValue);
  };

  return {
    持仓数: holdings.length,
    总市值: totalMarketValue,
    总成本: totalCost,
    未实现盈亏: round(totalMarketValue - totalCost),
    未实现盈亏率: totalCost > 0 ? round(((totalMarketValue - totalCost) / totalCost) * 100, 2) : 0,
    按市场: groupBy((holding) => holding.market as Market).map((entry) => ({
      市场: MARKET_LABELS[entry.key] ?? entry.key,
      market: entry.key,
      市值: entry.marketValue,
      占比: entry.pct,
      持仓数: entry.count,
    })),
    按类型: groupBy((holding) => holding.type).map((entry) => ({
      类型: INSTRUMENT_TYPE_LABELS[entry.key as keyof typeof INSTRUMENT_TYPE_LABELS] ?? entry.key,
      type: entry.key,
      市值: entry.marketValue,
      占比: entry.pct,
      持仓数: entry.count,
    })),
    明细: holdings.map((holding) => ({
      名称: holding.name,
      代码: holding.code,
      market: holding.market,
      type: holding.type,
      市值: holding.marketValue,
      占比: pctOf(holding.marketValue),
      未实现盈亏率: holding.unrealizedPnlPct,
      今日涨跌: holding.dayChangePct,
      优质评估: holding.qualityScore,
      目标价: holding.targetPrice,
      预期收益: holding.expectedReturn,
      持仓逻辑: trimForPrompt(holding.note, 120),
      上次分析结论: trimForPrompt(holding.aiSummary, 160),
    })),
  };
}

/** 上一次危机评估的摘要（用于「风险分较上次 +X」与措施连续性）。 */
export function previousAssessmentSummary(
  repo: Repo,
  snapshot: CrisisSnapshot,
): Record<string, unknown> | null {
  let previous: CrisisAssessmentRow | undefined;
  try {
    previous = repo.getLatestCrisisAssessment();
  } catch {
    // 契约缺失 / 读库失败都不能让这次分析失败：没有上次评估就按「首次评估」写。
    previous = undefined;
  }
  if (!previous) return null;
  return {
    评估时间: previous.createdAt,
    标题: previous.title,
    风险分: previous.score,
    阶段: CRISIS_REGIME_LABELS[previous.regime] ?? previous.regime,
    概率: previous.probability,
    本次较上次风险分变化: round(snapshot.score - previous.score, 1),
    上次复审时间: previous.nextReviewAt,
    上次已触发措施: previous.measures
      .filter((measure) => measure.active)
      .map((measure) => measure.title)
      .slice(0, 5),
  };
}

/**
 * 运行一次「经济危机预测」：预取快照 → 组装 goal（快照 + 敞口 + 预算 + 性格 + 上次评估）
 * → 交给 Agent Loop（kind='crisis-analysis'，只授予 crisis 写权限）。
 */
export async function runCrisisAnalysis(context: PipelineContext): Promise<AgentRun> {
  const preparationStartedAt = Date.now();
  const { repo, agent, logger, sink } = context;

  // 1) 预取确定性快照：失败降级为空快照 + warning，绝不抛（分析仍要能落一次 run）。
  let snapshot: CrisisSnapshot;
  let prefetchNote: string;
  let degraded = false;
  try {
    snapshot = await computeCrisisSnapshot(repo, {});
    if (snapshot.signals.length === 0 && snapshot.warnings.length > 0) {
      // 引擎在「上游全挂」时返回中性 50 分空快照（不缓存、不抛）。这不是正常数据，
      // 必须在提示词里说清楚，否则模型会把 50 分当成「真实的中性风险」来解读。
      degraded = true;
      prefetchNote = `危机快照不可用（上游全部失败，已降级为中性 50 分，不可用于判断）：${snapshot.warnings
        .slice(0, 3)
        .join('；')}。必须在 prediction 里写明「数据缺失：危机快照——上游不可用」，应对措施只能给结构性安排。`;
    } else {
      prefetchNote = '本次已重新抓取上游宏观与指数数据（30 分钟内复用缓存）。';
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    snapshot = fallbackSnapshot(message);
    degraded = true;
    prefetchNote = `快照预取失败，已降级为空快照：${message}`;
    logger.warn(`crisis snapshot prefetch failed: ${message}`);
  }

  const regimeLabel = CRISIS_REGIME_LABELS[snapshot.regime] ?? snapshot.regime;
  logger.info(
    `crisis analysis: score=${snapshot.score} regime=${snapshot.regime} signals=${snapshot.signals.length} warnings=${snapshot.warnings.length} degraded=${degraded}`,
  );

  // 2) 用户侧事实：敞口 / 预算 / 性格 / 上次评估。
  let exposure: Record<string, unknown>;
  try {
    exposure = compactExposure(repo);
  } catch (error) {
    exposure = { 错误: `持仓敞口读取失败：${error instanceof Error ? error.message : String(error)}` };
  }
  let budgetLines: string[] = [];
  try {
    budgetLines = computeBudgetStatus(repo).markets.map((market) => budgetLine(market));
  } catch {
    budgetLines = [];
  }
  const settings = safeSettings(repo);
  const persona = PERSONA_MAP[settings.persona];
  const previous = previousAssessmentSummary(repo, snapshot);

  // 3) goal：数据在下面，方法与约束在系统提示词的 crisis-analysis 指令里。
  const buildGoal = (portfolio: Record<string, unknown>) => [
    '请完成一次「经济危机预测 + 应对措施」评估，并按系统提示词里的六段框架写 prediction，最后调用 save_crisis_assessment 写回。',
    prefetchNote,
    snapshot.score < 35
      ? `注意：当前综合风险分只有 ${snapshot.score}（${regimeLabel}），如果你要给出明显更高的危机概率，必须在正文里说明「为什么快照分数低但概率高」的依据。`
      : `当前综合风险分为 ${snapshot.score}（${regimeLabel}）。`,
    '要求：',
    '1) 先用 get_crisis_indicators 复核快照（可传 refresh:true 强制重算）。下面的预取快照已是工具的真实返回，无需为了拿数字反复调用；若工具返回与下面不一致，以工具返回为准。',
    '2) 所有宏观数值 / 指标读数 / 指数点位只能来自快照或工具（get_macro / get_series / get_news / web_search）返回；快照里 value=null 的指标写「数据缺失：<指标>——<原因>」，绝不用 0 或记忆填充。',
    '3) 预测必须给 2-4 档情景（3/6/12 个月时间窗 + 概率，合计 1±0.1）、推演依据与失效条件；assessment 的 probability 与情景、分数同向。',
    '4) 应对措施 3-12 条，必须可执行、带量化目标（target）与触发条件（trigger）。能力边界：只支持买卖股票 / ETF / 场外基金，期权只能卖出（covered call / cash secured put）；**不能建议买入 Put、开空、加杠杆、融资融券或期货**。优先写：提高现金比例、单市场仓位上限、分批节奏、暂停定投、预算冻结、卖出高波动/高估值持仓、用已持有股票做覆盖式卖 Call。',
    '5) 组合冲击必须引用下面的真实持仓敞口与预算数字（按市场/类型占比）；没有持仓就写「当前无持仓，措施以现金与预算管理为主」。',
    previous
      ? '6) 上次评估摘要见下：请在正文里说明本次风险分/概率相对上次的变化方向与原因。'
      : '6) 这是首次危机评估：请说明后续复审节奏（nextReviewAt，建议 2-4 周内）。',
    '7) 写回时 scenarios 概率合计须为 1±0.1、measures 3-12 条，工具会机械校验；报错请按 error.message 指出的字段改正后重试。服务端会覆盖 snapshot / score / regime / measures[].active / runId，不要试图自己填这些字段。',
    '',
    '【本次预取的危机快照 JSON】',
    JSON.stringify(compactSnapshotForPrompt(snapshot)),
    '',
    '【用户持仓敞口（真实数据，引用时用这些数字）】',
    JSON.stringify(portfolio),
    '',
    `【本月预算】${budgetLines.length > 0 ? budgetLines.join('；') : '未配置预算（视为无明确额度，不要编造可用现金）'}`,
    '',
    `【投资性格】${persona.label}（风险等级 ${persona.riskLevel}/5）：${persona.guidance}`,
    '',
    '【上一次危机评估】',
    previous ? JSON.stringify(previous) : '尚未进行危机评估（本次为首次）。',
  ].join('\n');

  let goal = buildGoal(exposure);
  const limit = goalBudget(repo, 'crisis-analysis', ['crisis']);
  if (estimateTokens(goal) > limit && Array.isArray(exposure.明细)) {
    const { 明细, ...totals } = exposure;
    const room = limit - estimateTokens(buildGoal(totals)) - 24;
    const detail = fitIndex(明细, room, h => [h.market, h.type, h.代码, h.市值, h.未实现盈亏率],
      'get_asset（字段：市场、品种、代码、市值、浮盈亏%）');
    goal = buildGoal({ ...totals, 明细: JSON.parse(detail) });
  }
  const run = await agent.run({
    preparationStartedAt,
    kind: 'crisis-analysis',
    title: 'AI 经济危机预测',
    goal,
    target: `crisis:${snapshot.regime}`,
    sink,
    allowWrites: ['crisis'],
  });
  logger.info(`crisis analysis run ${run.id} finished (${run.status}) after ${run.turns} turns`);
  return run;
}
