/**
 * Shared agent step timeline: progress bar + step list + error + streamed text.
 * Owner: Lead — rendered inside the right-bottom reasoning dock (and reused by
 * any future inline timeline). The dock header (title, status, buttons) lives in
 * `AgentActivityDock`, so this component stays layout-agnostic.
 */
import type { AgentStreamState } from '../api/hooks';
import { ProgressBar } from './ui';
import { Markdown } from './markdown/Markdown';

/** 一次运行的终态。进度条必须按它收尾，不能一直停在「第 4/20 轮推理」。 */
export type RunTimelineState = 'running' | 'done' | 'error' | 'stopped';

export function runTimelineState(stream: AgentStreamState): RunTimelineState {
  if (stream.running) return 'running';
  if (stream.finished?.status === 'error' || stream.error) return 'error';
  return stream.finished ? 'done' : 'stopped';
}

/** Equal stage weights, subdivided by actual batch boundaries, never by a turn cap. */
export function runProgressView(
  stream: AgentStreamState,
): { label: string; meta: string; value: number; tone: 'default' | 'ok' | 'error' | 'muted' } | null {
  const plan = stream.pipeline;
  if (plan && plan.stages > 0) {
    const state = runTimelineState(stream);
    if (state === 'done') return { label: '分析完成', meta: `共 ${plan.stages} 个阶段`, value: plan.stages, tone: 'ok' };
    const fraction = plan.items > 0 ? plan.processed / plan.items : 0;
    const status = state === 'error' ? '已失败 · ' : state === 'stopped' ? '已中断 · ' : '';
    const turn = stream.progress && !stream.finished ? ` · 本批第 ${stream.progress.done} 轮` : '';
    return {
      label: `${status}${plan.label}${turn}`,
      meta: `阶段 ${plan.stage}/${plan.stages}`,
      value: plan.stage - 1 + fraction,
      tone: state === 'error' ? 'error' : state === 'stopped' ? 'muted' : 'default',
    };
  }
  const total = stream.progress?.total ?? 0;
  const done = stream.progress?.done ?? 0;
  if (total <= 0) return null;
  switch (runTimelineState(stream)) {
    case 'running':
      return { label: stream.progress?.label ?? '推理中', meta: `${done}/${total}`, value: done, tone: 'default' };
    case 'done':
      return { label: '分析完成', meta: `共 ${done} 轮推理`, value: total, tone: 'ok' };
    case 'error':
      return { label: '已失败', meta: `第 ${done}/${total} 轮中断`, value: done, tone: 'error' };
    default:
      return { label: '已中断', meta: `第 ${done}/${total} 轮`, value: done, tone: 'muted' };
  }
}

export function RunTimeline(props: { stream: AgentStreamState; maxTextHeight?: number }) {
  const { stream } = props;
  const state = runTimelineState(stream);
  const progress = runProgressView(stream);
  const maxTextHeight = props.maxTextHeight ?? 200;
  const hasBody = progress !== null || stream.steps.length > 0 || !!stream.error || !!stream.text;
  if (!hasBody) return null;

  return (
    <div className="run-timeline">
      {progress && (
        <div className="mb-2">
          <div className="between tiny muted mb-1">
            <span className={`run-progress-label ${state}`}>{progress.label}</span>
            <span className="mono">{progress.meta}</span>
          </div>
          {/* Without an overall plan the turn limit is not a completion estimate. */}
          {(stream.pipeline || state === 'done') && (
            <ProgressBar value={progress.value} max={stream.pipeline?.stages ?? stream.progress?.total} tone={progress.tone} />
          )}
        </div>
      )}

      {stream.steps.length > 0 && (
        <div className="step-list">
          {stream.steps.map((step) => (
            <div key={step.id} className="step">
              <span className={`step-dot ${step.status}`} />
              <div style={{ minWidth: 0 }}>
                <div className="step-label">
                  {step.label}
                  {step.toolName && <span className="mute mono tiny"> · {step.toolName}</span>}
                </div>
                {step.detail && <div className="step-detail">{step.detail.slice(0, 400)}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      {stream.error && <div className="alert alert-error mt-2 small">{stream.error}</div>}

      {stream.text && (
        <div className="mt-2" style={{ maxHeight: maxTextHeight, overflowY: 'auto' }}>
          {/* 流式正文按 Markdown 渲染：未闭合的代码围栏也能容错显示。 */}
          <Markdown text={stream.text} variant="compact" metrics={false} />
        </div>
      )}
    </div>
  );
}
