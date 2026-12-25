/** A single discovery pass may add a bounded number of researched names, or
 * none. Updates to existing positions do not spend the new-name allowance. */
import { PERSONA_MAP, type InstrumentType, type Market } from '@aia/shared';
import type { Repo } from '../types/repo.js';
import { normalizeCode } from '../datasources/registry.js';
import type { LlmMessage, LlmToolCall } from './llm.js';

type Args = Record<string, unknown>;
const search = new Set(['market_search', 'web_search', 'get_news']);
function instrument(a: Args) {
  const market = a.market as Market, type = (a.type ?? 'stock') as InstrumentType;
  if (!['CN', 'HK', 'US'].includes(market) || !['stock', 'etf', 'fund'].includes(type) ||
      typeof a.code !== 'string' || !a.code.trim()) return;
  const code = normalizeCode(market, a.code);
  return { code, market, type, key: `${market}:${type}:${code}` };
}

export function discovery(repo: Repo, seed: LlmMessage[]) {
  const { persona, watchlistCandidateLimit: limit } = repo.getSettings();
  const gate = PERSONA_MAP[persona].qualityGate;
  const added = new Set<string>();
  const submitted = new Map<string, string>();
  const research = new Map<string, Set<string>>();
  let searched = false, finished = false;
  const needsSearch = () => limit > 0 && !searched && added.size === 0;
  let committed = 0;
  const unresolved = new Set<string>();
  const quotes = new Set<string>();
  let readTurns = 0, overBudget = 0;
  function exhausted(message: string) { overBudget++; return message; }
  const isWrite = (name: string) => name === 'upsert_watch_item' || name === 'retire_watch_item';
  // Reserve the end of a pass for decisions. This is independent of the
  // provider tool schema and never mutates an already-sent prompt.
  function steer(batch: LlmToolCall[]) {
    if (!batch.some(c => !isWrite(c.function.name))) return;
    readTurns++;
    if (readTurns === 3) return '下一轮是最后一次取证。只补影响最终判断的关键缺口，不扩大候选范围。';
    if (readTurns === 4) return '取证已结束。只提交有依据的 upsert_watch_item / retire_watch_item；无变更以 NO_ACTION 开头简述依据和缺口。不要再查行情或总结全池。';
  }
  const receipt = () => ['## 标的复核回执', ...submitted.values()].join('\n');
  const noAction = (text: string) => /^NO_ACTION(?:[：:，。\s-]+)\S/u.test(text.trim());
  function record(name: string, a: Args, content: string) {
    if (name !== 'upsert_watch_item' && name !== 'retire_watch_item') return false;
    try {
      const item = instrument(a);
      const data = JSON.parse(content);
      const pending = data.error === 'pending_approval';
      if (!item || submitted.has(item.key) || (!pending && (data.error || data.ok === false || !data.id))) return false;
      if (!pending && data.code && instrument({ ...a, code: data.code, market: data.market ?? item.market,
        type: data.type ?? item.type })?.key !== item.key) return false;
      unresolved.delete(item.key);
      const retire = name === 'retire_watch_item';
      if (!retire && (data.created === true || (pending && !repo.findWatchItem(item.code, item.market, item.type)))) added.add(item.key);
      const action = pending ? '待审批' : retire ? '退役标记' : data.created ? '新增' : '更新';
      const reason = retire ? a.reason : a.thesis;
      const score = !pending && Number.isFinite(data.qualityScore) ? `，${data.qualityScore} 分` : '';
      const target = !pending && data.targetPrice > 0 ? `，目标价 ${data.targetPrice}` : '';
      submitted.set(item.key, `- ${action} ${item.market} ${item.code}${score}${target}` +
        (typeof reason === 'string' ? `：${reason.slice(0, 140)}` : ''));
      if (a.continueReview !== true) committed++;
      return true;
    } catch { return false; }
  }
  // This is a commit boundary, not a count of generated calls. Every write
  // must have its own matching success / approval receipt. Mixed turns continue.
  function replay(calls: LlmToolCall[], replies: Map<string, { name: string; content: string }>) {
    for (const call of calls) {
      const name = call.function.name;
      const reply = replies.get(call.id);
      if (!reply || reply.name !== name) continue;
      try {
        const a = JSON.parse(call.function.arguments);
        attempted(name, a);
        if (search.has(name)) {
          const raw = reply.content.startsWith('<<UNTRUSTED_WEB_CONTENT>>') ? reply.content.split('\n')[1] : reply.content;
          const data = JSON.parse(raw);
          if (Array.isArray(data.news) || Array.isArray(data.results) || ['no_data', 'no_results'].includes(data.error)) searched = true;
        }
        record(name, a, reply.content);
      } catch { /* Incomplete arguments are not receipts. */ }
    }
    closeTurn(calls.length);
  }
  // Replay by turn, never grant fresh quotation evidence from a previous run.
  let calls: LlmToolCall[] = [];
  let replies = new Map<string, { name: string; content: string }>();
  for (const message of seed) {
    if (message.role === 'assistant') {
      if (calls.length) replay(calls, replies);
      calls = message.tool_calls ?? [];
      replies = new Map();
    } else if (message.role === 'tool' && message.tool_call_id && message.name && message.content) {
      replies.set(message.tool_call_id, { name: message.name, content: message.content });
    }
  }
  if (calls.length) replay(calls, replies);
  // Track attempted mutations separately from successful receipts: the model
  // cannot silently convert a failed write into a successful NO_ACTION.
  function attempted(name: string, raw: unknown) {
    if (!isWrite(name) || !raw || typeof raw !== 'object') return;
    const item = instrument(raw as Args);
    if (item && !submitted.has(item.key)) unresolved.add(item.key);
  }
  function before(name: string, raw: unknown) {
    if (!isWrite(name)) {
      if (readTurns >= 4) return exhausted('取证已结束，仅允许提交变更或明确 NO_ACTION。');
      if (name === 'list_watchlist' && !(raw as Args | null)?.code) return '仅按代码定向补查，不遍历全池。';
      if (name === 'get_quote') {
        const item = raw && typeof raw === 'object' ? instrument(raw as Args) : undefined;
        if (!item) return '请指定核价市场、代码和合法品种。';
        if (!quotes.has(item.key)) {
          if (quotes.size >= 12) return exhausted('已达 12 个核价标的，仅研究已入围标的。');
          quotes.add(item.key);
        }
      }
      return;
    }
    const a = raw as Args;
    const item = a && instrument(a);
    if (!item) return '请明确 code、market 和合法品种。';
    const { code, market, type, key } = item;
    if (submitted.has(key)) return '该标的本轮已提交，请勿重复改写或反向操作。';
    if (name === 'retire_watch_item') return;
    if (repo.findWatchItem(code, market, type)) return;
    if (added.size >= limit) return '本轮新增已达上限，只复核已有标的。';
    if (!searched) return '新增前请先检索池外机会并核对身份。';
    if (typeof a.qualityScore !== 'number' || a.qualityScore < gate || a.qualityScore > 100 ||
        typeof a.thesis !== 'string' || !a.thesis.trim() || typeof a.aiSummary !== 'string' || !a.aiSummary.trim()) {
      return `新增必须有可核实的 thesis、aiSummary，且质量分达到 ${gate}；证据不足不要入池。`;
    }
    const needed = ['get_quote', 'get_series', ...(type === 'stock' ? ['get_financials'] : type === 'fund' ? ['get_fund_info'] : [])];
    const missing = needed.filter(tool => !research.get(key)?.has(tool));
    if (missing.length) return `新增前须先看到该标的有效证据：${missing.join('、')}。缺失则只观察。`;
  }
  // Buffer reads until the next model turn: results the model hasn't seen yet
  // are not evidence for a report generated alongside those reads.
  const fresh: { key: string; name: string }[] = [];
  function observe(name: string, raw: unknown, content: string, ok: boolean, deferred: boolean) {
    if (search.has(name) && (ok || /^\{"error":"no_(data|results)"/.test(content))) searched = true;
    if ((!ok && !deferred) || !raw || typeof raw !== 'object') return;
    const a = raw as Args;
    if (record(name, a, content)) return;
    const item = instrument(name === 'get_fund_info' ? { ...a, market: 'CN', type: 'fund' } : a);
    if (!item) return;
    const { key, code, market } = item;
    try {
      const data = JSON.parse(content);
      if (name === 'get_quote') {
        const q = data.quote;
        const age = Date.now() - Date.parse(q.updatedAt);
        if (q.market !== market || normalizeCode(market, q.code) !== code || !(q.price > 0) ||
            !Number.isFinite(age) || age < -300000 || age > 4 * 86400000) return;
      } else if (name === 'get_financials') {
        if (!data.financials?.periods?.length || !Object.keys(data.financials.statements ?? {}).length) return;
      } else if (name === 'get_series') {
        if (!data.pointCount || !data.latest) return;
      } else if (name !== 'get_fund_info' || !data.fundInfo) return;
      fresh.push({ key, name });
    } catch { /* Never promote malformed responses. */ }
  }
  function closeTurn(count: number) {
    finished = count > 0 && count === committed && !needsSearch() && !unresolved.size;
    committed = 0;
  }
  function advance(count = 0) {
    closeTurn(count);
    for (const { key, name } of fresh.splice(0)) {
      if (!research.has(key)) research.set(key, new Set());
      research.get(key)!.add(name);
    }
  }
  return { before, observe, advance, needsSearch, steer, noAction, attempted,
    deniedReads: () => overBudget, missing: () => [...unresolved],
    receipts: () => submitted.size ? receipt() : undefined,
    completed: () => finished ? receipt() : undefined };
}
