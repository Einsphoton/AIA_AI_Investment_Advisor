/**
 * 经济危机评估：SQLite 表 / 仓储 / 备份往返 / 清空计数（数据层）。
 *
 * 全部离线、临时库：不触网、不启动 HTTP。覆盖：
 *  - 建表幂等 + 列/索引存在；
 *  - create 的 score/regime/createdAt 回填与默认值；
 *  - 列表排序（created_at DESC + 同毫秒 rowid 兜底）、limit 与 getLatest；
 *  - JSON 列容错（坏 JSON → 空数组/降级快照，不抛）；
 *  - delete / exportAll / importAll（merge 去重、replace 清空、老备份缺字段）；
 *  - clearAllData 计数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CRISIS_HORIZON_MONTHS,
  CRISIS_THRESHOLDS,
  type CrisisMeasure,
  type CrisisScenario,
  type CrisisSnapshot,
} from '@aia/shared';

import { createRepo } from '../src/db/repo.js';
import { buildBackupPayload, importBackupPayload } from '../src/services/backup.js';
import { toDashboardCrisis } from '../src/services/crisis-store.js';
import type { NewCrisisAssessment } from '../src/types/models.js';
import type { Repo } from '../src/types/repo.js';

function tempRepo(): { repo: Repo; dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-crisis-'));
  const dbPath = path.join(dir, 'advisor.db');
  const repo = createRepo(dbPath);
  repo.migrate();
  return { repo, dir, dbPath };
}

/* ─────────────────────────────── 样例构造 ───────────────────────────────── */

function sampleSnapshot(over: Partial<CrisisSnapshot> = {}): CrisisSnapshot {
  return {
    asOf: '2026-10-31T12:00:00.000+08:00',
    score: 62.5,
    regime: 'contraction',
    probability: 0.68,
    horizonMonths: CRISIS_HORIZON_MONTHS,
    drivers: ['pmi_manufacturing'],
    signals: [],
    indices: [],
    thresholds: { ...CRISIS_THRESHOLDS },
    warnings: [],
    notes: [],
    ...over,
  };
}

function sampleScenarios(): CrisisScenario[] {
  return [
    {
      id: 'base',
      label: '基准情景',
      probability: 0.6,
      horizonMonths: CRISIS_HORIZON_MONTHS,
      description: '增长继续放缓但不失速。',
      triggers: ['PMI 连续两月低于 50'],
      portfolioImpact: '权益回撤 5%-10%。',
    },
    {
      id: 'stress',
      label: '压力情景',
      probability: 0.4,
      horizonMonths: CRISIS_HORIZON_MONTHS,
      description: '信用利差走阔，盈利下修。',
      triggers: ['PPI 同比低于 -3%'],
      portfolioImpact: '权益回撤 15%-25%。',
    },
  ];
}

function sampleMeasures(): CrisisMeasure[] {
  return [
    {
      id: 'm-cash',
      category: 'cash',
      priority: 1,
      title: '提高现金比例',
      action: '把组合现金比例提高到 30% 以上，分批减仓高波动资产。',
      rationale: '风险分已进入衰退档，先保留流动性。',
      trigger: { kind: 'immediate' },
      active: true,
      target: '现金占组合 ≥30%',
      guardrail: '单日减仓不超过持仓 10%。',
    },
    {
      id: 'm-watch',
      category: 'watch',
      priority: 2,
      title: '监控回撤阈值',
      action: '当沪深300 回撤达到 15% 时再执行第二档减仓。',
      rationale: '避免一次性卖在情绪低点。',
      trigger: { kind: 'drawdown_at_least', threshold: 15 },
      active: false,
      target: '回撤 ≥15% 触发第二档',
      guardrail: '不得加杠杆对冲。',
    },
    {
      id: 'm-review',
      category: 'discipline',
      priority: 3,
      title: '固定复审节奏',
      action: '每月最后一个交易日复审指标与措施触发状态。',
      rationale: '保持纪律。',
      trigger: { kind: 'manual' },
      active: true,
      target: '每月复审一次',
      guardrail: '复审前不新增仓位。',
    },
  ];
}

function sampleAssessment(over: Partial<NewCrisisAssessment> & { id?: string } = {}): NewCrisisAssessment {
  return {
    id: over.id ?? 'crisis-1',
    runId: over.runId ?? null,
    createdAt: over.createdAt ?? '2026-10-31T12:00:00.000+08:00',
    title: '经济危机预测：衰退风险升温',
    snapshot: over.snapshot ?? sampleSnapshot(),
    prediction: '## 一、当前阶段\n风险分上行，进入衰退档。',
    probability: over.probability ?? 0.68,
    scenarios: over.scenarios ?? sampleScenarios(),
    transmission: over.transmission ?? ['PMI 下行 → 盈利下修 → 权益估值压缩'],
    measures: over.measures ?? sampleMeasures(),
    confidence: over.confidence ?? 0.62,
    sources: over.sources ?? ['eastmoney-macro', 'eastmoney-index'],
    warnings: over.warnings ?? [],
    nextReviewAt: over.nextReviewAt ?? '2026-11-30T00:00:00.000+08:00',
    score: over.score,
    regime: over.regime,
  };
}

/* ─────────────────────────────── 建表 / 空库 ────────────────────────────── */

test('repo: crisis_assessments 建表幂等，列与索引齐全，空库返回空列表', () => {
  const { repo, dir, dbPath } = tempRepo();
  try {
    // 再跑一次 migrate 不得抛（每次启动都会跑）。
    repo.migrate();
    assert.deepEqual(repo.listCrisisAssessments(), []);
    assert.equal(repo.getLatestCrisisAssessment(), undefined);
    assert.equal(repo.getCrisisAssessment('nope'), undefined);
  } finally {
    repo.close();
  }

  const raw = new DatabaseSync(dbPath);
  try {
    const columns = new Set(
      (raw.prepare('PRAGMA table_info(crisis_assessments)').all() as unknown as { name?: unknown }[]).map((row) =>
        String(row.name),
      ),
    );
    for (const column of [
      'id',
      'run_id',
      'created_at',
      'title',
      'score',
      'regime',
      'probability',
      'prediction',
      'snapshot',
      'scenarios',
      'transmission',
      'measures',
      'confidence',
      'sources',
      'warnings',
      'next_review_at',
    ]) {
      assert.ok(columns.has(column), `缺列 ${column}`);
    }
    const indexes = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as unknown as {
      name?: unknown;
    }[]).map((row) => String(row.name));
    assert.ok(indexes.includes('idx_crisis_assessments_created'), 'created_at 索引必须存在');
  } finally {
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repo: 重新打开同一个库不会破坏已有危机评估（迁移幂等）', () => {
  const { repo, dir, dbPath } = tempRepo();
  try {
    repo.createCrisisAssessment(sampleAssessment({ id: 'keep-me' }));
  } finally {
    repo.close();
  }
  const reopened = createRepo(dbPath);
  reopened.migrate();
  try {
    assert.equal(reopened.getCrisisAssessment('keep-me')?.title, '经济危机预测：衰退风险升温');
    assert.equal(reopened.listCrisisAssessments().length, 1);
  } finally {
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ─────────────────────────── create：回填 / 默认值 ───────────────────────── */

test('repo: createCrisisAssessment 的 score/regime 缺省从快照回填，其它字段给默认值', () => {
  const { repo, dir } = tempRepo();
  try {
    const created = repo.createCrisisAssessment({
      ...sampleAssessment({ id: 'backfill' }),
      // 显式置 undefined：模拟调用方没传这些可选字段。
      createdAt: undefined,
      confidence: undefined,
      sources: undefined,
      warnings: undefined,
      nextReviewAt: undefined,
      score: undefined,
      regime: undefined,
    });
    // 快照 62.5 / contraction → 冗余列回填同一口径。
    assert.equal(created.score, 62.5);
    assert.equal(created.regime, 'contraction');
    assert.match(created.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
    assert.deepEqual(created.snapshot, sampleSnapshot(), '快照必须原样往返');
    assert.equal(created.confidence, 0);
    assert.deepEqual(created.sources, []);
    assert.deepEqual(created.warnings, []);
    assert.equal(created.nextReviewAt, null);
    assert.equal(created.runId, null);
    assert.deepEqual(created.scenarios, sampleScenarios());
    assert.deepEqual(created.measures, sampleMeasures());

    // 显式传入的 score/regime 覆盖快照（服务端可以从别的口径覆盖，但列与快照各自保留）。
    const explicit = repo.createCrisisAssessment(
      sampleAssessment({ id: 'explicit', score: 81, regime: 'crisis', snapshot: sampleSnapshot({ score: 20 }) }),
    );
    assert.equal(explicit.score, 81);
    assert.equal(explicit.regime, 'crisis');

    // 缺省字段（undefined）写库时落默认值，不因 NOT NULL 抛错。
    assert.equal(repo.listCrisisAssessments().length, 2);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ─────────────────────── 列表排序 / limit / getLatest ───────────────────── */

test('repo: 列表 new→old，同一毫秒用 rowid 兜底；limit 默认 30 且封顶 200', () => {
  const { repo, dir } = tempRepo();
  try {
    repo.createCrisisAssessment(sampleAssessment({ id: 'old', createdAt: '2026-10-01T09:00:00.000+08:00' }));
    repo.createCrisisAssessment(sampleAssessment({ id: 'tie-a', createdAt: '2026-10-20T09:00:00.000+08:00' }));
    repo.createCrisisAssessment(sampleAssessment({ id: 'tie-b', createdAt: '2026-10-20T09:00:00.000+08:00' }));

    // 同一毫秒按插入顺序倒序（rowid 兜底）：后写入的 tie-b 在前。
    assert.deepEqual(
      repo.listCrisisAssessments().map((row) => row.id),
      ['tie-b', 'tie-a', 'old'],
    );
    assert.equal(repo.getLatestCrisisAssessment()?.id, 'tie-b');
    assert.deepEqual(
      repo.listCrisisAssessments({ limit: 2 }).map((row) => row.id),
      ['tie-b', 'tie-a'],
    );
    // limit 非法/0 → 回到默认值（不是「不返回」）。
    assert.equal(repo.listCrisisAssessments({ limit: 0 }).length, 3);
    assert.equal(repo.listCrisisAssessments({ limit: -5 }).length, 3);
    // 上限 200：塞 205 条后最多只返回 200（避免一次读回全部正文）。
    for (let i = 0; i < 205; i += 1) {
      repo.createCrisisAssessment(
        sampleAssessment({ id: `bulk-${i}`, createdAt: `2026-09-${String((i % 28) + 1).padStart(2, '0')}T09:00:00.000+08:00` }),
      );
    }
    assert.equal(repo.listCrisisAssessments({ limit: 100_000 }).length, 200);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ───────────────────────────── JSON 列容错 ─────────────────────────────── */

test('repo: JSON 列坏数据降级为空数组/降级快照，不抛且不影响列表', () => {
  const { repo, dir, dbPath } = tempRepo();
  repo.createCrisisAssessment(sampleAssessment({ id: 'dirty' }));
  repo.close();

  const raw = new DatabaseSync(dbPath);
  try {
    raw
      .prepare(
        `UPDATE crisis_assessments SET
           snapshot = ?, scenarios = ?, transmission = ?, measures = ?, sources = ?, warnings = ?
         WHERE id = ?`,
      )
      .run('{"score":', 'not-json', '{"a":1}', 'null', '[]', '[1,"保留的告警"]', 'dirty');
  } finally {
    raw.close();
  }

  const reopened = createRepo(dbPath);
  try {
    const row = reopened.getCrisisAssessment('dirty');
    assert.ok(row, '一条脏数据不得让整个列表读不出来');
    assert.deepEqual(row!.scenarios, []);
    assert.deepEqual(row!.measures, []);
    assert.deepEqual(row!.transmission, []);
    assert.deepEqual(row!.sources, []);
    assert.deepEqual(row!.warnings, ['保留的告警'], '数组里非字符串条目丢弃、字符串保留');
    // 坏快照降级：保留冗余列的分数/阶段，明细为空并带明确警告（绝不伪装成 0 风险）。
    assert.equal(row!.snapshot.score, row!.score);
    assert.equal(row!.snapshot.regime, row!.regime);
    assert.deepEqual(row!.snapshot.signals, []);
    assert.deepEqual(row!.snapshot.indices, []);
    assert.equal(row!.snapshot.horizonMonths, CRISIS_HORIZON_MONTHS);
    assert.ok(row!.snapshot.warnings.some((warning) => warning.includes('降级')), row!.snapshot.warnings.join('|'));
    assert.equal(reopened.listCrisisAssessments().length, 1);
  } finally {
    reopened.close();
  }

  // 对象数组里的非对象条目被丢弃，合法条目保留。
  const raw2 = new DatabaseSync(dbPath);
  try {
    raw2
      .prepare('UPDATE crisis_assessments SET measures = ?, scenarios = ? WHERE id = ?')
      .run('[{"id":"m1","category":"cash"},7]', '{"broken":', 'dirty');
  } finally {
    raw2.close();
  }
  const third = createRepo(dbPath);
  try {
    assert.equal(third.getCrisisAssessment('dirty')?.measures.length, 1);
    assert.equal(third.getCrisisAssessment('dirty')?.measures[0]?.id, 'm1');
  } finally {
    third.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ─────────────────────────────── delete ─────────────────────────────────── */

test('repo: deleteCrisisAssessment 返回是否真的删掉，删除后 get/list 同步', () => {
  const { repo, dir } = tempRepo();
  try {
    repo.createCrisisAssessment(sampleAssessment({ id: 'del-1' }));
    assert.equal(repo.deleteCrisisAssessment('del-1'), true);
    assert.equal(repo.deleteCrisisAssessment('del-1'), false, '重复删除返回 false 而不是抛错');
    assert.equal(repo.getCrisisAssessment('del-1'), undefined);
    assert.equal(repo.listCrisisAssessments().length, 0);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ─────────────────────── 备份导出 / 导入 / 老备份 ───────────────────────── */

test('repo: exportAll 带上全部评估，importAll 往返一致、merge 去重、replace 清空', () => {
  const source = tempRepo();
  const target = tempRepo();
  const replaced = tempRepo();
  try {
    source.repo.createCrisisAssessment(
      sampleAssessment({ id: 'crisis-a', createdAt: '2026-10-01T09:00:00.000+08:00', runId: 'run-a' }),
    );
    source.repo.createCrisisAssessment(
      sampleAssessment({
        id: 'crisis-b',
        createdAt: '2026-10-30T09:00:00.000+08:00',
        score: 78,
        regime: 'crisis',
        snapshot: sampleSnapshot({ score: 78, regime: 'crisis', drivers: ['pmi_manufacturing', 'spread'] }),
        measures: sampleMeasures(),
      }),
    );
    const bundle = source.repo.exportAll();
    assert.equal(bundle.crisisAssessments.length, 2);
    assert.equal(bundle.crisisAssessments[0]?.id, 'crisis-b', '导出也按新→旧');

    const clone = JSON.parse(JSON.stringify(bundle));
    const result = target.repo.importAll(clone, 'merge');
    assert.equal(result.crisisAssessments, 2);
    assert.equal(result.skipped, 0);
    assert.deepEqual(target.repo.exportAll(), bundle, 'JSON 往返后 durable 字段必须一致');
    assert.equal(target.repo.getCrisisAssessment('crisis-b')?.snapshot.drivers.length, 2);

    // merge 再导一次：按 id 去重，不产生第二份。
    const again = target.repo.importAll(clone, 'merge');
    assert.equal(again.crisisAssessments, 0);
    assert.equal(again.skipped, 2);
    assert.equal(target.repo.listCrisisAssessments().length, 2);

    // replace：先清空（包括目标库里多出来的旧评估），再整体写入。
    replaced.repo.createCrisisAssessment(sampleAssessment({ id: 'junk' }));
    const replacedResult = replaced.repo.importAll(clone, 'replace');
    assert.equal(replacedResult.crisisAssessments, 2);
    assert.equal(replaced.repo.getCrisisAssessment('junk'), undefined, 'replace 必须清掉目标库既有评估');
    assert.deepEqual(replaced.repo.exportAll(), bundle);
  } finally {
    source.repo.close();
    target.repo.close();
    replaced.repo.close();
    for (const entry of [source, target, replaced]) fs.rmSync(entry.dir, { recursive: true, force: true });
  }
});

test('repo: 老备份缺 crisisAssessments 字段按空数组处理，不清空已有评估', () => {
  const { repo, dir } = tempRepo();
  try {
    repo.createCrisisAssessment(sampleAssessment({ id: 'existing' }));
    // 2026-10 之前的备份没有 crisisAssessments：模拟成「其它数据 + 缺字段」。
    const legacyBundle = {
      assets: [],
      transactions: [],
      watchlist: [],
      advice: [],
      ipoOffers: [],
      ipoSubscriptions: [],
      optionContracts: [],
      optionSettlements: [],
      crisisAssessments: undefined as unknown as never[],
    };
    const result = repo.importAll(legacyBundle, 'merge');
    assert.equal(result.crisisAssessments, 0);
    assert.equal(repo.listCrisisAssessments().length, 1, '缺字段的老备份不得清掉已有评估');
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup service: 危机评估随备份导出并可在新库恢复（正文 + 冻结快照 + score/regime）', () => {
  const source = tempRepo();
  const target = tempRepo();
  try {
    source.repo.createCrisisAssessment(
      sampleAssessment({ id: 'crisis-payload', createdAt: '2026-10-15T08:00:00.000+08:00', runId: 'run-payload' }),
    );
    const payload = buildBackupPayload(source.repo);
    assert.equal(payload.crisisAssessments?.length, 1);
    const wire = payload.crisisAssessments![0]!;
    // 线上结构不带顶层 score/regime（冻结在 snapshot 里）。
    assert.equal('score' in (wire as unknown as Record<string, unknown>), false);
    assert.equal(wire.snapshot.score, 62.5);
    assert.equal(wire.snapshot.regime, 'contraction');
    assert.equal(wire.prediction.includes('风险分上行'), true);

    const result = importBackupPayload(target.repo, payload, 'merge');
    assert.equal(result.crisisAssessments, 1);
    const restored = target.repo.getCrisisAssessment('crisis-payload');
    assert.equal(restored?.score, 62.5, 'score 从快照回填到冗余列');
    assert.equal(restored?.regime, 'contraction');
    assert.equal(restored?.runId, 'run-payload');
    assert.deepEqual(restored?.snapshot, sampleSnapshot());
    assert.deepEqual(restored?.scenarios, sampleScenarios());
    assert.deepEqual(restored?.measures, sampleMeasures());

    // 老备份（没有危机字段）：导入不报错，计数为 0。
    const legacy = {
      schema: 'ai-investment-advisor/backup' as const,
      version: 1,
      exportedAt: '2026-09-01T00:00:00.000+08:00',
      appVersion: 'test',
      assets: [],
      transactions: [],
      watchlist: [],
      advice: [],
    };
    const legacyResult = importBackupPayload(target.repo, legacy, 'merge');
    assert.equal(legacyResult.crisisAssessments, 0);
    assert.equal(target.repo.listCrisisAssessments().length, 1);
  } finally {
    source.repo.close();
    target.repo.close();
    fs.rmSync(source.dir, { recursive: true, force: true });
    fs.rmSync(target.dir, { recursive: true, force: true });
  }
});

/* ───────────────────────────── clearAllData ────────────────────────────── */

test('repo: clearAllData 删除 crisis_assessments 并计数', () => {
  const { repo, dir } = tempRepo();
  try {
    repo.createCrisisAssessment(sampleAssessment({ id: 'c-1' }));
    repo.createCrisisAssessment(sampleAssessment({ id: 'c-2' }));
    const cleared = repo.clearAllData();
    assert.equal(cleared.crisisAssessments, 2);
    assert.ok(cleared.deleted >= 2);
    assert.equal(repo.listCrisisAssessments().length, 0);
    assert.equal(repo.getLatestCrisisAssessment(), undefined);
    // 空库再清一次：计数 0，幂等。
    assert.equal(repo.clearAllData().crisisAssessments, 0);
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ────────────────────── Dashboard 卡映射（纯函数口径） ─────────────────── */

test('crisis-store: toDashboardCrisis 统计措施、scoreChange 只在有上一次评估时给出', () => {
  const { repo, dir } = tempRepo();
  try {
    repo.createCrisisAssessment(sampleAssessment({ id: 'older', createdAt: '2026-10-01T09:00:00.000+08:00', score: 50 }));
    repo.createCrisisAssessment(sampleAssessment({ id: 'newer', createdAt: '2026-10-30T09:00:00.000+08:00', score: 62.5 }));
    const rows = repo.listCrisisAssessments({ limit: 2 });
    const card = toDashboardCrisis(rows[0]!, rows[1]!);
    assert.equal(card.assessmentId, 'newer');
    assert.equal(card.score, 62.5);
    assert.equal(card.regime, 'contraction');
    assert.equal(card.measureCount, 3);
    assert.equal(card.activeMeasureCount, 2, 'immediate/manual 视为已触发');
    assert.equal(card.scoreChange, 12.5, '62.5 - 50 = +12.5（风险上升）');

    const only = toDashboardCrisis(rows[0]!, null);
    assert.equal(only.scoreChange, null, '没有上一次评估时必须是 null，不能拿 0 冒充持平');
  } finally {
    repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});