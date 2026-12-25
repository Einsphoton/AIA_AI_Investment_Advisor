/**
 * Monthly budget accounting (docs/API.md §6).
 *
 * **Single source of truth**: the numbers come from
 * `services/portfolio.ts#computeBudgetStatus` (owned by server-core, also used by
 * `/api/budget` and `/api/advice`), so the agent's buy gate can never disagree
 * with the UI. The only thing added here is the `enforceBudget` switch
 * (docs/API.md §2: "Whether budget enforcement blocks new buy advice").
 *
 * Rule recap: by default `spent = buys`, `remaining = budget − buys`. When the
 * user enables `budget.sellRefund` (设置 → 月投资预算), this month's sells first
 * offset this month's buys: `spent = buys − min(sells, buys)` (never negative,
 * `remaining` never exceeds the configured budget). Per natural month and per
 * market currency.
 *
 * Owner: agent-engine.
 */
import { ipoWindow } from '../services/ipo-window.js';
import { localMonth } from '../db/util.js';
import { computeBudgetStatus as computePortfolioBudget } from '../services/portfolio.js';
import type { BudgetStatus, MarketBudgetStatus } from '@aia/shared';
import type { Repo } from '../types/repo.js';

/** Budget status for the current month, honouring `settings.enforceBudget`. */
export function computeBudgetStatus(repo: Repo): BudgetStatus {
  try {
    const settings = repo.getSettings();
    const status = computePortfolioBudget(repo.listAssets(), repo.listTransactions(), settings.budget, localMonth());
    if (settings.enforceBudget === false) {
      return {
        ...status,
        markets: status.markets.map((market) => ({ ...market, exhausted: false })),
      };
    }
    return status;
  } catch {
    return { month: localMonth(), markets: [] };
  }
}

/** Human-readable market label for prompts/tool output. */
export function budgetLine(status: MarketBudgetStatus): string {
  const state = status.exhausted ? '预算已用尽（禁止买入）' : '可买入';
  // 开启「卖出返还」时把冲抵额一并说清，避免模型把 spent 的下降当成统计错误。
  const refundNote = status.refund > 0 ? `（已扣回卖出返还 ${status.refund}）` : '';
  return `${status.market}：预算 ${status.budget} ${status.currency}，已用 ${status.spent}${refundNote}，剩余 ${status.remaining}（${state}）`;
}

/** Reserve only unbooked obligations. An allotted IPO already in the ledger is not charged twice. */
export function stockReservations(repo: Repo, market: MarketBudgetStatus['market'], code: string, batchId: string, replacingIpo?: string) {
  let cash = 0, shares = 0;
  for (const item of repo.listAdvice({ status: 'pending' })) {
    if (item.market !== market) continue;
    if (item.instrument === 'option') {
      if (item.option?.strategy === 'cash_secured_put') cash += item.option.strike * item.targetShares;
      if (item.option?.strategy === 'covered_call' && item.code === code) shares += item.targetShares;
    } else if (item.batchId === batchId || batchId.startsWith('review:')) {
      if (item.action === 'buy') cash += item.targetShares * item.targetPrice;
      else if (item.code === code) shares += item.targetShares;
    }
  }
  for (const contract of repo.listOptionContracts({ status: 'open' })) {
    if (contract.market !== market) continue;
    if (contract.strategy === 'cash_secured_put') cash += contract.collateral;
    else if (contract.underlyingCode === code) shares += contract.multiplier * contract.contracts;
  }
  // A registration replaces the recommendation; a booked allotment is already
  // charged in the ledger. Re-pricing the same recommendation replaces, not adds.
  const offers = repo.listIpoOffers({ market, limit: Number.MAX_SAFE_INTEGER });
  const prices = new Map(offers.map(o => [o.uid, o.issuePrice || o.priceHigh]));
  const registered = new Set<string>();
  for (const ipo of repo.listIpoSubscriptions()) {
    if (ipo.market !== market) continue;
    registered.add(ipo.offerUid);
    if (ipo.status === 'applied') {
      const price = ipo.price || prices.get(ipo.offerUid);
      cash += price && price > 0 ? ipo.appliedShares * price + ipo.fee : Infinity;
    }
    if (ipo.status === 'allotted' && !ipo.transactionId) cash += ipo.allottedShares * ipo.price + ipo.fee;
  }
  // Also reserve pending approval requests. A pending revision and the last
  // approved decision are alternatives for one offer, never two subscriptions.
  const drafts = new Map<string, number>();
  for (const args of repo.pendingIpoArgs()) {
    try {
      const a = JSON.parse(args);
      if (String(a.verdict).trim().toLowerCase() === 'subscribe' && Number(a.suggestedShares) > 0) {
        drafts.set(a.id, Math.max(drafts.get(a.id) ?? 0, Number(a.suggestedShares)));
      }
    } catch { /* Invalid drafts cannot execute. */ }
  }
  for (const offer of offers) {
    const quantity = Math.max(offer.verdict === 'subscribe' ? offer.suggestedShares : 0, drafts.get(offer.id) ?? 0);
    if (!quantity || registered.has(offer.uid) || offer.uid === replacingIpo || ipoWindow(offer) !== 'open') continue;
    const price = prices.get(offer.uid)!;
    cash += price > 0 ? quantity * price : Infinity;
  }
  return { cash, shares };
}

/** Shared across batches, restarts and approvals; no ephemeral, double-counted reservation ledger. */
export function ipoCapacity(repo: Repo, market: MarketBudgetStatus['market'], replacingIpo?: string) {
  const budget = computeBudgetStatus(repo).markets.find(m => m.market === market);
  if (!budget) return;
  const reserved = stockReservations(repo, market, '', 'review:ipo', replacingIpo).cash;
  if (!Number.isFinite(reserved)) return;
  return { reserved, available: Math.max(0, Math.floor((budget.remaining - reserved + 1e-8) * 100) / 100),
    currency: budget.currency, enforced: repo.getSettings().enforceBudget !== false };
}
