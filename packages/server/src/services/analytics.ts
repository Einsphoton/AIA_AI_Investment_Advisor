/**
 * AI analytics pipelines — 资产分析 & 标的分析 (ARCHITECTURE.md §4.3).
 *
 * Strategy: the pipeline fetches each instrument's data in parallel (行情 / K线 /
 * 基本面 / 基金 / 分红 / 资讯 / 宏观), compacts it into a grounded brief, and hands
 * that brief to the shared Agent Loop. The model then writes conclusions back
 * through `save_asset_analysis` / `upsert_watch_item` / `save_dashboard_briefing`.
 *
 * Owner: agent-engine.
 */
import {
  DEFAULT_OPTION_SETTINGS,
  DEFAULT_PERSONA,
  DEFAULT_REPORT_STYLE,
  DEFAULT_WATCHLIST_CANDIDATE_LIMIT,
  DEFAULT_WATCHLIST_RETIRE_DELETE_RUNS,
  INSTRUMENT_TYPES,
  INSTRUMENT_TYPE_LABELS,
  MARKETS,
  MARKET_CURRENCY,
  MARKET_LABELS,
  OPTION_STRATEGY_LABELS,
  PERSONA_MAP,
  type AgentRun,
  type BudgetStatus,
  type OptionCandidate,
  type OptionChainSnapshot,
  type OptionMarket,
  type OptionSettings,
  type Persona,
  type ReportStyle,
  type Quote,
} from '@aia/shared';
import type { AgentRuntime, EventSink, LoggerLike } from '../types/agent.js';
import type { Repo } from '../types/repo.js';
import type { AssetRow } from '../types/models.js';
import * as ds from '../datasources/registry.js';
import { compactFinancials } from '../datasources/financials.js';
import { mapLimit } from '../datasources/http.js';
import { fundInfo } from '../datasources/fund.js';
import { earningsChart } from '../agent/report-chart.js';
import { assetReview } from './asset-review.js';
import { assetEvidence } from '../agent/watchlist-context.js';
import { ipoWindow } from './ipo-window.js';
import { ipoCapacity, computeBudgetStatus } from '../agent/budget.js';
import { fitIndex, goalBudget, reportBatchSize, writePlan } from '../agent/request-budget.js';
import { shouldStopPipeline } from './pipeline-usage.js';
import { tableIfSmaller } from '../agent/research-payload.js';
import { estimateTokens } from '../agent/context.js';
import { compactHolding, transactionsByAsset, computePosition, hasOpenPosition, round, sparkFrom, type CompactHolding } from '../agent/positions.js';
import { executeTool, type AllowWrite } from '../agent/tools.js';
import { conclusion, mark, researchSnapshot, validQuote, type ResearchSnapshot } from './research-evidence.js';
import { reviewQueue, symbolKey } from './research-queue.js';
import { readBook } from './paper.js';
import { readBriefing } from './briefing.js';
import { listIpoPayload, refreshIpoOffers } from './ipo.js';
import { loadOptionChain, screenOptionCandidates } from './options.js';

export interface PipelineContext {
  agent: AgentRuntime;
  repo: Repo;
  logger: LoggerLike;
  sink?: EventSink;
  /** Fixed for the duration of a stage; batch counts can depend on actual payload sizes. */
  stage?: { stage: number; stages: number };
  /** One pipeline only; never authorizes a trade. */
  snapshot?: ResearchSnapshot;
}

function batchProgress(context: PipelineContext, label: string, processed: number, items: number): void {
  context.sink?.({ type: 'pipeline-progress', ...(context.stage ?? { stage: 1, stages: 1 }), label, processed, items });
}

const ASSET_PREFETCH_WINDOW = 12;
/** 单次打新分析最多处理多少只（控制提示词体积与轮次）。 */
const MAX_IPO_OFFERS = 8;
/** 单次期权卖权分析最多抓几条期权链（港股报告 6.7MB/标的，4 条已够覆盖主要担保来源）。 */
const MAX_OPTION_UNDERLYINGS = 4;
/** 每个标的预取多少个候选（明细让模型自己用 list_option_chain 查，避免提示词膨胀）。 */
const MAX_OPTION_CANDIDATES = 3;
const MAX_WATCH_REFRESH = 20;
/** 资产分析预取的财报期数（新 → 旧）：4 期足够看趋势，同时控制提示词 token。 */
const FINANCIAL_PERIODS = 4;
export interface SafeSettings {
  persona: Persona;
  reportStyle: ReportStyle;
  watchlistCandidateLimit: number;
  /** P3 淘汰阈值：连续多少次确认退役后才真正删除（0 = 永不删除）。 */
  watchlistRetireDeleteRuns: number;
  /** 期权卖权设置（可用现金/结算模式/是否随流水线跑）；读不到时用默认值。 */
  option: OptionSettings;
}

/** Settings read that never throws during boot/tests. */
export function safeSettings(repo: Repo): SafeSettings {
  try {
    const settings = repo.getSettings();
    return {
      persona: settings.persona,
      reportStyle: settings.reportStyle,
      watchlistCandidateLimit: settings.watchlistCandidateLimit ?? DEFAULT_WATCHLIST_CANDIDATE_LIMIT,
      watchlistRetireDeleteRuns:
        typeof settings.watchlistRetireDeleteRuns === 'number'
          ? settings.watchlistRetireDeleteRuns
          : DEFAULT_WATCHLIST_RETIRE_DELETE_RUNS,
      option: settings.option ?? DEFAULT_OPTION_SETTINGS,
    };
  } catch {
    return {
      persona: DEFAULT_PERSONA,
      reportStyle: DEFAULT_REPORT_STYLE,
      watchlistCandidateLimit: DEFAULT_WATCHLIST_CANDIDATE_LIMIT,
      watchlistRetireDeleteRuns: DEFAULT_WATCHLIST_RETIRE_DELETE_RUNS,
      option: DEFAULT_OPTION_SETTINGS,
    };
  }
}

function safeBudget(repo: Repo): BudgetStatus {
  try {
    return computeBudgetStatus(repo);
  } catch {
    return { month: '', markets: [] };
  }
}

/* ─────────────────────────── asset analysis ─────────────────────────────── */

/** Parallel data pull for one instrument, compacted for LLM consumption. */
export async function collectInstrumentData(
  asset: Pick<AssetRow, 'code' | 'market' | 'type' | 'name'>,
  recentSeriesPoints = 20,
): Promise<{ data: Record<string, unknown>; warnings: string[] }> {
  const { code, market, type, name } = asset;
  const warnings: string[] = [];
  // One failing provider must not discard the six other successful reads.
  const partial = async <T>(name: string, task: Promise<T>): Promise<T | null> => {
    try { return await task; } catch (error) {
      warnings.push(`${name}不可用：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
  const [quote, series, fundamentals, financials, dividends, news, fund] = await Promise.all([
    partial('报价', ds.getQuote({ code, market, type })),
    partial('历史序列', ds.getSeries({ code, market, type, range: '1y', interval: 'day' })),
    type === 'fund' ? null : partial('估值', ds.getFundamentals({ code, market, type, name })),
    type !== 'stock' ? null : partial('财报', ds.getFinancials({ code, market, type, name, periods: FINANCIAL_PERIODS })),
    partial('分红', ds.getDividends({ code, market, type })),
    partial('资讯', ds.getNews(`${name} ${code}`, 3)),
    type === 'fund' ? partial('基金信息', fundInfo(code)) : null,
  ]);

  const data: Record<string, unknown> = {};
  if (quote) {
    data.quote = quote.value;
    warnings.push(...quote.warnings);
  } else {
    warnings.push('报价不可用');
  }
  if (series && series.value.points.length > 0) {
    const points = series.value.points;
    const last = points[points.length - 1];
    const first = points[0];
    const closes = points.map((point) => point.close);
    data.series = {
      kind: series.value.kind,
      range: series.value.range,
      interval: series.value.interval,
      pointCount: points.length,
      firstDate: first?.date,
      latestDate: last?.date,
      latestClose: last?.close,
      highest: closes.length ? round(Math.max(...closes)) : 0,
      lowest: closes.length ? round(Math.min(...closes)) : 0,
      changePct: first && last && first.close > 0 ? round(((last.close - first.close) / first.close) * 100) : 0,
      recentCloses: points.slice(-recentSeriesPoints).map((point) => `${point.date}:${point.close}`),
    };
    warnings.push(...series.warnings);
  } else {
    warnings.push('K线/净值曲线不可用');
  }
  if (fundamentals) {
    data.fundamentals = {
      reportDate: fundamentals.value.reportDate,
      reportType: fundamentals.value.reportType,
      metrics: fundamentals.value.metrics.map((metric) => `${metric.label}=${metric.value}${metric.unit}`),
      highlights: fundamentals.value.highlights,
    };
    warnings.push(...fundamentals.warnings);
  }
  if (financials) {
    data.financials = compactFinancials(financials.value, FINANCIAL_PERIODS);
    warnings.push(...financials.warnings);
  } else if (type === 'stock') {
    warnings.push('财报三表不可用（上游未返回该标的的财务报表）');
  }
  if (fund) {
    data.fundInfo = {
      name: fund.name,
      type: fund.type,
      manager: fund.manager,
      company: fund.company,
      scale: fund.scale,
      feeRate: fund.feeRate,
      nav: fund.nav,
      navDate: fund.navDate,
      accumNav: fund.accumNav,
      returns: fund.returns,
      allocation: fund.allocation,
      topHoldings: tableIfSmaller(fund.holdings.slice(0, 10)),
    };
  }
  if (dividends && dividends.value.length > 0) data.dividends = tableIfSmaller(dividends.value.slice(0, 6));
  if (dividends && dividends.warnings.length > 0) warnings.push(...dividends.warnings);
  if (news && news.value.length > 0) {
    data.news = news.value.map((item) => ({ title: item.title, source: item.source, publishedAt: item.publishedAt }));
  }
  if (news) warnings.push(...news.warnings);

  return { data, warnings: [...new Set(warnings)] };
}

/**
 * Macro snapshot, fetched **once** per pipeline run.
 *
 * It used to be pulled inside `collectInstrumentData`, i.e. once per holding —
 * the same 13 indicators landed in the prompt N times (pure token waste on top of
 * N redundant upstream calls, cached or not). The holding's industry context does
 * not depend on the instrument, so it belongs at the top of the payload.
 */
export async function collectMacro(): Promise<Record<string, unknown>> {
  const macro = await ds.getMacro();
  return {
    items: macro.items.map((item) => `${item.label}=${item.value}${item.unit}(${item.period})`),
    indices: macro.indices.map((index) => `${index.name}=${index.price}(${index.changePct}%)`),
    warnings: macro.warnings,
  };
}

type AssetBrief = { 自动财报图?: boolean; 标的信息: CompactHolding; 市场数据: Record<string, unknown>; 数据缺失: string[] };

/** A single oversized provider response must not starve the rest of the portfolio.
 * Keep whole fields, prioritising statements and quotes; missing sections are retrievable. */
function fitSingleAsset(row: AssetBrief, budget: number): AssetBrief {
  if (estimateTokens(JSON.stringify(row)) <= budget) return row;
  const h = row.标的信息;
  const small: AssetBrief = {
    标的信息: { ...h, name: h.name.slice(0, 80), aiSummary: '', note: '' },
    市场数据: {}, 数据缺失: ['本项预取过大，省略旧结论、备注和部分数据；未展示字段需按需补查，不得推断。'],
  };
  for (const key of ['financials', 'quote', 'fundamentals', 'fundInfo', 'series', 'dividends', 'news']) {
    if (!(key in row.市场数据)) continue;
    small.市场数据[key] = row.市场数据[key];
    if (estimateTokens(JSON.stringify(small)) > budget) delete small.市场数据[key];
  }
  for (const warning of row.数据缺失) {
    small.数据缺失.push(warning.slice(0, 160));
    if (estimateTokens(JSON.stringify(small)) > budget) { small.数据缺失.pop(); break; }
  }
  return small;
}

/** Only the final successful batch may publish a whole-portfolio briefing. */
export async function runAssetAnalysis(context: PipelineContext, onBatch?: (run: AgentRun) => void,
  sources = { collectInstrumentData, collectMacro }): Promise<AgentRun> {
  let preparationStartedAt = Date.now();
  const { repo, agent, logger, sink } = context;
  const batchSize = reportBatchSize(repo, 'asset');
  const assets = repo.listAssets();
  const byAsset = transactionsByAsset(repo.listTransactions());
  const holdings = assets.map((asset) => compactHolding(asset, byAsset.get(asset.id) ?? []));
  const open = holdings.filter((holding) => !holding.closed);
  const pool = open.length > 0 ? open : holdings;
  const settings = safeSettings(repo);
  const persona = PERSONA_MAP[settings.persona];
  const budget = safeBudget(repo);
  const limit = goalBudget(repo, 'asset-analysis', ['asset', 'briefing']);
  const snapshot = context.snapshot ?? researchSnapshot();
  const byId = new Map(assets.map(row => [row.id, row]));
  const overview = () => MARKETS.map(market => {
    const rows = pool.filter(h => h.market === market);
    const fallback = rows.filter(h => !snapshot.quotes.has(symbolKey(byId.get(h.id)!))).length;
    return { market, 数量: rows.length, 沿用账本价数量: fallback, 市值: round(rows.reduce((sum, h) => sum + h.marketValue, 0)),
      主要仓位: rows.sort((a, b) => b.marketValue - a.marketValue).slice(0, 5).map(h => [h.code, h.marketValue]) };
  });
  logger.info(`asset analysis: ${pool.length} 项，单批目标预算 ${limit} tokens`);
  const macroPromise = pool.length ? sources.collectMacro().catch(() => ({ warnings: ['宏观数据不可用'] })) : null;
  const common = {
    投资性格: { id: persona.id, riskLevel: persona.riskLevel }, // 其余指引与门槛已在系统提示中。
    预算: budget.markets.map((market) => ({
      market: market.market,
      币种: market.currency,
      预算: market.budget,
      已用: market.spent,
      卖出返还: market.refund,
      剩余: market.remaining,
      已用尽: market.exhausted,
    })),
  };
  const instructions = [
    '请仅分析本批持仓明细，每项都要覆盖。全组合概览不是本批写入清单。',
    writePlan(repo, batchSize),
    '同日复核沿用项已重新抓取且证据未变，不得重写。持仓明细为空时仅提交授权的组合简报。',
    '首行写「结论：」，第二行独立写「新增敞口：允许」或「新增敞口：等待」。先独立估值，列报表期、口径、假设与反证，不照抄上轮预测。概览中沿用账本价项不视为本轮核价。',
    '按系统要求逐项用 save_asset_analysis 写回；仅最后一批获授权后另交 save_dashboard_briefing，结合前批摘要与全组合概览。',
    '新闻已给标题、时间与来源，只有会影响结论且标题不足才补查，合并同轮独立查询。三表仅列核心科目，需明细再 get_financials（最多 8 期）。不重拉已有数据。',
    '股票用预取三表核对跨期趋势、现金流质量与估值，引用具体数字。港股现金流为总量口径，美股明细来自 SEC EDGAR；缺表引用 unavailable 的 reason。自动财报图=true 由服务端制图，不写图表。基金看净值、阶段收益及持仓。',
    '以下是已抓取好的市场数据 JSON：',
  ].join('\n');
  let firstError: AgentRun | undefined;
  let last: AgentRun | undefined;
  let processed = 0, batch = 0;
  const prior: string[] = [];
  const priorLimit = Math.min(1400, Math.floor(limit * 0.08));
  // Bounded prefetch windows also bound memory and time to first inference. The
  // token packer can split a window further, but never discards its tail.
  for (let base = 0; base < Math.max(1, pool.length); base += ASSET_PREFETCH_WINDOW) {
    const rows = await mapLimit(pool.slice(base, base + ASSET_PREFETCH_WINDOW), 3, async (h): Promise<AssetBrief> => {
      const asset = byId.get(h.id)!;
      // Keep the original thesis to challenge; do not seed the new forecast with the old target.
      const holding = () => ({ ...h, aiSummary: trimForPrompt(asset.thesis, 120), note: trimForPrompt(h.note, 120) });
      try {
        const { data, warnings } = await sources.collectInstrumentData(asset);
        const q = data.quote as Quote | undefined;
        if (validQuote(asset, q)) {
          snapshot.quotes.set(symbolKey(asset), q);
          Object.assign(h, compactHolding(mark(asset, q), byAsset.get(asset.id) ?? []));
        } else {
          delete data.quote;
          warnings.push('无有效新报价，账本估值仅作历史参考');
        }
        return { 标的信息: holding(), 市场数据: data, 数据缺失: warnings };
      } catch (error) {
        return { 标的信息: holding(), 市场数据: {}, 数据缺失: [`数据抓取失败：${String(error).slice(0, 200)}`] };
      }
    });
    const macro = await macroPromise;
    const summary = overview();
    const review = assetReview(repo, [common, summary, macro, settings.reportStyle, repo.getSettings().llm?.model]);
    const reused = new Set<string>();
    for (const row of rows) {
      const asset = byId.get(row.标的信息.id)!;
      if (macro && !(Array.isArray(macro.warnings) && macro.warnings.length) &&
          review.check(asset, row.标的信息, row.市场数据, row.数据缺失)) reused.add(asset.id);
      row.市场数据 = assetEvidence(row.市场数据);
      if (earningsChart(row.市场数据)) row.自动财报图 = true;
    }
    const shared = { ...common, 宏观: estimateTokens(JSON.stringify(macro)) > limit * 0.12
      ? { warnings: ['宏观预取过大，请按需调用 get_macro'] } : macro, 全组合概览: summary };
    do {
      const prefix = { ...shared, 批次: ++batch, 组合总数: pool.length, 已处理数量: processed };
      const currentLimit = Math.min(limit, goalBudget(repo, 'asset-analysis', ['asset', 'briefing']));
      const room = currentLimit - estimateTokens(instructions) - estimateTokens(JSON.stringify(prefix)) - priorLimit - 120;
      const items: AssetBrief[] = [];
      let used = 0;
      while (rows.length && items.length < batchSize) {
        const next = fitSingleAsset(rows[0], room);
        const size = estimateTokens(JSON.stringify(next)) + 1;
        if (items.length && used + size > room) break;
        items.push(next);
        rows.shift();
        used += size;
      }
      const end = processed + items.length;
      const publish = end === pool.length && !firstError;
      const pending = items.filter(row => !reused.has(row.标的信息.id));
      const unchanged = items.filter(row => reused.has(row.标的信息.id)).map(({ 标的信息: h }) =>
        ({ code: h.code, market: h.market, 复核沿用: trimForPrompt(byId.get(h.id)!.aiSummary, 180), 目标价: h.targetPrice, 质量分: h.qualityScore }));
      const independent = pending.map(row => {
        const { qualityScore, targetPrice, expectedReturn, aiSummary, ...position } = row.标的信息;
        return { ...row, 标的信息: { ...position, 原逻辑待检验: aiSummary } };
      });
      const goal = instructions + '\n' + JSON.stringify({ ...prefix, 持仓数量: pending.length,
        ...(publish && prior.length ? { 前批摘要: prior } : {}), ...(unchanged.length ? { 同日复核: unchanged } : {}), 持仓明细: independent });
      if (repo.getSettings().persona !== settings.persona) throw new Error('分析期间投资性格已变更，请重新分析');
      const title = batch === 1 && publish ? 'AI 资产分析' : `AI 资产分析 · 第 ${batch} 批（${processed + 1}–${end}/${pool.length}）`;
      batchProgress(context, title, processed, pool.length);
      last = await agent.run({ preparationStartedAt, kind: 'asset-analysis', goal, sink, title, researchQuotes: snapshot.quotes,
        target: publish ? `assets:${items.length}` : `assets:batch:${batch}:${end}/${pool.length}`,
        allowWrites: publish ? ['asset', 'briefing'] : ['asset'],
      });
      review.remember(last);
      onBatch?.(last);
      if (last.status === 'error') {
        firstError ??= last;
        if (shouldStopPipeline(last.error)) return last;
      }
      processed = end;
      const batchSummary = last.summary;
      const conclusions = items.map(({ 标的信息: h }) => {
        const saved = repo.getAsset(h.id);
        const text = saved?.aiSummaryAt !== byId.get(h.id)?.aiSummaryAt || reused.has(h.id)
          ? saved?.aiSummary || saved?.thesis : undefined;
        return `${h.code}：${trimForPrompt(text || batchSummary, 62)}`;
      });
      prior.push(`第${batch}批：${conclusions.join('；')}`);
      while (prior.length && estimateTokens(JSON.stringify(prior)) > priorLimit) prior.shift();
      preparationStartedAt = Date.now();
    } while (rows.length);
  }
  if (firstError && batch > 1) {
    // A later successful batch must not turn the standalone SSE stream green.
    if (!onBatch && last !== firstError) sink?.({ type: 'error', message: `${firstError.title}：${firstError.error}` });
    return firstError;
  }
  const run = last!;

  // Defensive: if the model forgot the briefing, persist the run summary instead
  // — but ONLY through the tool layer (D1): a direct `writeBriefing` here bypassed
  // `toolPolicy.deny` and the write-approval gate, so a denied/pending briefing
  // still landed in the Dashboard.
  const stored = readBriefing(repo);
  const fallbackText =
    run.status === 'done' && run.summary.trim() && (!stored || stored.runId !== run.id) &&
        !run.steps.some(step => step.toolName === 'save_dashboard_briefing' &&
          (step.status === 'done' || step.toolResult?.includes('"error":"pending_approval"')))
      ? run.summary
      : '';
  if (fallbackText) {
    const outcome = await executeTool(
      'save_dashboard_briefing',
      JSON.stringify({ text: fallbackText }),
      {
        runId: run.id,
        kind: 'asset-analysis',
        repo,
        logger,
        sink: sink ?? (() => undefined),
        allowWrites: new Set<AllowWrite>(['briefing']),
        target: run.target ?? null,
        batchId: run.id,
      },
    );
    logger.info(
      `dashboard briefing fallback via tool layer: ok=${outcome.ok} (${outcome.summary})`,
    );
  }
  logger.info(`asset analysis run ${run.id} finished (${run.status}) after ${run.turns} turns`);
  return run;
}

/* ────────────────────────── watchlist analysis ─────────────────────────── */

/** Reserve at most half the slots for live exposures. Advance the other slots
 * even on failed fetches: a broken symbol must not starve the rest of the pool. */
export function refreshQueue<T extends { id: string }>(rows: T[], priority: (item: T) => boolean, cursor: string, size = MAX_WATCH_REFRESH) {
  const sorted = [...rows].sort((a,b) => a.id.localeCompare(b.id));
  const pinned = sorted.filter(priority).slice(0, Math.floor(size / 2));
  const rest = sorted.filter(row => !pinned.includes(row));
  const start = Math.max(0, rest.findIndex(row => row.id.localeCompare(cursor) > 0));
  const rotating = [...rest.slice(start), ...rest.slice(0, start)].slice(0, size - pinned.length);
  // Interleave the two lanes so even a slow provider advances the cursor.
  const items = rotating.flatMap((row, index) => index < pinned.length ? [pinned[index], row] : [row]);
  items.push(...pinned.slice(rotating.length));
  return { items, next: rotating.at(-1)?.id, rotating };
}

export async function refreshWatchlistPrices(context: PipelineContext,
  priority: (row: Pick<AssetRow, 'market' | 'type' | 'code'>) => boolean = () => false): Promise<{ updated: number; failed: number }> {
  const { repo, logger } = context;
  const rows = repo.listWatchlist();
  const snapshot = context.snapshot ?? researchSnapshot();
  for (const row of rows) snapshot.refresh.set(symbolKey(row), '未取');
  const cursor = 'research.watchlist.cursor';
  const chartCursor = 'research.watchlist.chartCursor';
  // Cheap quotes have their own rotating budget. A missing sparkline must
  // never discard a good quote. Bound the tail on a degraded provider.
  const { items, rotating } = refreshQueue(rows, priority, repo.getKv(cursor) ?? '', 160);
  const priced = new Set<string>();
  const deadline = Date.now() + 45_000;
  let updated = 0;
  let failed = 0;
  let processed = 0;
  let lastStarted = 0;
  await mapLimit(items, 5, async (item, index) => {
    if (Date.now() >= deadline) return;
    lastStarted = Math.max(lastStarted, index + 1);
    const key = symbolKey(item);
    snapshot.refresh.set(key, '失败');
    try {
      const symbol = { code: item.code, market: item.market, type: item.type };
      const quote = await ds.getQuote(symbol);
      if (!quote || !validQuote(item, quote.value) || !validQuote({ ...symbol, priceAt: snapshot.quotes.get(key)?.updatedAt }, quote.value)) {
        failed += 1;
        return;
      }
      const saved = repo.updateWatchItem(item.id, {
        price: quote.value.price,
        priceAt: quote.value.updatedAt,
        prevClose: quote.value.prevClose,
        dayChangePct: quote.value.changePct,
      });
      if (!saved) { failed++; return; }
      priced.add(item.id);
      snapshot.quotes.set(key, quote.value);
      snapshot.refresh.set(key, quote.warnings.length ? '降级' : '成功');
      updated += 1;
    } catch (error) {
      failed += 1;
      logger.warn(`watchlist price refresh failed for ${item.code}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (++processed % 20 === 0 || processed === items.length) batchProgress(context, '标的批量核价', processed, items.length + 1);
    }
  });
  const started = new Set(items.slice(0, lastStarted));
  const advanced = rotating.findLast(item => started.has(item))?.id;
  if (advanced) repo.setKv(cursor, advanced);
  // Spend the deadline on quote coverage first; sparklines are optional UI
  // data and must not block workers or advance the cursor if never attempted.
  const charts = refreshQueue(items.filter(item => priced.has(item.id)), priority, repo.getKv(chartCursor) ?? '');
  const chartStarts = new Set<string>();
  await mapLimit(charts.items, 5, async item => {
    if (Date.now() >= deadline) return;
    chartStarts.add(item.id);
    const { code, market, type } = item;
    const series = await ds.getSeries({ code, market, type, range: '6m', interval: 'day' }).catch(() => null);
    if (series?.value.points.length) repo.updateWatchItem(item.id, { spark: sparkFrom(series.value.points) });
  });
  const lastChart = charts.rotating.findLast(item => chartStarts.has(item.id));
  if (lastChart) repo.setKv(chartCursor, lastChart.id);
  return { updated, failed };
}

/**
 * Trims a long Markdown text written by the app itself before re-sending it in a
 * prompt.
 *
 * The watchlist goal used to embed every item's **full previous `aiSummary`**:
 * in a 6-item pool that was 14,813 of the payload's 25,754 characters (58%), and
 * it is re-sent on every turn. The conclusion's first line is what the model
 * actually reasons about; the rest is retrievable with `list_watchlist`.
 */
export function trimForPrompt(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…（已精简，原文 ${clean.length} 字）`;
}

/** Runs the 标的分析 pipeline (search → screen → deep-dive → upsert → 淘汰复核). */
export async function runWatchlistAnalysis(context: PipelineContext): Promise<AgentRun> {
  const preparationStartedAt = Date.now();
  const { repo, agent, logger, sink } = context;
  const settings = safeSettings(repo);
  const persona = PERSONA_MAP[settings.persona];
  // No need to request a full portfolio page just to check retirement eligibility.
  // The write tool still checks the live ledger before accepting a retirement.
  const byAsset = transactionsByAsset(repo.listTransactions());
  const snapshot = context.snapshot ?? researchSnapshot();
  const assets = repo.listAssets();
  const holdings = assets.filter(asset => computePosition(byAsset.get(asset.id) ?? []).shares > 0);
  const held = new Set(holdings.map(symbolKey));
  const bySymbol = new Map(holdings.map(a => [symbolKey(a), a]));
  const paper = readBook(repo, settings.persona);
  const exposed = new Set(paper.accounts.flatMap(a => a.positions.map(p => symbolKey({ market: a.market, ...p }))));
  for (const order of paper.orders) if (order.status === 'pending') exposed.add(symbolKey(order));
  const refresh = await refreshWatchlistPrices({ ...context, snapshot }, row => held.has(symbolKey(row)) || exposed.has(symbolKey(row)));
  // 退役标的也要进 prompt：模型需要看到退役原因与已累计次数，才能决定
  // 「再次确认退役（累计到阈值后清理）」还是「复活」。
  const watchlist = repo.listWatchlist('all');
  const reviewCursor = 'research.watchlist.reviewCursor';
  const queue = reviewQueue(watchlist, new Set([...held, ...exposed]), repo.getKv(reviewCursor) ?? '', Date.now(), snapshot, holdings);
  const existing = queue.items.map(({ row: item, trigger }) => ({
    trigger, dayChangePct: item.dayChangePct,
    核价: snapshot.refresh.get(symbolKey(item)) ?? '未取',
    来源: snapshot.quotes.get(symbolKey(item))?.source,
    持仓研究: bySymbol.has(symbolKey(item)) ? [bySymbol.get(symbolKey(item))!.aiSummaryAt, bySymbol.get(symbolKey(item))!.targetPrice, conclusion(bySymbol.get(symbolKey(item))!)] : null,
    held: held.has(symbolKey(item)),
    paperExposure: exposed.has(symbolKey(item)),
    name: item.name,
    code: item.code,
    market: item.market,
    type: item.type,
    source: item.source,
    aiSummaryAt: item.aiSummaryAt,
    price: item.price,
    priceAt: item.priceAt,
    initialPrice: item.initialPrice,
    changeSinceAddedPct: item.initialPrice > 0 ? round(((item.price - item.initialPrice) / item.initialPrice) * 100) : 0,
    qualityScore: item.qualityScore,
    targetPrice: item.targetPrice,
    expectedReturn: item.expectedReturn,
    expectedReturnHorizon: item.expectedReturnHorizon,
    thesis: trimForPrompt(item.thesis || item.aiSummary, 120),
    ...(item.note ? { note: trimForPrompt(item.note, 100) } : {}),
    status: item.status,
    ...(item.retiredReason ? { retiredReason: trimForPrompt(item.retiredReason, 160) } : {}),
    retireStreak: item.retireStreak,
  }));

  // 覆盖度：模型天然会锚定已有池子（实测 5 个全是 A 股股票），把「缺哪个市场 /
  // 类型」显式喂给它，跨市场挖掘才会真的发生。退役标的不计入覆盖度。
  const active = watchlist.filter((item) => item.status !== 'retired');
  const byMarket = Object.fromEntries(MARKETS.map((m) => [m, active.filter((i) => i.market === m).length]));
  const byType = Object.fromEntries(INSTRUMENT_TYPES.map((t) => [t, active.filter((i) => i.type === t).length]));
  const gaps = [
    ...MARKETS.filter((m) => byMarket[m] === 0).map((m) => `${MARKET_LABELS[m]}（${m}）市场`),
    ...INSTRUMENT_TYPES.filter((t) => byType[t] === 0).map((t) => INSTRUMENT_TYPE_LABELS[t]),
  ];

  const instructions = [
    `候选数量上限：${settings.watchlistCandidateLimit} 个（本次允许新增）。质量分门槛：${persona.qualityGate}。`,
    // 市场/类型多样性：预算覆盖 CN/HK/US 三个市场，行情与财报数据源对三者都可用，
    // 因此不允许只挖 A 股；只有数据源真的不可用时才可跳过（必须在报告里说明）。
    `当前在池分布：市场 ${JSON.stringify(byMarket)}；类型 ${JSON.stringify(byType)}。`,
    gaps.length > 0
      ? `【覆盖度要求】本次请优先补齐未覆盖的：${gaps.join('、')}。CN / HK / US 三个市场都要认真检索（预算覆盖三地）；如果某个市场或类型最终没有合格候选，必须在报告中写明是哪个、为什么（数据源不可用 / 找不到达到质量分门槛的标的），不要默默只挑 A 股。`
      : '【覆盖度要求】池内已覆盖三个市场与三种类型，本次按景气度与性格择优，避免新增高度相关的同类标的。',
    `本轮优先检索 ${[...MARKETS].sort((a,b) => byMarket[a] - byMarket[b])[0]} 的池外机会，先并行检索再筛选。可零新增，勿凑数。`,
    '入围再深查（含分红、消息面）。新增前必须先收到同品种 get_quote、get_series，股票另需 get_financials、场外基金另需 get_fund_info；收到后再写入，独立报告可同轮提交。目标价、预期收益须说明依据和风险，期限填 expectedReturnHorizon。',
    '按真实持仓、模拟敞口或挂单（paperExposure）、异常变化与研究时间排查；未变项沿用可核实依据。优先找出原逻辑失效、目标价已达或有替代机会的标的。',
    'market_search 可能将场外基金误标 etf，导致同代码串股。名称含混合/债券/联接/发起式/定期开放/货币的，按 type=fund 用 get_quote 与 get_fund_info 复核；写入前报价名称必须与搜索一致。',
    '先做完筛选与复核，再集中提交变更。同一标的只写一次。纯写入轮全部成功即由服务端汇总并结束；若仍须分批，务必在该轮写入参数设 continueReview=true。无变更简述原因。',
    '持仓研究依次为日期、目标价、结论。独立复核估值差异，勿机械对齐；核价失败或未取不能视为无变化，报告首行写结论，第二行独立写「新增敞口：允许」或「新增敞口：等待」。',
    '仅复核下表，不分页扫池，不为未入队项补价。冲突或关键缺口定向补查；结论过时或价格显著变化用 upsert_watch_item 更新。财报 unavailable 的 reason 原样说明。',
    '逻辑证伪、基本面恶化、估值或趋势走坏、流动性或性价比明显落后时，用 retire_watch_item 写明依据，必须引用最新财报等可核对数字。held=true 有真实持仓，禁止退役，不必重查全仓。',
    `retired 仍不合适须再次 retire_watch_item（连续 ${settings.watchlistRetireDeleteRuns} 次后移除，0 只标不删），重新认可用 upsert_watch_item 复活。`,
    `服务端已筛查 ${watchlist.length} 项，行情取回 ${refresh.updated}、失败 ${refresh.failed}、未取 ${watchlist.length - refresh.updated - refresh.failed}（含退役）。以 priceAt 为准，抓取不等于最新。真实持仓 ${held.size} 项，模拟敞口另计。`,
    `本轮只研究 ${existing.length} 项及少数池外候选，另有 ${queue.deferredAlerts} 个触发项留待后续。不得声称已深查全池。`,
    '池外先检索，择优核价，不做行情海选。最多核价 12 个不同标的，深查最有希望的 2–3 个。最多 4 轮取证，随后仅提交变更或写 NO_ACTION 并简述依据。',
    '既有标的本轮队列（held 仅指真实持仓，paperExposure 含模拟挂单）：',
  ].join('\n');
  const room = goalBudget(repo, 'watchlist-analysis', ['watchlist']) - estimateTokens(instructions) - 8;
  const goal = instructions + '\n' + fitIndex(existing, room,
    w => [w.market, w.type, w.code, w.price, w.qualityScore, w.status, w.retireStreak, w.held, w.paperExposure, w.核价, w.trigger],
    'list_watchlist（字段：市场、品种、代码、价格、质量分、状态、退役次数、真实持仓、模拟敞口、核价、触发原因）', {
      fields: ['market', 'type', 'code', 'trigger', '核价', '来源', '持仓研究', 'dayChangePct', 'price', 'priceAt', 'qualityScore', 'targetPrice', 'expectedReturn',
        'expectedReturnHorizon', 'status', 'retireStreak', 'held', 'paperExposure'],
      optionalFields: ['name', 'aiSummaryAt', 'changeSinceAddedPct'],
      excerpts: ['thesis', 'retiredReason', 'note'], extraTokens: 2350,
    });

  const run = await agent.run({
    preparationStartedAt,
    kind: 'watchlist-analysis',
    title: 'AI 标的分析',
    goal,
    target: `watchlist:${watchlist.length}`,
    researchQuotes: snapshot.quotes,
    maxTurns: 7,
    sink,
    allowWrites: ['watchlist'],
  });
  logger.info(`watchlist analysis run ${run.id} finished (${run.status}) after ${run.turns} turns`);

  if (run.status !== 'done') return run;
  if (queue.next) repo.setKv(reviewCursor, queue.next);
  // 模型只负责「判断」，清理由代码按规则执行（不交给模型自己删）。
  try {
    const swept = await sweepRetiredWatchItems(context, run.id);
    if (swept.removed > 0 || swept.revived > 0) {
      logger.info(
        `watchlist retire sweep after run ${run.id}: removed ${swept.removed}, revived ${swept.revived}, kept ${swept.kept.length}, deferred ${swept.deferred}`,
      );
    }
  } catch (error) {
    // 清理失败绝不能影响这次分析的结论。
    logger.warn(`watchlist retire sweep failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return run;
}

/**
 * 新股打新分析流水线（ARCHITECTURE.md §4.3）。
 *
 * 与「资产/标的分析」的区别：打新标的**大多还没上市**，没有行情与财报接口可查，
 * 所以先刷新一次发行信息（价格区间/每手/申购起止/中签率/超购倍数），把这段结构化
 * 事实喂给模型，再让模型用 get_ipo_prospectus / web_search / get_macro / 同行业可比
 * 公司的财报去补「招股书、宏观、行业、国际局势、政商环境」这些需要联网的维度。
 *
 * 只分析**还能行动**的标的（招股中 / 待申购）；截止后留给页面复盘，不占轮次。
 */
export async function runIpoAnalysis(context: PipelineContext, onBatch?: (run: AgentRun) => void): Promise<AgentRun> {
  let preparationStartedAt = Date.now();
  const { repo, agent, logger, sink } = context;

  // 1) 先刷新发行信息：没有这一步，模型看到的可能是几天前（甚至空库）的数据。
  let refreshNote = '';
  try {
    const refreshed = await refreshIpoOffers(repo, {});
    refreshNote = `本次刷新：抓取 ${refreshed.fetched} 只，新增 ${refreshed.inserted}，更新 ${refreshed.updated}${
      refreshed.warnings.length > 0 ? `；警告：${refreshed.warnings.join('；')}` : ''
    }`;
  } catch (error) {
    refreshNote = `本次刷新失败（沿用库内现有数据）：${error instanceof Error ? error.message : String(error)}`;
    logger.warn(`ipo refresh before analysis failed: ${refreshNote}`);
  }

  // Filter before limiting: an old offer must never crowd out an open one.
  const payload = listIpoPayload(repo, { limit: Number.MAX_SAFE_INTEGER });
  const selected = payload.items.filter(item => !item.subscription && ['open', 'upcoming'].includes(ipoWindow(item)))
    .sort((a, b) => Number(ipoWindow(a) === 'upcoming') - Number(ipoWindow(b) === 'upcoming') ||
      a.subscribeEnd!.localeCompare(b.subscribeEnd!) || a.uid.localeCompare(b.uid)).slice(0, MAX_IPO_OFFERS);
  logger.info(`ipo analysis: ${selected.length} 只招股中/待申购新股（库内共 ${payload.items.length}）`);

  if (selected.length === 0) {
    // 空集不是错误：把「没有可打新标的」作为结论落一次 run，用户能在历史里看到原因。
    const run = await agent.run({
      preparationStartedAt,
      kind: 'ipo-analysis',
      title: 'AI 打新分析',
      goal: [
        '没有日期可核实且尚未登记的招股中或待申购新股。',
        `刷新情况：${refreshNote}`,
        payload.warnings.length > 0 ? `数据源警告：${payload.warnings.join('；')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      target: 'ipo:0',
      sink,
      allowWrites: [],
    });
    onBatch?.(run);
    return run;
  }

  const macro = await collectMacro().catch(() => ({ items: [], indices: [], warnings: ['宏观数据不可用'] }));

  const batchSize = reportBatchSize(repo, 'ipo');
  const briefs = selected.map((item) => ({
    id: item.id,
    code: item.code,
    subscribeCode: item.subscribeCode,
    name: item.name,
    market: item.market,
    exchange: item.exchange,
    board: item.board,
    status: ipoWindow(item) === 'open' ? 'subscribing' : 'upcoming',
    发行价_原币: item.issuePrice,
    价格区间下限: item.priceLow,
    价格区间上限: item.priceHigh,
    币种: item.currency,
    每手股数: item.lotSize,
    申购上限股: item.maxShares,
    申购开始: item.subscribeStart,
    申购截止: item.subscribeEnd,
    中签结果日: item.allotmentDate,
    上市日: item.listingDate,
    发行股数: item.issueShares,
    募资额_原币: item.raiseAmount,
    发行市盈率: item.issuePe,
    行业市盈率: item.industryPe,
    中签率: item.winningRate,
    超购倍数: item.oversubscribe,
    保荐机构: item.sponsor,
    行业: item.industry,
    招股书链接: item.prospectusUrl,
    数据来源: item.source,
    我的申购登记: item.subscription,
    /** 一手入场费（推算）：每手股数 × 发行价（未定价按区间上限）。用来和当月预算剩余比较。 */
    一手入场费_推算:
      item.lotSize > 0 && (item.issuePrice > 0 || item.priceHigh > 0)
        ? Math.round(item.lotSize * (item.issuePrice > 0 ? item.issuePrice : item.priceHigh) * 100) / 100
        : null,
    已有打新结论: item.advice.trim()
      ? {
          verdict: item.verdict,
          verdictReason: item.verdictReason || undefined,
          suggestedShares: item.suggestedShares,
          winProbability: item.winProbability,
          expectedReturn: item.expectedReturn,
          adviceAt: item.adviceAt,
        }
      : null,
  }));

  const instructions = [
    '请对以下新股逐个完成打新分析，并给出「是否申购、申购多少」的结论。',
    writePlan(repo, batchSize),
    refreshNote,
    payload.lastRefreshAt ? `上次刷新时间：${payload.lastRefreshAt}` : '尚未有刷新记录。',
    payload.warnings.length > 0 ? `数据源警告：${payload.warnings.join('；')}` : '',
    '仅招股期内可建议申购，未开始只能观察。同一市场共用预算；可用金额已扣除其他建议和登记，同批多笔须合计核对，已有建议替换而非累加。',
    '按系统六维框架分析。以给定发行信息、宏观和预算为准，缺关键字段才查 get_ipo_offer 等工具。未上市发行人从招股书和公告核对财务，同行可用 get_financials 比较，注明来源。',
    '按下方 id 逐只用 save_ipo_analysis 写回，正文仅放进 advice。分清公告中签率与推算胜率，说明预期收益和失效条件。',
    '用一手入场费_推算与当月预算核对，A股与港股股数必须按每手取整且不超过申购上限。优质但资金不足判 neutral，verdictReason 明示缺口。禁止代用户申购或登记中签。',
    '本批写回完毕后，由服务端根据写入回执汇总结论。',
  ]
    .filter(Boolean)
    .join('\n');

  const packedMacro = JSON.stringify(macro);
  const limit = goalBudget(repo, 'ipo-analysis', ['ipo']);
  const shared = estimateTokens(packedMacro) <= limit * 0.15 ? packedMacro : '宏观预取过长，关键缺口按需使用 get_macro。';
  let firstError: AgentRun | undefined;
  let last: AgentRun | undefined;
  for (let start = 0; start < briefs.length; start += batchSize) {
    const rows = briefs.slice(start, start + batchSize);
    const batch = Math.floor(start / batchSize) + 1;
    const end = start + rows.length;
    const title = briefs.length <= batchSize ? 'AI 打新分析' : `AI 打新分析 · 第 ${batch} 批（${start + 1}–${end}/${briefs.length}）`;
    const details = rows.map(row => ({ ...row, 本笔可用预算: ipoCapacity(repo, row.market, repo.getIpoOffer(row.id)?.uid) }));
    const goal = `${instructions}\n宏观数据：${shared}\n${JSON.stringify({ 批次: batch, 新股明细: details })}`;
    batchProgress(context, title, start, briefs.length);
    last = await agent.run({ preparationStartedAt, kind: 'ipo-analysis', title, goal, sink,
      target: `ipo:batch:${batch}:${end}/${briefs.length}`, allowWrites: ['ipo'] });
    onBatch?.(last);
    if (last.status === 'error') {
      firstError ??= last;
      if (shouldStopPipeline(last.error)) return last;
    }
    preparationStartedAt = Date.now();
  }
  if (!onBatch && firstError && last !== firstError) sink?.({ type: 'error', message: `${firstError.title}：${firstError.error}` });
  return firstError ?? last!;
}

/* ─────────────────────────── 期权卖权建议 ───────────────────────────────── */

/** 距到期的自然日（数据口径：按 UTC 日期算，过期返回负数）。 */
function daysUntil(expiry: string, from = Date.now()): number {
  const at = Date.parse(`${expiry}T00:00:00Z`);
  if (!Number.isFinite(at)) return 0;
  return Math.floor((at - from) / 86_400_000);
}

/** 候选合约 → 提示词里的紧凑表示（只保留决策需要的字段，口径与工具返回一致）。 */
function compactOptionCandidate(candidate: OptionCandidate): Record<string, unknown> {
  const { quote, metrics } = candidate;
  return {
    策略: OPTION_STRATEGY_LABELS[candidate.strategy],
    合约: quote.code,
    方向: quote.type,
    行权价: quote.strike,
    到期日: quote.expiry,
    剩余天数: daysUntil(quote.expiry),
    买价: quote.bid,
    卖价: quote.ask,
    中间价: quote.mid,
    乘数: quote.multiplier,
    权利金收入: metrics.premiumIncome,
    静态收益率: metrics.staticYieldPct,
    年化收益率: metrics.annualizedYieldPct,
    安全垫: metrics.downsideProtectionPct,
    被行权概率: metrics.assignmentProbability,
    流动性分: metrics.liquidityScore,
    未平仓: quote.openInterest,
    价差: quote.spreadPct,
  };
}

/** 卖 Put 的池内标的个数上限（每个市场）。期权链抓取很重（港股每日报告 6.7MB），必须限流。 */
const MAX_OPTION_PUT_UNDERLYINGS = 2;

/** 把可能缺失/非法的数字收成 0（设置里的现金、池内评分都可能缺失）。 */
function finiteNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** 期权卖权阶段的可分析范围。 */
export interface OptionAdviceScope {
  /** 覆盖式卖 Call 的担保物：港股/美股股票与 ETF 持仓的代码。 */
  coveredCodes: string[];
  /** 现金担保卖 Put 的标的：观察池里的港股/美股标的（账户没有持股，只有现金担保）。 */
  putUnderlyings: Array<{ market: OptionMarket; code: string; name: string; price: number }>;
  /**
   * 是否存在任何担保物。
   *
   * 卖 Call 的担保物是**持股**，卖 Put 的担保物是**现金** —— 两者任一存在就有可分析范围。
   * 只看持股会让「填了期权可用现金」的用户永远拿不到卖 Put 建议。
   */
  hasCollateral: boolean;
}

/**
 * 从观察池挑出「现金担保卖 Put」的标的（纯函数，便于直接测试边界）。
 *
 * 规则：只取在池（active）的港股/美股股票与 ETF；只取对应市场**有可用现金**的；
 * 已有持股的标的（用 coveredCodes 排除）走覆盖式卖 Call，不在这里重复分析；
 * 按优质分（再按预期收益）降序，每市场最多 `perMarket` 个。
 */
export function selectOptionPutUnderlyings(input: {
  watchlist: Array<{ market: string; code: string; name: string; type: string; qualityScore?: number; expectedReturn?: number; price?: number }>;
  cash: { HK: number; US: number };
  excludeCodes?: string[];
  perMarket?: number;
}): Array<{ market: OptionMarket; code: string; name: string; price: number }> {
  const perMarket = input.perMarket ?? MAX_OPTION_PUT_UNDERLYINGS;
  const excluded = new Set(input.excludeCodes ?? []);
  const out: Array<{ market: OptionMarket; code: string; name: string; price: number }> = [];
  for (const market of ['HK', 'US'] as OptionMarket[]) {
    if (!(finiteNumber(input.cash[market]) > 0)) continue;
    const picked = input.watchlist
      .filter((item) => item.market === market)
      .filter((item) => item.type === 'stock' || item.type === 'etf')
      .filter((item) => item.code && !excluded.has(item.code))
      .sort((a, b) => (finiteNumber(b.qualityScore) - finiteNumber(a.qualityScore)) || (finiteNumber(b.expectedReturn) - finiteNumber(a.expectedReturn)))
      .slice(0, Math.max(0, perMarket));
    for (const item of picked) out.push({ market, code: item.code, name: item.name ?? '', price: finiteNumber(item.price) });
  }
  return out;
}

/** 判定本次阶段到底有没有可分析的担保物（持股 or 现金）。 */
export function optionAdviceScope(input: {
  holdings: Array<{ market: string; code: string; type: string }>;
  watchlist: Array<{ market: string; code: string; name: string; type: string; qualityScore?: number; expectedReturn?: number; price?: number }>;
  cash: { HK: number; US: number };
  perMarket?: number;
}): OptionAdviceScope {
  const coveredCodes = input.holdings
    .filter((asset) => (asset.market === 'HK' || asset.market === 'US') && (asset.type === 'stock' || asset.type === 'etf'))
    .map((asset) => asset.code);
  const putUnderlyings = selectOptionPutUnderlyings({
    watchlist: input.watchlist,
    cash: input.cash,
    excludeCodes: coveredCodes,
    perMarket: input.perMarket,
  });
  return { coveredCodes, putUnderlyings, hasCollateral: coveredCodes.length > 0 || putUnderlyings.length > 0 };
}

/**
 * 期权卖权阶段的任务描述（纯函数，便于用测试锁住「不许拿买股的估值门槛否决卖 Put」这类要求）。
 */
export function optionAdviceGoal(input: {
  personaLabel: string;
  personaGuidance: string;
  cash: { HK: number; US: number };
  coveredCount: number;
  putCount: number;
  payloadJson: string;
  macroJson: string;
}): string {
  const { personaLabel, personaGuidance, cash, coveredCount, putCount, payloadJson, macroJson } = input;
  const lines = [
    '请基于用户的实际持仓、可用现金与下面的期权链预取数据，生成「卖出期权收权利金」的建议。',
    `投资性格：${personaLabel} — ${personaGuidance}`,
    `期权可用现金（只能用于现金担保卖 Put 的担保，不能超过）：HK ${cash.HK} / US ${cash.US}（0 = 未填写，需提示用户去设置页填写，不要假设数字）。`,
    coveredCount === 0
      ? '本次账户没有港股/美股持股 → 覆盖式卖 Call 无担保物，不要做；下面的标的是观察池标的，**只做现金担保卖 Put**（担保物是现金，与是否持股无关）。'
      : `本次有 ${coveredCount} 个港股/美股持股标的（可做覆盖式卖 Call）与 ${putCount} 个观察池标的（只可做现金担保卖 Put）。`,
    '要求：',
    '1) 下面的期权链预取只是**候选**：写建议前用 list_option_chain 核对你选中的合约（报价、乘数、到期日、delta、未平仓），或用 screen_option_candidates 重新筛选；不要引用预取里没有的合约。',
    '2) 优先级：① 先用「我的持股」做覆盖式卖 Call 安全收权利金（被行权即按行权价交股）；② 用「期权可用现金」做现金担保卖 Put 收权利金，只在标的确实划算时才接受被行权（按行权价收股）。',
    '3) 通过筛选只是候选，不代表安全或适合。按投资性格、接股后集中度和最坏情景独立评估。',
    '4) 允许零建议；证据不足或性格不匹配时明确说明不参与的原因。',
    '5) maxContracts 仅是担保上限，不是目标张数。严禁默认用满额度。',
    '6) 覆盖式卖 Call 的 乘数 × 张数 不得超过该标的持股数；现金担保卖 Put 的 行权价 × 乘数 × 张数 不得超过该市场可用现金。系统会机械校验并直接拒绝，报错请按返回的最大张数改正。',
    '7) 仅在需要验证研究方案时调用 create_option_advice 计算（code / market / strategy / optionType / optionCode / strike / expiry / contracts / premium / reason / acceptAssignment / collateralNote）。不写入真实建议。',
    '8) reason 必须覆盖：趋势与波动率、财报与估值、事件风险（财报日/分红除权/拆股）、流动性与价差、被行权概率与安全垫、最坏情形（被行权后的持仓/现金变化，以及相对于直接持股的少赚/多亏）。所有数字引用工具返回；缺数据写「数据缺失：<指标>——<原因>」。',
    '9) 数据口径（source / asOf / delayed / warnings）必须写进建议：延迟行情、港股每日收市口径、上游缺少 IV/delta 都要说明，不得把「没有数据」当成「没有风险」。',
    '10) 数据缺失时不要编合约：没有可用候选就说明「本次没有符合安全收权利金条件的合约」及原因（IV 太低、价差太宽、担保不足、没有可用到期日）。',
    '11) 最后给一段总结：本次研究的候选清单（标的/策略/合约/张数/权利金/年化收益）、未做的标的原因、每条结论的失效条件。',
    '以下是期权链预取数据 JSON（数据源见每个标的的「数据口径」，延迟/口径必须原样引用）：',
    payloadJson,
    `宏观数据（已预取，直接引用，不必再调 get_macro）：${macroJson}`,
  ];
  return lines.join('\n');
}

/**
 * Runs the 期权卖权分析 pipeline（ARCHITECTURE.md §4.3-4），仅产出研究方案。
 *
 * 为什么是独立阶段：卖权建议的约束（持股覆盖 / 现金担保）与股票建议的预算约束
 * 完全不同，混在一个 run 里会让模型把两套额度算错；且期权链抓取很重（港股每日
 * 报告 6.7MB），必须能单独开关（`settings.option.runWithPipeline`）。
 *
 * 预取只放「标的 + 现价 + 可用到期日 + 预筛后的 top N 候选指标 + 持股 + 可用现金」，
 * 明细（任意行权价/到期日）交给 `list_option_chain` 现取——提示词只负责让模型知道
 * 有哪些值得看的合约，最终写回前必须自己核对工具返回。
 */
export async function runOptionAdvice(context: PipelineContext): Promise<AgentRun> {
  const preparationStartedAt = Date.now();
  const { repo, agent, logger, sink } = context;
  const settings = safeSettings(repo);
  const byAsset = transactionsByAsset(repo.listTransactions());

  // 1) 可用于担保的标的：港股/美股的股票与 ETF 持仓（卖 Call 要股数，卖 Put 要现金）。
  const candidates = repo
    .listAssets()
    .filter((asset) => (asset.market === 'HK' || asset.market === 'US') && (asset.type === 'stock' || asset.type === 'etf'))
    .map((asset) => ({ asset, holding: compactHolding(asset, byAsset.get(asset.id) ?? []) }))
    .filter((entry) => !entry.holding.closed && entry.holding.shares > 0)
    .sort((a, b) => b.holding.marketValue - a.holding.marketValue)
    .slice(0, MAX_OPTION_UNDERLYINGS);

  const cash = settings.option.cash;

  /**
   * 卖 Put 的担保物是**现金**，不是持股。
   *
   * 这里曾经只看持股，结果是：用户按提示把「期权可用现金」填成 50000 HKD 之后，
   * 阶段仍然告诉模型「没有可用于担保的港股/美股持仓，因此本次没有可分析的标的」——
   * 与同一段话里打印的 HK 50000 自相矛盾，模型于是只写「请先去建仓」的总结，
   * 一条建议都不写。担保物判定必须把现金一起算进来。
   */
  const scope = optionAdviceScope({
    holdings: candidates.map(({ asset }) => ({ market: asset.market, code: asset.code, type: asset.type })),
    watchlist: repo.listWatchlist('active'),
    cash,
  });

  const dataWarnings: string[] = [];

  if (!scope.hasCollateral) {
    // 空集不是错误：既没有持股也没有现金，就没有任何担保物，落一条 run 说明原因，用户能在历史里看到。
    const run = await agent.run({
      preparationStartedAt,
      kind: 'option-advice',
      title: 'AI 期权卖权建议',
      goal: [
        '当前没有可用于卖权的担保物：账户里没有港股/美股持股（覆盖式卖 Call 需要持股），设置里的「期权可用现金」也没有填写（现金担保卖 Put 需要现金）。',
        `设置里的期权可用现金：HK ${cash.HK} / US ${cash.US}。`,
        '请在总结中说明：卖权建议需要先有港股/美股持仓（覆盖式卖 Call）或先到设置页填写「期权可用现金」（现金担保卖 Put）。不要编造任何合约信息。',
      ].join('\n'),
      target: 'option:0',
      sink,
      allowWrites: ['advice'],
    });
    logger.info(`option advice run ${run.id} finished (${run.status}) after ${run.turns} turns (no collateral)`);
    return run;
  }

  const macro = await collectMacro().catch(() => ({ items: [], indices: [], warnings: ['宏观数据不可用'] }));

  const briefs: Array<Record<string, unknown>> = [];

  /**
   * 预取期权链：并发 2 条。
   *
   * 期权链抓取很重（港股每日报告 6.7MB ≈ 7.5s，CBOE 单请求 13–194s），而 `POST /api/options/analyze`
   * 是**等预取完才返回 runId** 的 —— 串行 4 个标的会把请求拖到几分钟，用户只看到按钮一直在转。
   * 每个标的的 warning 单独收集后再按顺序合并，保证提示词里的警告顺序稳定。
   */
  const prefetch = async (items: Array<{ base: Record<string, unknown>; market: OptionMarket; code: string; name?: string; price: number; heldShares: number; availableCash: number }>) =>
    mapLimit(items, 2, async (item) => {
      const warnings: string[] = [];
      const brief = await buildOptionBrief({ ...item, dataWarnings: warnings, logger });
      return { brief, warnings };
    });

  /** 持仓标的：覆盖式卖 Call（有股）+ 现金担保卖 Put（有钱）两种都能做。 */
  const holdingsPrefetch = await prefetch(
    candidates.map(({ asset, holding }) => ({
      base: {
        标的: asset.name,
        code: asset.code,
        market: asset.market as OptionMarket,
        现价: holding.price,
        币种: asset.currency || MARKET_CURRENCY[asset.market as OptionMarket],
        我的持股: holding.shares,
        持仓成本: holding.avgCost,
        我的可用期权现金: cash[asset.market as OptionMarket],
        策略范围: 'covered_call + cash_secured_put',
      },
      market: asset.market as OptionMarket,
      code: asset.code,
      name: asset.name,
      price: holding.price,
      heldShares: holding.shares,
      availableCash: cash[asset.market as OptionMarket],
    })),
  );

  /** 池内标的（本次没有持股）：只能做现金担保卖 Put。 */
  const putPrefetch = await prefetch(
    scope.putUnderlyings.map((item) => ({
      base: {
        标的: item.name || item.code,
        code: item.code,
        market: item.market,
        现价: item.price,
        币种: MARKET_CURRENCY[item.market],
        我的持股: 0,
        持仓成本: 0,
        我的可用期权现金: cash[item.market],
        标的来源: '观察池（账户没有该标的持股，只能做现金担保卖 Put）',
        策略范围: 'cash_secured_put',
      },
      market: item.market,
      code: item.code,
      name: item.name,
      price: item.price,
      heldShares: 0,
      availableCash: cash[item.market],
    })),
  );

  for (const entry of [...holdingsPrefetch, ...putPrefetch]) {
    briefs.push(entry.brief);
    dataWarnings.push(...entry.warnings);
  }

  const limit = goalBudget(repo, 'option-advice', ['advice']);
  const macroJson = JSON.stringify(macro);
  const config = {
    personaLabel: PERSONA_MAP[settings.persona].label,
    personaGuidance: PERSONA_MAP[settings.persona].guidance,
    cash,
    coveredCount: candidates.length,
    putCount: scope.putUnderlyings.length,
    macroJson: estimateTokens(macroJson) < limit * 0.15 ? macroJson : '宏观数据过长，按需调用 get_macro',
  };
  const room = limit - estimateTokens(optionAdviceGoal({ ...config, payloadJson: '' }));
  const payload = JSON.stringify({ 标的数量: briefs.length, 数据警告: dataWarnings.slice(0, 10), 标的明细: briefs });
  const payloadJson = estimateTokens(payload) <= room ? payload : JSON.stringify({
    标的数量: briefs.length, 数据警告: ['已精简预取，逐项用 list_option_chain 核对合约和数据缺口'],
    标的明细: briefs.map(b => ({ code: b.code, market: b.market, 我的持股: b.我的持股, 策略范围: b.策略范围 })),
  });
  const goal = optionAdviceGoal({ ...config, payloadJson });

  const run = await agent.run({
    preparationStartedAt,
    kind: 'option-advice',
    title: 'AI 期权卖权建议',
    goal,
    target: `option:${briefs.length}`,
    sink,
    allowWrites: ['advice'],
  });
  logger.info(`option advice run ${run.id} finished (${run.status}) after ${run.turns} turns`);
  return run;
}

/** 取一个标的的期权链并预筛两种策略，失败只记 warning（单个标的失败不能拖垮整条阶段）。 */
async function buildOptionBrief(input: {
  base: Record<string, unknown>;
  market: OptionMarket;
  code: string;
  name?: string;
  price: number;
  heldShares: number;
  availableCash: number;
  dataWarnings: string[];
  logger: PipelineContext['logger'];
}): Promise<Record<string, unknown>> {
  const { base, market, code, name, price, heldShares, availableCash, dataWarnings, logger } = input;
  try {
    const snapshot: OptionChainSnapshot = await loadOptionChain({
      market,
      code,
      name,
      underlyingPrice: price > 0 ? price : undefined,
    });
    const covered = screenOptionCandidates({ snapshot, strategy: 'covered_call', contracts: 1, heldShares });
    const secured = screenOptionCandidates({ snapshot, strategy: 'cash_secured_put', contracts: 1, availableCash });
    dataWarnings.push(...snapshot.warnings.map((warning) => `${code}: ${warning}`));
    return {
      ...base,
      数据口径: {
        source: snapshot.source,
        asOf: snapshot.asOf,
        delayed: snapshot.delayed,
        warnings: snapshot.warnings.slice(0, 6),
      },
      可用到期日: tableIfSmaller(snapshot.expiries.slice(0, 8).map((group) => ({
        到期日: group.expiry,
        剩余天数: group.daysToExpiry,
        合约数: group.contracts,
        平值IV: group.atmIv,
      }))),
      覆盖式卖Call候选: tableIfSmaller(covered.candidates.slice(0, MAX_OPTION_CANDIDATES).map(compactOptionCandidate)),
      现金担保卖Put候选: tableIfSmaller(secured.candidates.slice(0, MAX_OPTION_CANDIDATES).map(compactOptionCandidate)),
      筛选说明: [...new Set([...covered.warnings, ...secured.warnings])].slice(0, 8),
    };
  } catch (error) {
    // 单个标的失败不能拖垮整条阶段：写清数据缺失，其余标的照常分析。
    const message = error instanceof Error ? error.message : String(error);
    dataWarnings.push(`${code} 期权链获取失败：${message}`);
    logger.warn(`option chain failed for ${code}: ${message}`);
    return { ...base, 数据缺失: `期权链获取失败：${message}` };
  }
}

export interface RetireSweepResult {
  /** 真正移除的标的数（经工具层，含策略/审计）。 */
  removed: number;
  /** 因重新出现持仓而自动复活的标的数。 */
  revived: number;
  /** 保留但未删除的标的及其原因（含等待次数、护栏、待审批）。 */
  kept: { id: string; code: string; reason: string }[];
  /** 因写入审批模式被挂起的删除数。 */
  deferred: number;
}

/**
 * P3 淘汰清理（确定性，不依赖模型自觉）。
 *
 * 规则（按顺序判断）：
 *   1. 又出现持仓 → **自动复活**（持仓是加仓的复盘锚点，永不被淘汰流程删除）；
 *   2. 人工录入（source=manual）→ 只保留退役标记，需用户手动清理；
 *   3. 存在待处理建议引用它 → 暂不删除，等建议处理完；
 *   4. 连续确认次数 < 阈值 → 继续等待（每分析一次累计一次）；
 *   5. 否则通过 `delete_watch_item` 工具删除 —— 走工具策略（deny / 写入审批）与审计。
 *
 * 阈值为 0 时整个清理流程关闭（只标记不删除）。
 */
export async function sweepRetiredWatchItems(
  context: PipelineContext,
  runId: string,
  options: { batchId?: string } = {},
): Promise<RetireSweepResult> {
  const { repo, logger, sink } = context;
  const result: RetireSweepResult = { removed: 0, revived: 0, kept: [], deferred: 0 };
  const threshold = safeSettings(repo).watchlistRetireDeleteRuns;
  const retired = repo.listWatchlist('retired');
  if (retired.length === 0) return result;

  for (const item of retired) {
    // ① 持仓护栏（最高优先级）：买入过的标的自动回到在池状态。
    if (hasOpenPosition(repo, item)) {
      repo.updateWatchItem(item.id, { status: 'active', retiredReason: '', retiredAt: null, retireStreak: 0 });
      result.revived += 1;
      logger.info(`watchlist item ${item.code} revived: user holds an open position`);
      continue;
    }
    // ② 人工录入的标的一律不自动删除。
    if (item.source === 'manual') {
      result.kept.push({ id: item.id, code: item.code, reason: 'manual' });
      continue;
    }
    // ③ 还有待处理建议引用它 → 等用户先处理建议。
    const pending = repo
      .listAdvice({ status: 'pending' })
      .some((advice) => advice.watchItemId === item.id);
    if (pending) {
      result.kept.push({ id: item.id, code: item.code, reason: 'pending-advice' });
      continue;
    }
    // ④ 还没连续确认够次数（0 = 只标记不删除）。
    if (threshold <= 0 || item.retireStreak < threshold) {
      result.kept.push({ id: item.id, code: item.code, reason: 'below-threshold' });
      continue;
    }
    // ⑤ 通过工具层删除：策略拒绝 / 写入审批都会在这里被尊重。
    const outcome = await executeTool('delete_watch_item', JSON.stringify({ id: item.id }), {
      runId,
      kind: 'watchlist-analysis',
      repo,
      logger,
      sink: sink ?? (() => undefined),
      allowWrites: new Set<AllowWrite>(['watchlist']),
      target: null,
      batchId: options.batchId ?? runId,
    });
    if (outcome.ok) {
      result.removed += 1;
      logger.info(`watchlist item ${item.code} removed after ${item.retireStreak} confirmed retirements`);
    } else {
      result.deferred += 1;
      result.kept.push({ id: item.id, code: item.code, reason: outcome.summary || 'delete-rejected' });
      logger.warn(`watchlist item ${item.code} not removed: ${outcome.summary}`);
    }
  }
  // 上面 updateWatchItem 只写库；页面靠 entity 事件与运行结束时的刷新拿到结果。
  return result;
}

export { computePosition };
