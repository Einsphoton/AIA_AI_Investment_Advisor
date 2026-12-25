import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('运行诊断：仅对带预取记录的样本统计阶段总时长，保留旧 Loop 口径', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aia-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'advisor.db'));
  try {
    db.exec(`CREATE TABLE agent_runs (id,kind,status,error,started_at,finished_at,turns,prompt_tokens,completion_tokens);
      CREATE TABLE agent_steps (run_id,label,tool_name,status,started_at,finished_at);
      INSERT INTO agent_runs VALUES
        (1,'advice','done',NULL,'2026-01-01T00:00:07Z','2026-01-01T00:00:10Z',1,20,3),
        (2,'advice','done',NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:01Z',1,20,5);
      INSERT INTO agent_steps VALUES (1,'数据预取与准备',NULL,'done','2026-01-01T00:00:00Z','2026-01-01T00:00:07Z');`);
  } finally { db.close(); }
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../agent-stats.mjs', import.meta.url))],
    { env: { ...process.env, DATA_DIR: dir, FORCE_COLOR: '0' }, encoding: 'utf8' });
  const rows = out.split('\n').filter(line => line.includes('advice')).map(line => line.match(/\d+/g)?.map(Number));
  assert.deepEqual(rows[0].slice(1, 6), [2, 0, 0, 1, 3]);
  assert.deepEqual(rows[1].slice(1), [1, 7, 7, 10, 10]);
});

test('同次流水线聚合全部留存批次，超过 200 条也不截断；旧记录可按带时区的时间段统计', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aia-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'advisor.db'));
  try {
    db.exec(`CREATE TABLE agent_runs (id,kind,status,error,started_at,finished_at,turns,prompt_tokens,completion_tokens,pipeline_id);
      CREATE TABLE agent_steps (run_id,label,tool_name,status,started_at,finished_at);
      CREATE TABLE agent_inference_requests (id,run_id,turn,prompt_tokens,completion_tokens,cached_tokens,reasoning_tokens,
        ttft_ms,first_text_ms,http_attempts,finish_reason,error_code);
      INSERT INTO agent_inference_requests VALUES
        (1,1,1,10,1,5,0,1,1,2,'tool_calls',NULL), (2,1,2,10,2,5,0,1,1,1,'stop',NULL);
      ALTER TABLE agent_inference_requests ADD COLUMN model;
      UPDATE agent_inference_requests SET model = CASE turn WHEN 1 THEN 'local-test' ELSE 'hosted-test' END;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 201)
      INSERT INTO agent_runs SELECT n,'advice','done',NULL,'2026-01-01T00:00:07.000Z','2026-01-01T00:00:10.000Z',1,20,3,'manual:advice/id' FROM seq;
      INSERT INTO agent_runs VALUES (202,'advice','done',NULL,'2026-01-01T00:00:11.000Z','2026-01-01T00:00:12.000Z',1,20,5,NULL);`);
  } finally { db.close(); }
  const stats = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('../agent-stats.mjs', import.meta.url)), ...args],
    { env: { ...process.env, DATA_DIR: dir, FORCE_COLOR: '0' }, encoding: 'utf8' });
  assert.match(stats(), /manual:advice.*201.*3.*1.*4020.*603.*4623/);
  assert.match(stats(), /local-test.*50\.00%/);
  assert.match(stats(), /hosted-test.*50\.00%/);
  assert.match(stats(), /同批相邻轮诊断：0\/1/);
  assert.match(stats(), /manual:advice.*20.*10.*50\.00%.*50\.00%.*50\.00%/);
  const old = stats('2026-01-01T08:00:11+08:00', '2026-01-01T08:00:12+08:00');
  assert.match(old, /输入 20，输出 5，共 25 Token/);
  assert.doesNotMatch(old, /manual:advice/);
});
