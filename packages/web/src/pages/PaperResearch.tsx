import { useState } from 'react';
import { MARKETS, MARKET_CURRENCY, MARKET_LABELS, PERSONA_MAP,
  type Market, type PaperReport, type Persona, type RiskReplay, type RiskReplayInput } from '@aia/shared';
import { api } from '../api/client';
import { toApiError } from '../api/hooks';
import { Alert, Badge, Button, Disclosure, Field, Input, ProgressBar, Segmented } from '../components/ui';
import { fmtMoney, fmtNum, fmtPct, pnlClass } from '../format';

const unsigned = (n: number | null) => fmtPct(n, 2, false);
export function Exposure({ entry, limits }: { entry: PaperReport['evaluation'][number]; limits: PaperReport['limits'] }) {
  const { risk } = entry;
  return <div className="paper-exposure">
    <div className="between tiny"><span>仓位（含挂买）</span><span className="mono">{unsigned(risk.committedPct)} / {limits.investedPct}%</span></div>
    <ProgressBar value={risk.committedPct ?? 0} max={limits.investedPct}
      tone={(risk.committedPct ?? 0) > limits.investedPct ? 'error' : 'default'} />
    {risk.buyBlock && <div className="tiny"><Badge tone="warn">只减不增</Badge> {risk.buyBlock}</div>}
  </div>;
}

export function RiskDetails({ book }: { book: PaperReport }) {
  const { limits } = book;
  return <>
    <p className="tiny mute">本性格上限：单标的 {limits.singlePct}% · 总仓位 {limits.investedPct}% · 回撤 {limits.drawdownPct}% · 年化波动 {limits.volatilityPct}%。近 60 期回撤触线或波动超限时暂停加仓，不限制减仓。</p>
    <div className="table-wrap"><table className="data-table">
      <thead><tr>{['市场 / 样本','最大仓位（含挂买）','当前回撤','年化波动','跟踪误差','夏普','索提诺','信息比率','成交 / 费用','换手率'].map(t => <th key={t}>{t}</th>)}</tr></thead>
      <tbody>{book.evaluation.map(({ market, currency, risk }) => {
        const p = risk.performance;
        return <tr key={market} className="mono">
          <td>{MARKET_LABELS[market]} · {p.samples} 期</td>
          <td>{risk.largest ? `${risk.largest.code} · ${unsigned(risk.largest.weightPct)}` : '—'}</td>
          <td>{unsigned(p.currentDrawdownPct)}</td><td>{unsigned(p.volatilityPct)}</td><td>{unsigned(p.trackingErrorPct)}</td>
          <td>{fmtNum(p.sharpe)}</td><td>{fmtNum(p.sortino)}</td><td>{fmtNum(p.informationRatio)}</td>
          <td>{risk.fills} 笔 · {fmtMoney(risk.fees, currency)}</td><td>{unsigned(risk.turnoverPct)}</td>
        </tr>;
      })}</tbody>
    </table></div>
    {book.evaluation.map(({ market, risk, reviewable }) => {
      const pair = risk.correlation;
      return <div className="tiny mt-2" key={market}><strong>{MARKET_LABELS[market]}</strong> · {reviewable ? '达到市场复核门槛' : risk.reviewBlocks.join('、')}
        {pair && <div className="mute">最高持仓相关性：{pair.codes.join(' / ')} · {fmtNum(pair.value, 3)}（{pair.samples} 期，截至 {pair.asOf}）{pair.value >= 0.8 && ' · 相关性较高，注意集中风险'}</div>}
      </div>;
    })}
    <p className="tiny mute">全期日收益按 252 日年化，无风险利率及最低目标收益均按 0 计算。样本少于 20 期或分母为零时，比率显示「—」。换手率为双边成交额的一半除以平均权益。持仓相关性仅在至少两只标的有足够同步数据时显示。</p>
  </>;
}

export function ReplayResults({ data, persona }: { data: RiskReplay; persona: Persona }) {
  const { market, code, capital, feeBps } = data.input;
  const currency = MARKET_CURRENCY[market];
  return <div className="mt-3" aria-live="polite">
    <strong>{MARKET_LABELS[market]} · {code}</strong>　{data.start} 至 {data.end}
    <div className="tiny mute mt-2">初始 {fmtMoney(capital, currency)} · 单边 {feeBps} bp · 标的涨跌 {fmtPct(data.underlyingPct)} · {data.benchmark} {fmtPct(data.benchmarkPct)} · 数据源 {data.sources.join('、') || '—'}</div>
    <div className="table-wrap mt-2"><table className="data-table">
      <thead><tr>{['性格','累计收益','等上限持有','末 63 期','滚动胜出','最大回撤','年化波动','夏普','成交 / 费用'].map(t => <th key={t}>{t}</th>)}</tr></thead>
      <tbody>{data.rows.map(row => <tr key={row.persona} className={row.persona === persona ? 'paper-selected' : ''}>
        <td>{PERSONA_MAP[row.persona].label} {row.persona === persona && <Badge tone="ai">当前</Badge>}</td>
        <td className={pnlClass(row.returnPct)}>{fmtPct(row.returnPct)}</td><td>{fmtPct(row.passivePct)}</td>
        <td className={pnlClass(row.holdoutPct)}>{fmtPct(row.holdoutPct)}</td><td>{row.rollingWins} / {row.rollingWindows}</td>
        <td>{unsigned(row.performance.maxDrawdownPct)}</td><td>{unsigned(row.performance.volatilityPct)}</td>
        <td>{fmtNum(row.performance.sharpe)}</td><td>{row.trades} 笔 · {fmtMoney(row.fees, currency)}</td>
      </tr>)}</tbody>
    </table></div>
    <p className="tiny mute">保留区间：{data.holdoutStart} 收盘至 {data.end}，同期基准 {fmtPct(data.benchmarkHoldoutPct)}。此前每 21 期滚动比较 63 期收益，统计优于同一仓位上限买入并持有的窗口数。窗口重叠，不能视为独立胜率。</p>
    {data.warnings.length > 0 && <Alert tone="warn">{data.warnings.join('；')}</Alert>}
  </div>;
}

export function PaperResearch({ book }: { book: PaperReport }) {
  const [market, setMarket] = useState<Market>('CN');
  const [code, setCode] = useState('');
  const [type, setType] = useState<RiskReplayInput['type']>('stock');
  const [capital, setCapital] = useState('100000');
  const [fee, setFee] = useState('10');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<RiskReplay | null>(null);
  const reset = () => { setResult(null); setError(''); };
  const replay = async () => {
    reset(); setBusy(true);
    try {
      setResult(await api.advice.replay({ market, code: code.trim(), type, capital: Number(capital), feeBps: Number(fee) }));
    } catch (e) { setError(toApiError(e).message); } finally { setBusy(false); }
  };
  return <div className="paper-research mt-3">
    <Disclosure title="组合风险与绩效" summary="仓位、相关性及复核条件"><RiskDetails book={book} /></Disclosure>
    <Disclosure title="历史仓位规则对比" summary="六种性格 · 不调用模型">
      <p className="tiny mute">使用近三年可用日线，比较在同一标的上应用不同仓位上限与波动预算的结果。仅测试资金管理规则，不模拟 AI 历史选股，不计入复核资格。</p>
      <form onSubmit={e => { e.preventDefault(); void replay(); }}>
        <fieldset className="paper-fields" disabled={busy}>
          <div className="toolbar">
            <Segmented value={market} options={MARKETS.map(value => ({ value, label: MARKET_LABELS[value] }))}
              onChange={v => { setMarket(v); setCode(''); reset(); }} />
            <Segmented value={type} options={[{ value: 'stock', label: '股票' }, { value: 'etf', label: 'ETF' }]}
              onChange={v => { setType(v); reset(); }} />
          </div>
          <div className="paper-inputs">
            <Field label="证券代码"><Input required maxLength={16} placeholder={market === 'CN' ? '6 位代码' : market === 'HK' ? '港股代码' : '美股代码'} value={code} onChange={e => { setCode(e.target.value); reset(); }} /></Field>
            <Field label={`初始资金（${MARKET_CURRENCY[market]}）`}><Input type="number" required min={0.01} max={1e10} step="0.01" value={capital} onChange={e => { setCapital(e.target.value); reset(); }} /></Field>
            <Field label="单边成本（bp）"><Input type="number" required min={0} max={200} step="0.1" value={fee} onChange={e => { setFee(e.target.value); reset(); }} /></Field>
            <Button type="submit" loading={busy}>{busy ? '正在计算' : '运行历史对比'}</Button>
          </div>
        </fieldset>
      </form>
      <p className="tiny mute">每 21 期用过去 60 期波动调整单标的目标仓位，下一交易日收盘模拟成交。剩余现金不计息；不含分红再投资、税费和真实滑点，受复权方式影响。港股按整股近似。10 bp = 0.1%。</p>
      {error && <Alert tone="error">{error}</Alert>}
      {result && <ReplayResults data={result} persona={book.persona} />}
    </Disclosure>
  </div>;
}
