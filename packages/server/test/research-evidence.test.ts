import test from 'node:test';
import assert from 'node:assert/strict';
import type { Financials, PaperOrder, Quote } from '@aia/shared';
import { createRepo } from '../src/db/repo.js';
import { compactFinancials } from '../src/datasources/financials.js';
import { executeTool, type ToolContext } from '../src/agent/tools.js';
import { buyBlock, financialCutoff, researchSnapshot, symbolKey, validQuote } from '../src/services/research-evidence.js';
import { decisionQueue, reviewQueue } from '../src/services/research-queue.js';
import { commitOrders, readBook, report } from '../src/services/paper.js';
import { seedResearch } from './research-fixture.js';

const now = new Date().toISOString(), date = now.slice(0, 10);
const order: PaperOrder = { id:'decision', runId:'run', code:'000338', name:'样本', market:'CN', type:'stock', action:'buy',
  shares:100, limit:18.64, status:'pending', reason:'测试', submitted:date, counterEvidence:'盈利回落', invalidation:'收入下降则复核',
  financialDate:date, quote:{ price:18.64, source:'test', asOf:now }, intrinsicValue:25, valuationBasis:'盈利估值，含下行情景' };

test('冲突订单：核实报价也不能绕过禁买，提交事务重读，减仓不受研究冲突限制', async () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    repo.saveSettings({ persona:'value', budget:{...repo.getSettings().budget, CN:20062.85} });
    const watch = seedResearch(repo, order.code, new Date(Date.now() - 48 * 86400000).toISOString());
    repo.updateWatchItem(watch.id, {targetPrice:23.50, expectedReturn:26.28});
    const asset = repo.createAsset({id:'real',code:order.code,market:'CN',type:'stock',name:'样本',currency:'CNY',source:'manual',
      price:18.93,priceAt:now,prevClose:18.93,dayChangePct:0,spark:[],note:'',createdAt:now});
    repo.updateAsset(asset.id, {aiSummary:'## 结论：持有，不加仓',aiSummaryAt:now,targetPrice:21.5,qualityScore:72});
    const key = symbolKey(order);
    const ctx: ToolContext = { repo,kind:'advice',runId:'run',batchId:'batch',target:'advice:1',allowWrites:new Set(['advice']),
      paper:readBook(repo,'value'), financialDates:new Map([[key,date]]), sink() {},logger:{info(){},warn(){},debug(){},error(){}},
      quotes:new Map([[key, {code:order.code,market:'CN',price:18.64,updatedAt:now,source:'eastmoney'} as Quote]]) };
    const draft = () => executeTool('create_advice', JSON.stringify({...order,targetPrice:18.64,targetShares:100}),ctx);
    assert.match((await draft()).content,/目标价冲突.*持仓结论限制买入/);
    assert.equal(ctx.paper!.orders.length,0);
    assert.equal(buyBlock(repo,'value',{...order,action:'sell'}),null);
    repo.updateWatchItem(watch.id,{targetPrice:21.50});
    assert.match((await draft()).content,/持仓结论限制买入/);
    repo.updateAsset(asset.id,{aiSummary:'结论：可买入'});
    assert.equal((await draft()).ok,true);
    repo.updateWatchItem(watch.id,{targetPrice:23.50});
    assert.throws(() => commitOrders(repo,'value',ctx.paper!.orders),/冲突/);
    assert.equal(readBook(repo,'value').orders.length,0);
    repo.updateWatchItem(watch.id,{targetPrice:21.50});
    const receipt = commitOrders(repo,'value',ctx.paper!.orders);
    assert.match(receipt,/新建仓.*9\.29%/);
    assert.match(receipt,/1865\.86 CNY/);
    assert.equal(repo.listTransactions().length,0);
  } finally { repo.close(); }
});

test('价值型：缺估值依据、仅有目标价或含费后恰好20%均不能买入，不能信任自报财报日期', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    seedResearch(repo, order.code, now);
    assert.match(buyBlock(repo,'value',{...order, intrinsicValue:undefined})!,/内在价值/);
    assert.match(buyBlock(repo,'value',{...order, valuationBasis:'   '})!,/估值依据/);
    assert.match(buyBlock(repo,'value',{...order, limit:20, intrinsicValue:25.025})!,/安全边际/);
    assert.equal(buyBlock(repo,'value',{...order, limit:19.99, intrinsicValue:25.025}),null);
    assert.match(buyBlock(repo,'value',{...order, financialDate:'2000-01-01'})!,/get_financials/);
    assert.match(buyBlock(repo,'value',{...order, counterEvidence:''})!,/反方证据/);
  } finally { repo.close(); }
});

test('三表按真实截止日对齐，不把六月余额套在九月；过期、缺表、错标的不可用', () => {
  const at = Date.parse('2026-12-25T00:00:00Z');
  const period = (date: string, v: number) => ({period:date,reportDate:date,reportType:'季报',currency:'CNY',cumulative:true,
    lines:[{key:'amount',label:'数值',unit:'CNY',value:v}]});
  const data: Financials = { code:order.code,market:'CN',name:'测试',currency:'CNY',standard:null,sources:[],highlights:[],warnings:[],
    statements:[{kind:'income',label:'利润表',available:true,periods:[period('2026-09-30',41),period('2026-06-30',16)]},
      {kind:'balance',label:'资产负债表',available:true,periods:[period('2026-06-30',80)]}]};
  const table = compactFinancials(data).statements as Record<string, {lines:Record<string,unknown>; cumulative:unknown[]}>;
  assert.deepEqual(table.balance.lines.数值,[null,80]);
  assert.deepEqual(table.balance.cumulative,[null,'累计']);
  assert.equal(financialCutoff(order,data,at),undefined);
  data.statements[1].periods.unshift(period('2026-09-30',95));
  assert.equal(financialCutoff(order,data,at),'2026-09-30');
  assert.equal(financialCutoff(order,data,Date.parse('2027-09-01')),undefined);
  assert.equal(financialCutoff({...order,code:'000339'},data,at),undefined);
  data.statements[1].available=false;
  assert.equal(financialCutoff(order,data,at),undefined);
});

test('行情缺口是复核触发项而非机会；质量与价格空间两路入围，旧预期收益不参与排序', () => {
  const repo = createRepo(':memory:'); repo.migrate();
  try {
    const rows = Array.from({length:10},(_,i)=>({...seedResearch(repo,String(600100+i)),qualityScore:90-i,targetPrice:11+i,expectedReturn:100-i}));
    const snapshot = researchSnapshot();
    snapshot.refresh.set(symbolKey(rows[0]),'失败');
    snapshot.refresh.set(symbolKey(rows[9]),'未取');
    rows[8].aiSummaryAt='2000-01-01';
    const review = reviewQueue(rows,new Set(),' ',Date.now(),snapshot);
    assert.ok(review.items.some(r => r.trigger === '核价失败'));
    assert.ok(review.items.some(r => r.trigger === '核价未取'));
    const book = report(readBook(repo,'balanced'));
    const picks = decisionQueue(rows,book,65,[],snapshot);
    assert.deepEqual(picks.map(p=>p.row.code),['600101','600107']);
    const hk = {market:'HK' as const,code:'700',type:'stock' as const};
    const quote = {code:'00700',market:'HK',updatedAt:now,price:50} as Quote;
    assert.ok(validQuote(hk,quote));
    assert.ok(!validQuote(hk,{...quote,market:'US'}));
    assert.ok(!validQuote(hk,{...quote,updatedAt:'2000-01-01'}));
    assert.notEqual(symbolKey(hk),symbolKey({...hk,type:'etf'}));
  } finally { repo.close(); }
});
