import { estimateTokens } from './context.js';

/** Lossless projection for repeated JSON records. Never coerce a missing field
 * to null or pair a value with a column based on property insertion order. */
export function tableIfSmaller(rows: unknown[]): unknown {
  if (rows.length < 2) return rows;
  const record = (row: unknown): row is Record<string, unknown> =>
    !!row && typeof row === 'object' && !Array.isArray(row);
  if (!rows.every(record)) return rows;
  const fields = Object.keys(rows[0]);
  if (!fields.length || !rows.every(row => Object.keys(row).length === fields.length &&
    fields.every(key => Object.hasOwn(row, key) && row[key] !== undefined))) return rows;
  const table = { 字段: fields, 明细: rows.map(row => fields.map(key => row[key])) };
  return estimateTokens(JSON.stringify(table)) < estimateTokens(JSON.stringify(rows)) ? table : rows;
}

// Only the model's view changes. No rewriting of web/MCP text, errors, receipts,
// call arguments, or the evidence and transcript retained for audit and resume.
const columns = new Map<string, string[]>([
  ['get_series', ['recent']], ['get_asset', ['transactions']],
  ['list_assets', ['holdings']], ['list_watchlist', ['items']],
  ['list_option_chain', ['expiries', 'quotes']], ['screen_option_candidates', ['candidates']],
  ['get_macro', ['items', 'indices']], ['get_fundamentals', ['metrics']], ['get_dividends', ['dividends']],
]);

export function researchToolContent(name: string, content: string): string {
  const keys = columns.get(name);
  if (!keys || !content.startsWith('{') || content.includes('<<UNTRUSTED_WEB_CONTENT>>')) return content;
  try {
    const value = JSON.parse(content);
    if (value.error || value.ok === false || JSON.stringify(value) !== content) return content;
    const target = name === 'get_fundamentals' ? value.fundamentals : value;
    if (!target) return content;
    let changed = false;
    for (const key of keys) {
      const rows = target[key];
      if (!Array.isArray(rows)) continue;
      target[key] = tableIfSmaller(rows);
      if (target[key] !== rows) changed = true;
    }
    return changed ? JSON.stringify(value) : content;
  } catch { return content; } // Legacy/truncated replies stay visibly incomplete.
}
