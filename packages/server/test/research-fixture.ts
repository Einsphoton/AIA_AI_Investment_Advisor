import type { Repo } from '../src/types/repo.js';

export function seedResearch(repo: Repo, code = '600001', at = new Date().toISOString()) {
  const row = repo.createWatchItem({ id: `research-${code}`, code, name: '研究样本', market: 'CN', type: 'stock', source: 'ai',
    price: 10, priceAt: at, initialPrice: 10, initialPriceAt: at, prevClose: 10, dayChangePct: 0, spark: [], note: '', createdAt: at });
  return repo.updateWatchItem(row.id, { aiSummary: '结论：可分批买入', aiSummaryAt: at, qualityScore: 80, targetPrice: 42 })!;
}
