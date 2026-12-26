/** Product state. A model saying “done” is not a write receipt. */
import { earningsChart } from './report-chart.js';
import type { discovery } from './discovery.js';
import type { AgentRunRequest } from '../types/agent.js';
import type { LlmMessage } from './llm.js';
import type { AllowWrite, ToolExecution } from './tools.js';
import { truncate } from './run-io.js';

export const BRIEFING_TOOL = 'save_dashboard_briefing';
export const BRIEFING_INSTRUCTION = '持仓分析已有回执。根据全组合概览、前批摘要及本批结果，只调用 save_dashboard_briefing 提交组合简报。缺失的数据请明确标注。';

export type ResearchPlan = ReturnType<typeof researchPlan>;
export function researchPlan(request: AgentRunRequest, allowWrites: Set<AllowWrite>, messages: LlmMessage[], screen?: ReturnType<typeof discovery>) {
  // Rebuild the checklist from the immutable batch payload and original receipts
  // before compaction. A resume must not ask to write the same analysis twice.
  const batchTool = request.kind === 'asset-analysis' && request.target?.startsWith('assets:') ? 'save_asset_analysis' :
    request.kind === 'ipo-analysis' && request.target?.startsWith('ipo:batch:') ? 'save_ipo_analysis' : undefined;
  const idField = batchTool === 'save_asset_analysis' ? 'assetId' : 'id';
  const rowsField = batchTool === 'save_asset_analysis' ? '持仓明细' : '新股明细';
  const batchRows = new Map<string, unknown>();
  const charts = new Map<string, string>();
  let batchPayload: Record<string, unknown> | undefined;
  const pendingItems = new Set<string>();
  const receipts = new Map<string, string>();
  const trackedBatch = (() => {
    if (!batchTool) return false;
    const goal = messages.find(m => m.role === 'user')?.content ?? '';
    try {
      const batch = JSON.parse(goal.slice(goal.lastIndexOf('\n') + 1)) as Record<string, unknown>;
      const rows = batch[rowsField];
      if (!batch.批次 || !Array.isArray(rows)) return false;
      batchPayload = batch;
      if (batchTool === 'save_asset_analysis' && Array.isArray(batch.同日复核)) {
        for (const h of batch.同日复核) {
          if (typeof h?.code === 'string' && h.复核沿用) receipts.set(`review:${h.market}:${h.code}`, `${h.market} ${h.code} 已复核，沿用同日分析`);
        }
      }
      for (const row of rows) {
        const id = batchTool === 'save_asset_analysis' ? row?.标的信息?.id : row?.id;
        if (typeof id !== 'string' || !id) continue;
        batchRows.set(id, row);
        if (batchTool === 'save_asset_analysis' && row.自动财报图 === true) {
          const chart = earningsChart(row.市场数据);
          if (chart) charts.set(id, chart);
        }
        pendingItems.add(id);
      }
    } catch { return false; /* Legacy goals did not have a structured batch. */ }
    const calls = new Map<string, string>();
    for (const message of messages) {
      if (message.role === 'assistant') calls.clear();
      for (const call of message.tool_calls ?? []) {
        if (call.function.name !== batchTool) continue;
        try { calls.set(call.id, JSON.parse(call.function.arguments)[idField]); } catch { /* no receipt */ }
      }
      if (message.role !== 'tool' || message.name !== batchTool) continue;
      const id = calls.get(message.tool_call_id ?? '');
      if (!id || !pendingItems.has(id)) continue;
      try {
        const receipt = JSON.parse(message.content ?? '');
        if ((!receipt.error && receipt.ok !== false && receipt[idField] === id) || receipt.error === 'pending_approval') {
          pendingItems.delete(id);
          receipts.set(id, receipt.error ? `${id} 待审批` : `${id} 已写回`);
        }
      } catch { /* Interrupted writes cannot be assumed successful. */ }
    }
    return pendingItems.size + receipts.size > 0;
  })();
  // Terminal writes may have committed just before a crash. Pair by call
  // and name, not by a substring in a model-generated argument.
  const terminal = request.kind === 'crisis-analysis' ? 'save_crisis_assessment' :
    trackedBatch && allowWrites.has('briefing') ? 'save_dashboard_briefing' : undefined;
  if (terminal) {
    let matching = new Set<string>();
    for (const m of messages) {
      if (m.role === 'assistant') matching = new Set(m.tool_calls?.filter(c => c.function.name === terminal).map(c => c.id));
      if (m.role !== 'tool' || m.name !== terminal || !matching.delete(m.tool_call_id ?? '')) continue;
      try {
        const result = JSON.parse(m.content ?? '');
        if (result.error === 'pending_approval') receipts.set(terminal, `${terminal} 待审批`);
        else if (!result.error && result.ok !== false && (terminal === 'save_crisis_assessment'
          ? result.id && Number.isFinite(result.score) : result.runId && result.generatedAt)) {
          receipts.set(terminal, terminal === 'save_crisis_assessment' ? '危机评估已写入' : '组合简报已写入');
        }
      } catch { /* Unknown outcome is not a receipt. */ }
    }
  }
  let reminded = false;
  let briefingReminded = false;
  let briefingError: ToolExecution | undefined;

  const needsBriefing = trackedBatch && allowWrites.has('briefing');
  const crisis = request.kind === 'crisis-analysis';
  const briefingPending = () => needsBriefing && !pendingItems.size && !receipts.has(BRIEFING_TOOL);
  const briefingBlocked = () => briefingError?.content.includes('"error":"policy_denied"') ?? false;
  function completed() {
    if (screen) return screen.completed();
    if (crisis) return receipts.get('save_crisis_assessment');
    if (!trackedBatch || pendingItems.size) return;
    return needsBriefing ? receipts.get('save_dashboard_briefing') : [...receipts.values()].join('\n');
  }
  function followUp(text = '') {
    if (briefingPending()) {
      if (briefingReminded || briefingBlocked()) return;
      briefingReminded = true;
      return BRIEFING_INSTRUCTION;
    }
    if (reminded) return;
    reminded = true;
    if (pendingItems.size) return `本批仍有 ${pendingItems.size} 项未写回，仅补齐以下 ${idField} 的 ${batchTool}，逐项提交。缺数据请明确标注：${JSON.stringify([...pendingItems])}`;
    if (screen?.needsSearch()) return '本轮尚未主动检索新机会。请先用 web_search、get_news 或 market_search 筛查，不强求新增，来源失败要说明。';
    if (screen?.missing().length) return `以下提交没有成功回执，请按报错修正，不得重复已成功项：${screen.missing().join('、')}`;
    if (screen && !screen.receipts() && !screen.noAction(text)) return '尚无标的写入回执。如确实无需变更，以 NO_ACTION 开头说明依据及复查条件，否则提交必要变更。';
    if (crisis) return '用现有证据提交 save_crisis_assessment，不能用文字替代评估。';
  }
  function incomplete() {
    if (pendingItems.size) {
      const label = batchTool === 'save_asset_analysis' ? '持仓' : '新股';
      return `本批仍有 ${pendingItems.size} 项${label}分析未写回，保留已完成结果：${[...pendingItems].join('、')}`;
    }
    if (screen?.missing().length) return `标的复核未完成 [partial]：缺少写入回执 ${screen.missing().join('、')}`;
    if (screen?.needsSearch()) return '本轮未执行候选检索，不能将文字总结视为已完成发现。';
    if (crisis && !completed()) return '危机分析未提交评估，不能把文字总结视为已完成';
    if (briefingPending()) return ['持仓已写回，但未提交组合简报', briefingError?.summary].filter(Boolean).join('；');
    return null;
  }
  function guard(name: string, itemId: unknown) {
    if (trackedBatch && name === batchTool && (typeof itemId !== 'string' || !pendingItems.has(itemId))) {
      return `[未执行] 必须使用本批尚待写回的 ${idField}，请参照清单，勿重复写入。`;
    }
    if (pendingItems.size && name === 'save_dashboard_briefing') {
      return '[未执行] 请先写回本批全部持仓，再提交组合简报。';
    }
    if (trackedBatch && name === 'save_dashboard_briefing' && receipts.has(name)) {
      return '[未执行] 本轮已提交组合简报。';
    }
    if (request.kind === 'crisis-analysis' && name === 'save_crisis_assessment' && receipts.has(name)) {
      return '[未执行] 本轮已提交危机评估。';
    }
  }
  function acknowledge(name: string, parsedArgs: unknown, outcome: ToolExecution) {
    const itemId = (parsedArgs as Record<string, unknown> | null)?.[idField];
    if (trackedBatch && name === batchTool && typeof itemId === 'string') {
      pendingItems.delete(itemId);
      const summary = (parsedArgs as { summary?: unknown } | null)?.summary;
      receipts.set(itemId, batchTool === 'save_asset_analysis' && outcome.ok && typeof summary === 'string'
        ? `${outcome.summary}：${truncate(summary, 180)}`
        : outcome.summary);
    }
    if (trackedBatch && name === 'save_dashboard_briefing') receipts.set(name, outcome.summary);
    if (request.kind === 'crisis-analysis' && name === 'save_crisis_assessment') receipts.set(name, outcome.summary);
  }
  function reject(name: string, outcome: ToolExecution) {
    if (name === BRIEFING_TOOL) briefingError = outcome;
  }
  function recovery(reason: string) {
    const remaining = [...pendingItems];
    const next = remaining.length
      ? `下一轮只处理 ${idField}=${JSON.stringify(remaining[0])}，先调用 ${batchTool} 写回该项，后续轮次再处理其余 ${remaining.length - 1} 项。`
      : request.kind === 'crisis-analysis'
        ? '用现有快照提交一份简明的 save_crisis_assessment，保留六段正文、必要情景和 3 条措施。'
        : trackedBatch && allowWrites.has('briefing')
          ? '持仓已提交。下一轮仅用 save_dashboard_briefing 提交简明的组合简报。'
        : '下一轮只完成一个最必要的动作；如果工作已完成，直接用一两句话给出结论。';
    return `【恢复推理】上一轮因${reason}未执行工具。${next} 正文只写在工具参数中，保留必填字段与可核实的关键依据，精简表述。不要重查已有资料，不要重复已写回项；证据不足请标明缺失。`;
  }
  function scoped(messages: LlmMessage[], recoveryInstruction: string): LlmMessage[] {
    if (!recoveryInstruction) return messages;
    const scoped = [...messages];
    const focus = pendingItems.values().next().value;
    const index = scoped.findIndex(message => message.role === 'user');
    const goal = scoped[index]?.content;
    if (recoveryInstruction && focus && batchPayload && goal) {
      const data = { ...batchPayload, [rowsField]: [batchRows.get(focus)] };
      if (batchTool === 'save_asset_analysis') data.持仓数量 = 1;
      scoped[index] = { role: 'user', content: `${goal.slice(0, goal.lastIndexOf('\n'))}\n${JSON.stringify(data)}` };
    }
    scoped.push({ role: 'user', content: recoveryInstruction });
    return scoped;
  }
  // Render before the policy gate so approvals and audit see the exact report.
  // The model transcript remains the original tool arguments.
  function render(name: string, args: unknown): string | undefined {
    if (name !== 'save_asset_analysis' || !charts.size || !args || typeof args !== 'object') return;
    const { assetId, summary } = args as { assetId?: string; summary?: string };
    const chart = assetId && charts.get(assetId);
    if (chart && typeof summary === 'string' && summary.trim() && !summary.includes('```chart')) {
      return JSON.stringify({ ...args, summary: `${summary.trim()}\n\n${chart}` });
    }
  }
  return { screen, guard, render, acknowledge, reject, idField, completed, followUp, incomplete, recovery, scoped,
    briefingPending, briefingBlocked,
    singleWrite: () => trackedBatch && pendingItems.size > 1 };
}
