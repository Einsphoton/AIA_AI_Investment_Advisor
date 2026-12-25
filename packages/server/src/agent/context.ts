/**
 * Context governance (P0-1) — deterministic, LLM-free token estimation and
 * history compaction for the agent loop.
 *
 * Contract (docs/ARCHITECTURE.md §4.4, docs/API.md §3):
 *  1. `system` messages are **never** modified or dropped. `user` messages are
 *     equally immutable: the first one is the run's goal, and the pipelines embed
 *     the whole pre-fetched dataset in it as JSON — rewriting it hands the model a
 *     truncated payload (`Unterminated string in JSON`) that it then re-fetches.
 *     A goal that cannot fit its budget surfaces as `overflowTokens`, honestly,
 *     until the producer shrinks it.
 *  2. The most recent `minRecentTurns` turns stay byte-for-byte intact by default.
 *     Pipelines can opt into a final emergency pass over recent tool bodies. A "turn"
 *     is a user message in a chat and an assistant+tool group in a pipeline run
 *     (which has exactly one user message) — see {@link protectBoundary}.
 *  3. Shrink only as many older tool results as needed, starting closest to
 *     the protected window. Pipelines shorten web excerpts before structured data.
 *  4. Still over budget → drop complete older assistant-tool_calls groups,
 *     again working backwards, and place the notice at the first omission.
 *  5. The assistant↔tool pairing invariant is repaired **both ways**: orphan
 *     `tool` messages are dropped, and a `tool_calls` entry with no result gets
 *     a synthetic `[已取消]` result (a cancelled run can leave that gap).
 *  6. No LLM, no randomness, no clock: the same input always yields the same
 *     output for the same transcript and budget.
 *
 * Budget: `budgetTokens - outputReserveTokens` (the reserve pays for the model's
 * own answer). Tool schemas count towards it, because they are part of the
 * request. When the estimate exceeds the budget we shrink → drop → **hard-trim**
 * (step 3); the result reports `overflowTokens > 0` when even that cannot fit
 * (e.g. the system prompt alone is larger than the budget), so callers can warn
 * instead of pretending the request fits.
 *
 * Owner: agent-engine (P0-1); step-3 hard trim and the reverse pairing repair
 * were added by Lead after independent verification found D3/D4.
 */
import {
  AGENT_MIN_RECENT_TURNS,
  AGENT_OLD_TOOL_RESULT_CHARS,
  AGENT_OUTPUT_RESERVE_TOKENS,
} from '@aia/shared';
import type { LlmMessage, LlmToolSchema } from './llm.js';

/** Prefix added to a shrunk historical tool result. */
export const COMPACTED_TOOL_MARKER = '[已压缩]';
/** Prefix of the single synthetic notice describing dropped history. */
export const DROPPED_HISTORY_MARKER = '[历史压缩]';
/** Placeholder result for a tool call that never ran (cancelled / capped run). */
export const CANCELLED_TOOL_MARKER = '[已取消]';
/** Floor a message content is trimmed to by the hard pass (D3). */
const HARD_TRIM_FLOOR_CHARS = 400;

/** Token cost of one message's framing (`role`, separators, …). */
const MESSAGE_OVERHEAD_TOKENS = 4;
/** Tokens per ASCII character (≈ 4 chars per token). */
const ASCII_TOKENS_PER_CHAR = 0.25;
/** Longest tool name echoed back into a shrunk result. */
const MAX_TOOL_NAME_CHARS = 48;
/** Matches the notice so a second pass updates it instead of adding another. */
const DROPPED_COUNT_PATTERN = /已省略\s*(\d+)\s*轮/;
const WEB_FENCE = ['<<UNTRUSTED_WEB_CONTENT>>', '<</UNTRUSTED_WEB_CONTENT>>'] as const;

export interface CompactOptions {
  /** Total context window of the model (e.g. `llm.contextTokens`). */
  budgetTokens: number;
  /** Tool schemas sent with the request; they consume budget too. */
  tools?: LlmToolSchema[];
  /** Most recent user turns kept verbatim (default `AGENT_MIN_RECENT_TURNS`). */
  minRecentTurns?: number;
  /** Tokens reserved for the answer (default `AGENT_OUTPUT_RESERVE_TOKENS`). */
  outputReserveTokens?: number;
  /** Pipeline only: if the normal protected window cannot fit, bound tool bodies, not the goal. */
  fitRecentTools?: boolean;
}

export interface CompactResult {
  messages: LlmMessage[];
  /** True only when something was really shrunk or dropped. */
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  /** Number of whole assistant+tool groups dropped by this call. */
  droppedTurns: number;
  /** Number of historical tool results shrunk by this call. */
  shrunkenToolResults: number;
  /**
   * D3: tokens still exceeding the budget after the hard-trim pass. `> 0` means
   * the request WILL be over budget (the system prompt plus one minimum message
   * cannot be compressed further) — the caller must log/emit a warning instead
   * of silently pretending the budget was respected.
   */
  overflowTokens: number;
  /** D3: messages force-trimmed by the hard pass (recent results included). */
  hardTrimmedMessages: number;
}

/** East-Asian wide code points that cost ≈ 1 token per character. */
function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) || // Hangul Jamo
    (code >= 0x2e80 && code <= 0x303e) || // CJK radicals / Kangxi / CJK punctuation
    (code >= 0x3041 && code <= 0x33ff) || // Kana, CJK compatibility
    (code >= 0x3400 && code <= 0x4dbf) || // CJK ext A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK unified
    (code >= 0xa000 && code <= 0xa4cf) || // Yi
    (code >= 0xac00 && code <= 0xd7a3) || // Hangul syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
    (code >= 0xfe30 && code <= 0xfe4f) || // CJK compatibility forms
    (code >= 0xff00 && code <= 0xff60) || // Fullwidth forms
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3ffff) // CJK ext B+
  );
}

/**
 * Rough token estimate: CJK/wide characters ≈ 1 token each, ASCII ≈ 1/4 token,
 * other code points (emoji, accented letters, …) ≈ 1 token. Rounded up, so the
 * estimate is monotone: a longer text never scores lower than a shorter one.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let wide = 0;
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) ascii += 1;
    else if (isWideCodePoint(code)) wide += 1;
    else other += 1;
  }
  return Math.ceil(wide + other + ascii * ASCII_TOKENS_PER_CHAR);
}

function messageTokens(message: LlmMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS;
  if (typeof message.content === 'string') tokens += estimateTokens(message.content);
  // Thinking-mode traces are sent back with the request (`LlmMessage.reasoning_content`)
  // and are billed like any other text, but they used to be invisible here — the
  // budget check under-read every request by 14–22%, so overflow was noticed one
  // to five turns late (or never) while the request already exceeded the window.
  if (typeof message.reasoning_content === 'string') tokens += estimateTokens(message.reasoning_content);
  if (message.name) tokens += estimateTokens(message.name);
  if (message.tool_call_id) tokens += estimateTokens(message.tool_call_id) + 2;
  for (const call of message.tool_calls ?? []) {
    tokens +=
      estimateTokens(call.id ?? '') +
      estimateTokens(call.function?.name ?? '') +
      estimateTokens(call.function?.arguments ?? '') +
      8;
  }
  return tokens;
}

/** Token estimate of a whole request body (messages + tool schemas). */
export function countMessagesTokens(messages: LlmMessage[], tools?: LlmToolSchema[]): number {
  let total = 0;
  for (const message of messages) total += messageTokens(message);
  for (const tool of tools ?? []) total += estimateTokens(JSON.stringify(tool));
  return total;
}

/** `ok` / `fail` keyword kept in a shrunk tool result. */
function toolStatus(content: string): 'ok' | 'fail' {
  if (/"ok"\s*:\s*false/.test(content)) return 'fail';
  if (/"errors?"\s*:/.test(content)) return 'fail';
  if (/^\s*(?:错误|失败|无法)/.test(content)) return 'fail';
  return 'ok';
}

/** Shrinks one historical tool result to `AGENT_OLD_TOOL_RESULT_CHARS` chars. */
function shrinkToolResult(content: string, name: string | undefined): string {
  const tool = (name ?? 'unknown').slice(0, MAX_TOOL_NAME_CHARS);
  const prefix = `${COMPACTED_TOOL_MARKER} [tool=${tool} ${toolStatus(content)}] `;
  return prefix + truncateExcerpt(content, AGENT_OLD_TOOL_RESULT_CHARS - prefix.length);
}

function truncateExcerpt(content: string, maxChars: number): string {
  const [open, close] = WEB_FENCE;
  const untrusted = content.includes(open);
  const room = maxChars - 1 - (untrusted ? open.length + close.length : 0);
  const text = untrusted ? content.replaceAll(open, '').replaceAll(close, '') : content;
  const preview = text.slice(0, Math.max(0, room)).replace(/[\uD800-\uDBFF]$/, '');
  return untrusted ? `${open}${preview}…${close}` : `${preview}…`;
}

/** Keep each tool reply paired with its exact call. Share the remaining budget across
 * large replies; small ones (notably write receipts) stay intact. Excerpts are explicitly
 * labelled text, not a broken JSON document or a fabricated complete data series. */
function fitToolBodies(messages: LlmMessage[], excess: number): number {
  if (excess <= 0) return 0;
  const bodies = messages.flatMap(message => {
    if (message.role !== 'tool' || !message.content) return [];
    const tokens = estimateTokens(message.content);
    return tokens > 96 ? [{ message, tokens, content: message.content }] : [];
  }).sort((a, b) => a.tokens - b.tokens);
  let room = bodies.reduce((sum, b) => sum + b.tokens, 0) - excess;
  let changed = 0;
  for (const [i, { message, tokens, content }] of bodies.entries()) {
    const cap = Math.max(96, Math.floor(room / (bodies.length - i)));
    if (tokens <= cap) { room -= tokens; continue; }
    const [open, close] = WEB_FENCE;
    const untrusted = content.includes(open);
    const text = untrusted ? content.replaceAll(open, '').replaceAll(close, '') : content;
    const excerpt = (n: number) => {
      const preview = text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
      return JSON.stringify({ notice: `${COMPACTED_TOOL_MARKER} 仅摘录，缺失部分不可推断`, status: toolStatus(content),
        preview: untrusted ? `${open}${preview}${close}` : preview });
    };
    let lo = 0, hi = Math.min(text.length, cap * 4);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (estimateTokens(excerpt(mid)) <= cap) lo = mid;
      else hi = mid - 1;
    }
    message.content = excerpt(lo);
    room -= estimateTokens(message.content);
    changed++;
  }
  return changed;
}

function cloneMessage(message: LlmMessage): LlmMessage {
  const copy: LlmMessage = { role: message.role, content: message.content };
  if (message.tool_calls) copy.tool_calls = message.tool_calls.map((call) => ({ ...call, function: { ...call.function } }));
  if (message.tool_call_id !== undefined) copy.tool_call_id = message.tool_call_id;
  if (message.name !== undefined) copy.name = message.name;
  // Thinking-mode providers (DeepSeek) reject an assistant message that carries
  // `tool_calls` without its `reasoning_content` being sent back — dropping the
  // field here used to be invisible only because compaction never actually ran
  // on pipeline transcripts. Now that it does, losing it would turn every
  // compacted tool loop into HTTP 400「reasoning_content must be passed back」.
  if (message.reasoning_content !== undefined) copy.reasoning_content = message.reasoning_content;
  return copy;
}

function isHistoryNote(message: LlmMessage): boolean {
  return message.role === 'user' && typeof message.content === 'string' && message.content.startsWith(DROPPED_HISTORY_MARKER);
}

/**
 * A droppable unit: one `assistant` message that requested tool calls plus every
 * `tool` message answering it. They are removed together or not at all.
 */
interface ToolGroup {
  assistant: number;
  tools: number[];
}

function collectToolGroups(messages: LlmMessage[]): ToolGroup[] {
  const groups: ToolGroup[] = [];
  let current: ToolGroup | null = null;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === 'assistant' && message.tool_calls?.length) {
      current = { assistant: index, tools: [] };
      groups.push(current);
      continue;
    }
    if (message.role === 'tool') {
      if (current) current.tools.push(index);
      continue;
    }
    current = null;
  }
  return groups;
}

/**
 * Drops `tool` messages that have no preceding `assistant.tool_calls` to answer
 * (a hard invariant: every OpenAI-compatible API rejects such a request, and a
 * resumed transcript must stay valid). Pairing is by id, with a positional
 * fallback for transcripts written before ids were persisted.
 */
/**
 * Repairs the assistant↔tool pairing in both directions:
 *  - drops `tool` messages whose `assistant.tool_calls` counterpart is gone;
 *  - inserts a synthetic `[已取消]` tool result for every `assistant.tool_calls`
 *    entry that has no result (a cancelled run can leave such a gap, and an
 *    OpenAI-compatible request with an unanswered call is rejected outright).
 *
 * Pairing is strictly by id. This is a hard invariant: every API rejects
 * mismatched pairs, and a resumed transcript must stay valid.
 */
function repairOrphanTools(messages: LlmMessage[]): { messages: LlmMessage[]; dropped: number; filled: number } {
  // Pass 1 — keep only tool messages that answer a real, still-unanswered call.
  const callIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.tool_calls ?? []) if (call.id) callIds.add(call.id);
  }
  const out: LlmMessage[] = [];
  const answered = new Set<string>();
  let dropped = 0;
  for (const message of messages) {
    if (message.role !== 'tool') {
      out.push(message);
      continue;
    }
    const id = message.tool_call_id;
    if (!id || !callIds.has(id) || answered.has(id)) {
      dropped += 1;
      continue;
    }
    answered.add(id);
    out.push(message);
  }

  // Pass 2 — fill unanswered calls so the request stays valid after a cancel.
  const final: LlmMessage[] = [];
  let filled = 0;
  for (const message of out) {
    final.push(message);
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    for (const call of message.tool_calls) {
      if (!call.id || answered.has(call.id)) continue;
      answered.add(call.id);
      filled += 1;
      final.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function?.name,
        content: `${CANCELLED_TOOL_MARKER} 该工具调用未执行（运行被中断或达到步数上限）。`,
      });
    }
  }
  return { messages: final, dropped, filled };
}

function parseDroppedCount(content: string): number {
  const match = DROPPED_COUNT_PATTERN.exec(content);
  const parsed = match ? Number.parseInt(match[1], 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Index of the first message that must survive byte-for-byte — the start of the
 * protected "recent turns" window.
 *
 * Two shapes have to be covered, and conflating them used to disable compaction
 * completely in production:
 *
 *  - **Chat** (`kind: 'chat'`): a `user` message precedes each assistant+tool
 *    group, so "the `minRecentTurns` newest user turns" is a real, bounded window
 *    and stays the rule (unchanged).
 *  - **Pipeline** (`asset-analysis` / `watchlist-analysis` / `advice` /
 *    `scheduled`): exactly **one** user message — the goal — followed by every
 *    assistant+tool group. The user-turn rule then degenerates to
 *    `protectFrom = 1`, i.e. "everything after the goal is protected", which made
 *    `compactContext` a no-op: production logged `上下文超预算` while sending
 *    65k-token requests against a 48k budget, every turn, forever.
 *
 * For that shape the window follows **tool groups** instead — the model's own
 * assistant+tool cycles, which is what "recent turns" means there. At most half
 * of the groups stay protected, so an overflowing transcript always has older
 * groups left to shrink or drop and compaction is guaranteed to be able to act.
 */
function protectBoundary(work: LlmMessage[], minRecentTurns: number): number {
  const userIndexes: number[] = [];
  work.forEach((message, index) => {
    if (message.role === 'user' && !isHistoryNote(message)) userIndexes.push(index);
  });
  if (userIndexes.length >= minRecentTurns) {
    return userIndexes[userIndexes.length - minRecentTurns]!;
  }
  const groupStarts = collectToolGroups(work).map((group) => group.assistant);
  if (groupStarts.length === 0) return work.length;
  const keep = Math.max(1, Math.min(minRecentTurns, Math.floor(groupStarts.length / 2) || 1));
  return groupStarts[Math.max(0, groupStarts.length - keep)]!;
}

/**
 * Compacts a message list so it fits the context budget. Pure & deterministic:
 * the input array and its messages are never mutated.
 */
export function compactContext(messages: LlmMessage[], options: CompactOptions): CompactResult {
  // Protect at least one turn initially: `minRecentTurns: 0` would make the
  // boundary `undefined` and silently protect the whole transcript.
  const minRecentTurns = Math.max(1, options.minRecentTurns ?? AGENT_MIN_RECENT_TURNS);
  const outputReserveTokens = Math.max(0, options.outputReserveTokens ?? AGENT_OUTPUT_RESERVE_TOKENS);
  const budget = Math.max(0, options.budgetTokens - outputReserveTokens);
  const tools = options.tools;

  const beforeTokens = countMessagesTokens(messages, tools);
  let work = messages.map((message) => cloneMessage(message));

  // Recent turns are protected: everything from the boundary onwards is
  // untouchable (system messages always are).
  let protectFrom = protectBoundary(work, minRecentTurns);
  // If several protected thinking traces alone exhaust the window, allow older
  // complete groups to leave. Never edit reasoning_content or call arguments.
  if (options.fitRecentTools && beforeTokens > budget) {
    const groups = collectToolGroups(work);
    const protectedSet = work.filter((m, i) => i >= protectFrom || m.role === 'system' || m.role === 'user');
    const reclaimable = protectedSet.reduce((sum, m) => sum + (m.role === 'tool'
      ? Math.max(0, estimateTokens(m.content ?? '') - 96) : 0), 0);
    if (groups.length > 1 && countMessagesTokens(protectedSet, tools) - reclaimable + 64 > budget) {
      protectFrom = groups[groups.length - 1].assistant;
    }
  }
  // Capture the protected window by identity *before* any mutation: step 2
  // rewrites `work`, so a later `slice(protectFrom)` would point at the wrong
  // messages (that is exactly the bug the hard-trim pass must not repeat).
  const protectedMessages = new Set<LlmMessage>(work.slice(protectFrom));

  let shrunkenToolResults = 0;
  let droppedTurns = 0;

  if (beforeTokens > budget) {
    // Keep exact financial statements, prices and write receipts available
    // when a loose web excerpt alone can free the required space.
    const candidates = work.slice(0, protectFrom).reverse().filter(message =>
      message.role === 'tool' && (message.content?.length ?? 0) > AGENT_OLD_TOOL_RESULT_CHARS);
    if (options.fitRecentTools) {
      const web = (message: LlmMessage) => Number(message.content?.includes(WEB_FENCE[0]));
      candidates.sort((a, b) => web(b) - web(a));
    }
    const excerpts = new Map<LlmMessage, { content: string; saved: number }>();
    let tokens = beforeTokens;
    for (const message of candidates) {
      if (tokens <= budget) break;
      const content = message.content!;
      const excerpt = shrinkToolResult(content, message.name);
      const saved = estimateTokens(content) - estimateTokens(excerpt);
      if (saved <= 0) continue;
      excerpts.set(message, { content, saved });
      message.content = excerpt;
      tokens -= saved;
      shrunkenToolResults += 1;
    }

    if (tokens > budget) {
      const oldNotice = work.findIndex(isHistoryNote);
      const oldCount = oldNotice < 0 ? 0 : parseDroppedCount(String(work[oldNotice].content));
      const notice: LlmMessage = { role: 'user', content: '' };
      const dropped = new Set<number>();
      let firstOmission = oldNotice < 0 ? work.length : oldNotice;
      for (const group of collectToolGroups(work).reverse()) {
        const indexes = [group.assistant, ...group.tools];
        if (indexes.some((index) => index >= protectFrom)) continue; // recent turn
        for (const index of indexes) {
          dropped.add(index);
          tokens -= messageTokens(work[index]);
        }
        firstOmission = Math.min(firstOmission, group.assistant);
        droppedTurns += 1;
        notice.content = `${DROPPED_HISTORY_MARKER} 已省略 ${oldCount + droppedTurns} 轮更早的推理与工具结果，如需请重新调用工具获取。`;
        const noticeCost = messageTokens(notice) - (oldNotice < 0 ? 0 : messageTokens(work[oldNotice]));
        if (tokens + noticeCost <= budget) break;
      }
      if (droppedTurns > 0) {
        work = work.flatMap((message, index) => {
          if (index === firstOmission) return [notice];
          return index === oldNotice || dropped.has(index) ? [] : [message];
        });
      }
    }

    // A whole group can free much more than required. Undo unnecessary edits
    // to surviving tool replies in prefix order. Identity (not a provider's
    // potentially reused call ID) prevents mixing up evidence across turns.
    if (options.fitRecentTools && droppedTurns && excerpts.size) {
      let free = budget - countMessagesTokens(work, tools);
      shrunkenToolResults = 0;
      for (const message of work) {
        const original = excerpts.get(message);
        if (!original) continue;
        if (original.saved <= free) {
          message.content = original.content;
          free -= original.saved;
        } else shrunkenToolResults++;
      }
    }
  }

  // Hard invariant: repair both directions of the assistant↔tool pairing.
  let repaired = repairOrphanTools(work);

  // Step 3 (D3) — hard trim: if steps 1–2 could not reach the budget (e.g. one
  // turn with several very large tool results), shrink the largest remaining
  // bodies **outside the protected recent window** so the request converges.
  //
  // `user` messages are excluded as firmly as `system` ones. The first user
  // message is the run's goal, and the pipelines embed the whole pre-fetched
  // dataset in it as JSON — halving it produced a payload the model reported as
  // `Unterminated string in JSON` and then dutifully re-fetched via tools, i.e.
  // the exact waste the budget was meant to prevent. A goal that cannot fit is a
  // truthful `overflowTokens`, not a silently corrupted prompt.
  let hardTrimmedMessages = 0;
  if (budget > 0 && countMessagesTokens(repaired.messages, tools) > budget) {
    const trimmable = repaired.messages
      .filter(
        (message) =>
          !protectedMessages.has(message) &&
          message.role !== 'system' &&
          message.role !== 'user' &&
          typeof message.content === 'string' &&
          message.content.length > HARD_TRIM_FLOOR_CHARS,
      )
      .reverse();
    for (const message of trimmable) {
      if (countMessagesTokens(repaired.messages, tools) <= budget) break;
      const content = String(message.content);
      const keep = Math.max(HARD_TRIM_FLOOR_CHARS, Math.floor(content.length / 2));
      message.content = `${truncateExcerpt(content, keep)}${COMPACTED_TOOL_MARKER}（为满足上下文预算已强制裁剪，原始 ${content.length} 字符）`;
      hardTrimmedMessages += 1;
    }
    // Re-repair: the hard pass may have replaced a body but never a pairing.
    repaired = repairOrphanTools(repaired.messages);
  }

  if (options.fitRecentTools && beforeTokens > budget) {
    shrunkenToolResults += fitToolBodies(repaired.messages, countMessagesTokens(repaired.messages, tools) - budget);
  }
  const afterTokens = countMessagesTokens(repaired.messages, tools);

  return {
    messages: repaired.messages,
    compacted:
      shrunkenToolResults > 0 || droppedTurns > 0 || repaired.dropped > 0 || repaired.filled > 0 || hardTrimmedMessages > 0,
    beforeTokens,
    afterTokens,
    droppedTurns,
    shrunkenToolResults,
    overflowTokens: Math.max(0, afterTokens - budget),
    hardTrimmedMessages,
  };
}
