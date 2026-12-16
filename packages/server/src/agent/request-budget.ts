/** The producer and the loop must price the same system prompt, schemas and output. */
import { DEFAULT_LLM, type AgentRunKind, type Persona, type ReportStyle } from '@aia/shared';
import type { Repo } from '../types/repo.js';
import { buildSystemPrompt } from './prompts.js';
import { llmToolSchemas, type AllowWrite } from './tools.js';
import { countMessagesTokens, estimateTokens } from './context.js';

export function requestFrame(kind: AgentRunKind, settings: { persona: Persona; reportStyle: ReportStyle }, writes: AllowWrite[]) {
  const systemPrompt = buildSystemPrompt({
    persona: settings.persona, reportStyle: settings.reportStyle, kind,
    extra: `【模拟优先:${settings.persona}】create_advice 仅暂存模拟股票/ETF订单，create_option_advice 仅计算研究方案。不得宣称成交或提供未经验证的实盘指令。\n本次运行授权写入：${
      writes.length ? [...writes].sort().join('、') : '无（仅只读）'
    }。`,
  });
  const tools = llmToolSchemas(kind, writes).filter(tool => {
    if (!['asset-analysis', 'watchlist-analysis', 'advice'].includes(kind)) return true;
    return !/^(list_option_chain|screen_option_candidates|list_ipo_offers|get_ipo_offer|get_ipo_prospectus|get_crisis_indicators)$/.test(tool.function.name);
  }).sort((a, b) => a.function.name.localeCompare(b.function.name, 'en'));
  return { systemPrompt, tools };
}

export function outputBudget(contextTokens: number, maxTokens: number): number {
  return Math.max(1, Math.min(maxTokens, Math.floor(contextTokens / 4)));
}

/** Keep a third of the variable space for the first round of tool replies and thinking. */
export function goalBudget(repo: Repo, kind: AgentRunKind, writes: AllowWrite[]): number {
  const settings = repo.getSettings();
  const window = settings.llm?.contextTokens || DEFAULT_LLM.contextTokens;
  const output = outputBudget(window, settings.llm?.maxTokens || DEFAULT_LLM.maxTokens);
  const { systemPrompt, tools } = requestFrame(kind, settings, writes);
  const fixed = countMessagesTokens([{ role: 'system', content: systemPrompt }, { role: 'user', content: '' }], tools);
  return Math.max(0, Math.floor((window - output - fixed) * 2 / 3));
}

/** Prefer a compact index of all rows to a detailed prefix. The detail cap leaves room for later evidence. */
export function fitIndex<T>(
  rows: T[],
  budget: number,
  compact: (row: T) => unknown,
  lookup: string,
  maxDetailTokens = budget,
): string {
  const full = JSON.stringify(rows);
  if (estimateTokens(full) <= Math.min(budget, maxDetailTokens)) return full;
  const index = rows.map(compact);
  const render = (count: number) => JSON.stringify({ 总数: rows.length, 省略数: rows.length - count,
    提示: `精简索引，证据不足先用 ${lookup} 按需补查，不得假定已复核未展示项`, 明细: index.slice(0, count) });
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const n = Math.ceil((lo + hi) / 2);
    if (estimateTokens(render(n)) <= budget) lo = n;
    else hi = n - 1;
  }
  return render(lo);
}
