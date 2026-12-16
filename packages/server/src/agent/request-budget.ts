/** The producer and the loop must price the same system prompt, schemas and output. */
import { DEFAULT_LLM, type AgentRunKind, type Persona, type ReportStyle } from '@aia/shared';
import type { Repo } from '../types/repo.js';
import { buildSystemPrompt } from './prompts.js';
import { llmToolSchemas, type AllowWrite } from './tools.js';
import { countMessagesTokens, estimateTokens } from './context.js';

// Keep the catalogue stable across turns. Other stages and interactive chat
// still have their own tools, including any configured external providers.
function relevantTool(kind: AgentRunKind, name: string): boolean {
  if (kind === 'chat' || kind === 'custom' || kind === 'scheduled') return true;
  switch (name) {
    case 'list_option_chain':
    case 'screen_option_candidates':
      return kind === 'option-advice' || kind === 'crisis-analysis';
    case 'list_ipo_offers':
    case 'get_ipo_offer':
    case 'get_ipo_prospectus':
      return kind === 'ipo-analysis';
    case 'record_ipo_subscription':
    case 'record_ipo_allotment':
      return false;
    case 'get_crisis_indicators':
      return kind === 'crisis-analysis';
    default:
      return true;
  }
}

export function requestFrame(kind: AgentRunKind, settings: { persona: Persona; reportStyle: ReportStyle }, writes: AllowWrite[]) {
  const systemPrompt = buildSystemPrompt({
    persona: settings.persona, reportStyle: settings.reportStyle, kind,
    extra: `【模拟优先:${settings.persona}】create_advice 仅暂存模拟股票/ETF订单，create_option_advice 仅计算研究方案。不得宣称成交或提供未经验证的实盘指令。\n本次运行授权写入：${
      writes.length ? [...writes].sort().join('、') : '无（仅只读）'
    }。`,
  });
  const tools = llmToolSchemas(kind, writes)
    .filter(tool => relevantTool(kind, tool.function.name))
    .sort((a, b) => a.function.name.localeCompare(b.function.name, 'en'));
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

interface ResearchColumns<T> {
  fields: (keyof T)[];
  optionalFields?: (keyof T)[];
  excerpts: (keyof T)[];
  /** Extra allowance above the minimal index, shared by all symbols. */
  extraTokens: number;
}

function excerpt(value: unknown, chars: number): string {
  const text = String(value ?? '');
  if (text.length <= chars) return text;
  return text.slice(0, chars).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// Store the field names once. Shorten old prose before dropping numeric fields,
// sharing the same allowance across symbols regardless of their position.
function researchTable<T>(rows: T[], research: ResearchColumns<T>, limit: number): string | undefined {
  const { fields, excerpts, optionalFields = [] } = research;
  const columns = excerpts.filter(key => rows.some(row => row[key]));
  const layouts = optionalFields.length ? [[...fields, ...optionalFields], fields] : [fields];
  for (const layout of layouts) {
    const core = rows.map(row => layout.map(key => row[key]));
    const base = JSON.stringify({ 总数: rows.length, 省略数: 0, 字段: layout, 明细: core });
    if (estimateTokens(base) > limit) continue;
    if (!columns.length) return base;
    for (const chars of [120, 64, 32, 16]) {
      const details = rows.map((row, i) => [...core[i], ...columns.map(key => excerpt(row[key], chars))]);
      const table = JSON.stringify({ 总数: rows.length, 省略数: 0, 字段: [...layout, ...columns], 明细: details });
      if (estimateTokens(table) <= limit) return table;
    }
    return base;
  }
}

/** Prefer a compact index of all rows to a detailed prefix. The detail cap leaves room for later evidence. */
export function fitIndex<T>(
  rows: T[],
  budget: number,
  compact: (row: T) => unknown,
  lookup: string,
  research?: ResearchColumns<T>,
): string {
  const full = JSON.stringify(rows);
  if (estimateTokens(full) <= (research ? Math.min(budget, 1200) : budget)) return full;
  const index = rows.map(compact);
  const render = (count: number) => JSON.stringify({ 总数: rows.length, 省略数: rows.length - count,
    提示: `精简索引，证据不足先用 ${lookup} 按需补查，不得假定已复核未展示项`, 明细: index.slice(0, count) });
  const minimal = render(rows.length);
  const indexTokens = estimateTokens(minimal);
  if (indexTokens <= budget) {
    if (!research || !rows.length) return minimal;
    const limit = Math.min(budget, indexTokens + research.extraTokens);
    return researchTable(rows, research, limit) ?? minimal;
  }
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const n = Math.ceil((lo + hi) / 2);
    if (estimateTokens(render(n)) <= budget) lo = n;
    else hi = n - 1;
  }
  return render(lo);
}
