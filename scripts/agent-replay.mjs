/** Read-only, no model or data-source calls. Count historical work beyond the
 * new commit / date boundaries, NOT predicted wall time or future cache hits. */
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PERSONA, DEFAULT_WATCHLIST_CANDIDATE_LIMIT } from '@aia/shared';
import { symbolKey, targetConflict } from '../packages/server/dist/services/research-evidence.js';
import { discovery } from '../packages/server/dist/agent/discovery.js';
import { ipoWindow } from '../packages/server/dist/services/ipo-window.js';
import { assetEvidence } from '../packages/server/dist/agent/watchlist-context.js';
import { earningsChart } from '../packages/server/dist/agent/report-chart.js';
import { estimateTokens } from '../packages/server/dist/agent/context.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const db = new DatabaseSync(resolve(root, process.env.DATA_DIR || 'data', 'advisor.db'), { readOnly: true });
const size = data => estimateTokens(JSON.stringify(data));
// Only compare figures visible in this run's recorded goal. Never fill a gap
// from today's database or print holdings, order reasons or model traces.
function table(goal, label) {
  const line = goal.split('\n').find(s => s.startsWith(label));
  if (!line) return [];
  try {
    const payload = JSON.parse(line.slice(label.length));
    const rows = Array.isArray(payload) ? payload : payload.字段 && payload.明细.map(values =>
      Object.fromEntries(payload.字段.map((k,i) => [k, values[i]])));
    return (rows ?? []).filter(r => r.market && r.type && r.code);
  } catch { return []; }
}
try {
  const pipeline = process.argv[2] || db.prepare(`SELECT pipeline_id id FROM agent_runs
    WHERE pipeline_id LIKE 'manual:run-now/%' GROUP BY pipeline_id
    HAVING min(status='done') AND sum(kind='watchlist-analysis') > 0 ORDER BY max(finished_at) DESC LIMIT 1`).get()?.id;
  if (!pipeline) throw Error('没有完整的全量手动任务；可指定完整流水线 ID。');
  const runs = db.prepare(`SELECT id,kind,started_at FROM agent_runs WHERE pipeline_id=? AND status='done' ORDER BY started_at`).all(pipeline);
  if (!runs.length) throw Error('没有匹配的已完成批次。');
  const history = db.prepare(`SELECT role,content,tool_calls,tool_call_id,name FROM agent_run_messages WHERE run_id=? ORDER BY idx`);
  const usage = db.prepare(`SELECT turn, purpose, prompt_tokens,cached_tokens,completion_tokens,reasoning_tokens,latency_ms,finish_reason FROM agent_inference_requests WHERE run_id=? ORDER BY id`);
  const work = [];
  let aligned = 0, comparable = 0;
  let assets = 0, before = 0, after = 0, charts = 0, offers = 0, expired = 0, skippedWrites = 0;
  for (const run of runs) {
    if (run.kind === 'advice') {
      const requests = usage.all(run.id);
      const reasoning = requests.every(r => r.reasoning_tokens != null)
        ? requests.reduce((n,r) => n + r.reasoning_tokens, 0) : '缺报';
      console.log(`决策：推理 ${reasoning} tokens，实报截断 ${requests.filter(r => r.finish_reason === 'length').length} 次。`);
      const goal = history.all(run.id).find(m => m.role === 'user')?.content ?? '';
      const holdings = table(goal, '持仓（含成本与盈亏）：');
      const pool = new Map(table(goal, '自选标的：').map(r => [symbolKey(r), r]));
      const pairs = holdings.flatMap(h => {
        const w = pool.get(symbolKey(h));
        const targetPrice = h.自选研究?.[1] ?? (w?.研究来源 !== '持仓' ? w?.targetPrice : null);
        return h.targetPrice > 0 && targetPrice > 0 ? [[h,{ targetPrice }]] : [];
      });
      console.log(`决策可解析的持仓 ${holdings.length}，附结论 ${holdings.filter(h => h.aiSummary).length}，双目标可比 ${pairs.length}，分歧超过5% ${pairs.filter(([a,w]) => targetConflict(a,w)).length}。未展示不算一致。`);
    }
    if (!['asset-analysis','ipo-analysis','watchlist-analysis'].includes(run.kind)) continue;
    const messages = history.all(run.id).map(m => ({ ...m, tool_calls: m.tool_calls ? JSON.parse(m.tool_calls) : undefined }));
    const goal = messages.find(m => m.role === 'user')?.content;
    if (!goal) continue;
    if (run.kind === 'watchlist-analysis') {
      const replies = messages.filter(m => m.role === 'tool');
      const skipped = replies.filter(m => m.content.startsWith('[未执行]')).length;
      const writes = replies.filter(m => ['retire_watch_item','upsert_watch_item'].includes(m.name));
      const wrap = usage.all(run.id).filter(r => r.purpose === 'wrap-up');
      const miss = wrap.every(r => r.prompt_tokens != null && r.cached_tokens != null)
        ? wrap.reduce((n,r) => n + r.prompt_tokens - r.cached_tokens, 0) : '缺报';
      console.log(`标的：核价请求 ${replies.filter(m => m.name === 'get_quote').length}，工具未执行 ${skipped}，写入请求 ${writes.length}，收尾 ${wrap.length} 次（未命中 ${miss} tokens）。`);
      // Infer only from matched receipts; do not simulate or execute any write.
      if (messages.some(m => m.role === 'tool' && m.content.includes('"pending_approval"'))) continue;
      const repo = { getSettings: () => ({ persona: DEFAULT_PERSONA,
        watchlistCandidateLimit: Number(/候选数量上限：(\d+)/.exec(goal)?.[1] ?? DEFAULT_WATCHLIST_CANDIDATE_LIMIT) }) };
      const requests = usage.all(run.id);
      const ends = messages.flatMap((m,i) => m.role === 'assistant' ? [i] : []);
      if (ends.length !== requests.length || requests.some((r,i) => r.turn !== i+1)) continue;
      for (let i = 1; i < ends.length; i++) {
        const committed = discovery(repo, messages.slice(0, ends[i]));
        if (!committed.completed()) continue;
        const later = messages.slice(ends[i]).filter(m => m.role === 'tool');
        // Never label later novel research as redundant just because an old
        // model didn't know the new continueReview flag.
        const redundant = messages.slice(ends[i]).flatMap(m => m.tool_calls ?? []).every(c =>
          ['upsert_watch_item','retire_watch_item'].includes(c.function.name) &&
          committed.before(c.function.name, JSON.parse(c.function.arguments))?.includes('本轮已提交'));
        if (redundant) {
          skippedWrites += later.length;
          work.push(...requests.slice(i));
          console.log(`标的：第 ${i} 轮纯写入完成；其后 ${later.length} 次重复写入。`);
        }
        break;
      }
      continue;
    }
    let batch;
    try { batch = JSON.parse(goal.split('\n').at(-1)); } catch { continue; }
    for (const row of batch.持仓明细 ?? []) {
      if (!row.市场数据) continue;
      const view = assetEvidence(row.市场数据);
      if (row.标的信息?.price > 0 && row.市场数据.quote?.price > 0) {
        comparable++;
        if (row.标的信息.price === row.市场数据.quote.price) aligned++;
      }
      assets++; before += size(row.市场数据); after += size(view);
      if (earningsChart(view)) charts++;
    }
    const rows = batch.新股明细 ?? [];
    const closed = rows.filter(r => ipoWindow({ market:r.market, subscribeStart:r.申购开始,
      subscribeEnd:r.申购截止, listingDate:r.上市日 }, new Date(run.started_at)) === 'closed');
    offers += rows.length; expired += closed.length;
    if (rows.length && rows.length === closed.length) work.push(...usage.all(run.id));
  }
  console.log(`持仓任务中标的信息价与预取价：可比 ${comparable}，不一致 ${comparable-aligned}。仅检查输入一致性，不代表行情正确。`);
  console.log(`持仓：${assets} 项，市场数据本地估算 ${before} → ${after} tokens（每项只计一次），可直接制图 ${charts} 项。`);
  console.log(`IPO：${offers} 项中 ${expired} 项当时已截止，仅计整批过期的请求。`);
  const sum = key => work.reduce((n,r) => n + (r[key] ?? 0), 0);
  console.log('旧任务中命中上述规则的工作量（非新版实测节省，不推算缓存率）：', {
    请求: work.length, 重复写入: skippedWrites, 输入: sum('prompt_tokens'), 输出: sum('completion_tokens'), 模型秒: Math.round(sum('latency_ms') / 1000),
  });
} finally { db.close(); }
