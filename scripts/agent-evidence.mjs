/** Paired, read-only projection benchmark. No network, tools or prompt logging. */
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { estimateTokens } from '../packages/server/dist/agent/context.js';
import { researchToolContent } from '../packages/server/dist/agent/research-payload.js';
import { firstView } from '../packages/server/dist/agent/model-context.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const db = new DatabaseSync(resolve(root, process.env.DATA_DIR || 'data', 'advisor.db'), { readOnly: true });
const groups = new Map();
try {
  for (const { name, content } of db.prepare(`SELECT m.name, m.content FROM agent_run_messages m
    JOIN agent_runs r ON r.id=m.run_id WHERE m.role='tool' AND r.kind NOT IN ('custom','chat')`).iterate()) {
    const before = estimateTokens(researchToolContent(name, content));
    const after = estimateTokens(firstView(name, content));
    for (const label of ['所有研究工具', name]) {
      const row = groups.get(label) ?? { 工具: label, 样本: 0, 基础表格: 0, 首次视图: 0 };
      row.样本++;
      row.基础表格 += before;
      row.首次视图 += after;
      groups.set(label, row);
    }
  }
} finally { db.close(); }
console.log('留存研究回执逐条回放，每条仅计一次。本地估算，不含重新展开、上下文复用和生成成本，不是 KV 命中率。');
console.table([...groups.values()].filter(row => row.工具 === '所有研究工具' || row.基础表格 !== row.首次视图)
  .map(row => ({ ...row, 减少: row.基础表格 ? `${(100 * (1 - row.首次视图 / row.基础表格)).toFixed(2)}%` : '—' })));
