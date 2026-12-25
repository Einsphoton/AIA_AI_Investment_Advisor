/**
 * SQLite DDL for the advisor database.
 *
 * Authoritative column names come from `docs/ARCHITECTURE.md` §3 (snake_case).
 * `migrateSchema` is idempotent: it creates what is missing and never destroys
 * data, so it is safe to run on every boot.
 */
import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS settings (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     persona TEXT NOT NULL DEFAULT 'balanced',
     report_style TEXT NOT NULL DEFAULT 'professional',
     llm_base_url TEXT NOT NULL DEFAULT '',
     llm_api_key TEXT NOT NULL DEFAULT '',
     llm_model TEXT NOT NULL DEFAULT '',
     llm_temperature REAL NOT NULL DEFAULT 0,
     llm_max_tokens INTEGER NOT NULL DEFAULT 0,
     llm_fast_model TEXT NOT NULL DEFAULT '',
     llm_timeout_ms INTEGER NOT NULL DEFAULT 0,
     llm_context_tokens INTEGER NOT NULL DEFAULT 0,
     data_sources TEXT NOT NULL DEFAULT '{}',
     tool_policy TEXT NOT NULL DEFAULT '{}',
     mcp_servers TEXT NOT NULL DEFAULT '[]',
     budget_cny REAL NOT NULL DEFAULT 0,
     budget_hkd REAL NOT NULL DEFAULT 0,
     budget_usd REAL NOT NULL DEFAULT 0,
     budget_sell_refund INTEGER NOT NULL DEFAULT 0,
     enforce_budget INTEGER NOT NULL DEFAULT 1,
     watchlist_candidate_limit INTEGER NOT NULL DEFAULT 5,
     watchlist_retire_delete_runs INTEGER NOT NULL DEFAULT 3,
     schedule_mode TEXT NOT NULL DEFAULT 'off',
     schedule_interval_minutes INTEGER NOT NULL DEFAULT 1440,
     schedule_daily_time TEXT NOT NULL DEFAULT '08:30',
     schedule_run_asset INTEGER NOT NULL DEFAULT 1,
     schedule_run_watchlist INTEGER NOT NULL DEFAULT 1,
     schedule_run_advice INTEGER NOT NULL DEFAULT 1,
     schedules TEXT NOT NULL DEFAULT '[]',
     option_cash_hkd REAL NOT NULL DEFAULT 0,
     option_cash_usd REAL NOT NULL DEFAULT 0,
     option_settle_mode TEXT NOT NULL DEFAULT 'auto',
     option_run_with_pipeline INTEGER NOT NULL DEFAULT 1,
     last_run_at TEXT,
     updated_at TEXT NOT NULL DEFAULT ''
   )`,

  `CREATE TABLE IF NOT EXISTS assets (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL DEFAULT '',
     code TEXT NOT NULL,
     market TEXT NOT NULL,
     type TEXT NOT NULL,
     source TEXT NOT NULL DEFAULT 'manual',
     currency TEXT NOT NULL DEFAULT 'CNY',
     note TEXT NOT NULL DEFAULT '',
     ai_summary TEXT NOT NULL DEFAULT '',
     ai_summary_at TEXT,
     thesis TEXT NOT NULL DEFAULT '',
     quality_score REAL NOT NULL DEFAULT 0,
     target_price REAL NOT NULL DEFAULT 0,
     expected_return REAL NOT NULL DEFAULT 0,
     price REAL NOT NULL DEFAULT 0,
     price_at TEXT,
     price_prev_close REAL NOT NULL DEFAULT 0,
     day_change_pct REAL NOT NULL DEFAULT 0,
     spark TEXT NOT NULL DEFAULT '[]',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (code, market, type)
   )`,

  `CREATE TABLE IF NOT EXISTS transactions (
     id TEXT PRIMARY KEY,
     asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     shares REAL NOT NULL DEFAULT 0,
     price REAL NOT NULL DEFAULT 0,
     fee REAL NOT NULL DEFAULT 0,
     trade_date TEXT NOT NULL,
     note TEXT NOT NULL DEFAULT '',
     source TEXT NOT NULL DEFAULT 'manual',
     created_at TEXT NOT NULL
   )`,

  // NOTE: `price_prev_close` is an additive extension of the §3 DDL — the frozen
  // `WatchRow` contract exposes `prevClose`, which has no column in ARCHITECTURE §3.
  `CREATE TABLE IF NOT EXISTS watchlist (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL DEFAULT '',
     code TEXT NOT NULL,
     market TEXT NOT NULL,
     type TEXT NOT NULL,
     source TEXT NOT NULL DEFAULT 'manual',
     quality_score REAL NOT NULL DEFAULT 0,
     target_price REAL NOT NULL DEFAULT 0,
     expected_return REAL NOT NULL DEFAULT 0,
     expected_return_horizon TEXT NOT NULL DEFAULT '',
     initial_price REAL NOT NULL DEFAULT 0,
     initial_price_at TEXT,
     price REAL NOT NULL DEFAULT 0,
     price_at TEXT,
     price_prev_close REAL NOT NULL DEFAULT 0,
     day_change_pct REAL NOT NULL DEFAULT 0,
     thesis TEXT NOT NULL DEFAULT '',
     note TEXT NOT NULL DEFAULT '',
     ai_summary TEXT NOT NULL DEFAULT '',
     ai_summary_at TEXT,
     spark TEXT NOT NULL DEFAULT '[]',
     status TEXT NOT NULL DEFAULT 'active',
     retired_reason TEXT NOT NULL DEFAULT '',
     retired_at TEXT,
     retire_streak INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (code, market, type)
   )`,

  `CREATE TABLE IF NOT EXISTS advice (
     id TEXT PRIMARY KEY,
     batch_id TEXT NOT NULL DEFAULT '',
     asset_id TEXT,
     watch_item_id TEXT,
     asset_name TEXT NOT NULL DEFAULT '',
     code TEXT NOT NULL DEFAULT '',
     market TEXT NOT NULL DEFAULT 'CN',
     type TEXT NOT NULL DEFAULT 'stock',
     action TEXT NOT NULL DEFAULT 'buy',
     target_shares REAL NOT NULL DEFAULT 0,
     target_price REAL NOT NULL DEFAULT 0,
     currency TEXT NOT NULL DEFAULT 'CNY',
     reason TEXT NOT NULL DEFAULT '',
     confidence REAL NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'pending',
     executed_shares REAL,
     executed_price REAL,
     /* 期权卖权（2026-10 增）：'stock' | 'option' 决定确认时走哪条入账路径。 */
     instrument TEXT NOT NULL DEFAULT 'stock',
     /* 卖权方案 JSON（OptionAdvicePlan）；instrument='option' 时非空。 */
     option_plan TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     decided_at TEXT
   )`,

  /* ── 建议结果追踪：由序列确定性重算的物化结果（幂等，可随时重建） ──────────── */
  `CREATE TABLE IF NOT EXISTS advice_outcomes (
     advice_id TEXT PRIMARY KEY,
     run_id TEXT,
     code TEXT NOT NULL DEFAULT '',
     market TEXT NOT NULL DEFAULT 'CN',
     type TEXT NOT NULL DEFAULT 'stock',
     action TEXT NOT NULL DEFAULT 'buy',
     currency TEXT NOT NULL DEFAULT 'CNY',
     advised_at TEXT NOT NULL,
     advice_status TEXT NOT NULL DEFAULT 'pending',
     executed INTEGER NOT NULL DEFAULT 0,
     baseline_date TEXT NOT NULL DEFAULT '',
     baseline_price REAL NOT NULL DEFAULT 0,
     last_date TEXT NOT NULL DEFAULT '',
     last_price REAL NOT NULL DEFAULT 0,
     price_change_pct REAL NOT NULL DEFAULT 0,
     advice_return_pct REAL NOT NULL DEFAULT 0,
     benchmark_code TEXT NOT NULL DEFAULT '',
     benchmark_name TEXT NOT NULL DEFAULT '',
     benchmark_base REAL NOT NULL DEFAULT 0,
     benchmark_change_pct REAL NOT NULL DEFAULT 0,
     excess_pct REAL NOT NULL DEFAULT 0,
     max_return_pct REAL NOT NULL DEFAULT 0,
     min_return_pct REAL NOT NULL DEFAULT 0,
     samples INTEGER NOT NULL DEFAULT 0,
     days_tracked INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'tracking',
     warnings TEXT NOT NULL DEFAULT '[]',
     updated_at TEXT NOT NULL DEFAULT ''
   )`,

  /* ── 期权卖权：卖出的合约（一笔合约一条；到期/平仓后仍保留历史） ───────────── */
  `CREATE TABLE IF NOT EXISTS option_contracts (
     id TEXT PRIMARY KEY,
     /* 来源建议 id（手工登记时为空）。 */
     advice_id TEXT,
     /* 'covered_call' | 'cash_secured_put' */
     strategy TEXT NOT NULL DEFAULT 'covered_call',
     market TEXT NOT NULL DEFAULT 'US',
     underlying_code TEXT NOT NULL DEFAULT '',
     underlying_name TEXT NOT NULL DEFAULT '',
     /* 关联的「我的资产」持仓（覆盖式卖 Call 必有）。 */
     underlying_asset_id TEXT,
     option_code TEXT NOT NULL DEFAULT '',
     option_type TEXT NOT NULL DEFAULT 'call',
     strike REAL NOT NULL DEFAULT 0,
     /* 到期日 YYYY-MM-DD。 */
     expiry TEXT NOT NULL,
     contracts INTEGER NOT NULL DEFAULT 0,
     /* 每张对应的标的股数（美股 100；港股按 HKEX 合约乘数）。 */
     multiplier REAL NOT NULL DEFAULT 100,
     currency TEXT NOT NULL DEFAULT 'USD',
     /* 卖出时的每股价权利金。 */
     premium REAL NOT NULL DEFAULT 0,
     fee REAL NOT NULL DEFAULT 0,
     /* 权利金收入 = premium * multiplier * contracts - fee。 */
     premium_income REAL NOT NULL DEFAULT 0,
     /* 'shares' | 'cash' */
     collateral_kind TEXT NOT NULL DEFAULT 'shares',
     collateral REAL NOT NULL DEFAULT 0,
     underlying_price_at_open REAL NOT NULL DEFAULT 0,
     /* 'open' | 'closed' | 'assigned' | 'expired_otm' */
     status TEXT NOT NULL DEFAULT 'open',
     opened_at TEXT NOT NULL,
     closed_at TEXT,
     close_price REAL,
     realized_pnl REAL,
     note TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,

  /* ── 期权卖权：到期行权跟踪（一个合约一条，幂等；auto_settled 会写股票流水） ─ */
  `CREATE TABLE IF NOT EXISTS option_settlements (
     id TEXT PRIMARY KEY,
     contract_id TEXT NOT NULL UNIQUE,
     expiry TEXT NOT NULL DEFAULT '',
     evaluated_at TEXT NOT NULL,
     /* 结算参考价（美股到期日收盘价 / 港股 HKEX 结算价或收市价）。 */
     reference_price REAL NOT NULL DEFAULT 0,
     /* 参考价口径与来源，必须展示给用户。 */
     price_source TEXT NOT NULL DEFAULT '',
     /* 'otm_no_assignment' | 'assigned' | 'uncertain' */
     verdict TEXT NOT NULL DEFAULT 'uncertain',
     /* 实值金额（每股，本币）：实值时为正。 */
     itm_amount REAL NOT NULL DEFAULT 0,
     itm_pct REAL NOT NULL DEFAULT 0,
     /* 'auto_settled' | 'pending_review' | 'confirmed' | 'dismissed' */
     status TEXT NOT NULL DEFAULT 'pending_review',
     /* 'none' | 'shares_delivered' | 'shares_received' | 'pending' */
     action TEXT NOT NULL DEFAULT 'none',
     /* 生成的股票交易流水 id（交股/收股时非空）。 */
     transaction_id TEXT,
     asset_id TEXT,
     realized_pnl REAL NOT NULL DEFAULT 0,
     note TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL
   )`,

  /* ── 新股打新：打新标的（按 uid 整体覆盖刷新） ────────────────────────────── */
  `CREATE TABLE IF NOT EXISTS ipo_offers (
     id TEXT PRIMARY KEY,
     uid TEXT NOT NULL UNIQUE,
     market TEXT NOT NULL DEFAULT 'CN',
     code TEXT NOT NULL DEFAULT '',
     subscribe_code TEXT NOT NULL DEFAULT '',
     name TEXT NOT NULL DEFAULT '',
     source TEXT NOT NULL DEFAULT 'manual',
     exchange TEXT NOT NULL DEFAULT '',
     board TEXT NOT NULL DEFAULT '',
     issue_price REAL NOT NULL DEFAULT 0,
     price_low REAL NOT NULL DEFAULT 0,
     price_high REAL NOT NULL DEFAULT 0,
     currency TEXT NOT NULL DEFAULT 'CNY',
     lot_size REAL NOT NULL DEFAULT 0,
     max_shares REAL NOT NULL DEFAULT 0,
     subscribe_start TEXT,
     subscribe_end TEXT,
     allotment_date TEXT,
     listing_date TEXT,
     issue_shares REAL NOT NULL DEFAULT 0,
     raise_amount REAL NOT NULL DEFAULT 0,
     issue_pe REAL NOT NULL DEFAULT 0,
     industry_pe REAL NOT NULL DEFAULT 0,
     winning_rate REAL NOT NULL DEFAULT 0,
     oversubscribe REAL NOT NULL DEFAULT 0,
     sponsor TEXT NOT NULL DEFAULT '',
     industry TEXT NOT NULL DEFAULT '',
     prospectus_url TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'unknown',
     advice TEXT NOT NULL DEFAULT '',
     verdict TEXT,
     verdict_reason TEXT NOT NULL DEFAULT '',
     suggested_shares REAL NOT NULL DEFAULT 0,
     win_probability REAL NOT NULL DEFAULT 0,
     expected_return REAL NOT NULL DEFAULT 0,
     confidence REAL NOT NULL DEFAULT 0,
     quality_score REAL NOT NULL DEFAULT 0,
     advice_at TEXT,
     advice_run_id TEXT,
     note TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,

  /* ── 新股打新：我的申购 / 中签记录（一只新股最多一条） ────────────────────── */
  `CREATE TABLE IF NOT EXISTS ipo_subscriptions (
     id TEXT PRIMARY KEY,
     offer_uid TEXT NOT NULL UNIQUE,
     market TEXT NOT NULL DEFAULT 'CN',
     code TEXT NOT NULL DEFAULT '',
     name TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'applied',
     applied_shares REAL NOT NULL DEFAULT 0,
     allotted_shares REAL NOT NULL DEFAULT 0,
     price REAL NOT NULL DEFAULT 0,
     fee REAL NOT NULL DEFAULT 0,
     currency TEXT NOT NULL DEFAULT 'CNY',
     applied_at TEXT NOT NULL DEFAULT '',
     allotted_at TEXT,
     asset_id TEXT,
     transaction_id TEXT,
     note TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,

  /* ── 经济危机预测：历史评估（只增不改，每次 AI 分析新增一行） ─────────────── */
  `CREATE TABLE IF NOT EXISTS crisis_assessments (
     id TEXT PRIMARY KEY,
     /* 产生这次评估的 agent run（手工/定时都走 run）。 */
     run_id TEXT,
     created_at TEXT NOT NULL,
     title TEXT NOT NULL DEFAULT '',
     /* 从 snapshot 派生的冗余列，便于列表/排序查询。 */
     score REAL NOT NULL DEFAULT 0,
     regime TEXT NOT NULL DEFAULT 'expansion',
     probability REAL NOT NULL DEFAULT 0,
     prediction TEXT NOT NULL DEFAULT '',
     /* 冻结的确定性指标快照（JSON，写入时的读数，便于复盘）。 */
     snapshot TEXT NOT NULL DEFAULT '{}',
     scenarios TEXT NOT NULL DEFAULT '[]',
     transmission TEXT NOT NULL DEFAULT '[]',
     measures TEXT NOT NULL DEFAULT '[]',
     confidence REAL NOT NULL DEFAULT 0,
     sources TEXT NOT NULL DEFAULT '[]',
     warnings TEXT NOT NULL DEFAULT '[]',
     next_review_at TEXT
   )`,

  `CREATE TABLE IF NOT EXISTS agent_runs (
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     status TEXT NOT NULL,
     target TEXT,
     title TEXT NOT NULL DEFAULT '',
     summary TEXT NOT NULL DEFAULT '',
     error TEXT,
     turns INTEGER NOT NULL DEFAULT 0,
     prompt_tokens INTEGER NOT NULL DEFAULT 0,
     completion_tokens INTEGER NOT NULL DEFAULT 0,
     started_at TEXT NOT NULL,
     finished_at TEXT,
     cache_session_id TEXT,
     pipeline_id TEXT
   )`,

  `CREATE TABLE IF NOT EXISTS agent_inference_requests (
     id INTEGER PRIMARY KEY,
     run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
     turn INTEGER NOT NULL,
     purpose TEXT NOT NULL,
     model TEXT NOT NULL,
     estimated_prompt_tokens INTEGER NOT NULL,
     prompt_tokens INTEGER,
     completion_tokens INTEGER,
     cached_tokens INTEGER,
     reasoning_tokens INTEGER,
     ttft_ms INTEGER,
     first_text_ms INTEGER,
     latency_ms INTEGER NOT NULL,
     http_attempts INTEGER NOT NULL,
     finish_reason TEXT,
     error_code TEXT
   )`,

  `CREATE TABLE IF NOT EXISTS agent_steps (
     id TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     idx INTEGER NOT NULL DEFAULT 0,
     label TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'pending',
     detail TEXT NOT NULL DEFAULT '',
     tool_name TEXT,
     tool_args TEXT,
     tool_result TEXT,
     started_at TEXT,
     finished_at TEXT
   )`,

  `CREATE TABLE IF NOT EXISTS chat_sessions (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,

  `CREATE TABLE IF NOT EXISTS chat_messages (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     role TEXT NOT NULL,
     content TEXT NOT NULL DEFAULT '',
     tool_calls TEXT,
     tool_call_id TEXT,
     run_id TEXT,
     created_at TEXT NOT NULL
   )`,

  `CREATE TABLE IF NOT EXISTS kv (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL DEFAULT ''
   )`,

  /* ── P1-1 audit trail: every tool call that could change state or reach out ── */
  `CREATE TABLE IF NOT EXISTS audit_log (
     id TEXT PRIMARY KEY,
     at TEXT NOT NULL,
     run_id TEXT,
     session_id TEXT,
     tool TEXT NOT NULL,
     risk TEXT NOT NULL DEFAULT 'read',
     outcome TEXT NOT NULL DEFAULT 'executed',
     entity TEXT,
     entity_id TEXT,
     summary TEXT NOT NULL DEFAULT '',
     args TEXT NOT NULL DEFAULT ''
   )`,

  /* ── P1-1 pending writes (approval mode) ──────────────────────────────────── */
  `CREATE TABLE IF NOT EXISTS pending_writes (
     id TEXT PRIMARY KEY,
     run_id TEXT,
     session_id TEXT,
     tool TEXT NOT NULL,
     args TEXT NOT NULL DEFAULT '{}',
     summary TEXT NOT NULL DEFAULT '',
     risk TEXT NOT NULL DEFAULT 'write',
     status TEXT NOT NULL DEFAULT 'pending',
     created_at TEXT NOT NULL,
     decided_at TEXT,
     result TEXT
   )`,

  /* ── P1-3 per-run message transcript (resume + trajectory replay) ─────────── */
  `CREATE TABLE IF NOT EXISTS agent_run_messages (
     id TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     role TEXT NOT NULL,
     content TEXT NOT NULL DEFAULT '',
     tool_calls TEXT,
     tool_call_id TEXT,
     name TEXT,
     reasoning_content TEXT,
     created_at TEXT NOT NULL
   )`,
];

export const INDEX_STATEMENTS: string[] = [
  'CREATE INDEX IF NOT EXISTS idx_assets_created ON assets(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_assets_market ON assets(market)',
  'CREATE INDEX IF NOT EXISTS idx_transactions_asset ON transactions(asset_id)',
  'CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(trade_date)',
  'CREATE INDEX IF NOT EXISTS idx_watchlist_created ON watchlist(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_advice_status ON advice(status)',
  'CREATE INDEX IF NOT EXISTS idx_advice_batch ON advice(batch_id)',
  'CREATE INDEX IF NOT EXISTS idx_advice_created ON advice(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_advice_outcomes_advised ON advice_outcomes(advised_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_advice_outcomes_status ON advice_outcomes(status)',
  'CREATE INDEX IF NOT EXISTS idx_runs_kind_started ON agent_runs(kind, started_at)',
  'CREATE INDEX IF NOT EXISTS idx_inference_run ON agent_inference_requests(run_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_steps_run ON agent_steps(run_id, idx)',
  'CREATE INDEX IF NOT EXISTS idx_messages_session ON chat_messages(session_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at)',
  'CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_log(run_id)',
  'CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_writes(status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_run_messages ON agent_run_messages(run_id, idx)',
  'CREATE INDEX IF NOT EXISTS idx_ipo_offers_market ON ipo_offers(market, subscribe_start DESC)',
  'CREATE INDEX IF NOT EXISTS idx_ipo_offers_status ON ipo_offers(status)',
  'CREATE INDEX IF NOT EXISTS idx_ipo_offers_listing ON ipo_offers(listing_date)',
  'CREATE INDEX IF NOT EXISTS idx_ipo_subscriptions_status ON ipo_subscriptions(status)',
  /* 期权卖权：列表按状态 + 到期日取（到期扫描只查 open 且已到期的）。 */
  'CREATE INDEX IF NOT EXISTS idx_option_contracts_status ON option_contracts(status, expiry)',
  'CREATE INDEX IF NOT EXISTS idx_option_contracts_expiry ON option_contracts(expiry)',
  'CREATE INDEX IF NOT EXISTS idx_option_contracts_underlying ON option_contracts(underlying_asset_id)',
  'CREATE INDEX IF NOT EXISTS idx_option_contracts_market ON option_contracts(market, opened_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_option_settlements_status ON option_settlements(status, expiry)',
  'CREATE INDEX IF NOT EXISTS idx_option_settlements_expiry ON option_settlements(expiry)',
  /* 经济危机：列表/趋势/最近一次都按 created_at 倒序取。 */
  'CREATE INDEX IF NOT EXISTS idx_crisis_assessments_created ON crisis_assessments(created_at DESC)',
];

/** Applies pragmas, creates missing tables/columns/indexes. Idempotent. */
export function migrateSchema(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  for (const statement of SCHEMA_STATEMENTS) db.exec(statement);

  // Forward compatibility for databases created by earlier builds.
  ensureColumn(db, 'assets', 'price_prev_close', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'watchlist', 'price_prev_close', 'REAL NOT NULL DEFAULT 0');
  // P0/P1 additions.
  ensureColumn(db, 'settings', 'llm_context_tokens', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'settings', 'tool_policy', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'settings', 'mcp_servers', "TEXT NOT NULL DEFAULT '[]'");
  // P3 淘汰机制：退役状态 + 连续退役次数（老库补列，默认在池/0 次）。
  ensureColumn(db, 'watchlist', 'status', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, 'watchlist', 'retired_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'watchlist', 'retired_at', 'TEXT');
  ensureColumn(db, 'watchlist', 'retire_streak', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'settings', 'watchlist_retire_delete_runs', 'INTEGER NOT NULL DEFAULT 3');
  // 标的预期收益的到达期限（自由文本，如「6-12 个月」）。
  ensureColumn(db, 'watchlist', 'expected_return_horizon', "TEXT NOT NULL DEFAULT ''");
  // 思考模型（DeepSeek reasoning）要求把 assistant 的思考轨迹回传；老库补列，
  // 否则续跑一个工具循环会在第一轮就 400。
  ensureColumn(db, 'agent_run_messages', 'reasoning_content', 'TEXT');
  ensureColumn(db, 'agent_runs', 'cache_session_id', 'TEXT');
  ensureColumn(db, 'agent_runs', 'pipeline_id', 'TEXT');
  // 定时任务数组（2026-10）：旧库只有单任务的 schedule_* 列，读取时迁移到这一列。
  ensureColumn(db, 'settings', 'schedules', "TEXT NOT NULL DEFAULT '[]'");
  // 打新结论的「胜率 + 预期收益」（2026-10 补）：只有 AI 分析会写，老库给 0 = 未评估。
  ensureColumn(db, 'ipo_offers', 'win_probability', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'ipo_offers', 'expected_return', 'REAL NOT NULL DEFAULT 0');
  // 一句话结论理由（2026-10-17 补）：高胜率却判「本期不参与」时必须能说明绑定约束（预算/一手金额）。
  ensureColumn(db, 'ipo_offers', 'verdict_reason', "TEXT NOT NULL DEFAULT ''");
  // 期权卖权（2026-10 增）：建议行的标的种类 + 卖权方案 JSON。
  ensureColumn(db, 'advice', 'instrument', "TEXT NOT NULL DEFAULT 'stock'");
  ensureColumn(db, 'advice', 'option_plan', "TEXT NOT NULL DEFAULT ''");
  // 期权卖权设置：各市场可用现金、到期结算模式、是否随流水线一起跑。
  ensureColumn(db, 'settings', 'option_cash_hkd', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'settings', 'option_cash_usd', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'settings', 'option_settle_mode', "TEXT NOT NULL DEFAULT 'auto'");
  ensureColumn(db, 'settings', 'option_run_with_pipeline', 'INTEGER NOT NULL DEFAULT 1');
  // 月投资预算：卖出是否返还当月额度（2026-11 增）。老库补列 = 0（保持「卖出不释放预算」）。
  ensureColumn(db, 'settings', 'budget_sell_refund', 'INTEGER NOT NULL DEFAULT 0');

  for (const statement of INDEX_STATEMENTS) db.exec(statement);
}

export function ensureColumn(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name?: unknown }[];
  if (rows.some((row) => String(row.name) === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
