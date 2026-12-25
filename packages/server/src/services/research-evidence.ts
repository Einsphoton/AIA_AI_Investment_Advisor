/** One identity and one decision policy for screening, quoting, drafting and review.
 * Never mutate the real ledger or interpret a price target as intrinsic value. */
import { PERSONA_MAP, type Financials, type PaperOrder, type Persona, type Quote } from '@aia/shared';
import type { AssetRow, WatchRow } from '../types/models.js';
import type { Repo } from '../types/repo.js';
import { normalizeCode } from '../datasources/registry.js';
import { round } from '../agent/positions.js';
import { PAPER_FEE } from './portfolio-risk.js';

export type SymbolRow = Pick<WatchRow, 'market' | 'type' | 'code'>;
export const symbolKey = (r: SymbolRow) => `${r.market}:${r.type}:${normalizeCode(r.market, r.code)}`;
const DAY = 86400000;
// Operational review deadlines, not statistical estimates of forecast validity.
export function recent(at: string | null | undefined, now = Date.now(), days = 4) {
  const age = now - Date.parse(at ?? '');
  return age >= -300000 && age <= days * DAY;
}
export type RefreshState = '成功' | '降级' | '失败' | '未取';
export interface ResearchSnapshot {
  quotes: Map<string, Quote>;
  refresh: Map<string, RefreshState>;
}
export function researchSnapshot(): ResearchSnapshot { return { quotes: new Map(), refresh: new Map() }; }
export function validQuote(row: SymbolRow & { priceAt?: string | null }, q?: Quote, now = Date.now()): q is Quote {
  if (!q || q.market !== row.market || typeof q.code !== 'string' || normalizeCode(q.market, q.code) !== normalizeCode(row.market, row.code) ||
      !Number.isFinite(q.price) || q.price <= 0 || !recent(q.updatedAt, now)) return false;
  const previous = Date.parse(row.priceAt ?? '');
  return !Number.isFinite(previous) || previous > now + 300000 || Date.parse(q.updatedAt) >= previous;
}
export function mark<T extends AssetRow | WatchRow>(row: T, q?: Quote): T {
  return validQuote(row, q) ? { ...row, price: q.price, priceAt: q.updatedAt, prevClose: q.prevClose, dayChangePct: q.changePct } : row;
}
export function upside(target: number, price: number) {
  return target > 0 && price > 0 && Number.isFinite(target / price) ? round((target / price - 1) * 100, 2) : null;
}

type Report = AssetRow | WatchRow;
function decisionLines(row: Report) {
  const lines = row.aiSummary.replace(/[#*`]/g, '').split('\n').map(s => s.trim()).filter(Boolean);
  const explicit = lines.filter(s => /^(?:操作|结论|建议|投资建议|新增敞口)\s*[:：]/.test(s));
  return explicit.length ? explicit : lines.slice(0, 2);
}
export function conclusion(row: Report) {
  return (decisionLines(row).join('；') || row.thesis).slice(0, 88);
}
function cautious(row: Report) {
  // A structured wait/avoid or any contrary conclusion wins. Check before
  // clipping for display. Do not scan hypothetical downside scenarios.
  const lines = decisionLines(row);
  if (lines.some(s => /^新增敞口\s*[:：]/.test(s) && !/^新增敞口\s*[:：]\s*允许[。.]?$/.test(s))) return true;
  const negative = /(?:不|勿|禁止|避免|暂缓|暂停|不宜|不建议|不可|暂不)(?:再|宜|建议|考虑|追加|继续|允许)?(?:买入|增持|新开仓|建仓|加仓|追高|新增敞口)|仅观察|(?:^|[:：，,；])\s*(?:观望|减仓|卖出|清仓|回避|减持)/;
  return lines.some(s => negative.test(s)) || (!lines.length && negative.test(row.thesis));
}
export function targetConflict(a?: AssetRow, w?: WatchRow) {
  return !!a && !!w && a.targetPrice > 0 && w.targetPrice > 0 &&
    Math.max(a.targetPrice, w.targetPrice) > 1.05 * Math.min(a.targetPrice, w.targetPrice);
}
export function researchIndex(assets: AssetRow[], watch: WatchRow[]) {
  const index = new Map<string, { asset?: AssetRow; watch?: WatchRow; ambiguous?: boolean }>();
  for (const row of [...assets, ...watch]) {
    const key = symbolKey(row), pair = index.get(key) ?? {};
    if ('status' in row) { if (pair.watch) pair.ambiguous = true; pair.watch = row; }
    else { if (pair.asset) pair.ambiguous = true; pair.asset = row; }
    index.set(key, pair);
  }
  return (symbol: SymbolRow, price: number, gate: number, now = Date.now()) => {
    const { asset, watch, ambiguous } = index.get(symbolKey(symbol)) ?? {};
    const reports = [asset, watch].filter((r): r is Report => !!r && !!(r.aiSummary || r.thesis || r.targetPrice > 0));
    const latest = reports.filter(r => recent(r.aiSummaryAt, now, 30) && (r.aiSummary.trim() || r.thesis.trim()))
      .sort((a,b) => Date.parse(b.aiSummaryAt!) - Date.parse(a.aiSummaryAt!))[0];
    const conflict = targetConflict(asset, watch);
    const reasons: string[] = [];
    if (ambiguous) reasons.push('同品种重复档案');
    if (watch?.status === 'retired') reasons.push('已退役');
    if (conflict) reasons.push(`目标价冲突：持仓${asset!.targetPrice}/自选${watch!.targetPrice}`);
    for (const row of reports) if (cautious(row)) reasons.push(`${'status' in row ? '自选' : '持仓'}结论限制买入`);
    if (!latest) reasons.push('缺30天内研究');
    else if (!(latest.qualityScore >= gate)) reasons.push('最新质量未达标');
    else if (!(latest.targetPrice > price) || reports.some(r => r.targetPrice > 0 && r.targetPrice <= price)) reasons.push('缺有效上行目标');
    return { asset, watch, latest, conflict, block: reasons.join('；') || null };
  };
}
export function liveEvidence(repo: Repo, symbol: SymbolRow, price: number, persona: Persona, now = Date.now()) {
  return researchIndex(repo.listAssets(), repo.listWatchlist('all'))(symbol, price, PERSONA_MAP[persona].qualityGate, now);
}
export function validReportDate(date: string | undefined, now = Date.now()) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !recent(date, now, 210)) return false;
  return new Date(date).toISOString().slice(0, 10) === date;
}
/** Require matching *latest* periods, not a conveniently matching older pair. */
export function financialCutoff(symbol: SymbolRow, data: Financials, now = Date.now()) {
  if (symbol.type !== 'stock' || symbolKey(symbol) !== symbolKey({ ...data, type: 'stock' })) return;
  const latest = (kind: 'income' | 'balance') => data.statements.find(s => s.kind === kind && s.available)?.periods[0];
  const income = latest('income'), balance = latest('balance');
  if (!income || !balance || income.reportDate !== balance.reportDate || !validReportDate(income.reportDate, now) ||
    ![income, balance].every(p => p.currency === data.currency && p.lines.some(line => Number.isFinite(line.value)))) return;
  return income.reportDate;
}
export function buyBlock(repo: Repo, persona: Persona, order: PaperOrder, now = Date.now()): string | null {
  if (order.action !== 'buy') return null;
  if (!order.counterEvidence?.trim() || !order.invalidation?.trim()) return '买入必须提供反方证据和可观察的失效条件';
  if (!recent(order.quote.asOf, now) || !(order.quote.price > 0) || !Number.isFinite(order.quote.price)) return '报价失效，请重新核价';
  const evidence = liveEvidence(repo, order, Math.max(order.limit, order.quote.price), persona, now);
  if (evidence.block) return evidence.block;
  if ([evidence.asset, evidence.watch].some(row => row && recent(row.priceAt, now) && row.price > 0 &&
      Date.parse(row.priceAt!) > Date.parse(order.quote.asOf) && row.price !== order.quote.price)) {
    return '已有更新的不同报价，须重新核价';
  }
  if (order.type === 'stock' && !validReportDate(order.financialDate, now)) return '先用 get_financials 核实同标的最新利润表和资产负债表，须同一期且距今不超过210天';
  if (persona === 'value') {
    const value = order.intrinsicValue;
    if (!value || !Number.isFinite(value) || value <= 0 || !order.valuationBasis?.trim()) return '价值型买入须提供每股内在价值与估值依据，不能默认使用目标价';
    if (order.limit * (1 + PAPER_FEE) >= value * (0.8 - 1e-12)) return '按含费限价计算的安全边际须大于20%';
  }
  return null;
}
