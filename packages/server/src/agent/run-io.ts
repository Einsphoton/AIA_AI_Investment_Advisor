/** One adapter owns step numbering, event delivery and durable trajectory. */
import { randomUUID } from 'node:crypto';
import type { AgentEvent, AgentStep, ChatMessage } from '@aia/shared';
import type { AgentDeps, AgentRunRequest, EventSink } from '../types/agent.js';
import type { RunMessageRow } from '../types/models.js';
import type { LlmMessage } from './llm.js';
export function safeEmit(sink: EventSink | undefined, event: AgentEvent): void {
  try {
    sink?.(event);
  } catch {
    /* disconnected client: keep running (ARCHITECTURE §5 可中断) */
  }
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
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

export type RunIO = ReturnType<typeof createRunIO>;
export function createRunIO(deps: AgentDeps, request: AgentRunRequest, runId: string, preparation: AgentStep | null) {
  const repo = deps.getRepo();
  const emit = (event: AgentEvent) => safeEmit(request.sink, event);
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

  function seed(systemPrompt: string, resumeId: string | null, persona: string, pending?: unknown[][]): LlmMessage[] {
    if (!resumeId) {
      const messages: LlmMessage[] = [{ role: 'system', content: systemPrompt }];
      if (request.kind === 'chat' && request.messages) messages.push(...historyToMessages(request.messages));
      if (request.goal || messages.length === 1) {
        const last = messages.at(-1)!;
        if (last.role !== 'user' || last.content !== request.goal) messages.push({ role: 'user', content: request.goal });
      }
      return messages;
    }
    const stored = repo.listRunMessages(resumeId);
    if (!stored.length) throw new Error(`该运行（${resumeId}）没有可续跑的轨迹：未找到任何持久化消息。`);
    const prior = stored[0]?.role === 'system' ? /【模拟优先:([a-z]+)】/.exec(stored[0].content)?.[1] : null;
    if (prior && prior !== persona) throw new Error('投资性格已变更，原任务不能跨性格续跑，请重新分析');
    const messages = repairTranscript(stored.map(runMessageToLlmMessage));
    if (messages[0]?.role !== 'system') messages.unshift({ role: 'system', content: systemPrompt });
    else if (request.kind === 'advice') messages[0].content = systemPrompt;
    if (request.kind === 'advice' && pending) messages.push({ role: 'user', content:
      `上轮未成功提交的模拟草稿已丢弃。请按当前模拟账户重新检查，已挂单不要重复：${JSON.stringify(pending)}` });
    const last = messages.at(-1);
    if (request.goal && !(last?.role === 'user' && last.content === request.goal)) messages.push({ role: 'user', content: request.goal });
    else if (!request.goal && messages.at(-1)?.role === 'assistant') messages.push({ role: 'user', content: '核对未完成事项和已有回执后继续，勿重复提交。' });
    return messages;
  }
  return { deps, request, repo, runId, emit, addStep, finishStep, seed, persist, steps: () => stepIndex };
}
