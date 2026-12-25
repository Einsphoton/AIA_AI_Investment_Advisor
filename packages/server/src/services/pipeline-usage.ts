import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/** One manual action, scheduler dispatch or resume, not one batch. Async scope
 * keeps unrelated chat requests out of a running pipeline's accounting. */
const scope = new AsyncLocalStorage<{ id: string; limit: number; used: number; prices: Map<string, { scale: number }> }>();
export const TOKEN_STOP = '流水线 Token 预算';

/** No later batch or downstream decision can fix these failures. */
export function shouldStopPipeline(error: string | null): boolean {
  return !!error && (error.includes(TOKEN_STOP) || /^(已取消|未配置 API Key)|HTTP (401|402|403|404)\b/.test(error));
}

export function withPipelineUsage<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const source = label.startsWith('scheduler:auto-retry:') ? 'auto-retry' :
    label.startsWith('scheduler:') ? 'scheduler' : label.startsWith('manual:') ? label : 'other';
  const raw = process.env.AIA_PIPELINE_TOKEN_BUDGET?.trim() || '0';
  const limit = /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : -1;
  return scope.run({ id: `${source}/${randomUUID()}`, used: 0, limit, prices: new Map() }, fn);
}

export function pipelineId(): string | undefined { return scope.getStore()?.id; }

/** Reserve before *each* HTTP attempt, including internal transport retries.
 * Only the final attempt has a usage observation. Keep prior reservations and
 * missing components in full rather than assuming unreported usage was free. */
export function pipelineAllowance(input: number, output: number) {
  const state = scope.getStore();
  if (!state?.limit) return;
  const cost = input + output;
  return {
    reserve() {
      if (state.limit < 0) return `${TOKEN_STOP}配置无效，AIA_PIPELINE_TOKEN_BUDGET 需为非负整数`;
      if (state.used + cost > state.limit) {
        return `${TOKEN_STOP}不足：上限 ${state.limit}，已计 ${state.used}，下一请求预计需 ${cost}（含输出预留）。已停止，未发送此请求。`;
      }
      state.used += cost;
    },
    settle(usage: { promptTokens: number | null; completionTokens: number | null; httpAttempts: number }) {
      // A nonempty inference cannot actually have zero input; some proxies
      // use 0/0 as their missing-usage sentinel.
      if (usage.httpAttempts > 0 && (usage.promptTokens || usage.completionTokens)) {
        state.used += (usage.promptTokens || input) + (usage.completionTokens ?? output) - cost;
      }
    },
  };
}

/** Learn only from the same model and stage in this invocation. The numerator
 * is supplier usage; the denominator must be the *raw* uncorrected estimate. */
export function promptPricing(kind: string, model: string) {
  const prices = kind === 'asset-analysis' || kind === 'ipo-analysis' ? scope.getStore()?.prices : undefined;
  const key = JSON.stringify([kind, model]);
  const state = prices?.get(key) ?? { scale: 1 };
  prices?.set(key, state);
  return {
    scale: () => state.scale,
    observe(raw: number, actual: number) {
      if (!(raw > 0 && actual > 0 && Number.isFinite(actual))) return;
      // Do not grow a window on low / missing usage. Keep a small safety
      // margin and bound the impact of a single malformed usage report.
      state.scale = Math.max(state.scale, Math.min(2, actual / raw * 1.03));
    },
  };
}
