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
const db = new DatabaseSync(path, { readOnly: true });
const runs = db.prepare(`SELECT id,kind,status,error,started_at,finished_at,turns,prompt_tokens,completion_tokens FROM agent_runs
  WHERE finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 200`).all();
const steps = db.prepare('SELECT label,tool_name,status,started_at,finished_at FROM agent_steps WHERE run_id=?');
const hasRequests = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='agent_inference_requests' AND type='table'").get();
const requests = hasRequests && db.prepare(`SELECT turn, prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens,
  ttft_ms, first_text_ms, http_attempts, finish_reason, error_code FROM agent_inference_requests WHERE run_id=? ORDER BY id`);
const prepared = new Map(), kinds = new Map(), tools = new Map(), reasons = new Map();
const requestGroups = new Map();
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
    for (const request of requests.all(run.id)) {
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
    const category = ['取消','中断','超时','限流','认证','余额','上下文','空响应','上游','轮次','工具','模拟'].find(k => run.error?.includes(k)) || '其他';
    reasons.set(category, (reasons.get(category) || 0) + 1);
  }
}
db.close();
console.log(`最近 ${runs.length} 个已结束阶段 · 首表包含续跑，不含运行前预取；工具并行，耗时不可直接累加。`);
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
    return { 范围: label, 请求: rows.length, HTTP请求: sum(rows, 'http_attempts'),
      异常: rows.filter(row => row.error_code || ['length', 'content_filter'].includes(row.finish_reason)).length,
      缓存有数据: measured.length, 输入: sum(rows, 'prompt_tokens'), 输出: sum(rows, 'completion_tokens'),
      推理Token: rows.some(row => row.reasoning_tokens !== null) ? sum(rows, 'reasoning_tokens') : null,
      未命中: measuredInput ? measuredInput - hits : null,
      命中率: measuredInput ? `${(100 * hits / measuredInput).toFixed(1)}%` : '—',
      '首Token P50ms': quantile(rows.map(row => row.ttft_ms), .5),
      '首正文 P50ms': quantile(rows.map(row => row.first_text_ms), .5) };
  }));
}
console.table([...tools].map(([name, rows]) => ({ 工具: name, 调用: rows.length,
  未成功: rows.filter(r => r.status === 'error').length, 'P95秒': quantile(rows.map(seconds), .95) }))
  .sort((a,b) => b['P95秒']-a['P95秒']).slice(0, 12));
console.log('异常分类（含取消）', Object.fromEntries(reasons));
