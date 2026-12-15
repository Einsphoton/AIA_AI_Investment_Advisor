/**
 * AI 投资建议 pipeline (ARCHITECTURE.md §4.3-3).
 *
 * asset analysis → watchlist analysis → crisis analysis → advice, sharing one Agent
 * Loop. Advice creation is budget-gated inside the `create_advice` tool; this module
 * hands the model the holdings, the refreshed watchlist, the live budget status and
 * the latest crisis risk regime.
 *
 * Owner: agent-engine.
 */
import {
  CRISIS_REGIME_LABELS,
  PERSONA_MAP,
  type AgentRun,
  type AgentRunKind,
  type AgentRunSummary,
  type OptionSettings,
  type PaperBook,
} from '@aia/shared';
import { AppError } from '../errors.js';
import type { Repo } from '../types/repo.js';
import { budgetLine, computeBudgetStatus } from '../agent/budget.js';
import { fitIndex, goalBudget } from '../agent/request-budget.js';
import { estimateTokens } from '../agent/context.js';
import { compactHolding, transactionsByAsset, round } from '../agent/positions.js';
import {
  runAssetAnalysis,
  runIpoAnalysis,
  runOptionAdvice,
  runWatchlistAnalysis,
  safeSettings,
  trimForPrompt,
  type PipelineContext,
} from './analytics.js';
import { runCrisisAnalysis } from './crisis-pipeline.js';
import { refreshPaper } from './paper.js';
import { listIpoPayload } from './ipo.js';

export interface FullPipelineOptions {
  skipAsset?: boolean;
  skipWatchlist?: boolean;
  /** 经济危机预测（确定性快照 + AI 情景推演，独立 run kind `crisis-analysis`）。 */
  skipCrisis?: boolean;
  /** 打新分析（新股发行信息刷新 + 是否申购结论）。 */
  skipIpo?: boolean;
  /** 期权卖权阶段（独立 run kind `option-advice`）；还受 `settings.option.runWithPipeline` 控制。 */
  skipOption?: boolean;
  skipAdvice?: boolean;
}

/** 本次流水线实际要执行的阶段（纯函数，便于测试 skipOption × runWithPipeline 的组合）。 */
export interface PipelinePlan {
  asset: boolean;
  watchlist: boolean;
  crisis: boolean;
  ipo: boolean;
  option: boolean;
  advice: boolean;
}

/**
 * 阶段开关的**唯一**判定点。
 *
 * 期权阶段有两道闸门，缺一不可：
 *   · 调用方跳过（定时任务的 `runAdvice=false` 会通过 `mergeTaskFlags` 映射成 `skipOption=true`，
 *     见 services/schedule.ts——刻意不给 ScheduleTask 加独立字段，避免两套开关打架）；
 *   · 全局设置 `settings.option.runWithPipeline` 关掉时整段不跑（用户只想跑股票建议）。
 */
export function planPipeline(
  options: FullPipelineOptions,
  option: Pick<OptionSettings, 'runWithPipeline'>,
): PipelinePlan {
  return {
    asset: !options.skipAsset,
    watchlist: !options.skipWatchlist,
    crisis: !options.skipCrisis,
    ipo: !options.skipIpo,
    option: !options.skipOption && option.runWithPipeline !== false,
    advice: !options.skipAdvice,
  };
}

/**
 * 流水线跑完但有阶段失败。
 *
 * `runFullPipeline` 过去只看「最后一条 run」：中间阶段失败也继续往下跑，最后返回
 * 最后一条（可能成功、也可能失败），定时器无从知道前面已经失败。现在把本轮所有
 * 阶段 run 收集起来，只要有一条 `status='error'` 就抛这个错误：
 *
 *   · `failedRuns` 交给 `services/scheduler.ts` 做「自动续跑」判定与 resume；
 *   · 手工 SSE 入口由 `routes/agent.ts` 转成用户可见的 `error` 事件。
 *
 * 注意：**不**在第一个失败阶段立刻中断 —— 各阶段相互独立（标的/打新/期权），
 * 让其它阶段照常跑完，失败的那一条单独续跑，避免已成功的工作白做。
 */
export class PipelineFailureError extends Error {
  readonly failedRuns: AgentRun[];
  readonly plan: PipelinePlan;

  constructor(failedRuns: AgentRun[], plan: PipelinePlan) {
    const detail = failedRuns
      .map((run) => `${run.title || run.kind}：${run.error ?? '未知错误'}`)
      .join('；');
    const skipped = plan.advice && !failedRuns.some(run => run.kind === 'advice');
    super(`AI 分析未完成：${detail}${skipped ? '；本轮研究不完整，未启动模拟决策' : ''}`);
    this.name = 'PipelineFailureError';
    this.failedRuns = failedRuns;
    this.plan = plan;
  }
}

/** Bounded decision memory: one latest filled buy per still-open symbol. Never replay a
 * pending thesis as a position, and never describe a price move as net portfolio profit. */
export function holdingMemory(book: PaperBook) {
  const open = new Map(book.accounts.flatMap(a => a.positions.map(p => [`${a.market}:${p.type}:${p.code}`, p] as const)));
  const notes = [];
  for (let i = book.orders.length - 1; i >= 0 && notes.length < 8 && open.size; i--) {
    const o = book.orders[i];
    if (o.action !== 'buy' || o.status !== 'filled' || !o.price || !o.filledAt) continue;
    const key = `${o.market}:${o.type}:${o.code}` as const;
    const p = open.get(key);
    if (!p) continue;
    open.delete(key);
    notes.push({ 标的: key, 最近买入: o.filledAt, 成交后价格变化百分比: round((p.price / o.price - 1) * 100, 2),
      原判断: trimForPrompt(o.reason, 90), 反证: trimForPrompt(o.counterEvidence ?? '', 80),
      失效条件: trimForPrompt(o.invalidation ?? '', 80) });
  }
  return notes;
}

/** Runs the 建议生成 pipeline (assumes asset/watchlist analysis already done). */
export async function runAdvice(context: PipelineContext): Promise<AgentRun> {
  const preparationStartedAt = Date.now();
  const { repo, agent, logger, sink } = context;
  const settings = safeSettings(repo);
  const persona = PERSONA_MAP[settings.persona];
  const paper = await refreshPaper(repo, settings.persona);
  if (repo.getSettings().persona !== settings.persona) {
    throw new AppError(409, 'PERSONA_CHANGED', '投资性格已变更，请按新性格重新分析');
  }
  const budget = computeBudgetStatus(repo);
  const assets = repo.listAssets();
  const byAsset = transactionsByAsset(repo.listTransactions());
  const holdings = assets
    .map((asset) => ({ ...compactHolding(asset, byAsset.get(asset.id) ?? []), priceAt: asset.priceAt, aiSummaryAt: asset.aiSummaryAt }))
    .filter((holding) => !holding.closed)
    .map(h => ({ ...h, aiSummary: trimForPrompt(h.aiSummary, 200), note: trimForPrompt(h.note, 100) }));

  // 最近一次危机评估：风险档位是「加不加仓 / 提不提现金」的关键上下文。读库失败或
  // 团队成员尚未部署该契约时按「尚未评估」处理，绝不让建议生成整体失败。
  let crisisLine = '尚未进行危机评估（按常规风险预算执行，不假设任何危机档位）。';
  let crisisMeasures: string[] = [];
  try {
    const latest = repo.getLatestCrisisAssessment();
    if (latest) {
      const regimeLabel = CRISIS_REGIME_LABELS[latest.regime] ?? latest.regime;
      crisisLine =
        `风险分 ${latest.score}（${regimeLabel}），未来 6 个月进入衰退/危机的推算概率 ${Math.round(latest.probability * 100)}%` +
        `，评估于 ${latest.createdAt}${latest.nextReviewAt ? `，下次复审 ${latest.nextReviewAt}` : ''}`;
      crisisMeasures = latest.measures
        .filter((measure) => measure.priority === 1 && measure.active)
        .map((measure) => measure.title)
        .slice(0, 5);
    }
  } catch {
    /* 没有评估 / 读库失败 = 按未评估处理。 */
  }
  const watchlist = repo.listWatchlist().map((item) => ({
    id: item.id,
    name: item.name,
    code: item.code,
    market: item.market,
    type: item.type,
    price: item.price,
    initialPrice: item.initialPrice,
    qualityScore: item.qualityScore,
    targetPrice: item.targetPrice,
    expectedReturn: item.expectedReturn,
    expectedReturnHorizon: item.expectedReturnHorizon,
    thesis: trimForPrompt(item.thesis, 160),
    priceAt: item.priceAt,
    // The full previous conclusion is re-sent on every turn; only its leading
    // judgement matters for advice generation, and 200+ characters of prose per
    // item dominated this goal (see `trimForPrompt` in ./analytics.js).
    aiSummaryAt: item.aiSummaryAt,
    aiSummary: trimForPrompt(item.aiSummary, 240),
  }));


  // 打新结论（是否申购/建议股数）会占用当月同一市场的预算，因此必须让建议生成看到：
  // 打了新就意味着当月可用现金变少，两者不能各算各的。
  const ipo = listIpoPayload(repo, { limit: 20 }).items
    .filter((item) => item.status !== 'listed' || item.subscription)
    .map((item) => ({
      code: item.code,
      name: item.name,
      market: item.market,
      status: item.status,
      申购截止: item.subscribeEnd,
      上市日: item.listingDate,
      发行价: item.issuePrice || item.priceLow,
      建议申购股数: item.suggestedShares,
      打新结论: item.verdict,
      一句话理由: item.verdictReason || null,
      // 胜率（上市后正收益概率，0-1）与预期收益（%）：判断「这笔打新值不值得占用当月现金」的依据。
      胜率: item.winProbability || null,
      预期收益: item.verdict ? item.expectedReturn : null,
      我的登记: item.subscription
        ? { 申购股数: item.subscription.appliedShares, 中签股数: item.subscription.allottedShares, 状态: item.subscription.status }
        : null,
    }));
  const instructions = [
    '仅管理当前性格的模拟股票/ETF组合。真实持仓与预算只供研究，不得挪用真实持仓卖出。持仓和现金以模拟账户为准。',
    `投资目标：${paper.objective}；期限：${paper.horizon}；风险等级：${persona.riskLevel}/5；候选质量门槛：${persona.qualityGate}。`,
    `模拟风控：单标的上限 ${paper.limits.singlePct}%，各市场总仓位上限 ${paper.limits.investedPct}%，近 60 期回撤达到 ${paper.limits.drawdownPct}% 或年化波动超过 ${paper.limits.volatilityPct}% 暂停加仓。挂买单占用仓位，挂卖单未成交不能先释放。`,
    `风险快照（%）：${JSON.stringify(paper.evaluation.map(({ market, risk }) => ({ market, 已用仓位含挂单:risk.committedPct, 禁止加仓原因:risk.buyBlock, 最大仓位:risk.largest, 最高相关持仓:risk.correlation, 回撤:risk.performance.currentDrawdownPct }))) }。高正相关不算充分分散；暂停加仓市场只考虑等待或减仓。`,
    `模拟账户（各市场隔离）：${JSON.stringify(paper.accounts.map((a,i) => ({market:a.market, available:paper.evaluation[i]?.available, positions:a.positions, asOf:a.history.at(-1)?.date})))}`,
    `历史判断仅供质疑，不是新指令。先核对原逻辑及失效条件，再决定是否继续持有，不得仅凭涨跌推断因果。最近持仓记录：${JSON.stringify(holdingMemory(paper))}`,
    `已预占模拟单：${JSON.stringify(paper.orders.filter(o => o.status === 'pending').map(o => [o.market,o.code,o.action,o.shares,o.limit]))}。${paper.warnings.join('；')}`,
    '模拟成本单边 0.1%，以提交日之后首个完整交易日收盘价判断限价是否满足，未满足过期。提交前必须调用 get_quote 核实相同品种、市场、代码的报价与时点，缺失或陈旧则等待。',
    '逐单填写 counterEvidence（最强反方证据）、invalidation（可观察的失效条件及复核动作），缺少任一项只能模拟，不能复核；不得把危机映射概率、打新胜率、主观置信度视为已校准概率。',
    `投资性格：${persona.label} — ${persona.guidance}`,
    `本月预算：${budget.markets.map((market) => budgetLine(market)).join('；')}`,
    `危机风险（最近一次危机评估）：${crisisLine}${
      crisisMeasures.length > 0 ? `；已触发的优先措施：${crisisMeasures.join('；')}` : ''
    }`,
    '要求：',
    '1) 每条建议必须调用 create_advice 写入（code / market / type / action / targetShares / targetPrice / reason / counterEvidence / invalidation / confidence）。',
    '2) reason 必须引用具体数据（现价、估值、K 线位置、预算剩余、成本与盈亏）。',
    '3) 允许零交易；无机会写 NO_ACTION，证据不足写 INSUFFICIENT_DATA，不调用写工具。优先处理：风险敞口过大、估值偏高/偏低、预算内的高质量机会。',
    '4) 数据缺失要说明；不要给出没有数据支撑的目标价。',
    '4.1) 交易单位与额度（系统会机械校验，报错请按提示改正）：A 股/场内基金买入必须是 100 股（份）的整数倍，科创板最小 200 股；卖出可清掉零股；美股 1 股起。',
    '     按模拟可用现金扣除成本与同轮预占后确定数量。买入数量还须满足单标的仓位上限（含已持仓），按更严格的上限向下取合法交易单位；不足一手就等待。',
    // 来源纪律：让建议可追溯，并让「跳过候选池」这件事在界面与理由里都可见。
    '5) 来源纪律：卖出建议必须来自模拟持仓；买入建议优先来自「我的标的」（已过质量分门槛的候选池）或已持仓的加仓。',
    '6) 打新登记和真实账户预算只用于研究资金压力，不扣减独立模拟余额。无法核实时说明缺失。',
    '6.2) 【危机风险联动】建议必须与上面的危机风险档位一致：风险分高 / 阶段为衰退或危机时，降低新增买入金额与频次、提高现金与低波动资产（宽基 ETF / 高股息）比重、优先减持高波动 / 高估值 / 高相关持仓，并在 reason 里引用风险分或阶段；风险分低（扩张期）时不要因此放宽来源纪律与估值要求。这是**判断依据**，系统不会硬编码拦截买入 —— 取舍要写进每条建议的 reason。',
    `打新情况（无记录表示当前没有可打新标的或尚未分析）：${JSON.stringify(ipo)}`,
  ].join('\n');
  // One decision, one cash reservation ledger. Never split the orders into
  // independent runs that could allocate the same cash twice.
  const room = goalBudget(repo, 'advice', ['advice']) - estimateTokens(instructions) - 100;
  const holdingRoom = Math.max(room / 2, room - estimateTokens(JSON.stringify(watchlist)));
  const portfolio = fitIndex(holdings, holdingRoom,
    h => [h.market, h.type, h.code, h.shares, h.avgCost, h.price, h.unrealizedPnlPct],
    'get_asset（字段：市场、品种、代码、份额、成本价、现价、浮盈亏%）');
  const candidates = fitIndex(watchlist, room - estimateTokens(portfolio),
    w => [w.market, w.type, w.code, w.price, w.qualityScore, w.priceAt],
    'list_watchlist（字段：市场、品种、代码、价格、质量分、报价时间）');
  const goal = `${instructions}\n持仓（含成本与盈亏）：${portfolio}\n自选标的：${candidates}`;

  const run = await agent.run({
    preparationStartedAt,
    kind: 'advice',
    title: 'AI 模拟组合决策',
    goal,
    target: `advice:${holdings.length}`,
    maxTurns: 10,
    sink,
    allowWrites: ['advice'],
  });
  logger.info(`advice run ${run.id} finished (${run.status}) after ${run.turns} turns`);
  return run;
}

/** asset → watchlist → crisis → ipo → option → advice (used by `/api/agent/run-now`). */
export async function runFullPipeline(context: PipelineContext, options: FullPipelineOptions = {}): Promise<AgentRun> {
  const plan = planPipeline(options, safeSettings(context.repo).option);
  if (!plan.asset && !plan.watchlist && !plan.crisis && !plan.ipo && !plan.option && !plan.advice) {
    throw new AppError(409, 'NOTHING_TO_RUN', '本次流水线未勾选任何步骤');
  }
  // 收集本轮所有阶段的 run：失败的那几条要交给调度器自动续跑（见 PipelineFailureError）。
  const runs: AgentRun[] = [];
  const collect = (run: AgentRun) => {
    runs.push(run);
    if (run.status === 'error' && /^(已取消|未配置 API Key)|HTTP (401|402|403|404)\b/.test(run.error ?? '')) {
      throw new PipelineFailureError(runs.filter(r => r.status === 'error'), plan);
    }
  };
  if (plan.asset) await runAssetAnalysis(context, collect);
  if (plan.watchlist) collect(await runWatchlistAnalysis(context));
  // 危机预测排在打新与建议之前：最新风险档位会影响「打新值不值得占资金」与建议的仓位安排，
  // 建议阶段必须读到本轮刚写入的评估（而不是上一轮的旧档位）。
  if (plan.crisis) collect(await runCrisisAnalysis(context));
  // 打新分析排在建议之前：新股的「是否申购」结论会影响当月的资金安排。
  if (plan.ipo) await runIpoAnalysis(context, collect);
  // 期权卖权插在股票建议之前：卖 Put 的现金担保与卖 Call 的持股都占用当月资源，
  // 股票建议必须看到这些占用，否则同一笔钱会被两条建议重复使用。
  if (plan.option) collect(await runOptionAdvice(context));
  // Research stages are independent; the decision is not. Never silently substitute stale results.
  if (plan.advice && !runs.some(run => run.status === 'error')) collect(await runAdvice(context));
  const last = runs[runs.length - 1];
  if (!last) throw new AppError(500, 'NO_RUN', '流水线未产生任何运行记录');
  const failed = runs.filter((run) => run.status === 'error');
  if (failed.length > 0) throw new PipelineFailureError(failed, plan);
  return last;
}

/**
 * 流水线步骤开关由调用方给出：定时入口（`services/scheduler.ts`）按**到期任务的并集**
 * 计算（`mergeTaskFlags`），手工入口不传 = 全部阶段都跑（危机预测由任务的可选开关
 * `runCrisisAnalysis` 控制，缺失即不跑；期权阶段仍受设置里的总开关约束）。
 */

/** Latest run summary of a kind, for `GET /api/.../last` endpoints. */
export function latestRunSummary(repo: Repo, kind?: AgentRunKind): AgentRunSummary | null {
  try {
    const runs = repo.listRuns(kind ? { kind, limit: 1 } : { limit: 1 });
    const row = runs[0];
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      title: row.title,
      summary: row.summary,
      error: row.error,
      turns: row.turns,
      stepCount: repo.listSteps(row.id).length,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
    };
  } catch {
    return null;
  }
}

/** Convenience: portfolio exposure summary used in prompts/reports. */
export function portfolioSnapshot(repo: Repo): {
  holdings: number;
  marketValue: number;
  cost: number;
  unrealizedPnl: number;
  byMarket: Record<string, number>;
} {
  const assets = repo.listAssets();
  const byAsset = transactionsByAsset(repo.listTransactions());
  const byMarket: Record<string, number> = {};
  let marketValue = 0;
  let cost = 0;
  const holdings = assets
    .map((asset) => compactHolding(asset, byAsset.get(asset.id) ?? []))
    .filter((holding) => !holding.closed);
  for (const holding of holdings) {
    marketValue += holding.marketValue;
    cost += holding.cost;
    byMarket[holding.market] = round((byMarket[holding.market] ?? 0) + holding.marketValue);
  }
  return {
    holdings: holdings.length,
    marketValue: round(marketValue),
    cost: round(cost),
    unrealizedPnl: round(marketValue - cost),
    byMarket,
  };
}
