/** Read-only local diagnostics. Never prints prompts, provider responses, holdings or API keys. */
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const path = resolve(root, process.env.DATA_DIR || 'data', 'advisor.db');
if (!existsSync(path)) {
  console.error('未找到 advisor.db。请把 DATA_DIR 指向正在使用的应用数据目录。');
  process.exit(1);
}
// Old releases did not identify the parent pipeline. Allow a known UTC interval
// instead of guessing its boundaries from adjacent run kinds or a time gap.
const args = process.argv.slice(2);
const bounds = args.map(value => Date.parse(value));
if (args.length && (args.length !== 2 || !args.every(v => /(?:Z|[+-]\d\d:\d\d)$/.test(v)) || !(bounds[0] < bounds[1]))) {
  console.error('用法：npm run agent:stats -- <起始 ISO 时间（含时区）> <结束 ISO 时间（含时区）>');
  process.exit(1);
}
const interval = bounds.map(ms => new Date(ms).toISOString());
const db = new DatabaseSync(path, { readOnly: true });
const runs = db.prepare(`SELECT id,kind,status,error,started_at,finished_at,turns,prompt_tokens,completion_tokens FROM agent_runs
  WHERE finished_at IS NOT NULL ${interval.length ? 'AND started_at >= ? AND started_at < ?' : ''}
  ORDER BY started_at DESC ${interval.length ? '' : 'LIMIT 200'}`).all(...interval);
const steps = db.prepare('SELECT label,tool_name,status,started_at,finished_at FROM agent_steps WHERE run_id=?');
const hasRequests = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='agent_inference_requests' AND type='table'").get();
const requestColumns = new Set(hasRequests ? db.prepare('PRAGMA table_info(agent_inference_requests)').all().map(c => c.name) : []);
const estimates = requestColumns.has('estimated_prompt_tokens');
const requests = hasRequests && db.prepare(`SELECT turn, prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens,
  ${requestColumns.has('model') ? 'model' : 'NULL'} AS model,
  ttft_ms, first_text_ms, http_attempts, finish_reason, error_code,
  ${estimates ? 'estimated_prompt_tokens' : 'NULL'} AS estimate FROM agent_inference_requests WHERE run_id=? ORDER BY id`);
const prepared = new Map(), kinds = new Map(), tools = new Map(), reasons = new Map();
const requestGroups = new Map(), modelGroups = new Map(), cacheDrops = [];
let comparable = 0;
const seconds = r => Math.max(0, Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000 || 0;
const quantile = (values, q) => {
  const sorted = values.filter(value => value !== null).sort((a, b) => a - b);
  return sorted.length ? Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(2)) : null;
};
const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
function group(map, key, row) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(row);
}
for (const run of runs) {
  const trace = steps.all(run.id);
  const inference = trace.filter(s => /^(LLM 推理|收尾作答|确认模拟草稿)/.test(s.label)).reduce((acc,s) => acc + seconds(s), 0);
  group(kinds, run.kind, { ...run, inference });
  if (requests) {
    let previous;
    for (const request of requests.all(run.id)) {
      // A diagnostic, not a cache rate. Usage reports do not identify which
      // prefix was reused. Never compare across batches, errors or retries.
      if (previous?.prompt_tokens > 0 && request.turn === previous.turn + 1 &&
          !previous.error_code && !request.error_code && request.cached_tokens !== null && request.prompt_tokens > 0) {
        comparable++;
        if (request.cached_tokens < previous.prompt_tokens * 0.96) {
          cacheDrops.push({ 批次UTC: run.started_at, 阶段: run.kind, 轮: request.turn,
            上轮输入: previous.prompt_tokens, 本轮命中: request.cached_tokens,
            估算输入: request.estimate, 实报输入: request.prompt_tokens,
            未命中: request.prompt_tokens - request.cached_tokens, 首字ms: request.ttft_ms });
        }
      }
      previous = request;
      group(modelGroups, request.model || '未报告', request);
      group(requestGroups, '全部请求', request);
      group(requestGroups, run.kind, request);
      group(requestGroups, request.turn === 1 ? '全部首轮' : '全部后续轮', request);
    }
  }
  const prep = trace.find(s => s.label === '数据预取与准备' && s.status === 'done');
  if (prep && Date.parse(prep.started_at) <= Date.parse(prep.finished_at) && prep.finished_at === run.started_at) {
    group(prepared, run.kind, { preparation: seconds(prep), total: seconds(run) + seconds(prep) });
  }
  for (const step of trace) if (step.tool_name && !step.label.startsWith('跳过')) group(tools, step.tool_name, step);
  if (run.status === 'error') {
    const category = ['Token 预算','取消','中断','超时','限流','认证','余额','上下文','空响应','上游','轮次','工具','模拟'].find(k => run.error?.includes(k)) || '其他';
    reasons.set(category, (reasons.get(category) || 0) + 1);
  }
}
// Group all retained batches before limiting the number of dispatches. Never
// count the same stage once per request or silently merge separate resumes.
const grouped = db.prepare('PRAGMA table_info(agent_runs)').all().some(c => c.name === 'pipeline_id');
const pipelines = grouped && db.prepare(`SELECT pipeline_id, MIN(started_at) AS first_at,
  COUNT(*) AS stages, SUM(status='error') AS failed, SUM(finished_at IS NULL) AS running,
  SUM(prompt_tokens) AS input, SUM(completion_tokens) AS output, SUM(turns) AS turns
  ${hasRequests ? `, SUM(COALESCE(attempts,0)) AS attempts, SUM(COALESCE(unreported,0)) AS unreported,
    SUM(first_input) AS first_input, SUM(first_hits) AS first_hits,
    SUM(later_input) AS later_input, SUM(later_hits) AS later_hits` : ''}
  FROM agent_runs AS r
  ${hasRequests ? `LEFT JOIN (
    SELECT run_id, SUM(http_attempts) AS attempts,
      SUM(CASE WHEN turn=1 AND cached_tokens IS NOT NULL AND prompt_tokens>0 THEN prompt_tokens ELSE 0 END) AS first_input,
      SUM(CASE WHEN turn=1 AND cached_tokens IS NOT NULL AND prompt_tokens>0 THEN cached_tokens ELSE 0 END) AS first_hits,
      SUM(CASE WHEN turn>1 AND cached_tokens IS NOT NULL AND prompt_tokens>0 THEN prompt_tokens ELSE 0 END) AS later_input,
      SUM(CASE WHEN turn>1 AND cached_tokens IS NOT NULL AND prompt_tokens>0 THEN cached_tokens ELSE 0 END) AS later_hits,
      SUM(MAX(0, http_attempts - CASE WHEN prompt_tokens > 0 AND completion_tokens IS NOT NULL THEN 1 ELSE 0 END)) AS unreported
    FROM agent_inference_requests GROUP BY run_id
  ) AS req ON req.run_id=r.id` : ''}
  WHERE pipeline_id IS NOT NULL GROUP BY pipeline_id
  ${interval.length ? 'HAVING MIN(started_at) >= ? AND MIN(started_at) < ?' : ''}
  ORDER BY first_at DESC LIMIT 20`).all(...interval);
db.close();
console.log(`${interval.length ? `开始时间 [${interval.join(', ')}) 内` : '最近'} ${runs.length} 个已结束阶段 · 首表包含续跑，不含运行前预取；工具并行，耗时不可直接累加。`);
const input = sum(runs, 'prompt_tokens'), output = sum(runs, 'completion_tokens');
console.log(`阶段样本合计（不等于单次任务）：输入 ${input}，输出 ${output}，共 ${input + output} Token。`);
console.table([...kinds].map(([kind, rows]) => ({ 阶段: kind, 样本: rows.length,
  失败: rows.filter(r=>r.status==='error' && !r.error?.startsWith('已取消')).length,
  取消: rows.filter(r=>r.error?.startsWith('已取消')).length,
  'P50秒': quantile(rows.map(seconds), .5), 'P95秒': quantile(rows.map(seconds), .95),
  '推理P50秒': quantile(rows.map(r => r.inference), .5), 'P50轮': quantile(rows.map(r=>r.turns), .5),
  '输入P50': quantile(rows.map(r=>r.prompt_tokens), .5),
  '输出P50': quantile(rows.map(r=>r.completion_tokens), .5) })));
if (prepared.size) {
  console.log('含准备耗时的阶段（仅统计有准备记录的样本，不含续跑）');
  console.table([...prepared].map(([kind, rows]) => ({ 阶段: kind, 样本: rows.length,
    '准备P50秒': quantile(rows.map(r => r.preparation), .5), '准备P95秒': quantile(rows.map(r => r.preparation), .95),
    '总计P50秒': quantile(rows.map(r => r.total), .5), '总计P95秒': quantile(rows.map(r => r.total), .95) })));
} else console.log('尚无阶段准备耗时记录。');
if (requestGroups.size) {
  console.log('逐请求指标（仅含已记录的模型请求；缓存统计仅计供应商同时报告输入与命中的请求）');
  console.table([...requestGroups].map(([label, rows]) => {
    const measured = rows.filter(row => row.cached_tokens !== null && row.prompt_tokens > 0);
    const measuredInput = sum(measured, 'prompt_tokens');
    const hits = sum(measured, 'cached_tokens');
    const rate = measuredInput ? hits / measuredInput : null;
    const target = rate === null ? '未报告' : measured.length !== rows.length || rows.some(r => r.http_attempts !== 1) ? '数据不全' : rate >= 0.96 ? '≥96%' : rate >= 0.90 ? '≥90%' : '<90%';
    return { 范围: label, 请求: rows.length, HTTP请求: sum(rows, 'http_attempts'),
      异常: rows.filter(row => row.error_code || ['length', 'content_filter'].includes(row.finish_reason)).length,
      缓存有数据: measured.length, 输入: sum(rows, 'prompt_tokens'), 输出: sum(rows, 'completion_tokens'),
      推理Token: rows.some(row => row.reasoning_tokens !== null) ? sum(rows, 'reasoning_tokens') : null,
      未命中: measuredInput ? measuredInput - hits : null,
      命中率: measuredInput ? `${(100 * hits / measuredInput).toFixed(1)}%` : '—',
      缓存目标: target, '首Token P50ms': quantile(rows.map(row => row.ttft_ms), .5),
      '首正文 P50ms': quantile(rows.map(row => row.first_text_ms), .5) };
  }));
}
if (modelGroups.size) {
  console.log('按实报模型分开验收（未命中为绝对 Token 数，首轮与后续轮分别按输入加权；缺报或重试不能认定达标）');
  console.table([...modelGroups].map(([model, rows]) => {
    const measured = rows.filter(r => r.cached_tokens !== null && r.prompt_tokens > 0);
    const first = measured.filter(r => r.turn === 1), later = measured.filter(r => r.turn > 1);
    const miss = part => sum(part, 'prompt_tokens') - sum(part, 'cached_tokens');
    const rate = part => part.length ? `${(100 * sum(part, 'cached_tokens') / sum(part, 'prompt_tokens')).toFixed(2)}%` : '—';
    return { 模型: model, 请求: rows.length, 缺报或重试: rows.filter(r => !(r.prompt_tokens > 0) || r.cached_tokens === null || r.http_attempts !== 1).length,
      截断: rows.filter(r => r.finish_reason === 'length').length, 总命中率: rate(measured), 首轮: rate(first), 后续: rate(later),
      未命中: measured.length ? miss(measured) : null, 首轮未命中: first.length ? miss(first) : null,
      输出: sum(rows, 'completion_tokens'), '首Token P50ms': quantile(rows.map(r => r.ttft_ms), .5) };
  }));
}
const all = requestGroups.get('全部请求') ?? [];
if (all.length && all.every(r => r.http_attempts === 1 && r.prompt_tokens > 0 && r.cached_tokens !== null)) {
  const first = all.filter(r => r.turn === 1);
  const miss = sum(first, 'prompt_tokens') - sum(first, 'cached_tokens');
  console.log(`各批首轮未命中 ${miss} Token；保持本次首轮与输入量不变，即使后续全命中，总命中率上限 ${(100 * (1 - miss / sum(all,'prompt_tokens'))).toFixed(2)}%。`);
}
if (comparable) {
  console.log(`同批相邻轮诊断：${comparable - cacheDrops.length}/${comparable} 轮的命中量达到上轮输入量的 96%。这是数量对照，不代表实际前缀来源或本轮命中率。`);
}
if (cacheDrops.length) {
  console.log('未达上述对照值的轮次（按未命中量列前 10 轮）');
  console.table(cacheDrops.sort((a, b) => b.未命中 - a.未命中).slice(0, 10));
}
console.table([...tools].map(([name, rows]) => ({ 工具: name, 调用: rows.length,
  未成功: rows.filter(r => r.status === 'error').length, 'P95秒': quantile(rows.map(seconds), .95) }))
  .sort((a,b) => b['P95秒']-a['P95秒']).slice(0, 12));
console.log('异常分类（含取消）', Object.fromEntries(reasons));

if (pipelines?.length) {
  console.log('按启动任务聚合（最近 20 次，所有留存批次；续跑单列）。只计阶段已记录用量，含缓存输入，不另加推理 Token；缺报、清理或中断可能低估。');
  console.table(pipelines.map(p => ({ 首阶段UTC: p.first_at, 入口: p.pipeline_id.split('/')[0],
    批次: p.stages, 失败: p.failed, 运行中: p.running, 轮次: p.turns,
    HTTP请求: p.attempts ?? null, 用量不全: p.unreported ?? null, 输入: p.input, 输出: p.output, 合计: p.input + p.output })));
  if (hasRequests) {
    const rate = (hit, input) => input ? `${(100 * hit / input).toFixed(2)}%` : '—';
    console.log('按启动任务统计 KV 缓存（仅计同时报告输入和命中的请求，按输入量加权）');
    console.table(pipelines.map(p => {
      const measured = p.first_input + p.later_input, hits = p.first_hits + p.later_hits;
      return { 首阶段UTC: p.first_at, 入口: p.pipeline_id.split('/')[0], 已测输入: measured,
        未命中: measured ? measured - hits : null, 总命中率: rate(hits, measured),
        各批首轮: rate(p.first_hits, p.first_input), 后续轮: rate(p.later_hits, p.later_input) };
    }));
  }
} else console.log('没有任务分组记录。旧版可指定分析起止时间统计阶段总量，需排除同期其他任务。');
