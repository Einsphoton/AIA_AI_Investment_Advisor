/**
 * The Agent Loop — messages → LLM → tool calls → tool results → repeat.
 *
 * Guarantees:
 *  - never rejects: any failure lands in `run.status = 'error'` + `run.error`
 *  - every step is persisted (`agent_steps`) and streamed (`step`)
 *  - a failing tool becomes a structured tool message (two failures block only
 *    the same tool + arguments; other instruments can still use the tool)
 *  - `AGENT_MAX_TURNS` / `AGENT_MAX_TOOL_CALLS_PER_TURN` / `AGENT_MAX_STEPS`
 *    are hard caps
 *  - P0-1: the message list is compacted (`agent/context.ts`) before **every**
 *    LLM call. Shrink → drop-oldest-group → hard-trim keep the request inside
 *    `llm.contextTokens`; if even that cannot fit (e.g. the system prompt alone
 *    is larger than the budget) the run stops before sending a doomed request.
 *  - P0-2: `request.signal` cancels the run at the next turn/tool boundary and
 *    the partial answer stays in `run.summary` (`status='error'`, `error='已取消'`).
 *    A tool call that is **already in flight** finishes (its HTTP request is not
 *    aborted mid-way); cancellation stops new work and never rewrites completed
 *    work. **Already committed writes are deliberately NOT rolled back**: they
 *    were produced by tools the run was authorised to call, the user may already
 *    have seen them, and ARCHITECTURE §4.4 records the same trade-off
 *    ("已确认的信息不丢").
 *  - P1-3: every message handed to the model is persisted (`agent_run_messages`,
 *    idx from 0); `request.resumeRunId` restarts from such a stored transcript
 *    in a **new** run row, with a full turn budget (`AGENT_RESUME_TURNS`).
 *  - P1-4: a run that exhausts its turn (or step) budget without producing any
 *    text gets **one** tool-free wrap-up call, so a tool loop ends with a
 *    conclusion instead of「达到最大推理轮次」. The failure text distinguishes
 *    turn cap / step cap / empty answer instead of blaming the turn cap for all
 *    three (production: the scheduled-pipeline auto-retry reported the turn cap
 *    for a run that had only made one turn).
 *
 * Owner: agent-engine.
 */
import {
  AGENT_MAX_STEPS,
  AGENT_MAX_TOOL_CALLS_PER_TURN,
  AGENT_TOOL_CONCURRENCY,
  AGENT_MAX_TURNS,
  AGENT_MIN_RECENT_TURNS,
  AGENT_RESUME_TURNS,
  DEFAULT_LLM,
  DEFAULT_PERSONA,
  DEFAULT_REPORT_STYLE,
  type AgentEvent,
  type AgentRun,
  type AgentStep,
  type ChatMessage,
} from '@aia/shared';
import type { AgentDeps, AgentRunRequest, EventSink } from '../types/agent.js';
import type { InferenceRequestRow, RunMessageRow, RunRow } from '../types/models.js';
import { createLlmClient, isIncompleteFinish, LlmError, NOT_CONFIGURED_MESSAGE, type ChatRequest, type LlmClient, type LlmMessage } from './llm.js';
import { commitOrders, readBook } from '../services/paper.js';
import { compactContext } from './context.js';
import { clearToolEvidence } from './evidence.js';
import { outputBudget, requestFrame } from './request-budget.js';
import { executeTool, riskOfTool, type AllowWrite, type ToolContext } from './tools.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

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
const CANCELLED_MESSAGE = '已取消（用户中断或连接断开）';
/** Tool replies synthesised for calls that were never executed (pairing). */
const CANCELLED_TOOL_RESULT = '[已取消] 该工具调用未执行（运行已取消）。';
const STEP_CAP_TOOL_RESULT = '[未执行] 达到本次运行的步骤上限，该工具调用未执行。';
/**
 * P1-4: the one instruction that turns「预算用尽」into an answer.
 *
 * Sent as a final, **tool-free** request when the loop ran out of turns/steps
 * without producing a single character of text. Tools are withheld so the model
 * cannot start another data-gathering round; the instruction tells it to write
 * the conclusion from what it already has and to surface gaps honestly.
 */
const WRAP_UP_INSTRUCTION = [
  '【收尾作答】本次运行的推理预算已经用尽（不会再有工具调用）。',
  '请立刻基于上文已经拿到的工具结果与已完成的分析，直接输出最终结论（Markdown）。',
  '还有数据缺口就写「数据缺失：…」与原因，不要编造数字，也不要重复此前的分析过程或调用任何工具。',
].join('\n');
const PAPER_DECISION_TOOLS = new Set(['get_quote', 'create_advice']);
const PAPER_DRAFT_CONFIRMATION = 'CONFIRM_DRAFTS';
const OVERLOAD_COOLDOWN_MS = 20_000;

interface RunSettings {
  persona: typeof DEFAULT_PERSONA;
  reportStyle: typeof DEFAULT_REPORT_STYLE;
}

function safeEmit(sink: EventSink | undefined, event: AgentEvent): void {
  try {
    sink?.(event);
  } catch {
    /* disconnected client: keep running (ARCHITECTURE §5 可中断) */
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Latest non-empty assistant text already produced (P0-2 partial result). */
function lastAssistantText(messages: LlmMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'assistant' && typeof message.content === 'string' && message.content.trim()) {
      return message.content.trim();
    }
  }
  return '';
}

/** P1-3: rebuilds one LLM message from its persisted transcript row. */
function runMessageToLlmMessage(row: RunMessageRow): LlmMessage {
  const content = row.content.length > 0 ? row.content : row.role === 'tool' ? '' : null;
  const message: LlmMessage = { role: row.role, content };
  if (row.toolCalls) {
    try {
      const parsed = JSON.parse(row.toolCalls) as LlmMessage['tool_calls'];
      if (Array.isArray(parsed) && parsed.length > 0) message.tool_calls = parsed;
    } catch {
      /* corrupt row: keep the text part only */
    }
  }
  if (row.toolCallId) message.tool_call_id = row.toolCallId;
  if (row.name) message.name = row.name;
  // Thinking-mode providers require the trace back on assistant tool-call
  // messages, so a resumed run must restore it or the very first turn fails.
  if (row.reasoningContent) message.reasoning_content = row.reasoningContent;
  return message;
}

function historyToMessages(history: ChatMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const message of history) {
    if (message.role === 'tool') {
      out.push({ role: 'tool', content: message.content, tool_call_id: message.toolCallId ?? undefined });
      continue;
    }
    if (message.role === 'assistant' && message.toolCalls) {
      try {
        const parsed = JSON.parse(message.toolCalls) as LlmMessage['tool_calls'];
        out.push({ role: 'assistant', content: message.content || null, tool_calls: parsed });
        continue;
      } catch {
        /* fall through: treat as plain text */
      }
    }
    out.push({ role: message.role, content: message.content });
  }
  return out;
}

// Stable object-key ordering without changing array order or coercing malformed inputs.
function canonicalArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), (_, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  } catch { return raw; }
}

// A crash can occur after the assistant turn is saved but before the batch of
// tool replies is persisted. Repair the protocol; NEVER replay a write here.
function repairTranscript(stored: LlmMessage[]): LlmMessage[] {
  const result: LlmMessage[] = [];
  const missing = new Map<string, string>();
  const flush = () => {
    for (const [id, name] of missing) result.push({ role: 'tool', name, tool_call_id: id,
      content: '[运行中断] 执行结果未知。请先查询当前状态，不得直接重复写入。' });
    missing.clear();
  };
  for (const message of stored) {
    if (message.role === 'tool') {
      if (!message.tool_call_id || !missing.delete(message.tool_call_id)) continue;
    } else {
      flush();
      for (const call of message.tool_calls ?? []) missing.set(call.id, call.function.name);
    }
    result.push(message);
  }
  flush();
  return result;
}

/** Executes a full agent run to completion. Never rejects. */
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
  const cacheSessionId = chatSessionId || resumedSessionId || runId;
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
    }, cacheSessionId);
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
    request.kind === 'ipo-analysis' && request.target === 'ipo:0' ? request.goal.split('请在总结')[0]?.trim() : null);
  if (empty) {
    const finished = repo.updateRun(runId, { status: 'done', summary: empty, finishedAt: new Date().toISOString() });
    safeEmit(request.sink, { type: 'run-finished', runId, status: 'done', summary: empty, error: null });
    return toAgentRun(finished ?? run, preparation ? [preparation] : []);
  }

  let stepIndex = 0;
  const addStep = (
    label: string,
    detail: string,
    tool?: { name: string; args: string },
  ): AgentStep => {
    const row = repo.addStep({
      id: randomUUID(),
      runId,
      index: stepIndex++ + (preparation ? 1 : 0),
      label,
      status: 'running',
      detail,
      toolName: tool?.name ?? null,
      toolArgs: tool?.args ? truncate(tool.args, 2000) : null,
      toolResult: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    });
    const step: AgentStep = { ...row };
    safeEmit(request.sink, { type: 'step', step });
    return step;
  };

  const finishStep = (step: AgentStep, status: 'done' | 'error', detail: string, toolResult?: string): void => {
    const updated = repo.updateStep(step.id, {
      status,
      detail: truncate(detail, 1000),
      finishedAt: new Date().toISOString(),
      ...(toolResult === undefined ? {} : { toolResult: truncate(toolResult, 2000) }),
    });
    if (updated) safeEmit(request.sink, { type: 'step', step: { ...updated } });
  };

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
  const reserve = outputBudget(llmConfig.contextTokens, llmConfig.maxTokens);
  const compactOptions = { budgetTokens: llmConfig.contextTokens, minRecentTurns: AGENT_MIN_RECENT_TURNS,
    outputReserveTokens: reserve, fitRecentTools: request.kind !== 'chat' };

  const messages: LlmMessage[] = [];
  /** P1-3: monotonically increasing index of the persisted trajectory. */
  let messageIndex = 0;

  /**
   * P1-3: persists one message of the trajectory (`agent_run_messages`), system
   * included, at index `messageIndex++`. Best effort: a storage hiccup slows
   * replay/resume down but must never kill a running analysis.
   */
  const persist = (message: LlmMessage): void => {
    const index = messageIndex;
    messageIndex += 1;
    try {
      repo.addRunMessage({
        id: randomUUID(),
        runId,
        index,
        role: message.role,
        content: typeof message.content === 'string' ? message.content : '',
        toolCalls: message.tool_calls?.length ? JSON.stringify(message.tool_calls) : null,
        toolCallId: message.tool_call_id ?? null,
        name: message.name ?? null,
        reasoningContent: message.reasoning_content ?? null,
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      deps.logger.warn(
        `failed to persist run message #${index} of run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  /**
   * Appends a message to the live context **and** to the trajectory.
   *
   * Compaction below rewrites `messages` in place without going through `push`,
   * so the stored transcript keeps the uncompacted trajectory and a resumed
   * run can compact it for the new request budget.
   */
  const push = (message: LlmMessage): void => {
    messages.push(message);
    persist(message);
  };

  const appendGoal = (): void => {
    if (!request.goal) return;
    const last = messages[messages.length - 1];
    if (last && last.role === 'user' && last.content === request.goal) return;
    push({ role: 'user', content: request.goal });
  };

  if (resumeRunId) {
    // P1-3: continue from the stored transcript — nothing but `system` (only if
    // the stored trajectory has none) and an optional fresh goal is added.
    let stored: RunMessageRow[] = [];
    try {
      stored = repo.listRunMessages(resumeRunId);
    } catch (error) {
      deps.logger.warn(
        `failed to load run messages of ${resumeRunId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      stored = [];
    }
    if (stored.length === 0) {
      const message = `该运行（${resumeRunId}）没有可续跑的轨迹：未找到任何持久化消息。`;
      deps.logger.warn(`resume of run ${resumeRunId} aborted: empty transcript`);
      const failed = repo.updateRun(runId, {
        status: 'error',
        error: message,
        summary: '',
        finishedAt: new Date().toISOString(),
      });
      safeEmit(request.sink, { type: 'error', message });
      safeEmit(request.sink, { type: 'run-finished', runId, status: 'error', summary: '', error: message });
      return toAgentRun(failed ?? run, preparation ? [preparation] : []);
    }
    const previousPersona = stored[0]?.role === 'system' ? /【模拟优先:([a-z]+)】/.exec(stored[0].content)?.[1] : null;
    if (context.paper && previousPersona && previousPersona !== settings.persona) {
      const error = '投资性格已变更，原任务不能跨性格续跑，请重新分析';
      const failed = repo.updateRun(runId, { status: 'error', error, finishedAt: new Date().toISOString() });
      safeEmit(request.sink, { type: 'run-finished', runId, status: 'error', summary: '', error });
      return toAgentRun(failed ?? run, preparation ? [preparation] : []);
    }
    const restored = repairTranscript(stored.map(runMessageToLlmMessage));
    if (request.kind === 'advice' && restored[0]?.role === 'system') restored[0].content = systemPrompt;
    if (restored[0]?.role !== 'system') push({ role: 'system', content: systemPrompt });
    for (const message of restored) push(message);
    if (request.kind === 'advice' && context.paper) {
      const pending = context.paper.orders.filter(o => o.status === 'pending').map(o => [o.market, o.code, o.action, o.shares, o.limit]);
      push({ role: 'user', content: `上轮未成功提交的模拟草稿已丢弃。请按当前模拟账户重新检查，已挂单不要重复：${JSON.stringify(pending)}` });
    }
    appendGoal();
  } else if (request.kind === 'chat' && request.messages?.length) {
    push({ role: 'system', content: systemPrompt });
    for (const message of historyToMessages(request.messages)) push(message);
    appendGoal();
  } else {
    push({ role: 'system', content: systemPrompt });
    push({ role: 'user', content: request.goal });
  }

  // Rebuild the checklist from the immutable batch payload and original receipts
  // before compaction. A resume must not ask to write the same analysis twice.
  const batchTool = request.kind === 'asset-analysis' && request.target?.startsWith('assets:') ? 'save_asset_analysis' :
    request.kind === 'ipo-analysis' && request.target?.startsWith('ipo:batch:') ? 'save_ipo_analysis' : undefined;
  const idField = batchTool === 'save_asset_analysis' ? 'assetId' : 'id';
  const rowsField = batchTool === 'save_asset_analysis' ? '持仓明细' : '新股明细';
  const batchRows = new Map<string, unknown>();
  let batchPayload: Record<string, unknown> | undefined;
  const pendingItems = new Set<string>();
  const receipts = new Map<string, string>();
  const trackedBatch = (() => {
    if (!batchTool) return false;
    const goal = messages.find(m => m.role === 'user')?.content ?? '';
    try {
      const batch = JSON.parse(goal.slice(goal.lastIndexOf('\n') + 1)) as Record<string, unknown>;
      const rows = batch[rowsField];
      if (!batch.批次 || !Array.isArray(rows)) return false;
      batchPayload = batch;
      for (const row of rows) {
        const id = batchTool === 'save_asset_analysis' ? row?.标的信息?.id : row?.id;
        if (typeof id !== 'string' || !id) continue;
        batchRows.set(id, row);
        pendingItems.add(id);
      }
    } catch { return false; /* Legacy goals did not have a structured batch. */ }
    const calls = new Map<string, string>();
    for (const message of messages) {
      for (const call of message.tool_calls ?? []) {
        if (call.function.name !== batchTool) continue;
        try { calls.set(call.id, JSON.parse(call.function.arguments)[idField]); } catch { /* no receipt */ }
      }
      if (message.role !== 'tool' || message.name !== batchTool) continue;
      const id = calls.get(message.tool_call_id ?? '');
      if (!id || !pendingItems.has(id)) continue;
      try {
        const receipt = JSON.parse(message.content ?? '');
        if (receipt[idField] === id || receipt.error === 'pending_approval') {
          pendingItems.delete(id);
          receipts.set(id, receipt.error ? `${id} 待审批` : `${id} 已写回`);
        }
      } catch { /* Interrupted writes cannot be assumed successful. */ }
    }
    return pendingItems.size + receipts.size > 0;
  })();
  let reminded = false;

  // P1-4: a resumed run continues an unfinished job, so it gets the same budget
  // as a fresh run. The old 8-turn top-up (`AGENT_RESUME_EXTRA_TURNS`) could not
  // finish a pipeline stage and made every auto-retry fail the same way.
  const defaultTurns = request.kind === 'advice' ? 10 : resumeRunId ? AGENT_RESUME_TURNS : AGENT_MAX_TURNS;
  const maxTurns = Math.max(1, Math.min(request.maxTurns ?? defaultTurns, AGENT_MAX_TURNS));
  let failedOrders = 0;
  let deferredOrders = 0;
  const deferredCalls = new Set<string>();
  const seenFailures = new Set<string>();
  const successfulWrites = new Set<string>();
  let stalledTurns = 0;
  let stalled = false;
  let skippedCalls = 0;
  const failureCounts = new Map<string, number>();
  /**
   * `tool\u0000args` → how many times this exact read-only call already returned
   * a result in this run (see the dedupe branch in `runCall`). Only successful
   * calls are recorded, so a retry after a transient failure is still executed.
   */
  const repeatCounts = new Map<string, number>();
  /** Keys currently executing, so two identical calls in one batch cannot both run. */
  const reservedKeys = new Set<string>();

  let turns = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let finalText = '';
  let runError: string | null = null;
  let converged = false;
  let errorEmitted = false;
  /** P0-2: set as soon as `request.signal` aborted. */
  let cancelled = false;
  /** P0-1: how often this run had to compact its context. */
  let compactionCount = 0;
  /** Latest fully received assistant text (partial result on cancel). */
  let latestText = '';
  /** Text streamed during the current turn (partial result mid-stream). */
  let streamedText = '';
  const isAborted = (): boolean => request.signal?.aborted === true;
  const research = request.kind !== 'chat' && request.kind !== 'custom';
  const paperDecision = request.kind === 'advice' && !!context.paper;
  const draftOrders = () => context.paper?.orders.slice(initialOrders) ?? [];
  let overloadRetried = false;
  // The HTTP client has already tried short retries. Give a busy provider one
  // longer cooldown without consuming a model turn or replaying any tool calls.
  const chatWithCooldown = async (
    chat: ChatRequest,
    turn: number,
    purpose: InferenceRequestRow['purpose'],
    estimatedPromptTokens: number,
  ) => {
    const observed: ChatRequest = {
      ...chat,
      onMetrics: (metrics) => safeEmit(request.sink, { type: 'metrics', runId, metrics: { ...metrics, turn } }),
      onRequestComplete: (metrics) => repo.addInferenceRequest({ ...metrics, runId, turn, purpose, estimatedPromptTokens }),
    };
    try {
      return await client.chat(observed);
    } catch (error) {
      if (!research || overloadRetried || isAborted() || !(error instanceof LlmError) ||
          (error.status !== 429 && error.status !== 503)) throw error;
      overloadRetried = true;
      const wait = error.retryAfterMs ?? OVERLOAD_COOLDOWN_MS;
      const step = addStep('等待模型服务恢复', `HTTP ${error.status}；保留本轮上下文与此前工具结果，${Math.ceil(wait / 1_000)} 秒后重试一次。`);
      deps.logger.warn(`run ${runId}: HTTP ${error.status} after transport retries; waiting ${wait}ms before retrying the same turn`);
      try {
        await sleep(wait, undefined, { signal: request.signal });
      } catch (abort) {
        finishStep(step, 'error', CANCELLED_MESSAGE);
        throw abort;
      }
      finishStep(step, 'done', '等待结束，恢复当前推理请求。');
      return client.chat(observed);
    }
  };
  const recoveryReasons = new Set<string>();
  let recoveries = 0;
  let recoveryInstruction = '';
  const recover = (code: string, reason: string): boolean => {
    if (!research || isAborted() || turns >= maxTurns || recoveries >= 3 || recoveryReasons.has(code)) return false;
    recoveries++;
    recoveryReasons.add(code);
    const remaining = [...pendingItems];
    const next = remaining.length
      ? `下一轮只处理 ${idField}=${JSON.stringify(remaining[0])}，先调用 ${batchTool} 写回该项，后续轮次再处理其余 ${remaining.length - 1} 项。`
      : request.kind === 'crisis-analysis'
        ? '用现有快照提交一份简明的 save_crisis_assessment，保留六段正文、必要情景和 3 条措施。'
        : trackedBatch && allowWrites.has('briefing')
          ? '持仓已提交。下一轮仅用 save_dashboard_briefing 提交简明的组合简报。'
        : '下一轮只完成一个最必要的动作；如果工作已完成，直接用一两句话给出结论。';
    recoveryInstruction = `【恢复推理】上一轮因${reason}未执行工具。${next} 正文只写在工具参数中，保留必填字段与可核实的关键依据，精简表述。不要重查已有资料，不要重复已写回项；证据不足请标明缺失。`;
    const step = addStep('缩小任务后重试', `第 ${turns} 轮：${reason}`);
    finishStep(step, 'done', `已安排第 ${recoveries}/3 次恢复请求，保留此前工具回执。`);
    deps.logger.warn(`run ${runId} (${request.kind}) turn ${turns}: ${reason}; recovery ${recoveries}/3; pending items ${remaining.length}`);
    return true;
  };

  const batchComplete = (): boolean => trackedBatch && !pendingItems.size &&
    (!allowWrites.has('briefing') || receipts.has('save_dashboard_briefing'));
  const inferenceMessages = (decisionTurn: boolean): LlmMessage[] => {
    if (!recoveryInstruction && !decisionTurn) return messages;
    const scoped = [...messages];
    const focus = pendingItems.values().next().value;
    const index = scoped.findIndex(message => message.role === 'user');
    const goal = scoped[index]?.content;
    if (recoveryInstruction && focus && batchPayload && goal) {
      const data = { ...batchPayload, [rowsField]: [batchRows.get(focus)] };
      if (batchTool === 'save_asset_analysis') data.持仓数量 = 1;
      scoped[index] = { role: 'user', content: `${goal.slice(0, goal.lastIndexOf('\n'))}\n${JSON.stringify(data)}` };
    }
    const decisionInstruction = decisionTurn
      ? '【模拟决策收尾】停止扩大研究范围。只为拟下单标的补核报价，用 create_advice 暂存通过风控的订单，或按工具回执修正数量；已有草稿勿重复。无合适机会写 NO_ACTION，证据不足写 INSUFFICIENT_DATA。'
      : '';
    scoped.push({ role: 'user', content: [recoveryInstruction, decisionInstruction].filter(Boolean).join('\n') });
    return scoped;
  };
  try {
    if (batchComplete()) {
      finalText = [...receipts.values()].join('\n');
      converged = true;
    }
    while (!converged && turns < maxTurns && stepIndex < AGENT_MAX_STEPS) {
      // P0-2: never start another turn once the client hung up.
      if (isAborted()) {
        cancelled = true;
        runError = CANCELLED_ERROR;
        break;
      }
      turns += 1;
      streamedText = '';
      safeEmit(request.sink, {
        type: 'progress',
        runId,
        done: turns,
        total: maxTurns,
        label: `第 ${turns}/${maxTurns} 轮推理`,
      });

      const decisionTurn = paperDecision && maxTurns - turns < Math.min(3, Math.floor(maxTurns / 2));
      const activeTools = decisionTurn ? allTools.filter(tool => PAPER_DECISION_TOOLS.has(tool.function.name)) : allTools;

      // P0-1: deterministic compaction right before the request goes out.
      const framed = inferenceMessages(decisionTurn);
      // After a length cutoff, the smaller task may leave room for more of the
      // configured output allowance than the usual quarter-window reserve.
      let turnOutput = recoveryReasons.has('length') ? Math.min(llmConfig.maxTokens, llmConfig.contextTokens) : reserve;
      const compact = () => compactContext(framed, { ...compactOptions, tools: activeTools, outputReserveTokens: turnOutput });
      let compacted = compact();
      if (compacted.overflowTokens && turnOutput > reserve) {
        turnOutput = reserve;
        compacted = compact();
      }
      if (compacted.compacted) {
        compactionCount += 1;
        if (framed === messages) {
          messages.length = 0;
          messages.push(...compacted.messages);
        }
        deps.logger.info(
          `context compacted (#${compactionCount}, run ${runId}, turn ${turns}): ${compacted.beforeTokens} → ${compacted.afterTokens} tokens, dropped ${compacted.droppedTurns} turns, shrunk ${compacted.shrunkenToolResults} tool results, hard-trimmed ${compacted.hardTrimmedMessages}`,
        );
        const compactStep = addStep(
          '上下文压缩',
          `上下文压缩（${compacted.beforeTokens} → ${compacted.afterTokens} tokens，省略 ${compacted.droppedTurns} 轮，强制裁剪 ${compacted.hardTrimmedMessages} 条）`,
        );
        finishStep(
          compactStep,
          'done',
          `输入 ${compacted.beforeTokens} → ${compacted.afterTokens} tokens，压缩 ${compacted.shrunkenToolResults} 条工具结果，省略 ${compacted.droppedTurns} 轮，窗口 ${llmConfig.contextTokens}，预留输出 ${turnOutput}`,
        );
      }
      // D3: surface an unresolvable overflow instead of silently overshooting.
      if (compacted.overflowTokens > 0) {
        deps.logger.warn(
          `context still over budget by ${compacted.overflowTokens} tokens (run ${runId}, turn ${turns}, budget ${llmConfig.contextTokens})`,
        );
        const overStep = addStep(
          '上下文超预算',
          `压缩后仍超出预算 ${compacted.overflowTokens} tokens（上下文 ${compacted.afterTokens} / 预算 ${llmConfig.contextTokens}）；未向模型发送本轮请求。请检查模型窗口、系统提示词与工具定义。`,
        );
        finishStep(overStep, 'error', `超出 ${compacted.overflowTokens} tokens`);
        runError = `上下文超预算 ${compacted.overflowTokens} tokens（第 ${turns} 轮，压缩后输入 ${compacted.afterTokens}，输出预留 ${turnOutput}，窗口 ${llmConfig.contextTokens}），请检查模型窗口及工具定义。`;
        break;
      }

      const step = addStep(`LLM 推理（第 ${turns} 轮）`, `发送 ${compacted.messages.length} 条消息，可用工具 ${activeTools.length} 个`);

      let result;
      try {
        result = await chatWithCooldown({
          maxTokens: turnOutput,
          allowActiveStream: research,
          messages: compacted.messages,
          tools: activeTools.length > 0 ? activeTools : undefined,
          signal: request.signal,
          onDelta: (delta) => {
            streamedText += delta;
            safeEmit(request.sink, { type: 'text', runId, delta });
          },
        }, turns, 'inference', compacted.afterTokens);
      } catch (error) {
        const message = error instanceof LlmError ? error.message : error instanceof Error ? error.message : String(error);
        if (isAborted()) {
          cancelled = true;
          runError = CANCELLED_ERROR;
          finishStep(step, 'error', CANCELLED_MESSAGE);
          safeEmit(request.sink, { type: 'error', message: CANCELLED_MESSAGE });
        } else {
          finishStep(step, 'error', message);
          if (error instanceof LlmError && (error.code === 'LLM_TIMEOUT' || error.code === 'LLM_STREAM') &&
              recover(error.code, message)) {
            continue;
          }
          runError = message;
          safeEmit(request.sink, { type: 'error', message });
        }
        errorEmitted = true;
        break;
      }

      promptTokens += result.promptTokens;
      completionTokens += result.completionTokens;
      // Flush the running totals after every turn. The loop used to persist usage
      // only in the final `updateRun`, so a run killed mid-flight (Ctrl-C,
      // container restart) kept `turns=0, prompt_tokens=0` forever while its steps
      // proved the spend — three such rows hid 1.17M prompt tokens (22% of this
      // instance's recorded cost) from the UI. Best effort: accounting must never
      // break a run.
      try {
        repo.updateRun(runId, { turns, promptTokens, completionTokens });
      } catch (error) {
        deps.logger.warn(
          `failed to persist token accounting of run ${runId} after turn ${turns}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (isIncompleteFinish(result.finishReason)) {
        const message = `模型输出不完整（${result.finishReason}），未执行本轮工具（输出上限 ${turnOutput} tokens，报告用量 ${result.completionTokens} tokens）`;
        finishStep(step, 'error', message);
        if (result.finishReason === 'length' && recover('length', message)) continue;
        runError = message;
        break;
      }
      recoveryReasons.clear();
      recoveryInstruction = '';
      const resultText = result.content.trim();
      if (resultText) latestText = resultText;
      finishStep(
        step,
        'done',
        `返回 ${result.content.length} 字、${result.toolCalls.length} 个工具调用（tokens: ${result.promptTokens}+${result.completionTokens}${
          result.cachedTokens > 0 ? `，KV cache 命中 ${result.cachedTokens}` : ''
        }${result.ttftMs !== null ? `，首字 ${result.ttftMs}ms` : ''}）`,
      );

      if (result.toolCalls.length === 0) {
        if (pendingItems.size && !reminded && turns < maxTurns) {
          reminded = true;
          push({ role: 'user', content: `本批仍有 ${pendingItems.size} 项未写回，仅补齐以下 ${idField} 的 ${batchTool}，逐项提交。缺数据请明确标注：${JSON.stringify([...pendingItems])}` });
          continue;
        }
        finalText = resultText;
        converged = true;
        break;
      }

      const calls = result.toolCalls;
      const callLimit = Math.min(calls.length, AGENT_MAX_TOOL_CALLS_PER_TURN);
      let progressed = false;
      push({
        role: 'assistant',
        content: result.content || null,
        tool_calls: calls,
        // Kept in the live context so the next turn can hand the thinking trace
        // back to the provider (see `LlmMessage.reasoning_content`).
        ...(result.reasoningContent ? { reasoning_content: result.reasoningContent } : {}),
      });

      const answered = new Set<string>();

      /**
       * Executes one tool call and returns its transcript entry **without**
       * pushing it: the driver pushes results in the model's original order, so
       * parallel batches still produce a deterministic, replayable transcript.
       */
      const runCall = async (
        call: (typeof calls)[number],
      ): Promise<{ call: (typeof calls)[number]; content: string } | null> => {
        const name = call.function.name;
        if (decisionTurn && !activeTools.some(tool => tool.function.name === name)) {
          if (riskOfTool(name) === 'write') skippedCalls += 1;
          return { call, content: '[未执行] 已进入模拟决策收尾，仅可核实报价或暂存模拟单。' };
        }
        const rawArgs = call.function.arguments ?? '{}';
        let parsedArgs: unknown = {};
        try {
          parsedArgs = call.function.arguments ? (JSON.parse(call.function.arguments) as unknown) : {};
        } catch {
          parsedArgs = { _raw: truncate(call.function.arguments, 200) };
        }
        const itemId = (parsedArgs as Record<string, unknown> | null)?.[idField];
        if (trackedBatch && name === batchTool && (typeof itemId !== 'string' || !pendingItems.has(itemId))) {
          return { call, content: `[未执行] 必须使用本批尚待写回的 ${idField}，请参照清单，勿重复写入。` };
        }
        if (pendingItems.size && name === 'save_dashboard_briefing') {
          return { call, content: '[未执行] 请先写回本批全部持仓，再提交组合简报。' };
        }
        if (trackedBatch && name === 'save_dashboard_briefing' && receipts.has(name)) {
          return { call, content: '[未执行] 本轮已提交组合简报。' };
        }
        if (request.kind === 'crisis-analysis' && name === 'save_crisis_assessment' && receipts.has(name)) {
          return { call, content: '[未执行] 本轮已提交危机评估。' };
        }

        // D5: an identical read-only call already made in this run is answered
        // from that first result instead of being executed — and paid for — again.
        // The model legitimately re-requests data it was handed pre-fetched
        // (measured: 12 of 17 read calls in one asset run duplicated the payload,
        // 41% of that run's prompt tokens), and each repeat also re-added the full
        // body to the transcript. Write tools are never short-circuited: a second
        // identical `create_advice` is a real (if wrong) mutation attempt.
        //
        // `reservedKeys` covers the *same batch*: two identical calls emitted in one
        // assistant message both start before either finishes, so the completed
        // counter alone would let the duplicate through.
        const dedupeKey = `${name}\u0000${canonicalArgs(rawArgs)}`;
        if (deferredCalls.has(dedupeKey)) {
          return { call, content: '[未再次执行] 同一写入已提交审批，请勿重复申请。' };
        }
        if ((failureCounts.get(dedupeKey) ?? 0) >= 2) {
          return { call, content: '[未再次执行] 相同参数已失败两次，请更换来源、纠正参数或声明数据缺失。' };
        }
        // A different symbol failing is new information; only a repeated failure is a stall.
        if (!seenFailures.has(dedupeKey) && !repeatCounts.has(dedupeKey)) progressed = true;
        const dedupeEligible = riskOfTool(name) !== 'write';
        const alreadyDone = dedupeEligible && repeatCounts.has(dedupeKey);
        const alreadyReserved = dedupeEligible && !alreadyDone && reservedKeys.has(dedupeKey);
        if (alreadyDone || alreadyReserved) {
          const seen = (repeatCounts.get(dedupeKey) ?? 0) + 1;
          if (alreadyDone) repeatCounts.set(dedupeKey, seen);
          const content = `[未再次执行] 本次运行中 ${name} 已用完全相同的参数调用过，结果与上文一致，不再重复执行。请直接引用上文结果；如果你需要不同的数据，请改变参数（例如不同的代码、区间或报告期）。`;
          const repeatStep = addStep(
            `跳过重复工具 ${name}`,
            alreadyReserved ? '同一轮内的重复调用' : `与之前相同的调用（第 ${seen} 次）`,
            { name, args: rawArgs },
          );
          safeEmit(request.sink, { type: 'tool-call', runId, id: call.id, name, args: parsedArgs });
          safeEmit(request.sink, {
            type: 'tool-result',
            runId,
            id: call.id,
            name,
            ok: true,
            summary: `跳过重复调用（${name}，参数未变）`,
          });
          finishStep(repeatStep, 'done', '参数与之前完全相同，复用已有结果', content);
          return { call, content };
        }
        if (dedupeEligible) reservedKeys.add(dedupeKey);

        const toolStep = addStep(
          `调用工具 ${name}`,
          typeof parsedArgs === 'object' && parsedArgs !== null
            ? Object.entries(parsedArgs as Record<string, unknown>)
                .map(([key, value]) => `${key}=${typeof value === 'string' ? truncate(value, 60) : JSON.stringify(value)?.slice(0, 60)}`)
                .join(' ')
            : '',
          { name, args: call.function.arguments ?? '{}' },
        );
        safeEmit(request.sink, { type: 'tool-call', runId, id: call.id, name, args: parsedArgs });

        const outcome = await executeTool(name, call.function.arguments ?? '{}', context);
        safeEmit(request.sink, {
          type: 'tool-result',
          runId,
          id: call.id,
          name,
          ok: outcome.ok,
          summary: outcome.summary,
        });
        finishStep(toolStep, outcome.ok ? 'done' : 'error', outcome.summary, outcome.content);

        const deferred = !outcome.ok && outcome.content.includes('"error":"pending_approval"');
        if (deferred) deferredCalls.add(dedupeKey);
        if (name === 'create_advice' && !outcome.ok) {
          if (deferred) deferredOrders++;
          else failedOrders++;
        }
        if (outcome.ok || deferred) {
          if (trackedBatch && name === batchTool && typeof itemId === 'string') {
            pendingItems.delete(itemId);
            const summary = (parsedArgs as { summary?: unknown } | null)?.summary;
            receipts.set(itemId, batchTool === 'save_asset_analysis' && outcome.ok && typeof summary === 'string'
              ? `${outcome.summary}：${truncate(summary, 180)}`
              : outcome.summary);
          }
          if (trackedBatch && name === 'save_dashboard_briefing') receipts.set(name, outcome.summary);
          if (request.kind === 'crisis-analysis' && name === 'save_crisis_assessment') receipts.set(name, outcome.summary);
          progressed = true;
          failureCounts.delete(dedupeKey);
          // Portfolio reads made before a write may now be stale.
          if (!dedupeEligible) {
            successfulWrites.add(name);
            for (const key of repeatCounts.keys()) {
              if (/^(list_assets|get_asset|list_watchlist|get_budget|list_ipo_offers|get_ipo_offer)\x00/.test(key)) repeatCounts.delete(key);
            }
          }
          if (dedupeEligible) {
            reservedKeys.delete(dedupeKey);
            repeatCounts.set(dedupeKey, (repeatCounts.get(dedupeKey) ?? 0) + 1);
          }
        } else {
          // A failed call is not a reusable result: release the reservation so a
          // later retry with the same arguments is really executed.
          if (dedupeEligible) reservedKeys.delete(dedupeKey);
          seenFailures.add(dedupeKey);
          failureCounts.set(dedupeKey, (failureCounts.get(dedupeKey) ?? 0) + 1);
        }
        return { call, content: outcome.content };
      };

      // P2: read/external tools of one assistant message run concurrently (bounded),
      // while write tools act as barriers and keep their original order — the model
      // legitimately emits several independent lookups per turn, which used to be
      // executed strictly one after another.
      let callIndex = 0;
      while (callIndex < callLimit) {
        if (stepIndex >= AGENT_MAX_STEPS) break;
        if (isAborted()) {
          // P0-2: no new tool call once cancelled (its step is never created).
          cancelled = true;
          runError = CANCELLED_ERROR;
          break;
        }

        const batch: (typeof calls)[number][] = [];
        while (
          callIndex < callLimit &&
          stepIndex + batch.length < AGENT_MAX_STEPS &&
          batch.length < AGENT_TOOL_CONCURRENCY &&
          riskOfTool(calls[callIndex]!.function.name) !== 'write'
        ) {
          batch.push(calls[callIndex]!);
          callIndex += 1;
        }
        if (batch.length === 0) {
          // Barriered call (write / approval-gated): always run alone, in order.
          batch.push(calls[callIndex]!);
          callIndex += 1;
        }

        const results =
          batch.length === 1
            ? [await runCall(batch[0]!)]
            : await Promise.all(batch.map((call) => runCall(call)));

        for (const entry of results) {
          if (!entry) continue;
          push({ role: 'tool', tool_call_id: entry.call.id, name: entry.call.function.name, content: entry.content });
          answered.add(entry.call.id);
        }
      }

      // An `assistant` message carrying tool_calls must always be followed by a
      // reply for every call: the API rejects incomplete pairs and a later
      // `resume` (P1-3) would inherit them. Cancelled / skipped calls get a stub.
      for (const call of calls) {
        if (answered.has(call.id)) continue;
        skippedCalls += 1;
        push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: isAborted() ? CANCELLED_TOOL_RESULT : stepIndex >= AGENT_MAX_STEPS ? STEP_CAP_TOOL_RESULT
            : `[未执行] 超出单轮 ${callLimit} 次工具调用上限。请下一轮只补未执行项。`,
        });
      }

      if (cancelled) break;
      if (batchComplete() ||
          (request.kind === 'crisis-analysis' && successfulWrites.has('save_crisis_assessment'))) {
        finalText = receipts.get('save_dashboard_briefing') ?? [...receipts.values()].join('\n');
        converged = true;
        break;
      }
      stalledTurns = progressed ? 0 : stalledTurns + 1;
      if (stalledTurns >= 2 && turns < maxTurns) {
        stalled = true;
        deps.logger.warn(`run ${runId}: two turns without successful new tool results, summarizing`);
        break;
      }
    }
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
    deps.logger.error('agent loop crashed', error);
  }

  // P0-2: an abort that landed while the last turn was still running, and the
  // loop then stopped for another reason (turn/step cap), is still a cancel.
  if (!cancelled && !converged && isAborted()) {
    cancelled = true;
    runError = runError ?? CANCELLED_ERROR;
  }

  if (!finalText && (cancelled || runError)) {
    // P0-2: a cancelled run keeps the text it already produced — the answer
    // streamed during the interrupted turn wins, then the last full answer, then
    // the last assistant message still in context.
    finalText = streamedText.trim() || latestText || lastAssistantText(messages);
  }

  /**
   * P1-4: 收尾作答 —— 预算/步数用尽且一句正文都没有时，**再问一次**模型，这次不带
   * 任何工具，并明确要求它基于已有数据直接给结论。
   *
   * 为什么必须有：工具循环的「穷尽预算」过去等于「整条运行失败」。定时流水线的自动
   * 续跑（`services/scheduler.ts`）因此反复报「达到最大推理轮次（8）仍未给出最终
   * 结论」，把已经烧掉的 token 与已经拿到手的工具结果一起作废 —— 而模型其实只是
   * 还想再多取一点数据。收尾调用只在「否则必然失败」时发生（整个 run 最多 1 次），
   * 正常收敛的运行完全不受影响。
   */
  const wrapUp = async (): Promise<string> => {
    const orders = paperDecision && !stalled && !skippedCalls ? draftOrders() : [];
    const confirmDrafts = orders.length > 0;
    const step = addStep(
      confirmDrafts ? '确认模拟草稿' : '收尾作答',
      confirmDrafts ? `复核 ${orders.length} 条已通过校验的草稿；确认后将在事务中重新校验并提交。`
        : `推理预算已用尽（第 ${turns}/${maxTurns} 轮）且没有正文：追加 1 次不带工具的总结调用`,
    );
    push({ role: 'user', content: confirmDrafts ? [
      '【确认模拟草稿】不能再调用工具、修改或新增订单。以下清单是本轮通过服务器校验的全部模拟草稿；同时检查是否存在尚未解决的计划冲突。',
      `只有同意按原样提交清单中的全部草稿时，才回复完整一行 ${PAPER_DRAFT_CONFIRMATION}，不要附加正文、Markdown 或其他内容。否则直接说明不能提交的原因。`,
      JSON.stringify(orders.map(({ market, type, code, action, shares, limit, reason }) => ({ market, type, code, action, shares, limit, reason }))),
    ].join('\n') : WRAP_UP_INSTRUCTION });
    try {
      const compacted = compactContext(messages, compactOptions);
      if (compacted.overflowTokens) throw new Error('收尾上下文超预算，请缩小任务范围');
      const result = await chatWithCooldown({
        maxTokens: reserve,
        allowActiveStream: research,
        messages: compacted.messages,
        signal: request.signal,
        onDelta: confirmDrafts ? undefined : (delta) => {
          streamedText += delta;
          safeEmit(request.sink, { type: 'text', runId, delta });
        },
      }, turns + 1, confirmDrafts ? 'confirm' : 'wrap-up', compacted.afterTokens);
      promptTokens += result.promptTokens;
      completionTokens += result.completionTokens;
      if (isIncompleteFinish(result.finishReason)) {
        throw new Error(`模型输出不完整（${result.finishReason}），收尾结论已截断`);
      }
      const text = result.content.trim();
      if (text) push({ role: 'assistant', content: text });
      if (confirmDrafts) {
        if (result.toolCalls.length || text !== PAPER_DRAFT_CONFIRMATION) {
          runError = '模型未明确确认模拟草稿，草稿未提交';
          finishStep(step, 'error', runError);
          return text === PAPER_DRAFT_CONFIRMATION ? '' : text;
        }
        converged = true;
        finishStep(step, 'done', `模型确认 ${orders.length} 条草稿，等待账本校验。`);
        return orders.map(order => `- ${order.market} ${order.code} ${order.action === 'buy' ? '买入' : '卖出'} ${order.shares} 股，限价 ${order.limit}：${order.reason}`).join('\n');
      }
      finishStep(
        step,
        text ? 'done' : 'error',
        text
          ? `收尾结论 ${result.content.length} 字（tokens: ${result.promptTokens}+${result.completionTokens}）`
          : '收尾调用仍未返回正文',
      );
      return text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 收尾调用也可能被取消（客户端在这一刻断开）：仍按取消语义收场。
      if (isAborted()) {
        cancelled = true;
        runError = CANCELLED_ERROR;
      }
      runError ??= message;
      finishStep(step, 'error', message);
      return '';
    }
  };

  if (!runError && !finalText && !cancelled && !isAborted()) {
    finalText = await wrapUp();
  }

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
      `run ${runId} produced no final answer (turns=${turns}/${maxTurns}, steps=${stepIndex}, converged=${converged})`,
    );
  }

  if (isAborted()) runError = CANCELLED_ERROR;
  if (!runError && pendingItems.size) {
    const label = batchTool === 'save_asset_analysis' ? '持仓' : '新股';
    runError = `本批仍有 ${pendingItems.size} 项${label}分析未写回，保留已完成结果：${[...pendingItems].join('、')}`;
  }
  if (!runError && request.kind === 'crisis-analysis' && !successfulWrites.has('save_crisis_assessment')) {
    runError = '危机分析未提交评估，不能把文字总结视为已完成';
  }
  if (!runError && stalled && request.kind !== 'chat' && request.kind !== 'custom') {
    runError = '工具连续两轮没有新结果，已提前停止；请检查工具报错与数据源。';
  }
  if (context.paper && !runError) {
    const orders = draftOrders();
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
        commitOrders(repo, settings.persona, orders);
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

  if (runError && !errorEmitted) {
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
    `agent run ${runId} finished (${runError ? 'error' : 'done'}${cancelled ? ', cancelled' : ''}) in ${Date.now() - Date.parse(startedAt)}ms after ${turns} turns, ${compactionCount} context compaction(s)`,
  );

  // 释放本次 run 的工具证据（接地校验已经用完了）。
  clearToolEvidence(runId);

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
