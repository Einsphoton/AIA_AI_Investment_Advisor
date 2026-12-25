import test from 'node:test';
import assert from 'node:assert/strict';
import { compactPriceDates } from '../src/agent/request-budget.js';
import { estimateTokens } from '../src/agent/context.js';
import { researchToolContent, tableIfSmaller } from '../src/agent/research-payload.js';

test('表格投影保留全部原值、顺序、空值、来源、警告和分页边界', () => {
  const holdings = Array.from({ length: 40 }, (_, i) => i % 2
    ? { code: `00${i}`, market: 'HK', price: null, shares: 0, note: '核实' }
    : { shares: i, code: `00${i}`, price: 0.123456789, note: '', market: 'US' });
  const data = { holdings, count: 100, nextOffset: 40, warnings: ['缺价'], source: 'source' };
  const raw = JSON.stringify(data);
  const sent = researchToolContent('list_assets', raw);
  assert.ok(estimateTokens(sent) < estimateTokens(raw) * 0.75);
  const projected = JSON.parse(sent);
  const { 字段, 明细 } = projected.holdings;
  projected.holdings = 明细.map((row: unknown[]) => Object.fromEntries(字段.map((key: string, i: number) => [key, row[i]])));
  assert.deepEqual(projected, data);
  assert.equal(researchToolContent('mcp__external', raw), raw);
  assert.equal(researchToolContent('list_assets', raw.slice(0, -3)), raw.slice(0, -3));
  const fenced = JSON.stringify({ ...data, note: '<<UNTRUSTED_WEB_CONTENT>>' });
  assert.equal(researchToolContent('list_assets', fenced), fenced);
});

test('异构记录、未定义字段及不节省空间的小表均保留原对象', () => {
  for (const rows of [[{ a: 1 }, { b: 2 }], [{ a: 1 }, { a: undefined }], [{ a: 1 }, { a: 2 }], []]) {
    assert.equal(tableIfSmaller(rows), rows);
  }
});

test('大规模报价只提取共同日期；异日、时区、毫秒、缺失与不明时间不混淆', () => {
  const times = [...Array.from({ length: 90 }, (_, i) => `2026-12-23T12:00:00.${100 + i}${i % 2 ? 'Z' : '+08:00'}`),
    '2026-12-22T14:00:00-05:00', null, ''];
  const table = JSON.stringify({ 字段: ['priceAt'], 明细: times.map(t => [t]) });
  const packed = compactPriceDates(table);
  assert.ok(estimateTokens(packed) < estimateTokens(table));
  const data = JSON.parse(packed);
  assert.match(data.priceAt说明, /2026-12-23/);
  assert.deepEqual(data.明细.map(([t]: [string | null]) => t && !t.includes('T') ? `2026-12-23T${t}` : t), times);
  const malformed = table.replace('2026-12-22T', '');
  assert.equal(compactPriceDates(malformed), malformed);
});
