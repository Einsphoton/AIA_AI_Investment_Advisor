import { seedResearch } from './research-fixture.js';
/**
 * 续跑预算 + 「轮次用尽后的收尾」回归测试（owner: agent-engine）。
 *
 * 生产事故：定时流水线的某个阶段失败后由 `services/scheduler.ts` 自动续跑，续跑却
 * 反复报「达到最大推理轮次（8）仍未给出最终结论，请重试或缩小分析范围。」——
 * 轨迹完整、模型也一直在正常调用工具，只是 **8 轮新预算** 不够跑完剩下的阶段，
 * 而循环在预算耗尽时既不会强制作答、也没有把失败原因说清楚。
 *
 * 本文件用一个进程内假 LLM 走真实的 `createLlmClient` → `fetch` → SSE 路径（与
 * `agent-cancel.test.ts` 同构），锁定三件事：
 *
 *  1. 续跑默认预算 = 全新运行的预算（`AGENT_MAX_TURNS`），不再是 8 轮；
 *  2. 轮次真的用尽时，循环追加**一次不带工具的收尾调用**，把「报错」变成「有结论」；
 *  3. 非流式回退路径返回空结论时，错误文案必须说明「空结论」，不得谎报轮次上限。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGENT_MAX_TOOL_CALLS_PER_TURN, AGENT_MAX_TURNS, CRISIS_THRESHOLDS, LLM_MAX_RETRIES, type AgentEvent } from '@aia/shared';

import { createRepo } from '../src/db/repo.js';
import { runAgent } from '../src/agent/loop.js';
import { createAgent } from '../src/agent/runtime.js';
import { countMessagesTokens } from '../src/agent/context.js';
import { createLlmClient, type LlmMessage, type LlmToolSchema } from '../src/agent/llm.js';
import { clearHttpCache } from '../src/datasources/http.js';
import { runAdvice, runFullPipeline } from '../src/services/advice.js';
import { CRISIS_SNAPSHOT_KV_KEY } from '../src/services/crisis.js';
import { refreshIpoOffers } from '../src/services/ipo.js';
import { readBook } from '../src/services/paper.js';
import type { AgentDeps, LoggerLike } from '../src/types/agent.js';
import type { Repo } from '../src/types/repo.js';

const FINAL_TEXT = '【收尾结论】基于已获取的数据给出最终结论。';

const silentLogger: LoggerLike = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

interface FakeRequest {
  requestNo: number;
  body: Record<string, unknown>;
}

interface FakeLlm {
  baseUrl: string;
  requests: () => number;
  stop: () => Promise<void>;
}

function sseHeaders(res: http.ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
}

/** One streamed assistant message: text (optional) + one unknown tool call. */
function writeToolCallTurn(res: http.ServerResponse, text = ''): void {
  sseHeaders(res);
  if (text) {
    res.write(`data: ${JSON.stringify({ model: 'fake-model', choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`);
  }
  res.write(
    `data: ${JSON.stringify({
      model: 'fake-model',
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'no_such_tool_xyz', arguments: '{"a":1}' } },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      model: 'fake-model',
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 11, completion_tokens: 5 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

/** One streamed assistant message with text only (the run converges). */
function writeTextTurn(res: http.ServerResponse, text: string): void {
  sseHeaders(res);
  res.write(`data: ${JSON.stringify({ model: 'fake-model', choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      model: 'fake-model',
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 5 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeCalls(res: http.ServerResponse, turn: number, calls: [string, object][]): void {
  const tool_calls = calls.map(([name, args], i) => ({ id: `call-${turn}-${i}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] }));
}

async function startFakeLlm(handle: (request: FakeRequest, res: http.ServerResponse) => void): Promise<FakeLlm> {
  let count = 0;
  const server = http.createServer((request, res) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      count += 1;
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        body = {};
      }
      handle({ requestNo: count, body }, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake LLM failed to bind a port');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests: () => count,
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function tempRepo(baseUrl: string): { repo: Repo; deps: AgentDeps; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-turn-cap-'));
  const repo = createRepo(path.join(dir, 'advisor.db'));
  repo.migrate();
  repo.saveSettings({
    llm: { baseUrl, apiKey: 'test-key', model: 'fake-model', timeoutMs: 60_000, contextTokens: 48_000 },
  });
  return { repo, dir, deps: { getRepo: () => repo, logger: silentLogger, dataDir: dir, providerKeys: {} } };
}

function closeAndRemove(repo: Repo, dir: string): void {
  try {
    repo.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* temp dir left behind: harmless */
  }
}

/**
 * Seeds a failed pipeline run whose transcript stops in the middle of a tool loop
 * — exactly what `failStaleRuns` leaves behind after a process restart.
 */
function seedInterruptedRun(repo: Repo, id: string, kind: 'custom' | 'watchlist-analysis' = 'custom'): string {
  const now = new Date().toISOString();
  repo.createRun({ id, kind, status: 'error', target: null, title: 'AI 标的分析', startedAt: now });
  const rows: Array<[string, 'system' | 'user' | 'assistant' | 'tool', string, string | null, string | null]> = [
    ['system', 'system', '原始 system 提示词', null, null],
    ['user', 'user', '原始目标：分析全部持仓与候选标的。', null, null],
    [
      'assistant',
      'assistant',
      '',
      JSON.stringify([
        { id: 'call_prev', type: 'function', function: { name: 'no_such_tool_xyz', arguments: '{"a":1}' } },
      ]),
      null,
    ],
    ['tool', 'tool', '工具结果', null, 'call_prev'],
  ];
  rows.forEach(([id2, role, content, toolCalls, toolCallId], index) => {
    repo.addRunMessage({
      id: id2,
      runId: id,
      index,
      role,
      content,
      toolCalls,
      toolCallId,
      name: role === 'tool' ? 'no_such_tool_xyz' : null,
      reasoningContent: null,
      createdAt: now,
    });
  });
  return id;
}

test('续跑默认预算与全新运行一致（不再只有 8 轮）', { timeout: 30_000 }, async () => {
  const fake = await startFakeLlm((_request, res) => writeTextTurn(res, '续跑完成'));
  const { deps, repo, dir } = tempRepo(fake.baseUrl);
  try {
    const sourceRunId = seedInterruptedRun(repo, 'aaaaaaaa-1111-2222-3333-444444444444');
    const events: AgentEvent[] = [];
    const run = await runAgent(deps, {
      kind: 'custom',
      title: 'AI 标的分析',
      goal: '',
      resumeRunId: sourceRunId,
      sink: (event) => events.push(event),
    });

    const firstProgress = events.find((event) => event.type === 'progress');
    assert.ok(firstProgress && firstProgress.type === 'progress');
    if (firstProgress && firstProgress.type === 'progress') {
      assert.equal(
        firstProgress.total,
        AGENT_MAX_TURNS,
        '续跑必须拿到与全新运行相同的轮次预算（8 轮跑不完剩下的流水线阶段）',
      );
    }
    assert.equal(run.status, 'done');
    assert.match(run.summary, /续跑完成/);
  } finally {
    await fake.stop();
    closeAndRemove(repo, dir);
  }
});

test('轮次用尽后追加一次不带工具的收尾调用：run 以结论结束而不是报错', { timeout: 60_000 }, async () => {
  // 有工具（正常推理）→ 一直要求调用工具；没有工具（收尾调用）→ 给出结论。
  const fake = await startFakeLlm(({ body }, res) => {
    const tools = body.tools;
    if (Array.isArray(tools) && tools.length > 0) writeToolCallTurn(res);
    else writeTextTurn(res, FINAL_TEXT);
  });
  const { deps, repo, dir } = tempRepo(fake.baseUrl);
  try {
    const sourceRunId = seedInterruptedRun(repo, 'bbbbbbbb-1111-2222-3333-444444444444');
    const run = await runAgent(deps, {
      kind: 'custom',
      title: 'AI 标的分析',
      goal: '',
      resumeRunId: sourceRunId,
      maxTurns: 2,
    });

    assert.equal(run.status, 'done', `收尾调用应把失败变成有结论的运行（error=${run.error ?? ''}）`);
    assert.equal(run.error, null);
    assert.match(run.summary, new RegExp(FINAL_TEXT));
    assert.match(run.summary, /已用尽推理预算（2\/2 轮）/, '收尾结论必须标注它是在预算用尽后得出的');

    const steps = repo.listSteps(run.id);
    assert.ok(
      steps.some((step) => /收尾|强制作答/.test(step.label)),
      `活动页要能看到这次收尾调用，实际步骤：${steps.map((step) => step.label).join('、')}`,
    );
    // 收尾调用确实发生过：2 轮工具循环 + 1 次收尾。
    assert.equal(fake.requests(), 3);
  } finally {
    await fake.stop();
    closeAndRemove(repo, dir);
  }
});

test('非流式回退拿到空结论时报「空响应」，不得谎报达到轮次上限', { timeout: 30_000 }, async () => {
  const fake = await startFakeLlm(({ body }, res) => {
    if (body.stream === true) {
      // 网关不支持流式：客户端会退回非流式（plainChat）。
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'streaming not supported' } }));
      return;
    }
    // 非流式成功但正文为空、且没有工具调用 —— 旧代码会把它当成「达到轮次上限」。
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'fake-model',
        choices: [{ message: { content: null, tool_calls: [] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 0 },
      }),
    );
  });
  const { deps, repo, dir } = tempRepo(fake.baseUrl);
  try {
    const run = await runAgent(deps, { kind: 'custom', title: '空结论测试', goal: '请分析', maxTurns: 2 });
    assert.equal(run.status, 'error');
    assert.doesNotMatch(run.error ?? '', /达到最大推理轮次/, '空结论不是轮次上限，不能谎报');
    assert.match(run.error ?? '', /空响应|空结论/);
  } finally {
    await fake.stop();
    closeAndRemove(repo, dir);
  }
});

test('收到 [DONE] 立即完成，不等网关关闭 SSE 连接', { timeout: 5000 }, async () => {
  const fake = await startFakeLlm((_request, res) => {
    sseHeaders(res);
    res.write('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const run = await runAgent(deps, { kind: 'custom', title: 'SSE', goal: 'test' });
    assert.equal(run.summary, 'OK');
    assert.equal(fake.requests(), 1);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('网关直接回 JSON 不重复请求；超过六条工具调用完整配对', async () => {
  let replies = 0;
  const fake = await startFakeLlm(({ requestNo, body }, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (requestNo === 1) {
      const tool_calls = Array.from({ length: 8 }, (_, i) => ({ id: `call_${i}`, type: 'function', function: { name: 'get_budget', arguments: JSON.stringify({ i }) } }));
      res.end(JSON.stringify({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] }));
    } else {
      replies = (body.messages as Array<{role:string}>).filter(m => m.role === 'tool').length;
      res.end(JSON.stringify({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }));
    }
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const run = await runAgent(deps, { kind: 'custom', title: '批量', goal: 'test' });
    assert.equal(run.status, 'done');
    assert.equal(replies, 8); assert.equal(fake.requests(), 2);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('连续两轮无新结果自动收尾，不拿工具调用前的文字当结论', async () => {
  const fake = await startFakeLlm(({ body }, res) => {
    if (body.tools) writeToolCallTurn(res, '准备读取');
    else writeTextTurn(res, '数据不足');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const run = await runAgent(deps, { kind: 'advice', title: '模拟', goal: 'test' });
    assert.equal(fake.requests(), 4);
    assert.equal(run.status, 'error');
    assert.match(run.summary, /数据不足/);
    assert.equal(repo.listAdvice().length, 0);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('确定性上下文 400 不重试，不因非流式降级重复付费', async () => {
  const fake = await startFakeLlm((_request, res) => { res.writeHead(400); res.end('context_length_exceeded'); });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const run = await runAgent(deps, { kind: 'custom', title: '超限', goal: 'test' });
    assert.equal(run.status, 'error'); assert.equal(fake.requests(), 1);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('断线续跑自动补齐遗失的工具结果，既不重放写入也不丢原始消息', async () => {
  let repaired = false;
  const fake = await startFakeLlm(({ body }, res) => {
    const messages = body.messages as Array<{ role: string; content: string; tool_call_id?: string }>;
    repaired = messages.some(m => m.role === 'tool' && m.tool_call_id === 'lost' && m.content.includes('执行结果未知'));
    writeTextTurn(res, '完成');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const id = seedInterruptedRun(repo, 'aaaaaaaa-ffff-ffff-ffff-000000000000');
    repo.addRunMessage({ id: 'lost', runId: id, index: 4, role: 'assistant', content: '',
      toolCalls: JSON.stringify([{ id: 'lost', type: 'function', function: { name: 'create_advice', arguments: '{}' } }]),
      toolCallId: null, name: null, reasoningContent: null, createdAt: new Date().toISOString() });
    const run = await runAgent(deps, { kind: 'custom', title: '模拟', goal: '', resumeRunId: id });
    assert.equal(run.status, 'done'); assert.ok(repaired);
    assert.equal(repo.listAdvice().length, 0);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('请求退避期间超时应为 LLM 超时而非用户取消，不重新打开超时窗口', async () => {
  const fake = await startFakeLlm((_request, res) => { res.writeHead(429, { 'Retry-After': '5' }); res.end('busy'); });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    repo.saveSettings({ llm: { timeoutMs: 150 } });
    const run = await runAgent(deps, { kind: 'custom', title: '超时', goal: 'test' });
    assert.match(run.error ?? '', /超时/); assert.equal(fake.requests(), 1);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('模拟决策超时后又遇到 429，冷却后继续同一轮，不重跑已完成的工具', async () => {
  const payloads: Record<string, unknown>[] = [];
  const fake = await startFakeLlm(({ requestNo, body }, res) => {
    payloads.push(body);
    if (requestNo === 1) return writeCalls(res, requestNo, [['list_assets', {}]]);
    if (requestNo === 2) return sseHeaders(res);
    if (requestNo <= 3 + LLM_MAX_RETRIES) {
      res.writeHead(429, { 'Retry-After': '0.01' });
      return res.end(JSON.stringify({ error: { message: 'The inference service is overloaded. Please try again later.' } }));
    }
    writeTextTurn(res, 'NO_ACTION 暂无满足条件的模拟单。');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    repo.saveSettings({ llm: { timeoutMs: 350 } });
    const run = await runAgent(deps, { kind: 'advice', title: '模拟决策', goal: '测试' });
    assert.equal(run.status, 'done', String(run.error));
    assert.equal(run.turns, 3);
    assert.equal(fake.requests(), 4 + LLM_MAX_RETRIES);
    assert.equal(run.steps.filter(step => step.toolName === 'list_assets').length, 1);
    assert.equal(run.steps.filter(step => step.label === '等待模型服务恢复' && step.status === 'done').length, 1);
    assert.match(run.steps.find(step => step.status === 'error')!.detail, /超时/);
    assert.deepEqual(payloads.at(-1), payloads[2], '续用包含超时恢复指令和已有工具回执的请求');
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('等待上游恢复时可取消，不再发出恢复请求', async () => {
  const fake = await startFakeLlm(({ requestNo }, res) => {
    res.writeHead(429, requestNo <= LLM_MAX_RETRIES ? { 'Retry-After': '0' } : {});
    res.end('busy');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  const controller = new AbortController();
  try {
    const run = await runAgent(deps, { kind: 'advice', title: '模拟决策', goal: '测试', signal: controller.signal,
      sink: (e) => {
        if (e.type === 'step' && e.step.label === '等待模型服务恢复' && e.step.status === 'running') controller.abort();
      },
    });
    assert.equal(run.error, '已取消');
    assert.equal(fake.requests(), 1 + LLM_MAX_RETRIES);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('最后一轮修正风控退单后，只有明确确认完整草稿才提交模拟账户', async (t) => {
  for (const confirmed of [true, false]) await t.test(confirmed ? '明确确认' : '普通结论不能代替确认', async () => {
    const quote = { code: '600001', market: 'CN', type: 'stock' };
    const order = { ...quote, action: 'buy', targetPrice: 30, reason: '核实报价 29 元',
      counterEvidence: '需求可能回落', invalidation: '收入下降时复核' };
    const prompts: Record<string, unknown>[] = [];
    const fake = await startFakeLlm(({ requestNo, body }, res) => {
      prompts.push(body);
      if (requestNo === 1) return writeCalls(res, requestNo, [['get_quote', quote], ['get_financials', quote]]);
      if (requestNo === 2) return writeCalls(res, requestNo, [['list_watchlist', {}]]);
      if (requestNo === 3) return writeCalls(res, requestNo, [['create_advice', { ...order, targetShares: 200 }], ['list_watchlist', {}]]);
      if (requestNo === 4) return writeCalls(res, requestNo, [['create_advice', { ...order, targetShares: 100 }]]);
      writeTextTurn(res, confirmed ? 'CONFIRM_DRAFTS' : '研究结束，请等待下一次复核。');
    });
    const { repo, dir, deps } = tempRepo(fake.baseUrl);
    const fetch = globalThis.fetch;
    try {
      seedResearch(repo);
      repo.saveSettings({ persona: 'balanced', budget: { ...repo.getSettings().budget, CN: 20_000 } });
      clearHttpCache();
      globalThis.fetch = (input, init) => String(input).startsWith(fake.baseUrl)
        ? fetch(input, init) : String(input).includes('reportName=')
        ? Promise.resolve(Response.json({ result: { data: [{ REPORT_DATE: new Date().toISOString().slice(0, 10),
            TOTAL_OPERATE_INCOME: 100, TOTAL_ASSETS: 200, NETCASH_OPERATE: 15 }] } }))
        : Promise.resolve(Response.json({ data: { f43: 2900, f57: quote.code, f58: '报价样本', f59: 2 } }));
      const run = await runAgent(deps, { kind: 'advice', title: '模拟决策', goal: '测试', maxTurns: 4 });
      assert.equal(run.turns, 4);
      assert.equal(fake.requests(), 5);
      for (const [i, prompt] of prompts.slice(1, 4).entries()) {
        assert.deepEqual(prompt.tools, prompts[0].tools, '收尾不替换工具目录');
        const prev = prompts[i].messages as LlmMessage[];
        assert.deepEqual((prompt.messages as LlmMessage[]).slice(0, prev.length), prev, '收尾提示只追加不移动');
      }
      assert.match((prompts[2].messages as LlmMessage[]).at(-1)!.content!, /仅允许 get_quote 和 create_advice/);
      assert.equal(run.steps.filter(step => step.toolName === 'list_watchlist').length, 1, '收尾阶段拒绝未开放的工具');
      assert.match(run.steps.find(step => step.toolName === 'create_advice' && step.status === 'error')!.detail, /单标的上限/);
      assert.equal(prompts[4].tools, undefined);
      assert.match((prompts[4].messages as LlmMessage[]).at(-1)!.content!, /"shares":100/);
      const orders = readBook(repo, 'balanced').orders;
      if (confirmed) {
        assert.equal(run.status, 'done', String(run.error));
        assert.deepEqual(orders.map(o => [o.code, o.shares, o.status]), [['600001', 100, 'pending']]);
        assert.match(run.summary, /已接收 1 条限价单/);
      } else {
        assert.match(run.error!, /未明确确认模拟草稿/);
        assert.equal(orders.length, 0);
      }
      assert.equal(repo.listAdvice().length + repo.listTransactions().length, 0);
    } finally {
      globalThis.fetch = fetch;
      clearHttpCache();
      await fake.stop();
      closeAndRemove(repo, dir);
    }
  });
});

test('空持仓、空期权研究与空打新范围保留运行记录，不请求模型', async () => {
  const fake = await startFakeLlm((_, res) => writeTextTurn(res, 'unexpected'));
  const { repo, deps, dir } = tempRepo(fake.baseUrl);
  try {
    for (const [kind, target] of [['asset-analysis','assets:0'], ['ipo-analysis','ipo:0'], ['option-advice','option:0']] as const) {
      const run = await runAgent(deps, { kind, target, title: '空范围', goal: '无可分析标的' });
      assert.equal(repo.getRun(run.id)?.status, 'done');
      assert.equal(run.turns, 0);
    }
    assert.equal(fake.requests(), 0);
  } finally { closeAndRemove(repo, dir); await fake.stop(); }
});

test('SSE 连接中途关闭时不能把半句当成最终答复', async () => {
  const fake = await startFakeLlm((_, res) => {
    sseHeaders(res);
    res.end('data: {"choices":[{"delta":{"content":"只完成了一半"},"finish_reason":null}]}\n\n');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const run = await runAgent(deps, { kind: 'advice', title: '中途断开', goal: '测试' });
    assert.equal(run.status, 'error');
    assert.match(run.error!, /提前中断/);
    repo.saveSettings({ persona: 'value' });
    const retry = await runAgent(deps, { kind: 'advice', title: '跨性格续跑', goal: '', resumeRunId: run.id });
    assert.match(retry.error!, /投资性格已变更/);
    assert.equal(fake.requests(), 2, '断流恢复仅重试一次，跨性格续跑不再请求模型');
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('阶段预取独立计时：不占推理轮次，空范围也保留轨迹，旧运行不虚构预取时间', async () => {
  const fake = await startFakeLlm((_request, res) => writeTextTurn(res, FINAL_TEXT));
  const { deps, repo, dir } = tempRepo(fake.baseUrl);
  try {
    const preparationStartedAt = Date.now() - 1234;
    const events: AgentEvent[] = [];
    const request = { kind: 'asset-analysis' as const, title: '测试计时', goal: '测试', preparationStartedAt };
    const run = await runAgent(deps, { ...request, sink: event => events.push(event) });
    assert.equal(run.turns, 1);
    assert.equal(run.steps[0].label, '数据预取与准备');
    assert.equal(run.steps[0].startedAt, new Date(preparationStartedAt).toISOString());
    assert.equal(run.steps[0].finishedAt, run.startedAt);
    assert.equal(run.steps[1].index, 1);
    assert.ok(events[1].type === 'step' && events[1].step.status === 'done');
    const empty = await runAgent(deps, { ...request, target: 'assets:0' });
    assert.equal(empty.turns, 0);
    assert.equal(empty.steps.length, 1);
    assert.deepEqual(empty.steps, repo.listSteps(empty.id));
    const legacy = await runAgent(deps, { ...request, preparationStartedAt: undefined, target: 'assets:0' });
    assert.equal(legacy.steps.length, 0);
    assert.equal(fake.requests(), 1);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('大批量工具返回经真实 Loop 压缩，普通推理和无工具收尾请求均不突破窗口', async () => {
  const requests: Record<string, unknown>[] = [];
  const fake = await startFakeLlm(({ body }, res) => {
    requests.push(body);
    if (requests.length % 2 === 0) return writeTextTurn(res, '分析结束');
    const tool_calls = Array.from({ length: 16 }, (_, i) => ({ id: `large_${i}`, type: 'function',
      function: { name: 'get_asset', arguments: JSON.stringify({ id: `a${i}` }) } }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] }));
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const now = new Date().toISOString();
    for (let i = 0; i < 16; i++) repo.createAsset({ id: `a${i}`, name: `测试${i}`, code: String(600000 + i),
      market: 'CN', type: 'stock', currency: 'CNY', source: 'manual', note: '持仓说明'.repeat(1300), price: 10,
      priceAt: now, prevClose: 10, dayChangePct: 0, spark: [], createdAt: now });
    for (const maxTurns of [2, 1]) {
      const goal = JSON.stringify({ 数据: '甲'.repeat(15000) });
      const run = await runAgent(deps, { kind: 'asset-analysis', goal, title: '大数据', maxTurns });
      assert.equal(run.status, 'done', String(run.error));
      const last = requests.at(-1)!;
      assert.equal(Boolean(last.tools), maxTurns === 2);
      const messages = last.messages as LlmMessage[];
      assert.equal(messages[1].content, goal);
      const replies = messages.filter(m => m.role === 'tool');
      assert.equal(replies.length, 16);
      assert.ok(replies.every(m => m.content?.includes('[已压缩]')));
      assert.ok(repo.listRunMessages(run.id).filter(m => m.role === 'tool').every(m => m.content.length > 5000));
    }
    assert.equal(requests.length, 4);
    for (const r of requests) {
      assert.equal(r.max_tokens, 8192);
      assert.ok(countMessagesTokens(r.messages as LlmMessage[], r.tools as LlmToolSchema[]) + Number(r.max_tokens) <= 48000);
    }
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('分批写回：漏项仅提醒一次，续跑按回执补齐，不重复写已完成持仓或越批写入', async () => {
  const prompts: LlmMessage[][] = [];
  const fake = await startFakeLlm(({ requestNo, body }, res) => {
    prompts.push(body.messages as LlmMessage[]);
    if (requestNo !== 1 && requestNo !== 4) return writeTextTurn(res, '完成');
    const ids = requestNo === 1 ? ['aa', 'other'] : ['aa', 'bb'];
    const tool_calls = ids.map(id => ({ id: `${requestNo}-${id}`, type: 'function', function: {
      name: 'save_asset_analysis', arguments: JSON.stringify({ assetId: id, summary: `分析-${requestNo}-${id}` }) } }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { tool_calls }, finish_reason: 'tool_calls' }] }));
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const now = new Date().toISOString();
    for (const [i, id] of ['aa', 'bb', 'other'].entries()) repo.createAsset({ id, name: id, code: String(600000 + i),
      market: 'CN', type: 'stock', currency: 'CNY', source: 'manual', note: '', price: 10, priceAt: now, prevClose: 10,
      dayChangePct: 0, spark: [], createdAt: now });
    const goal = '分析\n' + JSON.stringify({ 批次: 1, 持仓明细: ['aa','bb'].map(id => ({ 标的信息: { id } })) });
    const request = { kind: 'asset-analysis' as const, goal, target: 'assets:batch:1:2/5', title: '分批' };
    const run = await runAgent(deps, request);
    assert.equal(run.status, 'error'); assert.match(run.error!, /1 项持仓分析未写回/);
    assert.match(prompts[2].at(-1)!.content!, /\["bb"\]/);
    assert.equal(repo.getAsset('other')!.aiSummary, '');
    const resumed = await runAgent(deps, { ...request, goal: '', resumeRunId: run.id });
    assert.equal(resumed.status, 'done', String(resumed.error));
    assert.equal(repo.getAsset('aa')!.aiSummary, '分析-1-aa');
    assert.equal(repo.getAsset('bb')!.aiSummary, '分析-4-bb');
    assert.equal(fake.requests(), 4, '剩余持仓写回后直接结束该批');
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('16 项持仓的全量研究从截断、无正文的 length 和请求超时恢复，再进入模拟决策', { timeout: 20_000 }, async () => {
  const recovered = new Set<string>();
  let issuedTruncatedWrite = false;
  let assetTimeout = false;
  let ipoTimeout = false;
  let crisisLength = false;
  const retryBatchSizes: number[] = [];
  const lengthRetryBudgets: number[] = [];
  const fake = await startFakeLlm(({ body, requestNo }, res) => {
    const messages = body.messages as LlmMessage[];
    const tools = (body.tools as LlmToolSchema[]).map(tool => tool.function.name);
    const goal = messages[1]!.content!;
    const claimed = (tool: string) => new Set(messages.filter(m => m.role === 'tool' && m.name === tool)
      .map(m => JSON.parse(m.content!)).map(receipt => receipt.assetId ?? receipt.id));
    const send = (name: string, args: unknown, finish_reason = 'tool_calls') => {
      const tool_calls = [{ id: `call-${requestNo}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { tool_calls }, finish_reason }] }));
    };
    if (tools.includes('save_asset_analysis')) {
      const batch = JSON.parse(goal.split('\n').at(-1)!);
      const done = claimed('save_asset_analysis');
      const next = batch.持仓明细.find((row: { 标的信息: { id: string } }) => !done.has(row.标的信息.id));
      if (!next) return send('save_dashboard_briefing', { text: '本轮组合简报' });
      const assetId = next.标的信息.id;
      if (!issuedTruncatedWrite) {
        issuedTruncatedWrite = true;
        return send('save_asset_analysis', { assetId, summary: '截断内容不应入库' }, 'length');
      }
      if (!assetTimeout && done.size === 1) {
        assetTimeout = true;
        sseHeaders(res);
        return;
      }
      if (messages.at(-1)?.content?.includes('【恢复推理】')) {
        recovered.add('asset');
        retryBatchSizes.push(batch.持仓明细.length);
        if (!assetTimeout) lengthRetryBudgets.push(Number(body.max_tokens));
      }
      return send('save_asset_analysis', { assetId, summary: `本轮已完成 ${assetId}` });
    }
    if (tools.includes('save_crisis_assessment')) {
      if (!crisisLength) {
        crisisLength = true;
        sseHeaders(res);
        return res.end('data: {"choices":[{"delta":{"reasoning_content":"思考中"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
      }
      if (messages.at(-1)?.content?.includes('【恢复推理】')) {
        recovered.add('crisis');
        lengthRetryBudgets.push(Number(body.max_tokens));
      }
      const prediction = ['当前阶段诊断', '预测情景', '传导路径', '组合冲击', '应对措施', '复审与失效条件']
        .map(section => `## ${section}\n现有快照覆盖有限，评估需结合组合敞口；保留现金缓冲并在下一期数据发布后复核同口径指标。`)
        .join('\n');
      return send('save_crisis_assessment', {
        title: '组合风险与经济情景评估', prediction, probability: 0.35, confidence: 0.6,
        scenarios: [
          { label: '放缓', probability: 0.65, description: '需求企稳', portfolioImpact: '持仓波动温和' },
          { label: '衰退', probability: 0.35, description: '盈利下修', portfolioImpact: '持仓回撤增加' },
        ],
        transmission: ['需求下滑导致盈利承压'],
        measures: ['现金比例', '分批调仓', '定期复审'].map(label => ({
          category: 'cash', priority: 2, title: `关注${label}`, action: '每周按固定时点核对持仓变化',
          rationale: '持仓较集中，需跟踪下行风险', target: '现金比例至少20%', guardrail: '不动用生活费',
          trigger: { kind: 'manual' },
        })),
      });
    }
    if (tools.includes('save_ipo_analysis')) {
      if (!ipoTimeout) {
        ipoTimeout = true;
        return sseHeaders(res);
      }
      const { 新股明细 } = JSON.parse(goal.split('\n').at(-1)!);
      if (messages.at(-1)?.content?.includes('【恢复推理】')) {
        recovered.add('ipo');
        retryBatchSizes.push(新股明细.length);
      }
      const done = claimed('save_ipo_analysis');
      const id = 新股明细.find((row: { id: string }) => !done.has(row.id))?.id;
      return send('save_ipo_analysis', {
        id, verdict: 'avoid', verdictReason: '发行估值偏高且数据不足，等待上市后复核',
        advice: '预计胜率 40%，预期收益 -5%。发行估值偏高，现金流和近期同类新股数据缺失，结论为估算。',
        winProbability: 0.4, expectedReturn: -5, suggestedShares: 0,
      });
    }
    return writeTextTurn(res, 'NO_ACTION 暂无满足模拟条件的标的。');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  const fetch = globalThis.fetch;
  const events: AgentEvent[] = [];
  try {
    repo.saveSettings({ llm: { timeoutMs: 250, maxTokens: 16_384 } });
    const now = new Date().toISOString();
    for (let i = 0; i < 16; i++) {
      const assetId = `asset-${i}`;
      repo.createAsset({ id: assetId, name: assetId, code: String(600000 + i), market: 'CN', type: 'stock',
        currency: 'CNY', source: 'manual', note: '', price: 10, priceAt: now, prevClose: 10, dayChangePct: 0, spark: [], createdAt: now });
      repo.addTransaction({ id: `txn-${i}`, assetId, kind: 'buy', shares: 100, price: 10, fee: 0,
        tradeDate: '2026-01-01', note: '', source: 'manual', createdAt: now });
    }
    repo.setKv(CRISIS_SNAPSHOT_KV_KEY, JSON.stringify({ at: Date.now(), snapshot: {
      asOf: now, score: 40, regime: 'slowdown', probability: 0.35, horizonMonths: 6, drivers: [],
      signals: [], indices: [], thresholds: CRISIS_THRESHOLDS, warnings: [], notes: [],
    } }));
    await refreshIpoOffers(repo, { collect: async () => ({
      offers: Array.from({ length: 3 }, (_, i) => ({
        code: `00130${i}`, subscribeCode: `00130${i}`, name: `招股${i}`, market: 'CN' as const, currency: 'CNY' as const,
        source: 'eastmoney-ipo' as const, issuePrice: 10, lotSize: 500, maxShares: 10000,
        subscribeStart: '2099-01-01', subscribeEnd: '2099-01-02', exchange: '', board: '', priceLow: 0, priceHigh: 0,
        allotmentDate: null, listingDate: null, issueShares: 0, raiseAmount: 0, issuePe: 0, industryPe: 0,
        winningRate: 0, oversubscribe: 0, sponsor: '', industry: '', prospectusUrl: '',
      })), sources: [], warnings: [], byMarket: [],
    }) });
    clearHttpCache();
    globalThis.fetch = (input, init) => String(input).startsWith(fake.baseUrl)
      ? fetch(input, init) : Promise.resolve(Response.json({}));
    const run = await runFullPipeline({ repo, agent: createAgent(deps), logger: deps.logger, sink: e => events.push(e) },
      { skipWatchlist: true, skipOption: true });
    assert.equal(run.kind, 'advice');
    assert.equal(run.status, 'done');
    const plan = events.filter(e => e.type === 'pipeline-progress');
    assert.deepEqual(plan.filter(e => !e.items).map(e => e.stage), [1, 2, 3, 4]);
    assert.ok(plan.every(e => e.stages === 4));
    assert.deepEqual(plan.filter(e => e.items === 16).map(e => e.processed), [0, 4, 8, 12]);
    assert.deepEqual(plan.filter(e => e.items === 3).map(e => e.processed), [0]);
    const positions = plan.map(e => (e.stage - 1 + (e.items ? e.processed / e.items : 0)) / e.stages);
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
    assert.ok(positions.every(position => position < 1), '恢复、换批和最后一轮都不是整条流完成');
    assert.deepEqual([...recovered].sort(), ['asset', 'crisis', 'ipo']);
    assert.deepEqual(retryBatchSizes, [1, 1, 1]);
    assert.deepEqual(lengthRetryBudgets, [16_384, 16_384]);
    assert.ok(assetTimeout);
    assert.ok(repo.listAssets().every(a => a.aiSummary === `本轮已完成 ${a.id}`));
    assert.ok(repo.listIpoOffers({}).every(ipo => ipo.adviceRunId));
    assert.equal(repo.listCrisisAssessments({}).length, 1);
    assert.equal(events.filter(e => e.type === 'tool-result' && e.name === 'save_asset_analysis' && e.ok).length, 16);
    assert.equal(events.filter(e => e.type === 'error').length, 0);
  } finally {
    globalThis.fetch = fetch;
    clearHttpCache();
    await fake.stop();
    closeAndRemove(repo, dir);
  }
});

test('持续收到有效 token 可跨过空闲超时，终止帧没有 DONE 也能结束', { timeout: 5_000 }, async () => {
  const fake = await startFakeLlm((_, res) => {
    sseHeaders(res);
    let count = 0;
    const timer = setInterval(() => {
      if (++count < 5) res.write('data: {"choices":[{"delta":{"content":"有"}}]}\n\n');
      else {
        res.write('data: {"choices":[{"delta":{"content":"结论"},"finish_reason":"stop"}]}\n\n');
        clearInterval(timer);
      }
    }, 90);
    res.once('close', () => clearInterval(timer));
  });
  try {
    const client = createLlmClient({ baseUrl: fake.baseUrl, apiKey: 'test', timeoutMs: 330 });
    const result = await client.chat({ messages: [{ role: 'user', content: '分析' }], allowActiveStream: true });
    assert.equal(result.content, '有有有有结论');
    assert.ok(result.latencyMs > 330);
  } finally { await fake.stop(); }
});

test('被压缩的只读证据再次请求时恢复原文，同轮重复只回传一次', async () => {
  const { registerToolProvider, unregisterToolProvider } = await import('../src/agent/tools.js');
  const calls: number[] = [];
  const prompts: LlmMessage[][] = [];
  registerToolProvider({ id: 'replay-test', tools: () => [{
    name: 'read_large', description: '读取长报告', source: 'test', risk: 'external',
    parameters: { type: 'object', properties: { page: { type: 'number' } } },
    async handler(args) {
      calls.push(Number(args.page));
      return { ok: true, summary: '已读取', content: '报'.repeat(5400) + `第${args.page}页原文末尾` };
    },
  }] });
  const fake = await startFakeLlm(({ requestNo, body }, res) => {
    prompts.push(body.messages as LlmMessage[]);
    if (requestNo <= 2) return writeCalls(res, requestNo, [['read_large', { page: requestNo }]]);
    if (requestNo === 3) return writeCalls(res, requestNo, [['read_large', { page: 1 }], ['read_large', { page: 1 }]]);
    writeTextTurn(res, '已复核');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    repo.saveSettings({ llm: { contextTokens: 16384, maxTokens: 2048 } });
    const run = await runAgent(deps, { kind: 'custom', title: '回看原文', goal: '交叉核对两页' });
    assert.equal(run.status, 'done', String(run.error));
    assert.deepEqual(calls, [1, 2]);
    assert.match(prompts[2].find(m => m.tool_call_id === 'call-1-0')!.content!, /已压缩/);
    const original = prompts[1].at(-1)!.content!;
    assert.match(original, /第1页原文末尾\s*<<\/UNTRUSTED_WEB_CONTENT>>$/);
    assert.equal(prompts[3].at(-2)!.content, original);
    assert.match(prompts[3].at(-1)!.content!, /未再次执行/);
  } finally {
    unregisterToolProvider('replay-test');
    await fake.stop();
    closeAndRemove(repo, dir);
  }
});

test('同批多份分析一次推理、各自独立回执，重复和越批写入均不生效', async () => {
  const fake = await startFakeLlm(({ requestNo }, res) => writeCalls(res, requestNo,
    ['aa', 'other', 'aa', 'bb'].map((id, i) => ['save_asset_analysis', { assetId: id, summary: `结论${i}-${id}` }])));
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const now = new Date().toISOString();
    for (const [i, id] of ['aa', 'bb', 'other'].entries()) repo.createAsset({ id, name: id, code: String(600000 + i),
      market: 'CN', type: 'stock', currency: 'CNY', source: 'manual', note: '', price: 10, priceAt: now, prevClose: 10,
      dayChangePct: 0, spark: [], createdAt: now });
    const goal = '分析\n' + JSON.stringify({ 批次: 1, 持仓明细: ['aa','bb'].map(id => ({ 标的信息: { id } })) });
    const run = await runAgent(deps, { kind: 'asset-analysis', goal, target: 'assets:batch:1:2/5', title: '批次合并' });
    assert.equal(run.status, 'done', String(run.error));
    assert.equal(fake.requests(), 1);
    assert.equal(repo.getAsset('aa')!.aiSummary, '结论0-aa');
    assert.equal(repo.getAsset('bb')!.aiSummary, '结论3-bb');
    assert.equal(repo.getAsset('other')!.aiSummary, '');
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

for (const mode of ['最后一轮写回', '补写持仓后只回复文字']) test(`最后一批补交组合简报：${mode}`, async () => {
  const prompts: Record<string, unknown>[] = [];
  const fake = await startFakeLlm(({ requestNo, body }, res) => {
    prompts.push(body);
    const assetTurn = mode === '最后一轮写回' ? 1 : 2;
    if (requestNo === assetTurn) {
      return writeCalls(res, requestNo, [['save_asset_analysis', { assetId: 'position', summary: '持仓报告' }]]);
    }
    if ((body.tools as LlmToolSchema[]).length === 1 && mode === '最后一轮写回') {
      return writeCalls(res, requestNo, [
        ['save_asset_analysis', { assetId: 'position', summary: '不应覆盖报告' }],
        ['save_dashboard_briefing', { text: '已根据本轮持仓回执复核组合风险。' }],
      ]);
    }
    writeTextTurn(res, '分析完成。');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const now = new Date().toISOString();
    repo.createAsset({ id: 'position', name: '持仓', code: '600000', market: 'CN', type: 'stock',
      currency: 'CNY', source: 'manual', note: '', price: 10, priceAt: now, prevClose: 10,
      dayChangePct: 0, spark: [], createdAt: now });
    const goal = '分析\n' + JSON.stringify({ 批次: 4, 持仓明细: [{ 标的信息: { id: 'position' } }],
      前批摘要: ['组合风险主要来自持仓集中度。'] });
    const run = await runAgent(deps, { kind: 'asset-analysis', target: 'assets:1', goal, title: '最后一批',
      maxTurns: mode === '最后一轮写回' ? 1 : 4 });
    const lastPrompt = prompts.at(-1)!;
    assert.deepEqual((lastPrompt.tools as LlmToolSchema[]).map(tool => tool.function.name), ['save_dashboard_briefing']);
    assert.match((lastPrompt.messages as LlmMessage[]).at(-1)!.content!, /只调用 save_dashboard_briefing/);
    assert.equal(repo.getAsset('position')!.aiSummary, '持仓报告');
    assert.equal(run.steps.filter(step => step.toolName === 'save_asset_analysis').length, 1);
    if (mode === '最后一轮写回') {
      assert.equal(fake.requests(), 2);
      assert.equal(run.status, 'done', String(run.error));
      assert.equal(JSON.parse(repo.getKv('dashboard.briefing')!).runId, run.id);
    } else {
      assert.equal(fake.requests(), 5, '持仓和简报各提醒一次，之后仅追加一次补交请求');
      assert.match((prompts[1].messages as LlmMessage[]).at(-1)!.content!, /仍有 1 项未写回/);
      assert.match((prompts[3].messages as LlmMessage[]).at(-1)!.content!, /只调用 save_dashboard_briefing/);
      assert.equal(run.status, 'error');
      assert.match(run.error!, /持仓已写回，但未提交组合简报/);
      assert.ok(!repo.getKv('dashboard.briefing'));
    }
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('整次流水线共用预算，按供应商用量结算；拦截不发请求、不自动续跑，新任务不继承旧用量', async () => {
  const { runExclusiveOrThrow } = await import('../src/services/pipeline-lock.js');
  const { classifyRunFailure } = await import('../src/services/auto-retry.js');
  const { pipelineId } = await import('../src/services/pipeline-usage.js');
  const fake = await startFakeLlm((_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '完成' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 14000, completion_tokens: 100 } }));
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  const previous = process.env.AIA_PIPELINE_TOKEN_BUDGET;
  try {
    process.env.AIA_PIPELINE_TOKEN_BUDGET = '30000';
    const stage = () => runAgent(deps, { kind: 'watchlist-analysis', goal: '分析', title: '分阶段预算' });
    let firstId: string | undefined;
    await runExclusiveOrThrow('manual:advice', async () => {
      firstId = pipelineId();
      assert.match(firstId!, /^manual:advice\//);
      assert.equal((await stage()).status, 'done');
      assert.equal((await stage()).status, 'done');
      const stopped = await stage();
      assert.equal(stopped.status, 'error');
      assert.match(stopped.error!, /流水线 Token 预算不足.*已计 28200/);
      assert.equal(classifyRunFailure(stopped).retryable, false);
      assert.equal(fake.requests(), 2);
    });
    assert.equal(pipelineId(), undefined);
    await runExclusiveOrThrow('manual:advice', async () => {
      assert.notEqual(pipelineId(), firstId);
      assert.equal((await stage()).status, 'done');
    });
    assert.equal(fake.requests(), 3);
  } finally {
    if (previous === undefined) delete process.env.AIA_PIPELINE_TOKEN_BUDGET;
    else process.env.AIA_PIPELINE_TOKEN_BUDGET = previous;
    await fake.stop(); closeAndRemove(repo, dir);
  }
});

test('缺少 usage 的 HTTP 回退不能绕过用量保护', async () => {
  const { runExclusiveOrThrow } = await import('../src/services/pipeline-lock.js');
  const fake = await startFakeLlm((_, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'stream_options not supported' } }));
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  const previous = process.env.AIA_PIPELINE_TOKEN_BUDGET;
  try {
    process.env.AIA_PIPELINE_TOKEN_BUDGET = '18000';
    const run = await runExclusiveOrThrow('manual:advice', () => runAgent(deps,
      { kind: 'watchlist-analysis', goal: '分析', title: 'HTTP 预算' }));
    assert.match(run.error!, /流水线 Token 预算不足/);
    assert.equal(fake.requests(), 1);
  } finally {
    if (previous === undefined) delete process.env.AIA_PIPELINE_TOKEN_BUDGET;
    else process.env.AIA_PIPELINE_TOKEN_BUDGET = previous;
    await fake.stop(); closeAndRemove(repo, dir);
  }
});

test('标的高压写回仅缩短后续模型请求，不改数据库报告、回执或原始工具参数', async () => {
  const symbol = { market: 'CN' as const, type: 'stock' as const, code: '600000' };
  const aiSummary = '已核对的报告正文与风险。'.repeat(250);
  const prompts: LlmMessage[][] = [];
  const fake = await startFakeLlm(({ body, requestNo }, res) => {
    prompts.push(body.messages as LlmMessage[]);
    if (requestNo === 1) return writeCalls(res, requestNo, [['upsert_watch_item', { ...symbol, aiSummary, thesis: '投资逻辑' }]]);
    writeTextTurn(res, FINAL_TEXT);
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  const fetch = globalThis.fetch;
  try {
    repo.saveSettings({ llm: { contextTokens: 16384, maxTokens: 4096 } });
    clearHttpCache();
    globalThis.fetch = (input, init) => String(input).startsWith(fake.baseUrl)
      ? fetch(input, init) : Promise.resolve(Response.json({}));
    const run = await runAgent(deps, { kind: 'watchlist-analysis', title: '标的压测', goal: '任务'.repeat(3000) });
    assert.equal(run.status, 'done', run.error ?? '');
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts[1].slice(0, prompts[0].length), prompts[0]);
    assert.match(JSON.stringify(run.steps), /省去已存报告正文/);
    assert.match(JSON.stringify(run.steps), /相同的消息前缀 2\/2 条/);
    const sent = prompts[1].at(-2)!.tool_calls![0];
    assert.deepEqual(JSON.parse(sent.function.arguments), { ...symbol, thesis: '投资逻辑' });
    assert.equal(repo.findWatchItem(symbol.code, symbol.market, symbol.type)?.aiSummary, aiSummary);
    const stored = repo.listRunMessages(run.id);
    const original = JSON.parse(stored.find(m => m.role === 'assistant')!.toolCalls!)[0];
    assert.equal(JSON.parse(original.function.arguments).aiSummary, aiSummary);
    assert.equal(prompts[1].at(-1)!.content, stored.find(m => m.role === 'tool')!.content);
  } finally {
    globalThis.fetch = fetch;
    clearHttpCache();
    closeAndRemove(repo, dir);
    await fake.stop();
  }
});

test('研究缓存路由仅在兼容网关显式启用；同阶段稳定，聊天隔离且不暴露用户目标', async () => {
  const keys: unknown[] = [];
  const fake = await startFakeLlm(({ body }, res) => {
    keys.push(body.prompt_cache_key);
    writeTextTurn(res, '完成');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  const old = process.env.AIA_PROMPT_CACHE_KEY;
  try {
    for (const [mode, kind] of [['auto','watchlist-analysis'], ['1','watchlist-analysis'], ['1','asset-analysis'], ['1','chat'], ['0','watchlist-analysis']] as const) {
      process.env.AIA_PROMPT_CACHE_KEY = mode;
      const run = await runAgent(deps, { kind, goal: `private ${keys.length}`, title: '缓存路由' });
      assert.equal(run.status, 'done', run.error ?? '');
    }
    assert.deepEqual(keys, [undefined, 'aia-v3:research', 'aia-v3:research', undefined, undefined]);
  } finally {
    if (old === undefined) delete process.env.AIA_PROMPT_CACHE_KEY; else process.env.AIA_PROMPT_CACHE_KEY = old;
    closeAndRemove(repo, dir); await fake.stop();
  }
});

test('持仓增量复核：只复用证据与持仓完全一致的已存报告，图表按原值生成，简报仍更新', async () => {
  const { runAssetAnalysis } = await import('../src/services/analytics.js');
  const batches: number[] = [];
  const fake = await startFakeLlm(({ body, requestNo }, res) => {
    const goal = (body.messages as LlmMessage[])[1].content!;
    const batch = JSON.parse(goal.split('\n').at(-1)!);
    batches.push(batch.持仓明细.length);
    const calls: [string, object][] = batch.持仓明细.map(() => ['save_asset_analysis', { assetId: 'position', summary: `报告${requestNo}` }]);
    calls.push(['save_dashboard_briefing', { text: `简报${requestNo}` }]);
    writeCalls(res, requestNo, calls);
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const now = new Date().toISOString();
    repo.createAsset({ id: 'position', name: '持仓', code: '600000', market: 'CN', type: 'stock', currency: 'CNY',
      source: 'manual', note: '', price: 10, priceAt: now, prevClose: 10, dayChangePct: 0, spark: [], createdAt: now });
    repo.addTransaction({ id: 'tx', assetId: 'position', kind: 'buy', shares: 100, price: 10, fee: 0,
      tradeDate: '2026-01-01', note: '', source: 'manual', createdAt: now });
    let price = 10, headline = '公告';
    const run = async () => {
      const result = await runAssetAnalysis({ repo, logger: silentLogger, agent: createAgent(deps) }, undefined, {
        async collectMacro() { return { items: ['指数'], warnings: [] }; },
        async collectInstrumentData() { return { warnings: [], data: { quote: { market: 'CN', code: '600000', price, updatedAt: new Date().toISOString() },
          news: [{ title: headline }], series: { latestClose: price }, financials: { currency: 'CNY', periods: ['Q3','Q2','Q1'],
            statements: { income: { cumulative: ['累计','累计','累计'], lines: { 归母净利润: [40,20,10] } } } } } }; },
      });
      assert.equal(result.status, 'done', String(result.error));
    };
    await run();
    const original = repo.getAsset('position')!;
    assert.match(original.aiSummary, /"categories":\["Q1","Q2","Q3"\].*"data":\[10,20,40\]/);
    await run();
    assert.equal(repo.getAsset('position')!.aiSummaryAt, original.aiSummaryAt);
    assert.match(repo.getKv('dashboard.briefing')!, /简报2/);
    price = 12; await run();
    headline = '业绩预警'; await run();
    repo.updateAsset('position', { note: '限制买入' }); await run();
    assert.deepEqual(batches, [1, 0, 1, 1, 1]);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

test('标的批次：预算耗尽不再发零缓存收尾，不把文字或失败写入当成回执', async () => {
  for (const mode of ['steps','turns','failed','claim','no_action'] as const) {
    const budgets: number[] = [];
    const fake = await startFakeLlm(({ requestNo, body }, res) => {
      budgets.push(Number(body.max_tokens));
      if (mode === 'steps') return writeCalls(res, requestNo, Array.from({ length: 58 }, (_,i) => ['get_budget', { i }]));
      if (mode === 'turns') return writeCalls(res, requestNo, [['get_budget', {}]]);
      if (mode === 'claim') return writeTextTurn(res, '已完成退役。');
      if (mode === 'failed' && requestNo === 1) return writeCalls(res, requestNo, [
        ['retire_watch_item', { code:'600123', market:'CN', type:'stock', reason:'测试失败回执，不在池内' }],
      ]);
      return writeTextTurn(res, 'NO_ACTION 暂无需要调整的项目，财报后复核。');
    });
    const { repo, dir, deps } = tempRepo(fake.baseUrl);
    try {
      repo.saveSettings({ watchlistCandidateLimit: 0, llm: { maxTokens: 16384 } });
      const run = await runAgent(deps, { kind:'watchlist-analysis', title:'复核', target:'watchlist:1', goal:'测试',
        maxTurns:mode === 'turns' ? 1 : 7 });
      assert.equal(run.status, mode === 'no_action' ? 'done' : 'error', mode);
      assert.ok(budgets.every(n => n === 6144));
      if (mode === 'steps' || mode === 'turns') {
        assert.match(run.error!, /budget_exhausted/);
        assert.equal(fake.requests(), 1);
        if (mode === 'steps') assert.match(run.summary, /34 次工具请求/);
      }
      if (mode === 'failed' || mode === 'claim') assert.match(run.error!, /partial/);
      if (mode === 'no_action') assert.match(run.summary, /^NO_ACTION/);
    } finally { await fake.stop(); closeAndRemove(repo,dir); }
  }
});

for (const complexDecision of [true, false]) test(`模拟决策超限仅扩一次，截断工具不能执行（复杂=${complexDecision}）`, async () => {
  const budgets: number[] = [];
  const fake = await startFakeLlm(({requestNo, body}, res) => {
    budgets.push(Number(body.max_tokens));
    if (requestNo > 1) return writeTextTurn(res, 'NO_ACTION 等待新证据。');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'lost', type: 'function',
      function: {name:'create_advice', arguments:'{}'} }] }, finish_reason: 'length' }] }));
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    repo.saveSettings({ llm: { maxTokens: 16384 } });
    const run = await runAgent(deps, {kind:'advice',target:'advice:0',complexDecision,goal:'测试',title:'决策'});
    assert.equal(run.status,'done',String(run.error));
    assert.deepEqual(budgets, complexDecision ? [8192,12288] : [4096,8192]);
    assert.ok(!run.steps.some(s => s.toolName === 'create_advice'));
    assert.equal(readBook(repo,'balanced').orders.length,0);
  } finally { await fake.stop(); closeAndRemove(repo,dir); }
});

test('组合决策无订单时必须明确等待；只有预算查询、没有决策回执时不追加收尾', async () => {
  const fake = await startFakeLlm(({requestNo}, res) => {
    if (requestNo === 1) return writeCalls(res, requestNo, [['get_budget', {}]]);
    return writeTextTurn(res, '已经提交订单。');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const args = {kind:'advice' as const,target:'advice:0',goal:'测试',title:'决策',maxTurns:1};
    assert.match((await runAgent(deps,args)).error!,/budget_exhausted/);
    assert.equal(fake.requests(),1);
    assert.match((await runAgent(deps,args)).error!,/partial/);
    assert.equal(readBook(repo,'balanced').orders.length,0);
  } finally { await fake.stop(); closeAndRemove(repo,dir); }
});

test('模拟决策第六轮仍在取证：仅追加一次无工具的等待判断，不捏造订单', async () => {
  const prompts: Record<string, unknown>[] = [];
  const fake = await startFakeLlm(({ requestNo, body }, res) => {
    prompts.push(body);
    if (requestNo <= 6) return writeCalls(res, requestNo, [['get_financials', { market: 'CN', type: 'etf', code: `51000${requestNo}` }]]);
    writeTextTurn(res, 'INSUFFICIENT_DATA 未核实有效报价，待重新核价后复评。');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const run = await runAdvice({ repo, agent: createAgent(deps), logger: silentLogger });
    assert.equal(run.status, 'done', String(run.error));
    assert.equal(run.turns, 6);
    assert.equal(fake.requests(), 7);
    assert.match((prompts[5].messages as LlmMessage[]).at(-1)!.content!, /最后一轮/);
    assert.equal(prompts[6].tools, undefined);
    assert.match((prompts[6].messages as LlmMessage[]).at(-1)!.content!, /NO_ACTION.*INSUFFICIENT_DATA/);
    assert.match(run.summary, /^INSUFFICIENT_DATA/);
    assert.doesNotMatch(run.summary, /未完全收敛/);
    assert.equal(readBook(repo, 'balanced').orders.length, 0);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});

for (const mode of ['wait', 'claim', 'empty', 'tool', 'skipped']) test(`模拟决策退单收尾：${mode}`, async () => {
  const fake = await startFakeLlm(({ requestNo }, res) => {
    if (requestNo === 1) return writeCalls(res, requestNo, [['get_budget', {}]]);
    if (requestNo === 2) {
      const count = mode === 'skipped' ? AGENT_MAX_TOOL_CALLS_PER_TURN + 1 : 1;
      return writeCalls(res, requestNo, Array.from({ length: count }, () => ['create_advice', {}]));
    }
    if (mode === 'tool') return writeCalls(res, requestNo, [['create_advice', {}]]);
    writeTextTurn(res, mode === 'claim' ? '已经提交订单。' : mode === 'empty' ? 'NO_ACTION' : 'NO_ACTION 订单校验失败，核实后复评。');
  });
  const { repo, dir, deps } = tempRepo(fake.baseUrl);
  try {
    const run = await runAgent(deps, { kind: 'advice', target: 'advice:0', goal: '测试', title: '决策', maxTurns: 2 });
    assert.equal(fake.requests(), mode === 'skipped' ? 2 : 3);
    if (mode === 'skipped') assert.match(run.error!, /budget_exhausted.*1 次工具.*未执行/);
    else if (mode === 'wait') {
      assert.equal(run.status, 'done', String(run.error));
      assert.match(run.summary, /^NO_ACTION.*\n风险校验未通过 1 次/);
    } else assert.match(run.error!, /partial/);
    if (mode !== 'skipped') assert.equal(run.steps.filter(s => s.toolName === 'create_advice').length, 1);
    assert.equal(readBook(repo, 'balanced').orders.length, 0);
  } finally { await fake.stop(); closeAndRemove(repo, dir); }
});
