/** Render directly from the compact three-statement snapshot. Never infer a
 * missing period, mix reporting bases, or convert missing values to zero. */
export function earningsChart(data: unknown): string | undefined {
  const snapshot = (data as { financials?: { periods?: unknown; currency?: unknown;
    statements?: { income?: { cumulative?: unknown; lines?: Record<string, unknown> } } } } | undefined)?.financials;
  const periods = snapshot?.periods;
  const income = snapshot?.statements?.income;
  const basis = income?.cumulative;
  if (!Array.isArray(periods) || periods.length < 3 || !periods.every(p => typeof p === 'string' && p && !/[`\n]/.test(p)) ||
      !Array.isArray(basis) || basis.length !== periods.length || !basis.every(b => b === basis[0]) ||
      !['累计', '单季'].includes(basis[0]) || typeof snapshot?.currency !== 'string' || !/^[A-Z]{3}$/.test(snapshot.currency)) return;
  for (const name of ['归母净利润', '净利润', '营业总收入', '营业收入']) {
    const values = income?.lines?.[name];
    if (!Array.isArray(values) || values.length !== periods.length || !values.every(Number.isFinite)) continue;
    const spec = { type: 'bar', title: `${name}（${basis[0]}，${snapshot.currency}）`,
      categories: [...periods].reverse(), series: [{ name, data: [...values].reverse() }] };
    return '```chart\n' + JSON.stringify(spec) + '\n```';
  }
}
