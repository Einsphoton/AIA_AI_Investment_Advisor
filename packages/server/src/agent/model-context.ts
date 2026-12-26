/** The journal is append-only. This disposable projection is the only mutable
 * model state. Reduce new evidence on entry, not by re-summarising the prefix. */
import { AGENT_MIN_RECENT_TURNS, type AgentRunKind } from '@aia/shared';
import { isDeepStrictEqual } from 'node:util';
import { compactContext, countMessagesTokens, estimateTokens } from './context.js';
import type { LlmMessage, LlmToolSchema } from './llm.js';
import { promptPricing } from '../services/pipeline-usage.js';
import { outputBudget } from './request-budget.js';
import { researchToolContent } from './research-payload.js';
import { previousEvidence, watchlistContext } from './watchlist-context.js';
import type { ResearchPlan } from './research-plan.js';

/** Keep primary financial lines for every period, range stats, recent bars,
 * headlines and sources. An exact repeat expands once from the raw journal. */
export function firstView(name: string, raw: string): string {
  const full = researchToolContent(name, raw);
  if (raw.length < 1200) return full;
  if (name === 'get_series') {
    try {
      const data = JSON.parse(raw);
      if (!data.stats || !data.latest || !Array.isArray(data.recent) || data.recent.length <= 16 ||
          data.error || data.ok === false || data.notice || raw.includes('<<UNTRUSTED_WEB_CONTENT>>') || JSON.stringify(data) !== raw) return full;
      data.notice = `仅列末12根，共${data.recent.length}根可按原参数展开`;
      data.recent = data.recent.slice(-12);
      const short = researchToolContent(name, JSON.stringify(data));
      return estimateTokens(short) < estimateTokens(full) ? short : full;
    } catch { return full; }
  }
  const index = previousEvidence({ role: 'tool', name, content: raw }, false);
  if (!index) return full;
  let result = index.replace('历史三表仅列核心科目', '三表仅列核心科目');
  if (name === 'web_search' || name === 'get_news') {
    // Preserve the original trust boundary and all links. Include full leading
    // excerpts so screening doesn't require a second round by default.
    const start = raw.indexOf('\n') + 1, end = raw.lastIndexOf('\n');
    const data = JSON.parse(raw.slice(start, end));
    const rows = name === 'get_news' ? data.news : data.results;
    if (rows.length <= 3) return full;
    for (const item of rows.slice(3)) delete item[name === 'get_news' ? 'summary' : 'snippet'];
    data.notice = '第4条起仅列索引，原参数重调可展开摘要';
    result = raw.slice(0, start) + JSON.stringify(data) + raw.slice(end);
  }
  return estimateTokens(result) < estimateTokens(full) ? result : full;
}

export function modelContext(kind: AgentRunKind, tools: LlmToolSchema[], window: number, max: number,
  persist: (message: LlmMessage) => void, model = '') {
  const price = promptPricing(kind, model);
  const reserve = outputBudget(window, max);
  const research = kind !== 'chat' && kind !== 'custom';
  const toolCost = countMessagesTokens([], tools);
  let live: LlmMessage[] = [];
  let liveTokens = toolCost;
  let validated = false;
  let previous: LlmMessage[] = [];
  let anchor: { raw: number; actual: number } | undefined;
  function observe(raw: number, actual: number) {
    price.observe(raw, actual);
    // Recovery, tool-free and re-scoped requests do not represent the live
    // prefix. Ignore implausibly low usage (including placeholder zeros).
    anchor = actual >= raw && actual <= raw * 2 && raw === liveTokens &&
      previous.length === live.length && previous.every((m,i) => m === live[i]) ? { raw, actual } : undefined;
  }
  function append(message: LlmMessage, expanded = false) {
    persist(message);
    if (research && message.role === 'tool' && message.name && message.content) {
      const project = expanded ? researchToolContent : firstView;
      live.push({ ...message, content: project(message.name, message.content) });
    } else live.push(message);
    liveTokens += countMessagesTokens([live[live.length - 1]]);
  }
  function prepare(plan: ResearchPlan, instruction: string, lengthRetry: boolean, terminal = false,
    ceiling = Infinity, terminalTools?: LlmToolSchema[]) {
    const framed = plan.scoped(live, instruction);
    const schemas = terminal ? terminalTools : tools;
    const scale = research ? price.scale() : 1;
    // The provider already counted this exact prefix. Apply the conservative
    // scale only to the append; do not repeatedly reprice the old transcript
    // at the most expensive observed ratio. Rewrites use full pricing again.
    const warm = anchor && validated && !terminal && framed === live
      ? Math.ceil(anchor.actual * 1.03 + (liveTokens - anchor.raw) * scale) : undefined;
    function fit(output: number) {
      const limit = Math.floor((window - output) / scale);
      // Imported history goes through pairing repair once. Subsequent complete
      // turns are paired by dispatch; on the warm path only price the suffix.
      const standard = !terminal && framed === live;
      const underPressure = kind === 'watchlist-analysis' && liveTokens >= limit * 0.75;
      const fits = warm !== undefined ? warm + output <= window : liveTokens <= limit && !underPressure;
      if (standard && validated && fits) {
        return { messages: live.slice(), output, beforeTokens: liveTokens, afterTokens: liveTokens,
          view: undefined, warm, compacted: false, overflowTokens: 0, droppedTurns: 0, shrunkenToolResults: 0, hardTrimmedMessages: 0 };
      }
      const view = standard && underPressure
        ? watchlistContext(framed, tools, limit) : undefined;
      const messages = view?.messages ?? framed;
      const options = { budgetTokens: limit + output, minRecentTurns: AGENT_MIN_RECENT_TURNS,
        fitRecentTools: kind !== 'chat', tools: schemas, outputReserveTokens: output };
      // On an actual overflow, reclaim headroom once instead of invalidating
      // a long prefix again after each small receipt. Never sacrifice a goal.
      const cost = view?.tokens ?? (standard ? liveTokens : countMessagesTokens(messages, schemas));
      const slack = research && !terminal && cost > limit ? Math.min(6144, Math.floor(limit / 8)) : 0;
      let compacted = compactContext(messages, { ...options, budgetTokens: options.budgetTokens - slack });
      if (slack && compacted.overflowTokens) compacted = compactContext(messages, options);
      return { ...compacted, view, output, warm: undefined };
    }
    const normal = Math.min(ceiling, reserve);
    let result = fit(lengthRetry ? Math.min(max, window, ceiling) : normal);
    if (result.overflowTokens && result.output > normal) result = fit(normal);
    const { view } = result;
    const estimated = result.warm ?? Math.ceil(result.afterTokens * scale);
    let notice = result.warm !== undefined ? `；前缀实报 ${anchor!.actual} + 增量校准 ≈ ${estimated}` : scale > 1 ? `；输入校准 ${result.afterTokens} × ${scale.toFixed(2)} ≈ ${estimated}` : '';
    if (view && (view.indexed || view.ledger)) {
      notice += `；标的上下文估算 ${view.before} → ${view.tokens} tokens`;
      if (view.ledger) notice += '，省去已存报告正文';
      if (view.indexed) notice += `，整理历史证据 ${view.indexed} 条`;
    }
    if (previous.length && !terminal) {
      let same = 0;
      while (same < previous.length && isDeepStrictEqual(previous[same], result.messages[same])) same++;
      notice += `；与上轮相同的消息前缀 ${same}/${previous.length} 条`;
    }
    if (!result.overflowTokens) {
      if (framed === live && !terminal) {
        live = result.messages.slice();
        liveTokens = result.afterTokens;
        validated = true;
      }
      previous = result.messages;
    }
    return { ...result, notice, estimated,
      overflowTokens: Math.max(result.overflowTokens, estimated + result.output - window) };
  }
  return { append, prepare, reserve, research, observe, visible: () => previous };
}
