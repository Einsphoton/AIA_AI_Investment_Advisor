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
