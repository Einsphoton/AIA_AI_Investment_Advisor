/** Cheap deterministic selection, not an investment decision. No model calls or writes. */
import type { AssetRow, WatchRow } from '../types/models.js';
import type { PaperReport } from '@aia/shared';
import { quoteCapacity } from './paper.js';

import { recent, researchIndex, symbolKey, targetConflict, upside, type ResearchSnapshot } from './research-evidence.js';
export { symbolKey } from './research-evidence.js';
const byId = (a: WatchRow, b: WatchRow) => a.id.localeCompare(b.id);

/** Every row advances even when its thesis is unchanged. Rotate separately
 * from price refresh: an unchanged report never gets a new aiSummaryAt. */
export function reviewQueue(rows: WatchRow[], exposed: Set<string>, cursor: string, now = Date.now(),
  snapshot?: ResearchSnapshot, assets: AssetRow[] = []) {
  const holdings = new Map(assets.map(a => [symbolKey(a), a]));
  const reason = (r: WatchRow) => {
    const state = snapshot?.refresh.get(symbolKey(r));
    if (r.status === 'retired') return '退役复核';
    if (state === '失败' || state === '未取') return `核价${state}`;
    if (!(r.price > 0) || !recent(r.priceAt, now)) return '缺近期报价';
    if (targetConflict(holdings.get(symbolKey(r)), r)) return '目标价冲突';
    if (r.targetPrice > 0 && r.price >= r.targetPrice) return '达到目标价';
    if (Math.abs(r.dayChangePct) >= 5) return '单日异动';
    return '';
  };
  const sorted = [...rows].sort(byId);
  const start = Math.max(0, sorted.findIndex(r => r.id.localeCompare(cursor) > 0));
  const cycle = [...sorted.slice(start), ...sorted.slice(0, start)];
  // Reserve four slots for rotation even if the same alerts persist every day.
  const rotating = cycle.slice(0, 4);
  const priority = (r: WatchRow) => reason(r) ? (exposed.has(symbolKey(r)) ? 0 : 1) : 2;
  const urgent = cycle.filter(r => !rotating.includes(r)).sort((a,b) => priority(a) - priority(b) ||
    (a.aiSummaryAt ?? '').localeCompare(b.aiSummaryAt ?? '')).slice(0, 8);
  const selected = [...urgent, ...rotating].sort((a,b) => priority(a) - priority(b));
  return { items: selected.map(row => ({ row, trigger: reason(row) || '轮换复核' })),
    next: rotating.at(-1)?.id, deferredAlerts: rows.filter(r => reason(r) && !selected.includes(r)).length };
}

/** Always retain open positions. For a large universe compare at most two
 * alternatives per market. Indicative capacities share cash and are never
 * execution evidence: get_quote + reserve recheck prices and the live ledger. */
export function decisionQueue(pool: WatchRow[], book: PaperReport, gate: number,
  assets: AssetRow[] = [], snapshot?: ResearchSnapshot, now = Date.now()) {
  const open = new Set(book.accounts.flatMap(a => a.positions.map(p => symbolKey({ ...p, market: a.market }))));
  const lookup = researchIndex(assets, pool);
  const rows = pool.map(row => {
    const key = symbolKey(row), state = snapshot?.refresh.get(key);
    const evidence = lookup(row, row.price, gate, now);
    const raw = row.type === 'fund' ? undefined : quoteCapacity(book, row.market, row.type, row.code, row.price);
    const block = state === '失败' || state === '未取' ? `核价${state}` :
      !recent(row.priceAt, now) ? '缺近期报价' : evidence.block;
    const capacity = block && raw ? { ...raw, buyMax: 0, block } : raw;
    const target = evidence.latest?.targetPrice ?? row.targetPrice;
    const space = upside(target, row.price);
    const rank = open.has(key) ? 0 : capacity?.buyMax && space !== null && space > 0 ? 1 : 2;
    return { row, capacity, rank, evidence, state, space };
  }).sort((a,b) => a.rank - b.rank || (b.evidence.latest?.qualityScore ?? b.row.qualityScore) -
    (a.evidence.latest?.qualityScore ?? a.row.qualityScore) ||
    (b.evidence.latest?.aiSummaryAt ?? '').localeCompare(a.evidence.latest?.aiSummaryAt ?? '') || byId(a.row,b.row));
  if (rows.length <= 8) return rows;
  const selected = rows.filter(r => r.rank === 0);
  // Two independent lanes. No synthetic score and no stale expected-return ranking.
  for (const market of new Set(rows.map(r => r.row.market))) {
    const options = rows.filter(r => r.rank === 1 && r.row.market === market);
    const [quality, ...rest] = options;
    const upsideLeader = rest.sort((a,b) => b.space! - a.space!)[0];
    if (quality) selected.push(quality);
    if (upsideLeader) selected.push(upsideLeader);
  }
  return selected;
}
