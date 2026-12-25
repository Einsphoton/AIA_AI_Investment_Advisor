/** Protocol only. No database, prompts, transport, or portfolio state. */
import type { ChatResult, LlmMessage, LlmToolCall } from './llm.js';

export interface EngineHooks {
  maxTurns: number;
  signal?: AbortSignal;
  remainingSteps(): number;
  append(message: LlmMessage): void;
  completed(): string | undefined;
  infer(turn: number): Promise<ChatResult | undefined>; // undefined = bounded recovery queued
  followUp(text: string): string | undefined;
  execute(calls: LlmToolCall[], turn: number): Promise<boolean>;
}
export type Stop = 'complete' | 'cancelled' | 'steps' | 'turns' | 'stalled';
export interface Exit { stop: Stop; text: string }

/** A completed tool batch can end the job without another inference. Only a
 * tool-free assistant response is a final answer; steering enters at boundaries. */
export async function drive(hooks: EngineHooks): Promise<Exit> {
  let idle = 0;
  for (let turn = 1; ; turn++) {
    if (hooks.signal?.aborted) return { stop: 'cancelled', text: '' };
    const receipt = hooks.completed();
    if (receipt !== undefined) return { stop: 'complete', text: receipt };
    if (turn > hooks.maxTurns) return { stop: 'turns', text: '' };
    if (hooks.remainingSteps() <= 0) return { stop: 'steps', text: '' };
    if (idle >= 2) return { stop: 'stalled', text: '' };
    const reply = await hooks.infer(turn);
    if (!reply) continue;
    const calls = reply.toolCalls;
    if (!calls.length) {
      if (reply.content) hooks.append({ role: 'assistant', content: reply.content });
      const next = turn < hooks.maxTurns && !hooks.signal?.aborted ? hooks.followUp(reply.content) : undefined;
      if (!next) return { stop: 'complete', text: reply.content.trim() };
      hooks.append({ role: 'user', content: next });
      continue;
    }
    if (new Set(calls.map(c => c.id)).size !== calls.length || calls.some(c => !c.id)) {
      throw new Error('工具调用 ID 缺失或重复，未执行本轮工具');
    }
    hooks.append({ role: 'assistant', content: reply.content || null, tool_calls: calls,
      ...(reply.reasoningContent ? { reasoning_content: reply.reasoningContent } : {}) });
    idle = await hooks.execute(calls, turn) ? 0 : idle + 1;
  }
}

interface Dispatch {
  concurrency: number;
  limit: number;
  cancelled(): boolean;
  remainingSteps(): number;
  barrier(call: LlmToolCall): boolean;
  invoke(call: LlmToolCall): Promise<string>;
  record(call: LlmToolCall, content: string, skipped: boolean): void;
}

/** Rolling read pool: do not wait for the slowest read to start the next.
 * Every write drains the pool. Flush in issue order, including skipped calls. */
export async function dispatch(calls: LlmToolCall[], port: Dispatch): Promise<void> {
  let cursor = 0, flushed = 0;
  const replies = new Map<number, string>();
  let failure: Error | undefined;
  const allowed = () => !failure && cursor < calls.length && cursor < port.limit &&
    !port.cancelled() && port.remainingSteps() > 0;
  const run = async (i: number) => {
    try { replies.set(i, await port.invoke(calls[i])); }
    catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      replies.set(i, '[运行中断] 执行结果未知，先核对状态，禁止直接重复写入。');
    }
    while (replies.has(flushed)) {
      port.record(calls[flushed], replies.get(flushed)!, false);
      replies.delete(flushed++);
    }
  };
  const reader = async () => {
    while (allowed() && !port.barrier(calls[cursor])) await run(cursor++);
  };
  while (allowed()) {
    if (port.barrier(calls[cursor])) await run(cursor++);
    else await Promise.all(Array.from({ length: Math.max(1, port.concurrency) }, reader));
  }
  for (; cursor < calls.length; cursor++) {
    port.record(calls[cursor], port.cancelled() ? '[已取消] 该工具调用未执行（运行已取消）。'
      : failure ? '[未执行] 前序调用中断。' : port.remainingSteps() <= 0 ? '[未执行] 达到本次运行的步骤上限，该工具调用未执行。'
      : `[未执行] 超出单轮 ${port.limit} 次工具调用上限。请下一轮只补未执行项。`, true);
  }
  if (failure) throw failure;
}
