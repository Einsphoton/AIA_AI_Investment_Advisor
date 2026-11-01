/**
 * The Agent Loop — messages → LLM → tool calls → tool results → repeat.
 *
 * Guarantees:
 *  - never rejects: any failure lands in `run.status = 'error'` + `run.error`
 *  - every step is persisted (`agent_steps`) and streamed (`step`)
 *  - a failing tool becomes a structured tool message (max 3 identical failures,
 *    then the tool is withdrawn for the rest of the run)
 *  - `AGENT_MAX_TURNS` / `AGENT_MAX_TOOL_CALLS_PER_TURN` / `AGENT_MAX_STEPS`
 *    are hard caps
 *  - P0-1: the message list is compacted (`agent/context.ts`) before **every**
 *    LLM call. Shrink → drop-oldest-group → hard-trim keep the request inside
 *    `llm.contextTokens`; if even that cannot fit (e.g. the system prompt alone
 *    is larger than the budget) the run continues but logs/emits a warning with
 *    the overflow size instead of silently pretending the budget was respected.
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
  AGENT_OUTPUT_RESERVE_TOKENS,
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
import type { RunMessageRow, RunRow } from '../types/models.js';
import { createLlmClient, LlmError, NOT_CONFIGURED_MESSAGE, type LlmClient, type LlmMessage, type LlmToolSchema } from './llm.js';
import { compactContext } from './context.js';
import { clearToolEvidence } from './evidence.js';
import { buildSystemPrompt, personaSummary } from './prompts.js';
import { executeTool, llmToolSchemas, riskOfTool, type AllowWrite, type ToolContext } from './tools.js';
import { randomUUID } from 'node:crypto';

const DEFAULT_WRITES: Record<string, AllowWrite[]> = {
  'asset-analysis': ['asset', 'briefing'],
  'watchlist-analysis': ['watchlist'],
  // 打新分析：写入新股记录（结论/建议股数）；申购与中签登记由用户在前端确认，默认不开放。
  'ipo-analysis': ['ipo'],
  // 期权卖权：复用 advice 写域写「待确认卖权建议」（advice 表已加 instrument/option_plan），
  // 不新开写域——确认成交走 /api/advice/:id/confirm-option，由用户在前端触发。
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

/** Executes a full agent run to completion. Never rejects. */
export async function runAgent(deps: AgentDeps, request: AgentRunRequest): Promise<AgentRun> {
  const repo = deps.getRepo();
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const llmConfig = resolveLlmConfig(deps);
  const client = createLlmClient(llmConfig, deps.logger);
  // 机械接地校验的证据累积器：每个 run 一份，开始时清空（runId 唯一，防御性重置）。
  clearToolEvidence(runId);
  const allowWrites = new Set<AllowWrite>(request.allowWrites ?? DEFAULT_WRITES[request.kind] ?? []);
  const batchId =
    request.target && request.target.startsWith('batch:') ? request.target.slice('batch:'.length) : `batch-${runId}`;
  /** P1-3: set when this run continues an earlier trajectory. */
  const resumeRunId =
    typeof request.resumeRunId === 'string' && request.resumeRunId.trim() ? request.resumeRunId.trim() : null;

  let run: RunRow;
  try {
    run = repo.createRun({
      id: runId,
      kind: request.kind,
      status: 'running',
      target: request.target ?? null,
      title: resumeRunId ? `${request.title}（续跑 ${resumeRunId.slice(0, 8)}）` : request.title,
      startedAt,
    });
  } catch (error) {
    deps.logger.error('failed to create agent run', error);
    throw error;
  }

  safeEmit(request.sink, { type: 'run-started', runId, kind: request.kind, title: request.title });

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
    return toAgentRun(finished ?? run, []);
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
      index: stepIndex++,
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
  };

  const settings = safeSettings(deps);
  const systemPrompt = buildSystemPrompt({
    persona: settings.persona,
    reportStyle: settings.reportStyle,
    kind: request.kind,
    extra: `【运行上下文】投资性格：${personaSummary(settings.persona)}。本次运行授权写入：${
      allowWrites.size > 0 ? [...allowWrites].join('、') : '无（仅只读）'
    }。`,
  });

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
   * so the stored transcript always keeps the full, uncompacted trajectory and a
   * resumed run re-derives the exact same compacted view (deterministic).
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
      return toAgentRun(failed ?? run, []);
    }
    const restored = stored.map(runMessageToLlmMessage);
    if (restored[0]?.role !== 'system') push({ role: 'system', content: systemPrompt });
    for (const message of restored) push(message);
    appendGoal();
  } else if (request.kind === 'chat' && request.messages?.length) {
    push({ role: 'system', content: systemPrompt });
    for (const message of historyToMessages(request.messages)) push(message);
    appendGoal();
  } else {
    push({ role: 'system', content: systemPrompt });
    push({ role: 'user', content: request.goal });
  }

  // P1-4: a resumed run continues an unfinished job, so it gets the same budget
  // as a fresh run. The old 8-turn top-up (`AGENT_RESUME_EXTRA_TURNS`) could not
  // finish a pipeline stage and made every auto-retry fail the same way.
  const defaultTurns = resumeRunId ? AGENT_RESUME_TURNS : AGENT_MAX_TURNS;
  const maxTurns = Math.max(1, Math.min(request.maxTurns ?? defaultTurns, AGENT_MAX_TURNS));
  const allTools = llmToolSchemas(request.kind, [...allowWrites]);
  const withdrawn = new Set<string>();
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

  try {
    while (turns < maxTurns && stepIndex < AGENT_MAX_STEPS) {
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

      const activeTools: LlmToolSchema[] = allTools.filter((tool) => !withdrawn.has(tool.function.name));

      // P0-1: deterministic compaction right before the request goes out.
      const compacted = compactContext(messages, {
        budgetTokens: llmConfig.contextTokens,
        tools: activeTools.length > 0 ? activeTools : undefined,
        minRecentTurns: AGENT_MIN_RECENT_TURNS,
        outputReserveTokens: AGENT_OUTPUT_RESERVE_TOKENS,
      });
      if (compacted.compacted) {
        compactionCount += 1;
        messages.length = 0;
        messages.push(...compacted.messages);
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
          `保留 ${messages.length} 条消息（预算 ${llmConfig.contextTokens} tokens，预留输出 ${AGENT_OUTPUT_RESERVE_TOKENS}）`,
        );
      }
      // D3: surface an unresolvable overflow instead of silently overshooting.
      if (compacted.overflowTokens > 0) {
        deps.logger.warn(
          `context still over budget by ${compacted.overflowTokens} tokens (run ${runId}, turn ${turns}, budget ${llmConfig.contextTokens})`,
        );
        const overStep = addStep(
          '上下文超预算',
          `压缩后仍超出预算 ${compacted.overflowTokens} tokens（上下文 ${compacted.afterTokens} / 预算 ${llmConfig.contextTokens}）；请求仍会发出，但可能被模型拒绝或截断。请调大「上下文预算」或减少持仓/标的数量。`,
        );
        finishStep(overStep, 'error', `超出 ${compacted.overflowTokens} tokens`);
      }

      const step = addStep(`LLM 推理（第 ${turns} 轮）`, `发送 ${messages.length} 条消息，可用工具 ${activeTools.length} 个`);

      let result;
      try {
        result = await client.chat({
          messages,
          tools: activeTools.length > 0 ? activeTools : undefined,
          signal: request.signal,
          onDelta: (delta) => {
            streamedText += delta;
            safeEmit(request.sink, { type: 'text', runId, delta });
          },
          // P3: inference telemetry (TTFT / tokens / KV-cache hits) of this turn.
          onMetrics: (metrics) => {
            if (!request.sink) return;
            safeEmit(request.sink, { type: 'metrics', runId, metrics: { ...metrics, turn: turns } });
          },
        });
      } catch (error) {
        const message = error instanceof LlmError ? error.message : error instanceof Error ? error.message : String(error);
        if (isAborted()) {
          cancelled = true;
          runError = CANCELLED_ERROR;
          finishStep(step, 'error', CANCELLED_MESSAGE);
          safeEmit(request.sink, { type: 'error', message: CANCELLED_MESSAGE });
        } else {
          finishStep(step, 'error', message);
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
        finalText = resultText;
        converged = true;
        break;
      }

      const calls = result.toolCalls.slice(0, AGENT_MAX_TOOL_CALLS_PER_TURN);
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
        const rawArgs = call.function.arguments ?? '{}';
        let parsedArgs: unknown = {};
        try {
          parsedArgs = call.function.arguments ? (JSON.parse(call.function.arguments) as unknown) : {};
        } catch {
          parsedArgs = { _raw: truncate(call.function.arguments, 200) };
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
        const dedupeKey = `${name}\u0000${rawArgs}`;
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

        if (outcome.ok) {
          failureCounts.set(name, 0);
          if (dedupeEligible) {
            reservedKeys.delete(dedupeKey);
            repeatCounts.set(dedupeKey, (repeatCounts.get(dedupeKey) ?? 0) + 1);
          }
        } else {
          // A failed call is not a reusable result: release the reservation so a
          // later retry with the same arguments is really executed.
          if (dedupeEligible) reservedKeys.delete(dedupeKey);
          const count = (failureCounts.get(name) ?? 0) + 1;
          failureCounts.set(name, count);
          if (count >= 3) {
            withdrawn.add(name);
            deps.logger.warn(`tool ${name} withdrawn after ${count} consecutive failures`);
          }
        }

        return {
          call,
          content:
            !outcome.ok && failureCounts.get(name)! >= 3
              ? `${outcome.content}\n\n[系统提示] 工具 ${name} 已连续失败 3 次，本工具已停用；请基于已有信息作答，并在结论中说明该数据缺失。`
              : outcome.content,
        };
      };

      // P2: read/external tools of one assistant message run concurrently (bounded),
      // while write tools act as barriers and keep their original order — the model
      // legitimately emits several independent lookups per turn, which used to be
      // executed strictly one after another.
      let callIndex = 0;
      while (callIndex < calls.length) {
        if (stepIndex >= AGENT_MAX_STEPS) break;
        if (isAborted()) {
          // P0-2: no new tool call once cancelled (its step is never created).
          cancelled = true;
          runError = CANCELLED_ERROR;
          break;
        }

        const batch: (typeof calls)[number][] = [];
        while (
          callIndex < calls.length &&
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
        push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: isAborted() ? CANCELLED_TOOL_RESULT : STEP_CAP_TOOL_RESULT,
        });
      }

      if (cancelled) break;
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

  if (!finalText) {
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
    const step = addStep(
      '收尾作答',
      `推理预算已用尽（第 ${turns}/${maxTurns} 轮）且没有正文：追加 1 次不带工具的总结调用`,
    );
    push({ role: 'user', content: WRAP_UP_INSTRUCTION });
    try {
      const result = await client.chat({
        // No `tools` on purpose: this turn must produce prose, not more calls.
        messages,
        signal: request.signal,
        onDelta: (delta) => {
          streamedText += delta;
          safeEmit(request.sink, { type: 'text', runId, delta });
        },
      });
      promptTokens += result.promptTokens;
      completionTokens += result.completionTokens;
      const text = result.content.trim();
      if (text) push({ role: 'assistant', content: text });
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

  const hitBudgetCap = !runError && !converged;
  const summary =
    hitBudgetCap && finalText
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
    `agent run ${runId} finished (${runError ? 'error' : 'done'}${cancelled ? ', cancelled' : ''}) after ${turns} turns, ${compactionCount} context compaction(s)`,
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
