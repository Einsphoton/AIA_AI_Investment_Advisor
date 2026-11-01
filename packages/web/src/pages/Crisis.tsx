/**
 * CrisisPage — 经济危机预测 + 应对措施（/crisis）— owner: crisis-web.
 *
 * 数据分三路加载，互不阻塞：
 *   ① `GET /api/crisis`           已落库的评估（latest / history / trend）；
 *   ② `GET /api/crisis/snapshot`  确定性指标快照（慢，单独加载；失败时回退到 latest 冻结快照）；
 *   ③ `GET /api/crisis/analyze/last` 最近一次 AI 运行（失败静默降级，不影响页面）。
 *
 * 交互：
 *   · 「AI 危机预测」走全局推理面板（`useAgentActivity().run({ path: '/crisis/analyze' })`），
 *     运行中禁用；结束 / 写入事件触发本页 reload（`useAgentRefresh`）；
 *   · 「刷新指标」调 `snapshot(force=true)` 重新计算确定性快照；
 *   · 历史评估点击加载详情（`GET /api/crisis/:id`），可删除（`DELETE /api/crisis/:id`）。
 *
 * 降级约定：任何一路失败都显示错误条 / 降级说明，绝不白屏；缺失数字一律显示 —，
 * 不拿 0 冒充；快照与评估都不是实时行情，页面上必须写清数据时间。
 *
 * 测试入口：四个 `initial*` props 允许无头渲染注入数据（默认不传 = 真实 api）。
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CRISIS_CATEGORY_WEIGHTS,
  CRISIS_THRESHOLDS,
} from '@aia/shared';
import type {
  AgentRunSummary,
  CrisisAssessment,
  CrisisAssessmentSummary,
  CrisisIndexStress,
  CrisisMeasure,
  CrisisPayload,
  CrisisScenario,
  CrisisSignal,
  CrisisSnapshot,
} from '@aia/shared';
import { api } from '../api/client';
import { useAgentActivity, useAgentRefresh } from '../api/agentActivity';
import { toApiError, useAsync } from '../api/hooks';
import { fmtDate, fmtDateTime, fmtNum, fmtPrice, fmtRelative } from '../format';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Empty,
  ErrorAlert,
  Loading,
  MarketTag,
  useToast,
} from '../components/ui';
import { CHART_COLORS, EChart, baseAxisStyle, goldTooltipStyle, type EChartsCoreOption } from '../components/charts/EChart';
import { Markdown } from '../components/markdown/Markdown';
import {
  CRISIS_CATEGORY_ORDER,
  categoryLabel,
  categoryWeightText,
  contributionText,
  countActiveMeasures,
  drawdownText,
  formatProbability,
  formatScore,
  ma200DeviationText,
  measureCategoryLabel,
  measurePriorityLabel,
  measureTriggerText,
  probabilityPercent,
  regimeGuidance,
  regimeLabel,
  regimeTone,
  scenarioShare,
  scenarioSum,
  scenarioSumOk,
  scenarioSumText,
  scoreChangeText,
  scoreChangeTone,
  scorePercent,
  signalDirectionIcon,
  signalDirectionLabel,
  signalRiskPercent,
  signalValueText,
  sortMeasures,
  thresholdLegend,
  volatilityText,
} from './crisisView';

export interface CrisisPageProps {
  /** SSR / 单测注入：已落库的评估。提供后该路不再显示加载态（默认走 api）。 */
  initialPayload?: CrisisPayload;
  /** SSR / 单测注入：确定性指标快照（默认走 api；显式 null = 快照不可用）。 */
  initialSnapshot?: CrisisSnapshot | null;
  /** SSR / 单测注入：最近一次 AI 运行（默认走 api）。 */
  initialLastRun?: AgentRunSummary | null;
  /** SSR / 单测注入：历史详情（默认空，点击历史才加载）。 */
  initialDetail?: CrisisAssessment | null;
}

/** 一条指标的展示行（导出以便单测直接渲染）。 */
export function CrisisSignalRow(props: { signal: CrisisSignal; driver: boolean }) {
  const { signal, driver } = props;
  const missing = signal.value === null || !Number.isFinite(signal.value);
  return (
    <div className={`crisis-signal${driver ? ' is-driver' : ''}${missing ? ' is-missing' : ''}`}>
      <div className="crisis-signal-head">
        <span className="crisis-signal-label" title={signal.label}>
          {signal.label}
          {driver && <Badge tone="warn">主要驱动</Badge>}
        </span>
        <span className="crisis-signal-value">
          {signalValueText(signal)}
          <span className="crisis-signal-direction tiny mute">
            {signalDirectionIcon(signal.direction)} {signalDirectionLabel(signal.direction)}
          </span>
        </span>
      </div>
      <div className="crisis-signal-track" aria-hidden="true">
        <span style={{ width: `${signalRiskPercent(signal)}%` }} />
      </div>
      <div className="crisis-signal-foot tiny mute">
        <span>
          风险度 {fmtNum(signalRiskPercent(signal), 0)} · 贡献 {contributionText(signal)} · 权重{' '}
          {categoryWeightText(signal.weight)}
        </span>
        <span>
          {signal.period || '期次未知'} · {signal.source || '来源未标注'}
        </span>
      </div>
      {(missing || signal.note) && (
        <div className="crisis-signal-note tiny">
          {missing ? `数据缺失：${signal.note || '上游未提供本期值'}` : signal.note}
        </div>
      )}
    </div>
  );
}

/** 市场压力卡（导出以便单测）。 */
export function CrisisIndexCard(props: { index: CrisisIndexStress }) {
  const { index } = props;
  return (
    <div className="crisis-index">
      <div className="crisis-index-head">
        <span className="crisis-index-name" title={index.label}>
          {index.label}
        </span>
        <span className="center gap-2">
          <MarketTag market={index.market} />
          {index.proxy && <Badge tone="manual" title="港股/美股指数序列不可用，用本市场 ETF 代理">代理</Badge>}
        </span>
      </div>
      <div className="crisis-index-metrics">
        <div>
          <span className="tiny mute">现价</span>
          <span className="crisis-index-value mono">{fmtPrice(index.price)}</span>
        </div>
        <div>
          <span className="tiny mute">距 52 周高点回撤</span>
          <span className="crisis-index-value mono">{drawdownText(index)}</span>
        </div>
        <div>
          <span className="tiny mute">20 日年化波动</span>
          <span className="crisis-index-value mono">{volatilityText(index)}</span>
        </div>
        <div>
          <span className="tiny mute">MA200 偏离</span>
          <span className="crisis-index-value mono">{ma200DeviationText(index)}</span>
        </div>
      </div>
      <div className="tiny mute">
        {index.period || '数据日未知'} · {index.source || '来源未标注'}
      </div>
    </div>
  );
}

/** 单档情景（导出以便单测）。 */
export function CrisisScenarioRow(props: { scenario: CrisisScenario }) {
  const { scenario } = props;
  return (
    <div className="crisis-scenario">
      <div className="crisis-scenario-head">
        <span className="crisis-scenario-label">
          {scenario.label}
          <span className="tiny mute"> · {fmtNum(scenario.horizonMonths, 0)} 个月内</span>
        </span>
        <span className="crisis-scenario-prob mono">{formatProbability(scenario.probability)}</span>
      </div>
      <div className="crisis-bar" aria-hidden="true">
        <span style={{ width: `${scenarioShare(scenario.probability)}%` }} />
      </div>
      {scenario.description && <div className="crisis-scenario-desc">{scenario.description}</div>}
      {scenario.triggers.length > 0 && (
        <div className="tiny mute">触发信号：{scenario.triggers.join(' · ')}</div>
      )}
      {scenario.portfolioImpact && <div className="crisis-scenario-impact tiny">组合影响：{scenario.portfolioImpact}</div>}
    </div>
  );
}

/** 一条应对措施（导出以便单测）：已触发的高亮并置顶（排序在 sortMeasures 里）。 */
export function CrisisMeasureCard(props: { measure: CrisisMeasure }) {
  const { measure } = props;
  return (
    <div className={`crisis-measure${measure.active ? ' is-active' : ''}`}>
      <div className="crisis-measure-head">
        {measure.active ? (
          <Badge tone="warn" title="按当前快照已满足触发条件">已触发</Badge>
        ) : (
          <Badge title="按当前快照尚未满足触发条件">待触发</Badge>
        )}
        <Badge tone="manual">{measurePriorityLabel(measure.priority)}</Badge>
        <Badge tone="ai">{measureCategoryLabel(measure.category)}</Badge>
        <span className="crisis-measure-title strong">{measure.title}</span>
      </div>
      <div className="crisis-measure-action">{measure.action}</div>
      <div className="tiny mute">触发条件：{measureTriggerText(measure)}</div>
      <div className="crisis-measure-grid">
        <div>
          <span className="tiny mute">量化目标</span>
          <div>{measure.target || '未给量化目标'}</div>
        </div>
        <div>
          <span className="tiny mute">护栏</span>
          <div>{measure.guardrail || '未给护栏'}</div>
        </div>
        <div>
          <span className="tiny mute">理由</span>
          <div>{measure.rationale || '未写理由'}</div>
        </div>
      </div>
    </div>
  );
}

/** 历史评估详情（选中历史记录后展开）。 */
function CrisisHistoryDetail(props: { detail: CrisisAssessment }) {
  const { detail } = props;
  const measures = sortMeasures(detail.measures ?? []);
  const active = countActiveMeasures(measures);
  return (
    <div className="crisis-history-detail">
      <div className="between wrap gap-2">
        <div className="strong">{detail.title}</div>
        <div className="tiny mute">
          {fmtDateTime(detail.createdAt)} · 风险分 {formatScore(detail.snapshot?.score)} ·{' '}
          {regimeLabel(detail.snapshot?.regime)} · 概率 {formatProbability(detail.probability)} · 置信度{' '}
          {formatProbability(detail.confidence)}
        </div>
      </div>
      <div className="flex wrap gap-2 mt-2">
        <Badge tone="manual">已触发措施 {active}/{measures.length}</Badge>
        {detail.nextReviewAt && <Badge tone="ai">下次复核 {fmtDateTime(detail.nextReviewAt)}</Badge>}
        {detail.runId && <Badge tone="manual">run {detail.runId.slice(0, 8)}</Badge>}
      </div>
      {detail.prediction ? (
        <div className="mt-2">
          <Markdown text={detail.prediction} columns />
        </div>
      ) : (
        <div className="tiny mute mt-2">这次评估没有正文。</div>
      )}
      {(detail.warnings ?? []).length > 0 && (
        <ul className="tiny mute crisis-notes mt-2">
          {(detail.warnings ?? []).map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
      <div className="crisis-history-detail-foot tiny mute">
        <Link to="/crisis">返回当前评估</Link>
        {(detail.sources ?? []).length > 0 ? ` · 来源：${(detail.sources ?? []).join(' · ')}` : ''}
      </div>
    </div>
  );
}

/** 趋势图 option（老 → 新）；少于 2 个点返回 null，页面据此隐藏图表。 */
function buildTrendOption(trend: CrisisPayload['trend']): EChartsCoreOption | null {
  if (trend.length < 2) return null;
  const points = [...trend].reverse();
  const axis = baseAxisStyle();
  return {
    color: [CHART_COLORS.gold, CHART_COLORS.line2],
    grid: { left: 8, right: 16, top: 34, bottom: 4, containLabel: true },
    tooltip: { trigger: 'axis', ...goldTooltipStyle() },
    legend: {
      top: 0,
      right: 0,
      textStyle: { color: CHART_COLORS.text, fontSize: 11 },
      data: ['综合风险分', '衰退/危机概率'],
    },
    xAxis: {
      type: 'category',
      data: points.map((point) => (point.at ?? '').slice(5, 16).replace('T', ' ')),
      ...axis,
      axisLabel: { color: CHART_COLORS.text, fontSize: 11, hideOverlap: true },
    },
    yAxis: { type: 'value', min: 0, max: 100, ...axis },
    series: [
      {
        name: '综合风险分',
        type: 'line',
        smooth: true,
        symbolSize: 6,
        lineStyle: { width: 2 },
        data: points.map((point) => Math.round(point.score * 10) / 10),
      },
      {
        name: '衰退/危机概率',
        type: 'line',
        smooth: true,
        symbolSize: 5,
        lineStyle: { width: 1.5, type: 'dashed' },
        data: points.map((point) => probabilityPercent(point.probability)),
      },
    ],
    animationDuration: 420,
  } as EChartsCoreOption;
}

export function CrisisPage(props: CrisisPageProps = {}) {
  const toast = useToast();
  const { run, running } = useAgentActivity();

  const injectedPayload = props.initialPayload !== undefined;
  const injectedSnapshot = props.initialSnapshot !== undefined;

  const [nonce, setNonce] = useState(0);
  const [snapshotNonce, setSnapshotNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [detail, setDetail] = useState<CrisisAssessment | null>(props.initialDetail ?? null);
  const [selectedId, setSelectedId] = useState<string | null>(props.initialDetail?.id ?? null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CrisisAssessmentSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  // 三路独立加载：快照慢不影响评估列表；最近运行失败静默降级。
  const payloadState = useAsync<CrisisPayload>(
    () => (injectedPayload ? Promise.resolve(props.initialPayload as CrisisPayload) : api.crisis.get()),
    [nonce],
  );
  const snapshotState = useAsync<CrisisSnapshot>(
    () => (injectedSnapshot ? Promise.resolve(props.initialSnapshot as CrisisSnapshot) : api.crisis.snapshot()),
    [snapshotNonce],
  );
  const lastRunState = useAsync<AgentRunSummary | null>(
    () =>
      props.initialLastRun !== undefined
        ? Promise.resolve(props.initialLastRun)
        : api.crisis.lastAnalysis().catch(() => null),
    [nonce],
  );

  // AI 写入 / 运行结束后刷新本页（推理过程显示在右下角全局面板里）。
  useAgentRefresh(() => setNonce((value) => value + 1));

  const payload = injectedPayload ? (props.initialPayload as CrisisPayload) : payloadState.data;
  const snapshot = injectedSnapshot ? (props.initialSnapshot ?? null) : snapshotState.data;
  const lastRun = props.initialLastRun !== undefined ? props.initialLastRun : lastRunState.data;
  const payloadError = injectedPayload ? null : payloadState.error;
  const snapshotError = injectedSnapshot ? null : snapshotState.error;

  const latest = payload?.latest ?? null;
  const history = useMemo(() => payload?.history ?? [], [payload]);
  const trend = useMemo(() => payload?.trend ?? [], [payload]);
  const trendOption = useMemo(() => buildTrendOption(trend), [trend]);

  // 实时快照优先；拿不到时回退到最近一次评估冻结的快照（标注「冻结」而不是假装实时）。
  const live = snapshot ?? latest?.snapshot ?? null;
  const liveIsFrozen = !snapshot && Boolean(latest?.snapshot);
  const scoringThresholds = live?.thresholds ?? CRISIS_THRESHOLDS;
  const signalById = useMemo(() => new Map((live?.signals ?? []).map((signal) => [signal.id, signal])), [live]);
  const driverLabels = useMemo(
    () => (live?.drivers ?? []).map((id) => signalById.get(id)?.label ?? id),
    [live, signalById],
  );
  const groupedSignals = useMemo(
    () =>
      CRISIS_CATEGORY_ORDER.map((category) => ({
        category,
        label: categoryLabel(category),
        weight: CRISIS_CATEGORY_WEIGHTS[category],
        signals: (live?.signals ?? []).filter((signal) => signal.category === category),
      })),
    [live],
  );
  const measures = useMemo(() => sortMeasures(latest?.measures ?? []), [latest]);
  const activeMeasures = useMemo(() => countActiveMeasures(measures), [measures]);

  const payloadLoading = !injectedPayload && payloadState.loading && !payload;
  const snapshotLoading = !injectedSnapshot && snapshotState.loading && !snapshot;

  async function refreshSnapshot(): Promise<void> {
    setRefreshing(true);
    try {
      const result = await api.crisis.snapshot(true);
      snapshotState.setData(result);
      toast.success('指标已刷新', `${regimeLabel(result.regime)} · 风险分 ${formatScore(result.score)}`);
    } catch (error) {
      toast.error('刷新指标失败', toApiError(error).message);
    } finally {
      setRefreshing(false);
    }
  }

  async function loadDetail(id: string): Promise<void> {
    if (selectedId === id && detail?.id === id) {
      // 再点一次 = 收起详情，不重复请求。
      setSelectedId(null);
      setDetail(null);
      return;
    }
    setSelectedId(id);
    setDetailLoading(true);
    try {
      setDetail(await api.crisis.detail(id));
    } catch (error) {
      toast.error('读取评估详情失败', toApiError(error).message);
    } finally {
      setDetailLoading(false);
    }
  }

  async function removeAssessment(): Promise<void> {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.crisis.remove(deleteTarget.id);
      toast.success('已删除危机评估', deleteTarget.title);
      if (selectedId === deleteTarget.id) {
        setSelectedId(null);
        setDetail(null);
      }
      setDeleteTarget(null);
      setNonce((value) => value + 1);
    } catch (error) {
      toast.error('删除失败', toApiError(error).message);
    } finally {
      setDeleting(false);
    }
  }

  const toolbar = (
    <div className="toolbar">
      <Button loading={refreshing} title="重新计算确定性指标快照（强制跳过服务端缓存）" onClick={() => void refreshSnapshot()}>
        刷新指标
      </Button>
      <Button
        variant="primary"
        loading={running}
        title="AI 结合确定性指标快照、持仓敞口与预算，给出情景推演与应对措施"
        onClick={() => run({ path: '/crisis/analyze', title: 'AI 经济危机预测' })}
      >
        AI 危机预测
      </Button>
    </div>
  );

  return (
    <div className="flex" style={{ flexDirection: 'column', gap: 14 }}>
      {payloadError && <ErrorAlert error={payloadError} onRetry={payloadState.reload} />}
      {snapshotError && (
        <Alert tone="warn">
          实时指标快照获取失败（{snapshotError.message}）。
          {latest?.snapshot ? '下面展示最近一次评估时冻结的快照，仅供复盘，不代表当前指标。' : '可点「刷新指标」重试。'}
        </Alert>
      )}
      {payloadLoading && <Loading label="正在加载危机评估…" />}

      {/* ① 实时风险仪表盘 */}
      <Card
        glow
        className="card-hero mb-3"
        title={
          <span className="center gap-2">
            实时风险仪表盘
            <Badge tone="ai">Crisis Radar</Badge>
            {liveIsFrozen && <Badge tone="warn">冻结快照（非实时）</Badge>}
          </span>
        }
        actions={toolbar}
      >
        {live ? (
          <div className="crisis-hero">
            <div className="crisis-gauge">
              <div className="tiny mute">综合风险分（0–100）</div>
              <div className="crisis-score">
                {formatScore(live.score)}
                <span className="crisis-score-unit">/100</span>
              </div>
              <div className="crisis-gauge-row">
                <span className={`crisis-regime crisis-regime-${regimeTone(live.regime)}`}>
                  {regimeLabel(live.regime)}
                </span>
                <span className="tiny mute">
                  未来 {fmtNum(live.horizonMonths, 0)} 个月进入衰退/危机
                </span>
              </div>
              <div className="crisis-probability">
                <span className="crisis-probability-value">{formatProbability(live.probability)}</span>
                <span className="tiny mute"> 推算概率</span>
              </div>
              <div className="crisis-meter" aria-hidden="true">
                <span style={{ width: `${scorePercent(live.score)}%` }} />
              </div>
              <div className="crisis-thresholds tiny mute">{thresholdLegend(scoringThresholds)}</div>
            </div>
            <div className="crisis-hero-main">
              <div className={`crisis-guidance crisis-guidance-${regimeTone(live.regime)}`}>
                {regimeGuidance(live.regime)}
              </div>
              <div className="crisis-hero-stats">
                <div className="crisis-hero-stat">
                  <span className="tiny mute">主要驱动</span>
                  <div>{driverLabels.length > 0 ? driverLabels.join(' · ') : '本期没有突出驱动指标'}</div>
                </div>
                <div className="crisis-hero-stat">
                  <span className="tiny mute">覆盖指标</span>
                  <div>
                    {live.signals.length} 条 · 市场压力代理 {live.indices.length} 个
                  </div>
                </div>
                <div className="crisis-hero-stat">
                  <span className="tiny mute">数据时间</span>
                  <div className="mono">{fmtDateTime(live.asOf)}</div>
                </div>
              </div>
              {snapshotLoading && <div className="tiny mute">正在重新计算实时指标…</div>}
              {live.warnings.length > 0 && (
                <Alert tone="warn">
                  <div>指标快照存在降级 / 故障项（风险分可能低估，请结合覆盖度看）：</div>
                  <ul className="tiny crisis-notes">
                    {live.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </Alert>
              )}
            </div>
          </div>
        ) : snapshotLoading ? (
          <Loading label="正在计算危机指标（宏观 + 三大市场压力）…" />
        ) : (
          <Empty
            title="还没有可用的风险快照"
            hint="点「刷新指标」重新计算确定性指标；也可运行一次「AI 危机预测」，评估会冻结当时的快照。"
            action={
              <Button variant="primary" loading={running} onClick={() => run({ path: '/crisis/analyze', title: 'AI 经济危机预测' })}>
                AI 危机预测
              </Button>
            }
          />
        )}
        {live && live.notes.length > 0 && (
          <ul className="tiny mute crisis-notes">
            {live.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        )}
      </Card>

      {/* ② 指标贡献面板 */}
      <Card
        className="mb-3"
        title={
          <span className="center gap-2">
            指标贡献
            {live ? <span className="tiny mute">{live.signals.length} 条指标 · 按维度分组</span> : null}
          </span>
        }
      >
        {!live ? (
          <div className="tiny mute">暂无指标数据，点上方「刷新指标」重试。</div>
        ) : (
          <>
            {groupedSignals.map((group) => (
              <div className="crisis-cat" key={group.category}>
                <div className="crisis-cat-title">
                  <span className="center gap-2">
                    <span className="strong">{group.label}</span>
                    <span className="tiny mute">权重 {categoryWeightText(group.weight)}</span>
                  </span>
                  <span className="tiny mute">{group.signals.length} 条</span>
                </div>
                {group.signals.length > 0 ? (
                  <div className="crisis-signal-grid">
                    {group.signals.map((signal) => (
                      <CrisisSignalRow key={signal.id} signal={signal} driver={(live.drivers ?? []).includes(signal.id)} />
                    ))}
                  </div>
                ) : (
                  <div className="tiny mute">该维度本期没有可读取的指标（覆盖度受影响，风险分按剩余维度归一）。</div>
                )}
              </div>
            ))}
            <div className="tiny mute mt-2">
              风险度 0–100 是各指标自身的归一化危险程度；贡献 = 该指标对综合风险分的加分。数值缺失时如实标注，
              绝不当成 0。
            </div>
          </>
        )}
      </Card>

      {/* ③ 市场压力（三个代理指数） */}
      <Card
        className="mb-3"
        title={
          <span className="center gap-2">
            市场压力
            {live && <span className="tiny mute">回撤 / 波动 / MA200 偏离</span>}
          </span>
        }
      >
        {!live || live.indices.length === 0 ? (
          <div className="tiny mute">本期没有可用的市场压力序列（不影响其它板块）。</div>
        ) : (
          <>
            <div className="crisis-index-grid">
              {live.indices.map((index) => (
                <CrisisIndexCard key={`${index.market}-${index.code}`} index={index} />
              ))}
            </div>
            <div className="tiny mute mt-2">
              港股 / 美股的上游指数序列不可用，标注「代理」的条目用本市场 ETF 代替（恒指 → 盈富基金 02800，
              标普500 → SPY），口径差异已计入指标说明。
            </div>
          </>
        )}
      </Card>

      {/* ④ 最近一次 AI 评估 */}
      <Card
        className="mb-3"
        title={
          <span className="center gap-2">
            最近一次 AI 评估
            {latest && <Badge tone="ai">{regimeLabel(latest.snapshot?.regime)}</Badge>}
            {latest && (
              <span className="tiny mute">
                {fmtDateTime(latest.createdAt)} · 置信度 {formatProbability(latest.confidence)}
              </span>
            )}
            {!latest && lastRun?.startedAt && <span className="tiny mute">最近运行 {fmtRelative(lastRun.startedAt)}</span>}
          </span>
        }
      >
        {latest ? (
          <>
            <div className="between wrap gap-2">
              <div className="strong">{latest.title}</div>
              <div className="flex wrap gap-2 tiny mute">
                <span>AI 判断的 6 个月危机概率 {formatProbability(latest.probability)}</span>
                {latest.nextReviewAt ? <span>下次复核 {fmtDateTime(latest.nextReviewAt)}</span> : <span>未安排复核</span>}
                {latest.runId && <span className="mono">run {latest.runId.slice(0, 8)}</span>}
              </div>
            </div>
            {latest.prediction ? (
              <div className="mt-2">
                <Markdown text={latest.prediction} columns />
              </div>
            ) : (
              <div className="tiny mute mt-2">这次评估没有正文。</div>
            )}
            {latest.transmission.length > 0 && (
              <div className="mt-2">
                <div className="tiny mute">传导路径</div>
                <ol className="crisis-transmission">
                  {latest.transmission.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ol>
              </div>
            )}
            {latest.warnings.length > 0 && (
              <Alert tone="warn">
                <ul className="tiny crisis-notes">
                  {latest.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </Alert>
            )}
            {latest.sources.length > 0 && (
              <div className="tiny mute mt-2">来源：{latest.sources.join(' · ')}</div>
            )}
          </>
        ) : (
          <Empty
            title="尚未进行危机评估"
            hint="「AI 危机预测」会先算确定性指标（宏观 + 市场压力），再让 AI 写情景推演、传导路径与可执行的应对措施。"
            action={
              <Button variant="primary" loading={running} onClick={() => run({ path: '/crisis/analyze', title: 'AI 经济危机预测' })}>
                AI 危机预测
              </Button>
            }
          />
        )}
      </Card>

      {/* ⑤ 情景推演 */}
      <Card
        className="mb-3"
        title={
          <span className="center gap-2">
            情景推演
            {latest && <span className="tiny mute">{latest.scenarios.length} 档 · 概率合计应 ≈100%</span>}
          </span>
        }
      >
        {latest && latest.scenarios.length > 0 ? (
          <>
            <div className="crisis-list">
              {latest.scenarios.map((scenario) => (
                <CrisisScenarioRow key={scenario.id} scenario={scenario} />
              ))}
            </div>
            <div className={`crisis-scenario-sum tiny ${scenarioSumOk(scenarioSum(latest.scenarios)) ? 'is-ok' : 'is-warn'}`}>
              {scenarioSumText(latest.scenarios)}
            </div>
          </>
        ) : (
          <div className="tiny mute">还没有情景推演。运行一次 AI 危机预测后，这里会按概率展示 2–4 档情景。</div>
        )}
      </Card>

      {/* ⑥ 应对措施（已触发置顶 + 高亮） */}
      <Card
        className="mb-3"
        title={
          <span className="center gap-2">
            应对措施
            {latest && (
              <span className="tiny mute">
                已触发 {activeMeasures} / 共 {measures.length} 条
              </span>
            )}
          </span>
        }
      >
        {measures.length > 0 ? (
          <>
            <div className="crisis-list">
              {measures.map((measure) => (
                <CrisisMeasureCard key={measure.id} measure={measure} />
              ))}
            </div>
            <div className="tiny mute mt-2">
              「已触发」= 按当前风险分 / 回撤满足触发条件，服务端会按最新快照重新求值；未触发的措施显示阈值，
              达到条件后会自动置顶。执行前请核对护栏（预算、持仓、交易单位）。
            </div>
          </>
        ) : (
          <div className="tiny mute">还没有应对措施。运行一次 AI 危机预测后，这里会按优先级列出可执行措施。</div>
        )}
      </Card>

      {/* ⑦ 历史评估 + 风险分趋势 */}
      <Card
        className="mb-3"
        title={
          <span className="center gap-2">
            历史评估与风险分趋势
            {history.length > 0 && <span className="tiny mute">最近 {history.length} 次</span>}
          </span>
        }
      >
        {trendOption ? (
          <div className="crisis-trend">
            <div className="tiny mute">风险分（实线）与衰退/危机概率（虚线）随时间变化</div>
            <EChart option={trendOption} className="chart chart-md" resetKey="crisis-trend" />
          </div>
        ) : (
          <div className="crisis-trend-empty tiny mute">趋势点不足（至少需要 2 次评估才能画曲线），先积累几次评估。</div>
        )}

        {history.length > 0 ? (
          <div className="crisis-list mt-2">
            {history.map((entry) => (
              <div className={`crisis-history-row${selectedId === entry.id ? ' is-selected' : ''}`} key={entry.id}>
                <button
                  type="button"
                  className="crisis-history-main"
                  onClick={() => void loadDetail(entry.id)}
                  title="查看当时的完整评估"
                >
                  <span className="crisis-history-title">{entry.title}</span>
                  <span className="tiny mute">
                    {fmtDateTime(entry.createdAt)} · {regimeLabel(entry.regime)} · 风险分 {formatScore(entry.score)} ·
                    概率 {formatProbability(entry.probability)} · 置信度 {formatProbability(entry.confidence)} · 已触发{' '}
                    {entry.activeMeasureCount}/{entry.measureCount}
                  </span>
                </button>
                <div className="row-actions">
                  <Button size="sm" variant="ghost" loading={detailLoading && selectedId === entry.id} onClick={() => void loadDetail(entry.id)}>
                    {detail?.id === entry.id ? '收起详情' : '查看详情'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(entry)}>
                    删除
                  </Button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="tiny mute mt-2">还没有历史评估。每次运行都会留存一份，用于复盘「当时指标是什么、结论怎么来的」。</div>
        )}

        {detail && (
          <div className="mt-2">
            <CrisisHistoryDetail detail={detail} />
          </div>
        )}

        {payload?.warnings && payload.warnings.length > 0 && (
          <ul className="tiny mute crisis-notes">
            {payload.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}
        <div className="tiny mute mt-2">
          数据更新于 {fmtDateTime(payload?.updatedAt)}。风险分与概率是**确定性指标 + AI 推理**的结果，不是对市场点位的预测；
          指标缺失时风险分按剩余维度归一，页面会标出覆盖度与警告。{latest?.nextReviewAt ? `建议复核时间：${fmtDateTime(latest.nextReviewAt)}。` : ''}
        </div>
      </Card>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除危机评估"
        message={
          <span>
            确认删除评估 <span className="mono">{deleteTarget?.title ?? ''}</span>（
            {deleteTarget ? `${fmtDate(deleteTarget.createdAt)} · 风险分 ${formatScore(deleteTarget.score)}` : ''}）？
            删除后不可恢复，但不会影响其它评估与历史趋势。
          </span>
        }
        confirmLabel="删除"
        danger
        busy={deleting}
        onConfirm={() => void removeAssessment()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}