/**
 * OpenAI-compatible chat/completions client (DeepSeek / OpenAI / Moonshot /
 * Qwen / Ollama…). Pure `fetch`, no SDK.
 *
 * Features: function-calling, streaming (`delta` callbacks), AbortController
 * timeout, HTTP errors normalized into human-readable Chinese messages.
 *
 * P0-2: `ChatRequest.signal` is linked to the request for the whole exchange —
 * including the streamed body read — so a cancelled run stops immediately and
 * surfaces as `LlmError('已取消（用户中断或连接断开）', 'LLM_ABORTED')`.
 *
 * P2: transient upstream failures (429 / 408 / 5xx / network) are retried with
 * exponential backoff + jitter, honouring `Retry-After`; cancellation and
 * deterministic 4xx errors are never retried.
 *
 * P3: every request reports TTFT / latency / token usage / prompt-cache hits via
 * `ChatRequest.onMetrics` — the agent loop forwards them as `metrics` SSE events
 * so the UI can show inference telemetry while the model is thinking.
 *
 * Owner: agent-engine.
 */
import { DEFAULT_LLM, LLM_EMPTY_RETRY_BASE_MS, LLM_MAX_EMPTY_RETRIES, LLM_MAX_RETRIES, LLM_RETRY_BASE_MS, type InferenceMetrics, type LlmConfig } from '@aia/shared';
import type { LoggerLike } from '../types/agent.js';

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string;
  name?: string;
  /**
   * Thinking-mode trace of an assistant message (DeepSeek `reasoning_content`).
   *
   * Thinking endpoints are inconsistent: DeepSeek-style gateways *require* the
   * trace of an assistant message that carries `tool_calls` to be sent back on
   * the next request ("The `reasoning_content` in the thinking mode must be
   * passed back to the API"), while other OpenAI-compatible servers reject the
   * unknown field. We echo it by default (that is the failure observed in
   * production) and {@link chat} flips this off per client if a provider refuses.
   */
  reasoning_content?: string | null;
}

export interface LlmToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/**
 * One LLM request's inference metrics, as reported to the agent loop. Same shape
 * as the `metrics` SSE event minus `turn` (the loop knows the turn, the client
 * library does not).
 */
export type LlmRequestMetrics = Omit<InferenceMetrics, 'turn'>;

export interface LlmRequestObservation {
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  ttftMs: number | null;
  firstTextMs: number | null;
  latencyMs: number;
  httpAttempts: number;
  finishReason: string | null;
  errorCode: string | null;
}

export interface ChatRequest {
  messages: LlmMessage[];
  tools?: LlmToolSchema[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** A research stream can use up to twice the timeout while producing tokens. */
  allowActiveStream?: boolean;
  /** Opaque, non-personal routing hint for providers supporting prompt caching. */
  cacheKey?: string;
  /** Called for every streamed content delta. */
  onDelta?: (delta: string) => void;
  /**
   * Called twice per request: once when the first streamed delta arrives
   * (`phase: 'first-token'`, TTFT known) and once when the request settles
   * (`phase: 'done'`, usage + speed final) on a completed response.
   */
  onMetrics?: (metrics: LlmRequestMetrics) => void;
  /** Return a stop reason to decline this HTTP attempt, including retries. */
  reserveAttempt?: () => string | undefined;
  /** One record per logical call, including calls that end in error. */
  onRequestComplete?: (observation: LlmRequestObservation) => void;
  signal?: AbortSignal;
}

export interface ChatResult {
  content: string;
  /** Thinking-mode trace, echoed back on the next tool-loop turn. Empty when absent. */
  reasoningContent: string;
  toolCalls: LlmToolCall[];
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens served from the provider's prompt/KV cache. */
  cachedTokens: number;
  /** Time to first token (ms); null for non-streamed responses. */
  ttftMs: number | null;
  /** Total request wall time (ms). */
  latencyMs: number;
  finishReason: string;
  model: string;
  /** True when the response arrived as a stream. */
  streamed: boolean;
}

export class LlmError extends Error {
  readonly code: string;
  readonly status: number | null;

  constructor(message: string, code = 'LLM_ERROR', status: number | null = null,
    readonly retryAfterMs: number | null = null) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = status;
  }
}

export interface LlmClient {
  isConfigured(): boolean;
  config(): Required<LlmConfig>;
  chat(request: ChatRequest): Promise<ChatResult>;
  /** Minimal ping used by `POST /api/settings/test-llm`. */
  ping(): Promise<{ ok: boolean; model: string; latencyMs: number; message: string }>;
}

export const NOT_CONFIGURED_MESSAGE =
  '未配置 API Key：请在「设置 → LLM」中填写 OpenAI 兼容的 baseUrl 与 apiKey（例如 DeepSeek）。';

/** P0-2: message + code used for every abort (client cancel / connection drop). */
export const LLM_ABORTED_MESSAGE = '已取消（用户中断或连接断开）';
export const LLM_ABORTED_CODE = 'LLM_ABORTED';

export function isIncompleteFinish(reason?: string): boolean {
  return reason === 'length' || reason === 'content_filter';
}

/** True for the "provider returned nothing usable" error (`LLM_EMPTY`). */
export function isEmptyResponse(error: unknown): boolean {
  return error instanceof LlmError && error.code === 'LLM_EMPTY';
}


/**
 * A provider complaining that the thinking trace was **missing** — the exact
 * failure that used to kill a tool loop mid-run (see `docs/VERIFY-REPORT` era
 * report: `watchlist-analysis` died on turn 5 with HTTP 400).
 */
const REASONING_REQUIRED_RE =
  /reasoning_content[\s\S]{0,120}?(must be passed back|must be sent back|is required|required field|missing)|(must be passed back|must be sent back|is required|required field)[\s\S]{0,120}?reasoning_content/i;

/** True when at least one message carries a thinking trace. */
export function hasReasoningContent(messages: LlmMessage[]): boolean {
  return messages.some((message) => typeof message.reasoning_content === 'string' && message.reasoning_content !== '');
}

/**
 * Drops `reasoning_content` from every message, for providers that reject the
 * unknown field. Returns the input untouched when there is nothing to strip, so
 * callers can use identity as "no change".
 */
export function stripReasoningContent(messages: LlmMessage[]): LlmMessage[] {
  if (!hasReasoningContent(messages)) return messages;
  return messages.map(({ reasoning_content: _dropped, ...rest }) => rest);
}

/**
 * Decides whether flipping the "echo the thinking trace" flag could fix `error`.
 *
 * Returns the new flag value, or `null` when the error is unrelated to
 * `reasoning_content` (or the flag already points the right way). Pure so the
 * vendor-message classification is unit-testable without a live provider.
 */
export function reasoningEchoFix(error: unknown, echo: boolean, messages: LlmMessage[]): boolean | null {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!/reasoning_content/i.test(text)) return null;
  if (REASONING_REQUIRED_RE.test(text)) {
    // Provider wants the trace back: only fixable if we actually have one.
    return echo || !hasReasoningContent(messages) ? null : true;
  }
  // Provider rejects the field we are sending.
  return echo ? false : null;
}

function normalizeConfig(raw: Partial<LlmConfig> | undefined): Required<LlmConfig> {
  return {
    baseUrl: (raw?.baseUrl || DEFAULT_LLM.baseUrl).replace(/\/+$/, ''),
    apiKey: raw?.apiKey ?? '',
    model: raw?.model || DEFAULT_LLM.model,
    temperature: typeof raw?.temperature === 'number' ? raw.temperature : DEFAULT_LLM.temperature,
    maxTokens: typeof raw?.maxTokens === 'number' && raw.maxTokens > 0 ? raw.maxTokens : DEFAULT_LLM.maxTokens,
    fastModel: raw?.fastModel ?? '',
    timeoutMs: typeof raw?.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : DEFAULT_LLM.timeoutMs,
    contextTokens:
      typeof raw?.contextTokens === 'number' && raw.contextTokens > 0 ? raw.contextTokens : DEFAULT_LLM.contextTokens,
  };
}

/**
 * Pulls the human-readable message out of a provider's error body, so an auth
 * failure reads as「厂商返回：Invalid credential」instead of a raw JSON dump.
 * Covers OpenAI (`{error:{message}}`), OpenCode/Anthropic
 * (`{error:{type,message}}` 与 `{type,error:{message}}`), and plain text / HTML.
 */
export function providerMessage(body: string): string {
  const text = (body ?? '').trim();
  if (text === '') return '';
  try {
    const found = digMessage(JSON.parse(text) as unknown);
    if (found !== '') return found.length > 300 ? found.slice(0, 300) : found;
  } catch {
    // Not JSON (HTML error page / plain text) → fall back to a trimmed slice.
  }
  return text.slice(0, 300);
}

function digMessage(payload: unknown, depth = 0): string {
  if (depth > 3 || !payload || typeof payload !== 'object') return '';
  const record = payload as Record<string, unknown>;
  for (const key of ['error', 'message', 'detail']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (value && typeof value === 'object') {
      const nested = digMessage(value, depth + 1);
      if (nested !== '') return nested;
    }
  }
  return '';
}

/**
 * Maps an HTTP failure into a stable `LlmError`. Exported so the mapping can be
 * unit-tested without a live provider.
 *
 * 402 is deliberately separated: per OpenCode's billing docs, paid requests fail
 * with 402 once the workspace balance hits zero (`Insufficient account funds`) or
 * when a Go limit is reached without Extra usage / an invoice is overdue. That is
 * a billing state, not a bad key, so the message must say so.
 */
export function readableHttpError(status: number, body: string, retryAfter: number | null = null): LlmError {
  const detail = providerMessage(body);
  const snippet = detail === '' ? '' : ` 厂商返回：${detail}`;
  if (status === 401 || status === 403) {
    return new LlmError(`LLM 认证失败（HTTP ${status}）：API Key 无效或无权访问该模型。${snippet}`, 'LLM_AUTH', status);
  }
  if (status === 402) {
    return new LlmError(
      `LLM 账户余额或套餐额度不足（HTTP 402）：API Key 本身有效，是计费状态被拒——请在服务商控制台确认订阅是否生效、额度是否用尽、余额是否为零。${snippet}`,
      'LLM_PAYMENT',
      status,
    );
  }
  if (status === 404) {
    return new LlmError(`LLM 接口不存在（HTTP 404）：请检查 baseUrl 与模型名。${snippet}`, 'LLM_NOT_FOUND', status);
  }
  if (status === 429) {
    return new LlmError(`LLM 触发限流（HTTP 429）：请稍后重试或更换模型。${snippet}`, 'LLM_RATE_LIMIT', status, retryAfter);
  }
  if (status >= 500) {
    return new LlmError(`LLM 上游错误（HTTP ${status}）：${snippet}`, 'LLM_UPSTREAM', status, retryAfter);
  }
  return new LlmError(`LLM 请求失败（HTTP ${status}）：${snippet}`, 'LLM_HTTP', status);
}

/** Usage block of one response; every field is optional because providers differ. */
interface LlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number } | null;
  reasoning_tokens?: number;
  /** OpenAI / OpenCode: `prompt_tokens_details.cached_tokens`. */
  prompt_tokens_details?: { cached_tokens?: number } | null;
  /** DeepSeek: explicit hit/miss split of `prompt_tokens`. */
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  /** Anthropic-style gateways. */
  cache_read_input_tokens?: number;
}

function reportedTokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function reportedCachedTokens(usage: LlmUsage | null | undefined): number | null {
  return reportedTokenCount(usage?.prompt_tokens_details?.cached_tokens) ??
    reportedTokenCount(usage?.prompt_cache_hit_tokens) ??
    reportedTokenCount(usage?.cache_read_input_tokens);
}

export function cachedTokensFromUsage(usage: LlmUsage | null | undefined): number {
  return reportedCachedTokens(usage) ?? 0;
}

interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: LlmUsage | null;
  model?: string;
  error?: { message?: string };
}

export const APP_USER_AGENT = 'ai-investment-advisor/0.1';

/**
 * Headers for every outbound LLM call.
 *
 * Two custom headers are deliberate:
 * - `user-agent`：各网关都要求客户端表明身份（而不是伪装成某个 SDK / HTTP 库）。
 * - `x-opencode-session`：OpenCode（Console 与 Go 订阅）要求同一轮对话带上稳定的
 *   会话 ID，用于路由与 prompt 缓存优化；见 opencode.ai/v2/docs/console/go
 *   「Identify itself with its own user agent / Send a stable session ID」。
 *   其它厂商不需要这个头，因此只在 opencode.ai 域名上发送。
 */
export function providerHeaders(baseUrl: string, apiKey: string, sessionId: string): Record<string, string> {
  const headers: Record<string, string> = { 'user-agent': APP_USER_AGENT };
  if (apiKey.trim() !== '') headers.authorization = `Bearer ${apiKey.trim()}`;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) headers['x-opencode-session'] = sessionId;
  } catch {
    // Malformed baseUrl: the caller surfaces a readable error on the fetch itself.
  }
  return headers;
}

export function createLlmClient(
  configInput: Partial<LlmConfig> | undefined,
  logger?: LoggerLike,
  sessionId: string = globalThis.crypto.randomUUID(),
): LlmClient {
  const config = normalizeConfig(configInput);

  /**
   * One abort scope per logical LLM request. It links the caller's `signal` (user
   * cancel / SSE disconnect), the per-request timeout and the `fetch` abort in a
   * single `AbortController`.
   *
   * The scope must outlive `sendHttp`: a streamed answer is read long after the
   * response headers arrive, so aborting must still interrupt the body read.
   * `dispose()` therefore runs in a `finally` around the whole request.
   */
  interface HttpScope {
    readonly signal: AbortSignal;
    httpAttempts: number;
    reserveAttempt?: ChatRequest['reserveAttempt'];
    /** True when the *caller* aborted (as opposed to our own timeout). */
    externalAborted(): boolean;
    timeout(): 'request' | 'idle' | 'total' | null;
    progress(): void;
    finish(): void;
    dispose(): void;
  }

  function createHttpScope(external?: AbortSignal, allowActiveStream = false): HttpScope {
    const controller = new AbortController();
    let timeout: ReturnType<HttpScope['timeout']> = null;
    const deadline = Date.now() + config.timeoutMs * 2;
    const expire = (kind: NonNullable<typeof timeout>): void => {
      timeout = kind;
      controller.abort(new Error('timeout'));
    };
    let timer = setTimeout(() => expire('request'), config.timeoutMs);
    const onAbort = (): void => controller.abort(external?.reason);
    external?.addEventListener('abort', onAbort, { once: true });
    if (external?.aborted) controller.abort(external.reason);
    return {
      signal: controller.signal,
      httpAttempts: 0,
      externalAborted: () => external?.aborted === true,
      timeout: () => timeout,
      progress: () => {
        if (!allowActiveStream || controller.signal.aborted) return;
        clearTimeout(timer);
        const remaining = deadline - Date.now();
        if (remaining <= 0) expire('total');
        else timer = setTimeout(() => expire(remaining <= config.timeoutMs ? 'total' : 'idle'),
          Math.min(config.timeoutMs, remaining));
      },
      finish: () => clearTimeout(timer),
      dispose: () => {
        clearTimeout(timer);
        external?.removeEventListener('abort', onAbort);
      },
    };
  }

  /** Normalizes every aborted/failed request into a stable `LlmError`. */
  function toAbortError(error: unknown, scope: HttpScope): LlmError | null {
    if (scope.externalAborted()) return new LlmError(LLM_ABORTED_MESSAGE, LLM_ABORTED_CODE);
    const timeout = scope.timeout();
    if (timeout) {
      const detail = timeout === 'total' ? `流式生成达到总时限 ${config.timeoutMs * 2} ms` :
        timeout === 'idle' ? `连续 ${config.timeoutMs} ms 无新输出` : `${config.timeoutMs} ms`;
      return new LlmError(`LLM 请求超时（${detail}）`, 'LLM_TIMEOUT');
    }
    if (error instanceof LlmError) return error.code === LLM_ABORTED_CODE ? error : null;
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return new LlmError(LLM_ABORTED_MESSAGE, LLM_ABORTED_CODE);
    }
    return null;
  }

  /** Retries for transient upstream failures (429/5xx/network). */
  const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

  function isRetryable(error: unknown, scope: HttpScope): boolean {
    if (scope.externalAborted() || scope.timeout()) return false;
    if (error instanceof LlmError) {
      if (error.code === LLM_ABORTED_CODE) return false;
      if (typeof error.status === 'number') return RETRYABLE_STATUSES.has(error.status);
      return error.code === 'LLM_NETWORK';
    }
    return false;
  }

  /** `Retry-After` (seconds or HTTP date), capped so a hostile header cannot stall us. */
  function retryAfterMs(response: Response): number | null {
    const raw = response.headers.get('retry-after');
    if (!raw) return null;
    const seconds = Number.parseFloat(raw);
    if (Number.isFinite(seconds)) return Math.min(Math.max(0, seconds) * 1000, 30_000);
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), 30_000);
    return null;
  }

  /** Sleeps, but wakes immediately (and throws) when the request is cancelled. */
  function backoffSleep(ms: number, scope: HttpScope): Promise<void> {
    return new Promise((resolve, reject) => {
      if (scope.signal.aborted) return reject(toAbortError(scope.signal.reason, scope));
      const timer = setTimeout(() => {
        scope.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(toAbortError(scope.signal.reason, scope) ?? new LlmError(LLM_ABORTED_MESSAGE, LLM_ABORTED_CODE));
      };
      scope.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function sendHttp(payload: Record<string, unknown>, stream: boolean, scope: HttpScope): Promise<Response> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= LLM_MAX_RETRIES; attempt += 1) {
      const stop = scope.reserveAttempt?.();
      if (stop) throw new LlmError(stop, 'LLM_PIPELINE_BUDGET');
      try {
        scope.httpAttempts += 1;
        const response = await fetch(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: stream ? 'text/event-stream' : 'application/json',
            ...providerHeaders(config.baseUrl, config.apiKey, sessionId),
          },
          body: JSON.stringify(payload),
          signal: scope.signal,
        });
        if (!response.ok) {
          const body = await response.text().catch(() => '');
          const retryAfter = retryAfterMs(response);
          const httpError = readableHttpError(response.status, body, retryAfter);
          // 429 / 5xx are transient: retry with backoff (honouring Retry-After).
          if (RETRYABLE_STATUSES.has(response.status) && attempt < LLM_MAX_RETRIES) {
            const wait = retryAfter ?? Math.round(LLM_RETRY_BASE_MS * 2 ** attempt * (1 + Math.random() * 0.3));
            logger?.warn?.(
              `LLM ${response.status}（第 ${attempt + 1}/${LLM_MAX_RETRIES} 次重试），${wait}ms 后重试：${httpError.message.slice(0, 120)}`,
            );
            lastError = httpError;
            await backoffSleep(wait, scope);
            continue;
          }
          throw httpError;
        }
        return response;
      } catch (error) {
        if (error instanceof LlmError && error.code === LLM_ABORTED_CODE) throw error;
        const abortError = toAbortError(error, scope);
        if (abortError) throw abortError;
        const normalized =
          error instanceof LlmError
            ? error
            : new LlmError(
                `无法连接 LLM（${config.baseUrl}）：${error instanceof Error ? error.message : String(error)}`,
                'LLM_NETWORK',
              );
        lastError = normalized;
        if (!isRetryable(normalized, scope) || attempt >= LLM_MAX_RETRIES) throw normalized;
        const wait = Math.round(LLM_RETRY_BASE_MS * 2 ** attempt * (1 + Math.random() * 0.3));
        logger?.warn?.(`LLM 请求失败（第 ${attempt + 1}/${LLM_MAX_RETRIES} 次重试），${wait}ms 后重试：${normalized.message.slice(0, 120)}`);
        await backoffSleep(wait, scope);
      }
    }
    throw lastError instanceof LlmError
      ? lastError
      : new LlmError('LLM 请求失败（已重试）', 'LLM_NETWORK');
  }

  /**
   * Per-request inference metrics: `firstToken()` fires once when the first
   * streamed delta lands (TTFT), `done()` when the request settles (usage +
   * generation speed). Both are best-effort: a throwing consumer must never
   * break a run, so the calls are wrapped.
   */
  interface MetricsTracker {
    firstToken(model?: string): void;
    firstText(): void;
    resetUsage(): void;
    recordUsage(usage: LlmUsage): void;
    done(model: string): LlmRequestMetrics;
    observation(result: ChatResult | undefined, errorCode: string | null, httpAttempts: number): LlmRequestObservation;
  }

  function createMetricsTracker(
    onMetrics: ChatRequest['onMetrics'],
    fallbackModel: string,
  ): MetricsTracker {
    const startedAt = Date.now();
    let ttftMs: number | null = null;
    let firstTextMs: number | null = null;
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let cachedTokens: number | null = null;
    let reasoningTokens: number | null = null;
    const cacheCount = () => cachedTokens === null || promptTokens === null
      ? cachedTokens
      : Math.min(cachedTokens, promptTokens);
    const emit = (metrics: LlmRequestMetrics): void => {
      try {
        onMetrics?.(metrics);
      } catch (error) {
        logger?.warn?.(`metrics sink threw: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    return {
      firstText() {
        firstTextMs ??= Date.now() - startedAt;
      },
      resetUsage() {
        promptTokens = completionTokens = cachedTokens = reasoningTokens = null;
      },
      recordUsage(usage) {
        promptTokens = reportedTokenCount(usage.prompt_tokens) ?? promptTokens;
        completionTokens = reportedTokenCount(usage.completion_tokens) ?? completionTokens;
        cachedTokens = reportedCachedTokens(usage) ?? cachedTokens;
        reasoningTokens = reportedTokenCount(usage.completion_tokens_details?.reasoning_tokens) ??
          reportedTokenCount(usage.reasoning_tokens) ?? reasoningTokens;
      },
      observation(result, errorCode, httpAttempts) {
        return { model: result?.model || fallbackModel, promptTokens, completionTokens, cachedTokens: cacheCount(),
          reasoningTokens, ttftMs, firstTextMs, latencyMs: result?.latencyMs ?? Date.now() - startedAt,
          httpAttempts, finishReason: result?.finishReason ?? null, errorCode };
      },
      firstToken(model?: string): void {
        if (ttftMs !== null) return;
        ttftMs = Date.now() - startedAt;
        emit({
          phase: 'first-token',
          model: model || fallbackModel,
          ttftMs,
          latencyMs: null,
          promptTokens: 0,
          completionTokens: 0,
          cachedTokens: 0,
          tokensPerSecond: null,
        });
      },
      done(model): LlmRequestMetrics {
        const latencyMs = Date.now() - startedAt;
        // Speed is measured from the first token, i.e. pure generation time.
        const generationMs = ttftMs === null ? latencyMs : Math.max(1, latencyMs - ttftMs);
        const metrics: LlmRequestMetrics = {
          phase: 'done',
          model: model || fallbackModel,
          ttftMs,
          latencyMs,
          promptTokens: promptTokens ?? 0,
          completionTokens: completionTokens ?? 0,
          cachedTokens: promptTokens === null ? 0 : (cacheCount() ?? 0),
          cacheReported: cachedTokens !== null && promptTokens !== null,
          tokensPerSecond:
            completionTokens ? Math.round((completionTokens / (generationMs / 1000)) * 10) / 10 : null,
        };
        emit(metrics);
        return metrics;
      },
    };
  }

  /**
   * Whether an assistant message's thinking trace is echoed back to the provider.
   *
   * Starts `true` because the failure we have actually seen in production is the
   * DeepSeek-style *requirement*; a provider that rejects the field flips it off
   * for the rest of this client (i.e. the rest of this run).
   */
  let echoReasoning = true;

  // Cache provider capabilities for this client (one run), not across providers.
  let plainOnly = false;
  async function chat(request: ChatRequest): Promise<ChatResult> {
    if (!config.apiKey) throw new LlmError(NOT_CONFIGURED_MESSAGE, 'NOT_CONFIGURED', 400);
    const model = request.model || config.model;
    const tracker = createMetricsTracker(request.onMetrics, model);

    // One deadline for all transport retries, format negotiation and empty responses.
    const scope = createHttpScope(request.signal, request.allowActiveStream);
    scope.reserveAttempt = request.reserveAttempt;
    const exchange = async (): Promise<ChatResult> => {
      const attempt = async (plain: boolean, messages: LlmMessage[]): Promise<ChatResult> => {
        tracker.resetUsage();
        const payload: Record<string, unknown> = {
          model,
          messages: echoReasoning ? messages : stripReasoningContent(messages),
          temperature: request.temperature ?? config.temperature,
          max_tokens: request.maxTokens ?? config.maxTokens,
        };
        if (request.cacheKey && (process.env.AIA_PROMPT_CACHE_KEY === '1' ||
            (process.env.AIA_PROMPT_CACHE_KEY !== '0' && /^https:\/\/api\.openai\.com(?:\/|$)/i.test(config.baseUrl)))) {
          payload.prompt_cache_key = request.cacheKey;
        }
        if (request.tools && request.tools.length > 0) {
          payload.tools = request.tools;
          payload.tool_choice = 'auto';
        }
        try {
          return plain
            ? await plainChat(request, payload, model, scope, tracker)
            : await streamChat(request, payload, model, scope, tracker);
        } catch (error) {
          // The scope keeps `request.signal` wired for the whole exchange, including
          // the streamed body read (P0-2: cancel must stop a running answer).
          throw toAbortError(error, scope) ?? error;
        }
      };

      /** Only these shapes are worth a second network round trip (unchanged policy). */
      const retryable = (error: unknown): boolean =>
        error instanceof LlmError && (error.status === 400 || error.status === 422);

      /**
       * One logical attempt: stream first, then fall back to non-streaming on a
       * 400-class failure, flipping the thinking-trace echo flag if the vendor's
       * complaint is about `reasoning_content`.
       */
      const attemptOnce = async (messages: LlmMessage[]): Promise<ChatResult> => {
        try {
          return await attempt(plainOnly, messages);
        } catch (error) {
          if (!retryable(error)) throw error;

          const flipped = reasoningEchoFix(error, echoReasoning, messages);
          if (flipped !== null) {
            echoReasoning = flipped;
            logger?.warn?.(
              `llm reasoning_content mismatch, retrying with echoReasoning=${flipped}`,
              error instanceof Error ? error.message : String(error),
            );
            return await attempt(plainOnly, messages);
          }

          if (plainOnly || !(error instanceof LlmError) || !/stream|流式/i.test(error.message)) throw error;
          plainOnly = true;
          // A provider rejecting stream_options must not charge an extra round trip every turn.
          logger?.warn?.(
            'llm stream failed, retrying without streaming',
            error instanceof Error ? error.message : String(error),
          );
          return await attempt(true, messages);
        }
      };

      /**
       * An empty completion (no content **and** no tool calls) is almost always a
       * gateway hiccup rather than a real answer: production saw a 129k-token
       * advice stage die on one blank turn, losing the whole batch. Retry it a
       * bounded number of times before giving up.
       */
      let emptyRetries = 0;
      for (;;) {
        try {
          return await attemptOnce(request.messages);
        } catch (error) {
          if (isEmptyResponse(error) && emptyRetries < LLM_MAX_EMPTY_RETRIES) {
            emptyRetries += 1;
            logger?.warn?.(
              `llm returned an empty response, retrying (${emptyRetries}/${LLM_MAX_EMPTY_RETRIES})`,
              error instanceof Error ? error.message : String(error),
            );
            await backoffSleep(LLM_EMPTY_RETRY_BASE_MS * emptyRetries, scope);
            continue;
          }
          throw error;
        }
      }
    };
    let result: ChatResult | undefined;
    let errorCode: string | null = null;
    try {
      result = await exchange();
      return result;
    } catch (error) {
      errorCode = error instanceof LlmError ? error.code : 'LLM_UNEXPECTED';
      throw error;
    } finally {
      scope.dispose();
      try {
        request.onRequestComplete?.(tracker.observation(result, errorCode, scope.httpAttempts));
      } catch (error) {
        logger?.warn?.(`inference observer threw: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async function streamChat(
    request: ChatRequest,
    payload: Record<string, unknown>,
    model: string,
    scope: HttpScope,
    tracker: MetricsTracker,
  ): Promise<ChatResult> {
    const response = await sendHttp(
      { ...payload, stream: true, stream_options: { include_usage: true } },
      true,
      scope,
    );
    if (response.headers.get('content-type')?.includes('application/json')) {
      return plainChat(request, payload, model, scope, tracker, response);
    }
    if (!response.body) throw new LlmError('LLM 返回了空响应', 'LLM_EMPTY');

    let content = '';
    let reasoning = '';
    let finishReason = '';
    let resolvedModel = model;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let ended = false;
    // Give the gateway a short window to send usage and [DONE] after its terminal choice.
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      stream: for (;;) {
        const { done, value } = await reader.read();
        buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const payloadText = line.slice(5).trim();
          if (payloadText === '[DONE]') {
            ended = true;
            // Gateways may keep the socket open after the final SSE event.
            void reader.cancel().catch(() => undefined);
            break stream;
          }
          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(payloadText) as StreamChunk;
          } catch {
            continue;
          }
          if (chunk.error?.message) throw new LlmError(`LLM 流式响应错误：${chunk.error.message}`, 'LLM_STREAM');
          if (chunk.model) resolvedModel = chunk.model;
          if (chunk.usage) tracker.recordUsage(chunk.usage);
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
            scope.finish();
            finishTimer ??= setTimeout(() => { void reader.cancel().catch(() => undefined); }, 1000);
          }
          const delta = choice.delta;
          if (!delta) continue;
          if (!finishReason && (delta.content || delta.reasoning_content || delta.tool_calls?.some(call =>
            call.function?.name || call.function?.arguments))) scope.progress();
          // Thinking models stream the trace before any content: it counts as the
          // first token for TTFT, and must be kept so the next tool-loop turn can
          // hand it back (see `LlmMessage.reasoning_content`).
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            tracker.firstToken(resolvedModel);
            reasoning += delta.reasoning_content;
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            // TTFT: measured on the first token of this request, not on headers.
            tracker.firstToken(resolvedModel);
            tracker.firstText();
            content += delta.content;
            request.onDelta?.(delta.content);
          }
          if ((delta.tool_calls?.length ?? 0) > 0) tracker.firstToken(resolvedModel);
          for (const call of delta.tool_calls ?? []) {
            const index = call.index ?? toolAcc.size;
            const current = toolAcc.get(index) ?? { id: '', name: '', args: '' };
            if (call.id) current.id = call.id;
            if (call.function?.name) current.name += call.function.name;
            if (call.function?.arguments) current.args += call.function.arguments;
            toolAcc.set(index, current);
          }
        }
        if (done) break;
      }
    } catch (error) {
      if (!finishReason || scope.signal.aborted || error instanceof LlmError) throw error;
    } finally {
      clearTimeout(finishTimer);
    }

    // A clean TCP EOF alone is not a completion: proxy timeouts can leave valid-looking
    // partial prose or function arguments. A finish reason or [DONE] is sufficient.
    if (!ended && !finishReason && (content.trim() || reasoning || toolAcc.size)) {
      throw new LlmError('LLM 流式连接提前中断，未收到结束标记', 'LLM_STREAM');
    }
    const toolCalls: LlmToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, value]) => value.name)
      .map(([index, value], order) => ({
        id: value.id || `call_${index}_${order}`,
        type: 'function',
        function: { name: value.name, arguments: value.args || '{}' },
      }));

    if (!content.trim() && !toolCalls.length && !isIncompleteFinish(finishReason)) {
      throw new LlmError('LLM 返回了空响应', 'LLM_EMPTY');
    }
    const metrics = tracker.done(resolvedModel);
    return {
      content,
      reasoningContent: reasoning,
      toolCalls,
      promptTokens: metrics.promptTokens,
      completionTokens: metrics.completionTokens,
      cachedTokens: metrics.cachedTokens,
      ttftMs: metrics.ttftMs,
      latencyMs: metrics.latencyMs ?? 0,
      finishReason: finishReason || 'stop',
      model: resolvedModel,
      streamed: true,
    };
  }

  async function plainChat(
    request: ChatRequest,
    payload: Record<string, unknown>,
    model: string,
    scope: HttpScope,
    tracker: MetricsTracker,
    received?: Response,
  ): Promise<ChatResult> {
    const response = received ?? await sendHttp(payload, false, scope);
    const json = (await response.json()) as {
      choices?: Array<{
        message?: { content?: string | null; tool_calls?: LlmToolCall[]; reasoning_content?: string | null };
        finish_reason?: string;
      }>;
      usage?: LlmUsage;
      model?: string;
      error?: { message?: string };
    };
    if (json.usage) tracker.recordUsage(json.usage);
    if (json.error?.message) throw new LlmError(`LLM 返回错误：${json.error.message}`, 'LLM_HTTP');
    const choice = json.choices?.[0];
    const content = choice?.message?.content ?? '';
    const reasoning = choice?.message?.reasoning_content ?? '';
    const toolCalls = choice?.message?.tool_calls ?? [];
    // Same contract as the streamed path: a completion with neither prose nor a
    // tool call is a gateway hiccup. This path used to *return* it happily, and
    // the loop then reported it as「达到最大推理轮次」 (production: an
    // auto-resumed run was blamed for a turn cap after its only turn came back
    // empty through the non-streaming fallback).
    if (!content.trim() && !toolCalls.length && !isIncompleteFinish(choice?.finish_reason)) {
      throw new LlmError('LLM 返回了空响应', 'LLM_EMPTY');
    }
    if (content) {
      tracker.firstText();
      request.onDelta?.(content);
    }
    const metrics = tracker.done(json.model ?? model);
    return {
      content,
      reasoningContent: reasoning,
      toolCalls,
      promptTokens: metrics.promptTokens,
      completionTokens: metrics.completionTokens,
      cachedTokens: metrics.cachedTokens,
      ttftMs: metrics.ttftMs,
      latencyMs: metrics.latencyMs ?? 0,
      finishReason: choice?.finish_reason ?? 'stop',
      model: json.model ?? model,
      streamed: false,
    };
  }

  async function ping(): Promise<{ ok: boolean; model: string; latencyMs: number; message: string }> {
    const started = Date.now();
    if (!config.apiKey) {
      return { ok: false, model: config.model, latencyMs: 0, message: NOT_CONFIGURED_MESSAGE };
    }
    try {
      const scope = createHttpScope();
      try {
        const result = await plainChat(
          { messages: [{ role: 'user', content: 'ping' }] },
          { model: config.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, temperature: 0 },
          config.model,
          scope,
          createMetricsTracker(undefined, config.model),
        );
        return {
          ok: true,
          model: result.model,
          latencyMs: Date.now() - started,
          message: `连接成功（${result.model}）`,
        };
      } finally {
        scope.dispose();
      }
    } catch (error) {
      return {
        ok: false,
        model: config.model,
        latencyMs: Date.now() - started,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    isConfigured: () => config.apiKey.trim().length > 0,
    config: () => config,
    chat,
    ping,
  };
}
