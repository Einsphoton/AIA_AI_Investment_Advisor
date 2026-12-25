/** Working set for the watchlist's read → write transition. This is never
 * persisted, executed, or used for grounding. Only complete turns qualify. */
import { countMessagesTokens, estimateTokens } from './context.js';
import type { LlmMessage, LlmToolSchema } from './llm.js';

const OPEN = '<<UNTRUSTED_WEB_CONTENT>>';
const CLOSE = '<</UNTRUSTED_WEB_CONTENT>>';
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

function symbolKey(arg: Record<string, unknown>): string {
  return JSON.stringify([arg.market, arg.code, arg.type ?? 'stock']);
}

/** Shorten only the report in a newly appended, acknowledged write. Never
 * synthesize user messages or change a call ID, reasoning trace or receipt. */
function storedReports(turn: LlmMessage[]) {
  const [assistant, ...replies] = turn;
  const calls = assistant?.tool_calls;
  if (!calls?.length || new Set(calls.map(c => c.id)).size !== calls.length) return;
  const updated = calls.slice();
  const symbols = new Set<string>();
  const rejected = new Set<string>();
  try {
    for (const [i, call] of calls.entries()) {
      const name = call.function.name;
      const reply = replies[i];
      if (name !== 'upsert_watch_item' && name !== 'retire_watch_item') return;
      const args: unknown = JSON.parse(call.function.arguments);
      const result: unknown = JSON.parse(reply.content ?? '');
      if (!record(args) || !record(result) || result.error === 'pending_approval') return;
      if (result.error || result.ok === false) {
        rejected.add(symbolKey(args));
        continue;
      }
      if (name !== 'upsert_watch_item') continue;
      if (typeof result.id !== 'string' || !result.id || typeof result.code !== 'string' || !result.code ||
          !result.market || !result.type || result.code !== args.code ||
          result.market !== args.market || result.type !== (args.type ?? 'stock') || !Array.isArray(result.sources) ||
          !Array.isArray(result.warnings)) continue;
      if (typeof args.aiSummary !== 'string' || estimateTokens(args.aiSummary) < 256) continue;
      // The field is optional. Never feed back placeholder text the model
      // could accidentally copy into a subsequent update.
      delete args.aiSummary;
      const text = JSON.stringify(args);
      if (estimateTokens(text) >= estimateTokens(call.function.arguments)) continue;
      updated[i] = { ...call, function: { ...call.function, arguments: text } };
      symbols.add(symbolKey(args));
    }
  } catch { return; }
  if (!symbols.size) return;
  // A failed revision of the same symbol can still need the detailed evidence.
  for (const key of rejected) symbols.delete(key);
  return { assistant: { ...assistant, tool_calls: updated }, symbols };
}

// For pending reports keep unknown rows, net earnings, debt maturities, liquidity,
// operating/investing/financing cash flows and capex for every period.
const detailLines = new Set([
  '营业总成本', '税金及附加', '销售费用', '销售及分销费用', '管理费用', '财务费用', '财务费用/融资成本', '投资收益',
  '营业利润', '利润总额', '税前利润', '所得税', '所得税费用', '少数股东损益', '综合收益总额', '摊薄每股收益',
  '非流动资产合计', '非流动负债合计', '合同资产', '固定资产', '物业厂房及设备', '在建工程', '无形资产', '应付账款',
  '合同负债', '少数股东权益', '留存收益', '所有者权益合计', '销售商品提供劳务收到的现金', '经营活动现金流入小计',
  '经营活动现金流出小计', '投资支付的现金', '取得投资收益收到的现金', '偿还债务支付的现金', '分配股利支付的现金',
  '分配股利利润或偿付利息支付的现金', '现金及现金等价物净增加额', '期初现金及现金等价物余额', '固定资产折旧',
  '无形资产摊销', '折旧摊销',
]);

const historicalNotice = '历史三表仅列核心科目，缺项不可推断，原参数重调可回看原文';

/** Only previously delivered results are eligible. Each series keeps every
 * period, currency, basis, highlights, unavailable reasons and source metadata.
 * The loop can replay the exact original by the same tool name and arguments. */
export function previousEvidence(message: LlmMessage, completed: boolean): string | undefined {
  const { content, name } = message;
  if (message.role !== 'tool' || !content || content.length < 600) return;
  try {
    if (name === 'get_financials' && !content.includes(OPEN)) {
      const data = JSON.parse(content);
      const statements = data?.financials?.statements;
      if (!record(statements) || data.error || data.ok === false || JSON.stringify(data) !== content) return;
      if (data.notice && !(completed && data.notice === historicalNotice)) return;
      let changed = false;
      for (const statement of Object.values(statements)) {
        if (!record(statement) || !record(statement.lines)) return;
        const lines = Object.entries(statement.lines);
        if (lines.some(([, values]) => !Array.isArray(values) ||
            values.some(v => v !== null && typeof v !== 'number'))) return;
        const core = lines.filter(([key]) => completed
          ? /营业总?收入|净利|总资产|资产总计|总负债|^负债合计|经营活动产生/.test(key)
          : !detailLines.has(key));
        if (!core.length || core.length === lines.length) continue;
        statement.lines = Object.fromEntries(core);
        changed = true;
      }
      if (changed) return JSON.stringify({ ...data,
        notice: completed ? '报告已存，历史三表仅列摘要，缺项需原参数重调' : historicalNotice });
    }
    if ((name === 'get_news' || name === 'web_search') && content.startsWith(OPEN) && content.endsWith(CLOSE)) {
      const start = content.indexOf('\n'), end = content.lastIndexOf('\n');
      if (start < 0 || start >= end || content.includes('疑似提示注入')) return;
      const body = content.slice(start + 1, end);
      const data = JSON.parse(body);
      const rows = name === 'get_news' ? data.news : data.results;
      if (!Array.isArray(rows) || data.notice || data.error || data.ok === false ||
          JSON.stringify(data) !== body || body.includes(CLOSE) || body.includes(OPEN)) return;
      for (const row of rows) {
        if (!record(row) || !row.title || !row.url) return;
        delete row[name === 'get_news' ? 'summary' : 'snippet'];
      }
      data.notice = '历史资讯索引，原参数重调可回看摘要';
      return content.slice(0, start + 1) + JSON.stringify(data) + content.slice(end);
    }
  } catch { /* Keep nonstandard and truncated responses unchanged. */ }
}

/** Before the generic emergency truncation pass, make one coordinated edit
 * to already-consumed evidence, leaving bounded room for subsequent receipts.
 * Never rewrite the newest read, even if it is a replay of older evidence. */
export function watchlistContext(messages: LlmMessage[], tools: LlmToolSchema[], inputBudget: number) {
  const last = messages.findLastIndex(m => m.role === 'assistant');
  const before = countMessagesTokens(messages, tools);
  // A recovery goal isn't a delivered tool turn. Keep small runs verbatim.
  if (last < 0 || last < messages.findLastIndex(m => m.role === 'user') ||
      before < inputBudget * 0.75 || messages.at(-1)?.role !== 'tool') {
    return { messages, before, tokens: before, indexed: 0, ledger: false };
  }
  const turn = messages.slice(last);
  const calls = turn[0].tool_calls;
  if (!calls?.length || calls.length !== turn.length - 1 || calls.some((c, i) => !c.id ||
      turn[i + 1].role !== 'tool' || turn[i + 1].tool_call_id !== c.id || turn[i + 1].name !== c.function.name)) {
    return { messages, before, tokens: before, indexed: 0, ledger: false };
  }
  const ledger = storedReports(turn);
  const work = messages.slice();
  if (ledger) work[last] = ledger.assistant;
  const afterWrites = ledger ? countMessagesTokens(work, tools) : before;
  let tokens = afterWrites;
  let indexed = 0;
  if (tokens > inputBudget) {
    // Limit the extra space to a small fraction of the window. Once the
    // request fits, don't cross another large stable prefix just for slack.
    const target = inputBudget - Math.min(ledger ? 4096 : 1536, Math.floor(inputBudget / 8));
    const priorCalls = messages.slice(0, last).flatMap(m => m.tool_calls ?? []);
    const history = new Map(priorCalls.map(c => [c.id, c]));
    // Leave ambiguous transcripts to the generic pairing repair.
    if (history.size !== priorCalls.length || calls.some(c => history.has(c.id))) {
      return { messages: work, ledger: !!ledger, indexed, before, tokens };
    }
    let gap = 0;
    for (let i = last - 1; i >= 0 && tokens > target; i--) {
      if (tokens <= inputBudget && !ledger && gap > 4096) break;
      gap += countMessagesTokens([work[i]]);
      const call = history.get(work[i].tool_call_id ?? '');
      if (!call || call.function.name !== work[i].name) continue;
      let savedReport = false;
      if (work[i].name === 'get_financials' && ledger) {
        try {
          savedReport = ledger.symbols.has(symbolKey(JSON.parse(call.function.arguments)));
        } catch { continue; }
      }
      const content = previousEvidence(work[i], savedReport);
      if (!content) continue;
      const saved = estimateTokens(work[i].content!) - estimateTokens(content);
      if (saved <= 0) continue;
      work[i] = { ...work[i], content };
      tokens -= saved;
      indexed++;
      gap = 0;
    }
    // Do not subject a projection to an additional round of arbitrary text
    // clipping. If it cannot fit, let the normal policy choose from originals.
    if (tokens > inputBudget) {
      const fallback = messages.slice();
      if (ledger) fallback[last] = ledger.assistant;
      return { messages: fallback, ledger: !!ledger, indexed: 0, before, tokens: afterWrites };
    }
  }
  return { messages: work, ledger: !!ledger, indexed, before, tokens };
}

/** Prefetched statements use the same first-view columns as tool reads. A
 * get_financials call can still retrieve the omitted detail on demand. */
export function assetEvidence(data: Record<string, unknown>) {
  if (!data.financials) return data;
  const content = JSON.stringify({ financials: data.financials });
  const short = previousEvidence({ role: 'tool', name: 'get_financials', content }, false);
  if (!short || short.length >= content.length) return data;
  return { ...data, financials: JSON.parse(short).financials, 财报说明: '核心科目，明细可查 get_financials' };
}
