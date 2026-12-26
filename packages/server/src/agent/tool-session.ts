/** Per-run capability boundary, idempotence and evidence replay. */
import { AGENT_MAX_TOOL_CALLS_PER_TURN, AGENT_TOOL_CONCURRENCY } from '@aia/shared';
import type { LlmMessage, LlmToolCall, LlmToolSchema } from './llm.js';
import { type RunIO, truncate } from './run-io.js';
import type { ResearchPlan } from './research-plan.js';
import { hasTool, executeTool, riskOfTool, type ToolContext } from './tools.js';
import { dispatch } from './turn-engine.js';
import { researchToolContent } from './research-payload.js';
const PAPER_DECISION_TOOLS = new Set(['get_quote', 'get_financials', 'create_advice']);
// Stable object-key ordering without changing array order or coercing malformed inputs.
function canonicalArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), (_, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  } catch { return raw; }
}

export function toolSession(io: RunIO, context: ToolContext, plan: ResearchPlan, allTools: LlmToolSchema[],
  remainingSteps: () => number, append: (message: LlmMessage, expanded?: boolean) => void) {
  const { emit, request, runId, addStep, finishStep } = io;
  const research = request.kind !== 'chat' && request.kind !== 'custom';
  const catalog = new Set(allTools.map(t => t.function.name));
  let lastDecisionTurn = 0;
  let failedOrders = 0;
  let deferredOrders = 0;
  const deferredCalls = new Set<string>();
  const seenFailures = new Set<string>();
  const successfulWrites = new Set<string>();
  let skippedCalls = 0;
  const failureCounts = new Map<string, number>();
  // Keep the original successful reply for this run only. A compressed or
  // dropped reply can no longer be referenced by a bare “see above”.
  const reads = new Map<string, { id: string; content: string; turn: number; count: number }>();
  /** Keys currently executing, so two identical calls in one batch cannot both run. */
  const reservedKeys = new Set<string>();

  async function execute(calls: LlmToolCall[], turns: number, visible: LlmMessage[], decisionTurn: boolean, onlyTool?: string) {
    // Writes may only cite receipts that were visible before this model turn.
    const decisionContext = context.paper ? { ...context, quotes: new Map(context.quotes),
      financialDates: new Map(context.financialDates) } : context;
    let progressed = false;
    const expanded = new Set<LlmToolCall>();
    const visibleResults = new Map(visible.filter(m => m.role === 'tool').map(m => [m.tool_call_id, m.content]));
    const runCall = async (call: LlmToolCall) => {
      const name = call.function.name;
      if (onlyTool && name !== onlyTool) {
        return { call, content: `[未执行] 本轮只允许调用 ${onlyTool}。` };
      }
      if (decisionTurn && (!PAPER_DECISION_TOOLS.has(name) || !catalog.has(name))) {
        if (riskOfTool(name) === 'write') skippedCalls += 1;
        return { call, content: '[未执行] 已进入模拟决策收尾，仅可核实报价、财报或暂存模拟单。' };
      }
      if (!catalog.has(name) && hasTool(name)) {
        if (riskOfTool(name) === 'write') skippedCalls++;
        return { call, content: '[未执行] 工具不在本阶段授权清单中。' };
      }
      const rawArgs = call.function.arguments ?? '{}';
      let parsedArgs: unknown = {};
      try {
        parsedArgs = call.function.arguments ? (JSON.parse(call.function.arguments) as unknown) : {};
      } catch {
        parsedArgs = { _raw: truncate(call.function.arguments, 200) };
      }
      const itemId = (parsedArgs as Record<string, unknown> | null)?.[plan.idField];
      const rejected = plan.guard(name, itemId);
      if (rejected) return { call, content: rejected };
      plan.screen?.attempted(name, parsedArgs);
      const reason = plan.screen?.before(name, parsedArgs);
      if (reason) return { call, content: `[未执行] ${reason}` };
      // Reserve in-flight reads too, since identical calls may share a batch.
      const dedupeKey = `${name}\u0000${canonicalArgs(rawArgs)}`;
      if (deferredCalls.has(dedupeKey)) {
        return { call, content: '[未再次执行] 同一写入已提交审批，请勿重复申请。' };
      }
      if ((failureCounts.get(dedupeKey) ?? 0) >= 2) {
        return { call, content: '[未再次执行] 相同参数已失败两次，请更换来源、纠正参数或声明数据缺失。' };
      }
      // A different symbol failing is new information; only a repeated failure is a stall.
      const dedupeEligible = riskOfTool(name) !== 'write';
      const previous = dedupeEligible ? reads.get(dedupeKey) : undefined;
      if (!seenFailures.has(dedupeKey) && !previous) progressed = true;
      if (previous || reservedKeys.has(dedupeKey)) {
        const full = previous && (research ? researchToolContent(name, previous.content) : previous.content);
        const restore = previous && previous.turn !== turns && visibleResults.get(previous.id) !== full;
        const content = restore ? previous.content : `[未再次执行] ${name} 参数相同，直接引用此前结果。`;
        if (previous) {
          previous.count++;
          if (restore) {
            expanded.add(call);
            progressed = true;
            previous.id = call.id;
            previous.turn = turns;
          }
        }
        const detail = restore ? '原结果已压缩，复用本次运行的完整回执' : '参数与之前完全相同，复用已有结果';
        const repeatStep = addStep(
          `跳过重复工具 ${name}`,
          previous ? `与之前相同的调用（第 ${previous.count} 次）` : '同一轮内的重复调用',
          { name, args: rawArgs },
        );
        emit({ type: 'tool-call', runId, id: call.id, name, args: parsedArgs });
        emit({
          type: 'tool-result',
          runId,
          id: call.id,
          name,
          ok: true,
          summary: detail,
        });
        finishStep(repeatStep, 'done', detail, content);
        return { call, content };
      }
      if (dedupeEligible) reservedKeys.add(dedupeKey);

      const effectiveArgs = plan.render(name, parsedArgs) ?? rawArgs;
      const toolStep = addStep(
        `调用工具 ${name}`,
        typeof parsedArgs === 'object' && parsedArgs !== null
          ? Object.entries(parsedArgs as Record<string, unknown>)
              .map(([key, value]) => `${key}=${typeof value === 'string' ? truncate(value, 60) : JSON.stringify(value)?.slice(0, 60)}`)
              .join(' ')
          : '',
        { name, args: effectiveArgs },
      );
      emit({ type: 'tool-call', runId, id: call.id, name, args: parsedArgs });

      const outcome = await executeTool(name, effectiveArgs, name === 'create_advice' ? decisionContext : context);
      emit({
        type: 'tool-result',
        runId,
        id: call.id,
        name,
        ok: outcome.ok,
        summary: outcome.summary,
      });
      finishStep(toolStep, outcome.ok ? 'done' : 'error', outcome.summary, outcome.content);

      // Only an executed decision tool (including an explicit rejection) gives
      // the model a new receipt to interpret. Skips and replays do not.
      if (PAPER_DECISION_TOOLS.has(name)) lastDecisionTurn = turns;
      const deferred = !outcome.ok && outcome.content.includes('"error":"pending_approval"');
      plan.screen?.observe(name, parsedArgs, outcome.content, outcome.ok, deferred);
      if (deferred) deferredCalls.add(dedupeKey);
      if (name === 'create_advice' && !outcome.ok) {
        if (deferred) deferredOrders++;
        else failedOrders++;
      }
      if (outcome.ok || deferred) {
        plan.acknowledge(name, parsedArgs, outcome);
        progressed = true;
        failureCounts.delete(dedupeKey);
        // Portfolio reads made before a write may now be stale.
        if (!dedupeEligible) {
          successfulWrites.add(name);
          for (const key of reads.keys()) {
            if (/^(list_assets|get_asset|list_watchlist|get_budget|list_ipo_offers|get_ipo_offer)\x00/.test(key) ||
                (name === 'create_advice' && key.startsWith('get_quote\x00'))) reads.delete(key);
          }
        }
        if (dedupeEligible) {
          reservedKeys.delete(dedupeKey);
          reads.set(dedupeKey, { id: call.id, turn: turns, count: 1, content: outcome.content });
        }
      } else {
        plan.reject(name, outcome);
        // A failed call is not a reusable result: release the reservation so a
        // later retry with the same arguments is really executed.
        if (dedupeEligible) reservedKeys.delete(dedupeKey);
        seenFailures.add(dedupeKey);
        failureCounts.set(dedupeKey, (failureCounts.get(dedupeKey) ?? 0) + 1);
      }
      return { call, content: outcome.content };
    };

    await dispatch(calls, {
      concurrency: AGENT_TOOL_CONCURRENCY, limit: AGENT_MAX_TOOL_CALLS_PER_TURN,
      cancelled: () => !!request.signal?.aborted, remainingSteps,
      barrier: call => riskOfTool(call.function.name) === 'write',
      invoke: async call => (await runCall(call)).content,
      record(call, content, skipped) {
        if (skipped) skippedCalls++;
        append({ role: 'tool', tool_call_id: call.id, name: call.function.name, content }, expanded.has(call));
      },
    });
    plan.screen?.advance(calls.length);
    if (plan.screen && (skippedCalls || plan.screen.deniedReads())) return progressed;
    const steering = plan.screen?.steer(calls);
    if (steering && !request.signal?.aborted) append({ role: 'user', content: steering });
    return progressed;
  }
  return { execute, stats: () => ({ lastDecisionTurn, failedOrders, deferredOrders,
    skippedCalls: skippedCalls + (plan.screen?.deniedReads() ?? 0), successfulWrites }) };
}
