/** Run boundary. The engine owns transitions; adapters own effects. */
import { AGENT_MAX_STEPS, AGENT_MAX_TURNS, AGENT_RESUME_TURNS, DEFAULT_LLM, DEFAULT_PERSONA,
  DEFAULT_REPORT_STYLE, type AgentRun, type AgentStep } from '@aia/shared';
import { randomUUID } from 'node:crypto';
import type { AgentDeps, AgentRunRequest } from '../types/agent.js';
import type { RunRow } from '../types/models.js';
import { createLlmClient, NOT_CONFIGURED_MESSAGE, type LlmClient } from './llm.js';
import { pipelineId } from '../services/pipeline-usage.js';
import { commitOrders, readBook } from '../services/paper.js';
import { clearToolEvidence } from './evidence.js';
import { requestFrame } from './request-budget.js';
import type { AllowWrite, ToolContext } from './tools.js';
import { createRunIO, safeEmit, truncate } from './run-io.js';
import { drive } from './turn-engine.js';
import { discovery } from './discovery.js';
import { BRIEFING_INSTRUCTION, BRIEFING_TOOL, researchPlan } from './research-plan.js';
import { toolSession } from './tool-session.js';
import { modelSession } from './model-session.js';
import { modelContext } from './model-context.js';

const DEFAULT_WRITES: Record<string, AllowWrite[]> = {
  'asset-analysis': ['asset', 'briefing'],
  'watchlist-analysis': ['watchlist'],
  // 打新分析：写入新股记录（结论/建议股数）；申购与中签登记由用户在前端确认，默认不开放。
  'ipo-analysis': ['ipo'],
  // 期权研究沿用 advice 工具权限，但不生成待确认建议。
  'option-advice': ['advice'],
  // 经济危机预测：写入一次评估（crisis_assessments 只增不改；快照/分数/active 由服务端覆盖）。
  'crisis-analysis': ['crisis'],
  advice: ['advice', 'briefing'],
  // Chat 里用户明确要求时也可以写一次危机评估（同样只增不改、快照与 active 服务端覆盖）。
  chat: ['asset', 'watchlist', 'advice', 'briefing', 'crisis'],
  scheduled: ['asset', 'watchlist', 'advice', 'briefing', 'ipo'],
  custom: [],
};

/** P0-2: `run.error` / SSE `error` text once the run has been cancelled. */
const CANCELLED_ERROR = '已取消';
const WRAP_UP_INSTRUCTION = [
  '【收尾作答】本次运行的推理预算已经用尽（不会再有工具调用）。',
  '请立刻基于上文已经拿到的工具结果与已完成的分析，直接输出最终结论（Markdown）。',
  '还有数据缺口就写「数据缺失：…」与原因，不要编造数字，也不要重复此前的分析过程或调用任何工具。',
].join('\n');
const PAPER_DRAFT_CONFIRMATION = 'CONFIRM_DRAFTS';
const PAPER_WAIT_INSTRUCTION = [
  '【模拟决策复核】本轮没有订单草稿或待审批订单。不能再调用工具，不得声称已下单。',
  '仅当已有回执支持等待时，以 NO_ACTION（无合适机会）或 INSUFFICIENT_DATA（证据不足）开头，说明具体理由与复评条件。',
  '若仍需下单或修正订单才能完成决策，直接说明未完成的原因，不要使用上述标记。',
].join('\n');
interface RunSettings {
  persona: typeof DEFAULT_PERSONA;
  reportStyle: typeof DEFAULT_REPORT_STYLE;
}

export async function runAgent(deps: AgentDeps, request: AgentRunRequest): Promise<AgentRun> {
  const repo = deps.getRepo();
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const llmConfig = resolveLlmConfig(deps);
  // 机械接地校验的证据累积器：每个 run 一份，开始时清空（runId 唯一，防御性重置）。
  clearToolEvidence(runId);
  const allowWrites = new Set<AllowWrite>(request.allowWrites ?? DEFAULT_WRITES[request.kind] ?? []);
  // The resume endpoint reconstructs permissions from the kind, not the original request.
  if (request.kind === 'asset-analysis' && request.target?.startsWith('assets:batch:')) allowWrites.delete('briefing');
  const batchId =
    request.target && request.target.startsWith('batch:') ? request.target.slice('batch:'.length) : `batch-${runId}`;
  /** P1-3: set when this run continues an earlier trajectory. */
  const resumeRunId =
    typeof request.resumeRunId === 'string' && request.resumeRunId.trim() ? request.resumeRunId.trim() : null;
  const chatSessionId = request.kind === 'chat'
    ? request.sessionId || (request.target?.startsWith('chat:') ? request.target.slice(5) : undefined)
    : undefined;
  const resumedSessionId = resumeRunId && (repo.getRunCacheSessionId(resumeRunId) || resumeRunId);
  // Pin sibling batches to the same provider session, never unrelated conversations.
  const pipeline = pipelineId();
  const cacheSessionId = chatSessionId || resumedSessionId || (pipeline && request.kind !== 'chat' && request.kind !== 'custom'
    ? `${pipeline.split('/').at(-1)}:${request.kind}` : runId);
  const client = createLlmClient(llmConfig, deps.logger, cacheSessionId);

  let run: RunRow;
  try {
    run = repo.createRun({
      id: runId,
      kind: request.kind,
      status: 'running',
      target: request.target ?? null,
      title: resumeRunId ? `${request.title}（续跑 ${resumeRunId.slice(0, 8)}）` : request.title,
      startedAt,
    }, cacheSessionId, pipeline);
  } catch (error) {
    deps.logger.error('failed to create agent run', error);
    throw error;
  }

  safeEmit(request.sink, { type: 'run-started', runId, kind: request.kind, title: request.title });

  // Preserve the historical loop clock and step budget. Preparation is measured separately.
  const prep = request.preparationStartedAt;
  const preparation = !resumeRunId && prep !== undefined && prep > 0 && prep <= Date.parse(startedAt)
    ? repo.addStep({ id: randomUUID(), runId, index: 0, label: '数据预取与准备', status: 'done',
        detail: `阶段启动至进入 Agent Loop，耗时 ${Date.parse(startedAt) - prep} ms`,
        startedAt: new Date(prep).toISOString(), finishedAt: startedAt,
        toolName: null, toolArgs: null, toolResult: null })
    : null;
  if (preparation) safeEmit(request.sink, { type: 'step', step: preparation });

  if (!client.isConfigured()) {
    const finished = repo.updateRun(runId, {
      status: 'error',
      error: NOT_CONFIGURED_MESSAGE,
      summary: '',
      finishedAt: new Date().toISOString(),
    });
    safeEmit(request.sink, { type: 'error', message: NOT_CONFIGURED_MESSAGE });
    safeEmit(request.sink, {
      type: 'run-finished',
      runId,
      status: 'error',
      summary: '',
      error: NOT_CONFIGURED_MESSAGE,
    });
    return toAgentRun(finished ?? run, preparation ? [preparation] : []);
  }

  // Empty scopes are known before inference; preserve a normal run record for the scheduler/UI.
  const empty = !resumeRunId && !request.signal?.aborted && (
    request.kind === 'asset-analysis' && request.target === 'assets:0' ? '没有持仓可分析。' :
    request.kind === 'option-advice' && request.target === 'option:0' ? '没有可用于期权研究的担保物。' :
    request.kind === 'ipo-analysis' && request.target === 'ipo:0' ? request.goal.trim() : null);
  if (empty) {
    const finished = repo.updateRun(runId, { status: 'done', summary: empty, finishedAt: new Date().toISOString() });
    safeEmit(request.sink, { type: 'run-finished', runId, status: 'done', summary: empty, error: null });
    return toAgentRun(finished ?? run, preparation ? [preparation] : []);
  }

  const context: ToolContext = {
    runId,
    kind: request.kind,
    repo,
    logger: deps.logger,
    sink: request.sink ?? (() => undefined),
    allowWrites,
    target: request.target ?? null,
    sessionId: request.sessionId,
    batchId,
    quotes: new Map(),
    financialDates: new Map(),
    researchQuotes: request.researchQuotes,
  };

  const settings = safeSettings(deps);
  // The model can only stage simulated orders. No partially completed run publishes trades.
  if (allowWrites.has('advice')) {
    try {
      context.paper = readBook(repo, settings.persona);
    } catch {
      const error = '模拟账本读取失败，未执行本轮任务，请检查设置或数据库';
      const failed = repo.updateRun(runId, { status: 'error', error, finishedAt: new Date().toISOString() });
      safeEmit(request.sink, { type: 'run-finished', runId, status: 'error', summary: '', error });
      return toAgentRun(failed ?? run, preparation ? [preparation] : []);
    }
  }
  const initialOrders = context.paper?.orders.length ?? 0;
  const { systemPrompt, tools: allTools } = requestFrame(request.kind, settings, [...allowWrites]);
  const defaultTurns = request.kind === 'advice' ? 10 : resumeRunId ? AGENT_RESUME_TURNS : AGENT_MAX_TURNS;
  const maxTurns = Math.max(1, Math.min(request.maxTurns ?? defaultTurns, AGENT_MAX_TURNS));
  const io = createRunIO(deps, request, runId, preparation);
  const remainingSteps = () => AGENT_MAX_STEPS - io.steps();
  const memory = modelContext(request.kind, allTools, llmConfig.contextTokens, llmConfig.maxTokens, io.persist, llmConfig.model);
  const paperDecision = request.kind === 'advice' && !!context.paper;
  const managedDecision = paperDecision && request.target?.startsWith('advice:');
  const draftOrders = () => context.paper?.orders.slice(initialOrders) ?? [];
  const isAborted = () => !!request.signal?.aborted;
  let converged = false, stalled = false, finalText = '';
  let runError: string | null = null;
  let seed;
  try {
    const pending = context.paper?.orders.filter(o => o.status === 'pending').map(o => [o.market, o.code, o.action, o.shares, o.limit]);
    seed = io.seed(systemPrompt, resumeRunId, settings.persona, pending);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = repo.updateRun(runId, { status: 'error', error: message, finishedAt: new Date().toISOString() });
    io.emit({ type: 'error', message });
    io.emit({ type: 'run-finished', runId, status: 'error', summary: '', error: message });
    return toAgentRun(failed ?? run, repo.listSteps(runId));
  }
  for (const message of seed) memory.append(message);
  const screen = request.kind === 'watchlist-analysis' && request.target?.startsWith('watchlist:') ? discovery(repo, seed) : undefined;
  const plan = researchPlan(request, allowWrites, seed, screen);
  const tools = toolSession(io, context, plan, allTools, remainingSteps, memory.append);
  const model = modelSession(io, client, plan, memory, allTools, maxTurns, llmConfig.contextTokens, paperDecision);
  try {
    const exit = await drive({ maxTurns, signal: request.signal, append: memory.append,
      remainingSteps: () => screen && tools.stats().skippedCalls ? 0 : remainingSteps(),
      completed: plan.completed, followUp: plan.followUp, infer: model.infer,
      execute: (calls, turn) => tools.execute(calls, turn, memory.visible(), model.decision()),
    });
    converged = exit.stop === 'complete';
    stalled = exit.stop === 'stalled';
    finalText = exit.text;
    if (isAborted()) runError = CANCELLED_ERROR;
    // A tool-free call cannot repair missing mandatory writes. Preserve the
    // receipts instead of spending another request inventing a conclusion.
    if (!runError && screen && (!converged || tools.stats().skippedCalls)) {
      // Preserve the error channel used by scheduling, SSE and the downstream
      // decision gate. A tool-free wrap-up cannot repair missing executions.
      runError = stalled ? '标的复核未完成 [partial]：连续两轮没有新结果。'
        : '标的复核未完成 [budget_exhausted]：轮次或工具额度耗尽，未执行项不计入复核。';
    }
    if (!runError && plan.briefingPending() && !plan.briefingBlocked() && remainingSteps() >= 2) {
      memory.append({ role: 'user', content: BRIEFING_INSTRUCTION });
      // Interpret the final asset receipts in one focused request. The run
      // still needs a briefing tool receipt before the pipeline can advance.
      await drive({ maxTurns: 1, signal: request.signal, append: memory.append,
        remainingSteps, completed: plan.completed, followUp: () => undefined, infer: model.finishBriefing,
        execute: (calls) => tools.execute(calls, model.usage.turns + 1, memory.visible(), false, BRIEFING_TOOL),
      });
      const receipt = plan.completed();
      if (receipt !== undefined) {
        converged = true;
        stalled = false;
        finalText = receipt;
      }
    }
    if (!runError) runError = plan.incomplete();
    if (screen && !isAborted()) {
      const receipts = screen.receipts();
      if (!runError && !receipts && !screen.noAction(finalText)) {
        runError = '标的复核未完成 [partial]：无写入回执，也未明确 NO_ACTION 及理由。';
      }
      if (receipts) finalText = receipts;
      else if (runError) finalText = '本轮没有标的变更回执。';
    }
    let reviewWait = false;
    if (managedDecision && !runError) {
      const { skippedCalls, deferredOrders, lastDecisionTurn } = tools.stats();
      if (skippedCalls) {
        runError = `模拟决策未完成 [budget_exhausted]：有 ${skippedCalls} 次工具调用因限额或权限未执行，请检查运行轨迹。`;
      } else if (stalled) {
        runError = '模拟决策未完成 [partial]：连续两轮没有新结果。';
      } else if (!converged && !draftOrders().length) {
        if (deferredOrders) {
          runError = `模拟决策未完成 [partial]：${deferredOrders} 条模拟单待人工审批，请先核对审批记录。`;
        } else if (exit.stop === 'steps' || remainingSteps() <= 0) {
          runError = `模拟决策未完成 [budget_exhausted]：已达到 ${AGENT_MAX_STEPS} 步上限。`;
        } else if (exit.stop === 'turns' && lastDecisionTurn === maxTurns) {
          // The last receipt arrived after the model's final opportunity to
          // interpret it. A tool-free reply can justify waiting, never a trade.
          reviewWait = true;
        } else {
          runError = `模拟决策未完成 [budget_exhausted]：已达 ${maxTurns} 轮推理上限，最后一轮没有新的核价、财报或订单回执。`;
        }
      }
      if (runError) finalText = '未向模拟账户提交订单。';
    }
    if (!runError && !finalText) {
      const orders = paperDecision && !stalled && !tools.stats().skippedCalls ? draftOrders() : [];
      const confirmDrafts = orders.length > 0;
      memory.append({ role: 'user', content: confirmDrafts ? [
        '【确认模拟草稿】不能再调用工具、修改或新增订单。以下清单是本轮通过服务器校验的全部模拟草稿；同时检查是否存在尚未解决的计划冲突。',
        `只有同意按原样提交清单中的全部草稿时，才回复完整一行 ${PAPER_DRAFT_CONFIRMATION}，不要附加正文、Markdown 或其他内容。否则直接说明不能提交的原因。`,
        JSON.stringify(orders.map(({ market, type, code, action, shares, limit, reason }) => ({ market, type, code, action, shares, limit, reason }))),
      ].join('\n') : reviewWait ? PAPER_WAIT_INSTRUCTION : WRAP_UP_INSTRUCTION });
      const result = await model.finish(confirmDrafts ? 'confirm' : reviewWait ? 'wait' : 'wrap-up');
      const text = result?.content.trim() ?? '';
      if (text) memory.append({ role: 'assistant', content: text });
      if (reviewWait) {
        if (result?.toolCalls.length || !/^(NO_ACTION|INSUFFICIENT_DATA)\b[：:，。\s-]+.*[\p{L}\p{N}]/su.test(text)) {
          runError = `模拟决策未完成 [partial]：已达 ${maxTurns} 轮推理上限，未明确说明等待或数据不足的理由。`;
          finalText = '未向模拟账户提交订单。';
        } else {
          converged = true;
          finalText = text;
          io.emit({ type: 'text', runId, delta: text });
        }
      } else if (!confirmDrafts) finalText = text;
      else if (result?.toolCalls.length || text !== PAPER_DRAFT_CONFIRMATION) {
        runError = '模型未明确确认模拟草稿，草稿未提交';
        finalText = text === PAPER_DRAFT_CONFIRMATION ? '' : text;
      } else {
        converged = true;
        finalText = orders.map(order => `- ${order.market} ${order.code} ${order.action === 'buy' ? '买入' : '卖出'} ${order.shares} 股，限价 ${order.limit}：${order.reason}`).join('\n');
      }
    }
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
  } finally {
    clearToolEvidence(runId);
  }
  const { turns, promptTokens, completionTokens } = model.usage;
  const { failedOrders, deferredOrders, skippedCalls, successfulWrites } = tools.stats();
  if (isAborted()) runError = CANCELLED_ERROR;
  if (!finalText && runError) finalText = model.partial() || seed.findLast(m => m.role === 'assistant')?.content?.trim() || '';
  if (!runError && !finalText) {
    // 如实说明「为什么没有结论」。这里过去一律写成轮次上限，把三种完全不同的
    // 情况混为一谈（生产实测：只跑了 1 轮的空结论 run 也报「达到最大推理轮次」，
    // 而 `services/auto-retry.ts` 又按这句话把它判成「可续跑」，于是继续白跑）。
    if (converged) {
      runError = `模型返回了空结论（第 ${turns} 轮既没有正文也没有工具调用），请重试。`;
    } else if (turns >= maxTurns) {
      runError = `达到最大推理轮次（${maxTurns}）仍未给出最终结论，请重试或缩小分析范围。`;
    } else {
      runError = `达到本次运行的步数上限（${AGENT_MAX_STEPS} 步）仍未给出最终结论，请重试或缩小分析范围。`;
    }
    deps.logger.warn(
      `run ${runId} produced no final answer (turns=${turns}/${maxTurns}, steps=${io.steps()}, converged=${converged})`,
    );
  }

  if (!runError && stalled && request.kind !== 'chat' && request.kind !== 'custom') {
    runError = '工具连续两轮没有新结果，已提前停止；请检查工具报错与数据源。';
  }
  if (context.paper && !runError) {
    const orders = draftOrders();
    if (managedDecision && !orders.length && !deferredOrders && !/^\s*(NO_ACTION|INSUFFICIENT_DATA)\b/.test(finalText)) {
      runError = '模拟决策未完成 [partial]：没有订单回执，且未明确等待或数据不足。';
    }
    if (request.kind === 'advice' && !orders.length && !successfulWrites.has('create_advice') && !/NO_ACTION|INSUFFICIENT_DATA/.test(finalText)) {
      finalText = `【未提交模拟单】以下仅为研究说明，不是已执行的操作。\n${finalText}`;
    }
    if ((orders.length || deferredOrders) && (!converged || skippedCalls)) runError = '模拟计划未收敛，草稿未提交，请核实后重跑';
    if ((orders.length || deferredOrders) && /^\s*(NO_ACTION|INSUFFICIENT_DATA)\b/.test(finalText)) runError = '模拟计划与最终结论冲突，草稿未提交';
    if (failedOrders && !orders.length && !deferredOrders && request.kind === 'advice' && !/NO_ACTION|INSUFFICIENT_DATA/.test(finalText)) {
      runError = '模拟订单均未通过校验，未写入模拟账户';
    }
    if (!runError && orders.length) {
      try {
        const receipt = commitOrders(repo, settings.persona, orders);
        if (managedDecision) finalText = receipt;
        finalText += `\n模拟账户已接收 ${orders.length} 条限价单，等待后续完整交易日收盘价；不涉及真实交易。`;
      } catch (error) { runError = error instanceof Error ? error.message : String(error); }
    }
    if (deferredOrders) finalText += `\n${deferredOrders} 条模拟单待人工审批，尚未提交模拟账户。`;
    if (failedOrders) finalText += `\n风险校验未通过 ${failedOrders} 次，以模拟账户实际记录为准。`;
  }
  if (runError && context.paper && context.paper.orders.length > initialOrders) {
    finalText = `【本轮失败，模拟草稿未提交】\n${finalText}`;
  }
  if (skippedCalls > 0) finalText += `\n（本次有 ${skippedCalls} 次工具请求因限额或取消未执行，请核对实际结果。）`;
  const hitBudgetCap = !runError && !converged;
  const summary =
    stalled ? `${finalText}\n（工具连续两轮没有新结果，提前收尾。）` : hitBudgetCap && finalText
      ? `${finalText}\n\n（注：本次运行已用尽推理预算（${turns}/${maxTurns} 轮），结论由收尾作答给出，可能未完全收敛。）`
      : finalText;

  if (runError) {
    safeEmit(request.sink, { type: 'error', message: runError });
  }

  const finished = repo.updateRun(runId, {
    status: runError ? 'error' : 'done',
    error: runError,
    summary: truncate(summary, 8000),
    turns,
    promptTokens,
    completionTokens,
    finishedAt: new Date().toISOString(),
  });

  safeEmit(request.sink, {
    type: 'run-finished',
    runId,
    status: runError ? 'error' : 'done',
    summary: truncate(summary, 4000),
    error: runError,
  });

  deps.logger.info(
    `agent run ${runId} finished (${runError ? 'error' : 'done'}${isAborted() ? ', cancelled' : ''}) in ${Date.now() - Date.parse(startedAt)}ms after ${turns} turns`,
  );
  return toAgentRun(finished ?? run, repo.listSteps(runId));
}

function toAgentRun(row: RunRow, steps: AgentStep[]): AgentRun {
  return { ...row, steps: steps.map((step) => ({ ...step })) };
}

function safeSettings(deps: AgentDeps): RunSettings {
  try {
    const settings = deps.getRepo().getSettings();
    return { persona: settings.persona, reportStyle: settings.reportStyle };
  } catch {
    return { persona: DEFAULT_PERSONA, reportStyle: DEFAULT_REPORT_STYLE };
  }
}

/** Stored settings win; env vars are the fallback (config.ts seeds them). */
export function resolveLlmConfig(deps: AgentDeps): {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  fastModel: string;
  timeoutMs: number;
  contextTokens: number;
} {
  let stored: Partial<{
    baseUrl: string;
    apiKey: string;
    model: string;
    temperature: number;
    maxTokens: number;
    fastModel: string;
    timeoutMs: number;
    contextTokens: number;
  }> = {};
  try {
    stored = deps.getRepo().getSettings().llm ?? {};
  } catch {
    stored = {};
  }
  const env = process.env;
  return {
    baseUrl: stored.baseUrl || env.LLM_BASE_URL || 'https://api.deepseek.com/v1',
    apiKey: stored.apiKey || env.LLM_API_KEY || '',
    model: stored.model || env.LLM_MODEL || 'deepseek-flash',
    temperature: typeof stored.temperature === 'number' ? stored.temperature : 0.3,
    maxTokens: typeof stored.maxTokens === 'number' && stored.maxTokens > 0 ? stored.maxTokens : 8192,
    fastModel: stored.fastModel || '',
    timeoutMs: typeof stored.timeoutMs === 'number' && stored.timeoutMs > 0 ? stored.timeoutMs : 180_000,
    /** P0-1: context budget handed to `compactContext` before every LLM call. */
    contextTokens:
      typeof stored.contextTokens === 'number' && stored.contextTokens > 0
        ? stored.contextTokens
        : DEFAULT_LLM.contextTokens,
  };
}

export type { LlmClient };
