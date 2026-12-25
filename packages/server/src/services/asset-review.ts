/** An exact, short-lived evidence match permits reusing a saved report, not a
 * price or a trade decision. Always fetch first. Never advance the report date. */
import { createHash } from 'node:crypto';
import type { AgentRun } from '@aia/shared';
import type { AssetRow } from '../types/models.js';
import type { Repo } from '../types/repo.js';
import type { CompactHolding } from '../agent/positions.js';
import { marketDay } from './ipo-window.js';

const TTL = 4 * 60 * 60 * 1000;
const key = (id: string) => `research.asset.v1.${id}`;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const report = (a: AssetRow) => [a.aiSummaryAt, a.aiSummary, a.thesis, a.qualityScore, a.targetPrice, a.expectedReturn];

export function assetReview(repo: Repo, shared: unknown) {
  const fingerprints = new Map<string, string>();
  const common = hash(shared);
  function check(asset: AssetRow, holding: CompactHolding, data: Record<string, unknown>, warnings: string[]) {
    const quote = data.quote as { code?: string; market?: string; price: number; updatedAt: string } | undefined;
    const age = Date.now() - Date.parse(quote?.updatedAt ?? '');
    if (!quote || quote.code !== asset.code || quote.market !== asset.market || !(quote.price > 0 && age >= -300000 && age < TTL) || !data.series ||
        !Array.isArray(data.news) || !data.news.length || warnings.length ||
        (asset.type === 'stock' && !data.financials) || (asset.type === 'fund' && !data.fundInfo)) return false;
    const { aiSummary, qualityScore, targetPrice, expectedReturn, ...position } = holding;
    const evidence = hash([common, marketDay(asset.market), position, { ...data, quote: { ...quote, updatedAt: undefined } }]);
    fingerprints.set(asset.id, evidence);
    const elapsed = Date.now() - Date.parse(asset.aiSummaryAt ?? '');
    return !!asset.aiSummary && elapsed >= 0 && elapsed < TTL && repo.getKv(key(asset.id)) === hash([evidence, report(asset)]);
  }
  function remember(run: AgentRun) {
    if (run.status !== 'done') return;
    for (const step of run.steps) {
      if (step.toolName !== 'save_asset_analysis' || step.status !== 'done' || !step.toolResult) continue;
      try {
        const receipt = JSON.parse(step.toolResult);
        const evidence = fingerprints.get(receipt.assetId);
        if (!evidence || receipt.error || receipt.groundWarning || receipt.groundingWarning || !receipt.updatedAt) continue;
        const asset = repo.getAsset(receipt.assetId);
        if (asset?.aiSummaryAt === receipt.updatedAt && asset?.aiSummary) repo.setKv(key(asset.id), hash([evidence, report(asset)]));
      } catch { /* A malformed receipt or cache failure can only cause a full re-review. */ }
    }
  }
  return { check, remember };
}
