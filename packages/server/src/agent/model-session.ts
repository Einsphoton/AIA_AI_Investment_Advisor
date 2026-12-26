/** Transport retries, budget accounting and streaming are orthogonal to tool execution. */
import { setTimeout as sleep } from 'node:timers/promises';
import type { InferenceRequestRow } from '../types/models.js';
import { pipelineAllowance } from '../services/pipeline-usage.js';
import { isIncompleteFinish, LlmError, type LlmClient, type ChatRequest, type LlmToolSchema } from './llm.js';
import type { RunIO } from './run-io.js';
import { BRIEFING_TOOL, type ResearchPlan } from './research-plan.js';
import type { modelContext } from './model-context.js';

const CANCELLED_MESSAGE = '已取消（用户中断或连接断开）';
const OVERLOAD_COOLDOWN_MS = 20_000;
export function modelSession(io: RunIO, client: LlmClient, plan: ResearchPlan, memory: ReturnType<typeof modelContext>,
  allTools: LlmToolSchema[], maxTurns: number, window: number, paperDecision: boolean) {
  const { runId, request, addStep, finishStep, emit, deps, repo } = io;
  const { research, reserve } = memory;
  const decision = paperDecision && request.target?.startsWith('advice:');
  const usage = { turns: 0, promptTokens: 0, completionTokens: 0 };
  let latestText = '', streamedText = '';
  let decisionStarted = false, steered = false;
  const isAborted = () => !!request.signal?.aborted;
  let overloadRetried = false;
  // The HTTP client has already tried short retries. Give a busy provider one
  // longer cooldown without consuming a model turn or replaying any tool calls.
  const chatWithCooldown = async (
    chat: ChatRequest,
    turn: number,
    purpose: InferenceRequestRow['purpose'],
    estimatedPromptTokens: number,
  ) => {
    const allowance = pipelineAllowance(estimatedPromptTokens, chat.maxTokens ?? reserve);
    const observed: ChatRequest = {
      ...chat,
      cacheKey: research ? 'aia-v3:research' : undefined,
      reserveAttempt: allowance?.reserve,
      onMetrics: (metrics) => emit({ type: 'metrics', runId, metrics: { ...metrics, turn } }),
      onRequestComplete: (metrics) => {
        allowance?.settle(metrics);
        repo.addInferenceRequest({ ...metrics, runId, turn, purpose, estimatedPromptTokens });
      },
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

  function recover(code: string, reason: string) {
    const { turns } = usage;
    if (!research || isAborted() || turns >= maxTurns || recoveries >= 3 || recoveryReasons.has(code)) return false;
    recoveries++;
    recoveryReasons.add(code);
    recoveryInstruction = plan.recovery(reason);
    const step = addStep('缩小任务后重试', `第 ${turns} 轮：${reason}`);
    finishStep(step, 'done', `已安排第 ${recoveries}/3 次恢复请求，保留此前工具回执。`);
    return true;
  }
  async function exchange(purpose: InferenceRequestRow['purpose'], turn: number, label: string,
    streamText = true, terminalTools?: LlmToolSchema[]) {
    const terminal = purpose !== 'inference';
    const retry = !terminal && recoveryReasons.has('length');
    // Short tool decisions do not need a full report-sized reserve. Never
    // execute a truncated call; one length recovery gets a larger ceiling.
    const complex = decision && (request.complexDecision ?? (Number(request.target?.slice('advice:'.length)) >= 4));
    const ceiling = decision || plan.screen ? (retry ? (complex ? 12288 : 8192) :
      complex ? 8192 : decision ? 4096 : 6144) : Infinity;
    const schemas = terminal ? terminalTools : allTools;
    const frame = memory.prepare(plan, terminal ? '' : recoveryInstruction, retry, terminal, ceiling, terminalTools);
    const turnOutput = frame.output;
    if (frame.compacted) {
      const step = addStep('上下文压缩', '整理已消费的工具证据');
      finishStep(step, 'done', `输入 ${frame.beforeTokens} → ${frame.afterTokens} tokens，压缩 ${frame.shrunkenToolResults} 条工具结果，省略 ${frame.droppedTurns} 轮，窗口 ${window}，预留输出 ${turnOutput}`);
    }
    if (frame.overflowTokens) {
      const message = `上下文超预算 ${frame.overflowTokens} tokens（第 ${turn} 轮，压缩后输入 ${frame.estimated}，输出预留 ${turnOutput}，窗口 ${window}），请检查模型窗口及工具定义。`;
      finishStep(addStep('上下文超预算', message), 'error', message);
      throw new Error(message);
    }
    const scope = terminalTools ? '仅可提交组合简报' : terminal ? '不调用工具'
      : decisionStarted ? '收尾仅允许核价和暂存模拟单' : `可用工具 ${allTools.length} 个`;
    const step = addStep(label, `发送 ${frame.messages.length} 条消息，${scope}`);
    streamedText = '';
    try {
      const result = await chatWithCooldown({ maxTokens: turnOutput, allowActiveStream: research,
        messages: frame.messages, tools: schemas?.length ? schemas : undefined, signal: request.signal,
        onDelta: !streamText ? undefined : delta => {
          streamedText += delta;
          emit({ type: 'text', runId, delta });
        },
      }, turn, purpose, frame.estimated);
      if (research && !terminal) memory.observe(frame.afterTokens, result.promptTokens);
      usage.promptTokens += result.promptTokens;
      usage.completionTokens += result.completionTokens;
      try { repo.updateRun(runId, { ...usage }); } catch (error) { deps.logger.warn(`usage checkpoint failed: ${error}`); }
      if (isIncompleteFinish(result.finishReason)) {
        const message = `模型输出不完整（${result.finishReason}），未执行本轮工具（输出上限 ${turnOutput} tokens，报告用量 ${result.completionTokens} tokens）`;
        if (!terminal && result.finishReason === 'length' && recover('length', message)) {
          finishStep(step, 'error', message);
          return;
        }
        throw new Error(message);
      }
      recoveryReasons.clear();
      recoveryInstruction = '';
      if (result.content.trim()) latestText = result.content.trim();
      const windowNotice = result.promptTokens + turnOutput > window
        ? `；供应商实报输入 ${result.promptTokens}（校准估算 ${frame.estimated}），加预留输出 ${turnOutput} 超过配置窗口 ${window}` : '';
      finishStep(
        step,
        'done',
        `返回 ${result.content.length} 字、${result.toolCalls.length} 个工具调用（tokens: ${result.promptTokens}+${result.completionTokens}${
          result.cachedTokens > 0 ? `，KV cache 命中 ${result.cachedTokens}` : ''
        }${result.ttftMs !== null ? `，首字 ${result.ttftMs}ms` : ''}）${frame.notice}${windowNotice}`,
      );
      return result;
    } catch (error) {
      const message = isAborted() ? CANCELLED_MESSAGE : error instanceof Error ? error.message : String(error);
      finishStep(step, 'error', message);
      if (!terminal && error instanceof LlmError && (error.code === 'LLM_TIMEOUT' || error.code === 'LLM_STREAM') &&
          recover(error.code, message)) return;
      throw error;
    }
  }
  async function infer(turns: number) {
    usage.turns = turns;
    emit({ type: 'progress', runId, done: turns, total: maxTurns, label: `第 ${turns}/${maxTurns} 轮推理` });
    const decisionTurn = paperDecision && maxTurns - turns < Math.min(3, Math.floor(maxTurns / 2));
    // Keep the schema and prior messages byte-stable across the decision boundary.
    // Append once; the tool session enforces the narrower capability.
    if (decisionTurn && !decisionStarted) {
      decisionStarted = true;
      memory.append({ role: 'user', content: '【模拟决策收尾】从现在起仅允许 get_quote 和 create_advice，以及股票买入必需的 get_financials，其他工具均会被拒绝。停止扩大研究范围，只为拟下单标的补核报价，暂存通过风控的订单或按回执修正数量；已有草稿勿重复。无合适机会写 NO_ACTION，证据不足写 INSUFFICIENT_DATA。' });
    }
    if (decision && turns === maxTurns && turns > 1) {
      memory.append({ role: 'user', content: '【最后一轮】停止取证。只可用已核实的证据调用 create_advice，已有草稿或待审批订单不要重复。无单时直接以 NO_ACTION 或 INSUFFICIENT_DATA 开头，简述理由与复评条件。' });
    }
    if (!steered && recoveries && !recoveryInstruction && plan.singleWrite()) {
      memory.append({ role: 'user', content: '本批已发生推理恢复，其余报告每轮仅写回一份，优先保证完整性。' });
      steered = true;
    }
    return exchange('inference', turns, `LLM 推理（第 ${turns} 轮）`);
  }
  return { infer, usage, partial: () => streamedText.trim() || latestText, decision: () => decisionStarted,
    finishBriefing: () => exchange('wrap-up', usage.turns + 1, '补交组合简报', false,
      allTools.filter(tool => tool.function.name === BRIEFING_TOOL)),
    // Only publish decision confirmations after the loop validates them.
    finish: (mode: 'confirm' | 'wait' | 'wrap-up') => exchange(mode === 'confirm' ? 'confirm' : 'wrap-up', usage.turns + 1,
      mode === 'confirm' ? '确认模拟草稿' : mode === 'wait' ? '复核模拟等待理由' : '收尾作答', mode === 'wrap-up') };
}
