/**
 * 经济危机确定性指标引擎（Crisis Radar 的“数”这一半）。
 *
 * 设计原则（与整个仓库一致）：
 *   · **确定性**：同样的上游数据 → 同样的风险分，可重建、可复盘、可单测；
 *   · **有据可依**：每个数字都来自数据源，缺失写进 `warnings` / `notes`，绝不当 0；
 *   · **AI 只做解释**：模型引用本模块产出的快照来写预测与措施，不能改写分数。
 *
 * 本文件由 `crisis-engine` 实现；下面的导出签名是冻结契约，`routes/crisis.ts`
 * 与 `services/crisis-pipeline.ts` 只按这些签名调用。
 *
 * Owner: agent-engine.
 *
 * ─────────────────────────────── 打分模型（实现口径） ───────────────────────────────
 *
 * 1. 每条信号有一个**设计权重**（`CrisisSignal.weight`，维度内合计 1；缺失信号为 0）；
 * 2. 每条信号用 `linearRisk` 归一化成 `risk ∈ [0,1]`（“越大越危险”，阈值常量见下）；
 * 3. 维度风险 = 维度内**可用**信号按设计权重的加权平均（缺失信号不参与分母）；
 * 4. 综合分 `score = Σ(归一化维度权重 × 维度风险) × 100`：
 *    维度权重取 `CRISIS_CATEGORY_WEIGHTS`；某个维度的**全部**信号都缺失时，
 *    该维度整体剔除，剩余维度权重重新归一 —— 缺失只降低覆盖度，绝不把分数拉向 0；
 * 5. 单条信号的 `contribution = 归一化维度权重 × 维度内归一化信号权重 × risk × 100`
 *    （1 位小数），因此 `Σ contribution ≈ score`，`drivers` 取 contribution 最大的 3 条；
 * 6. `regime = regimeOf(score)`，`probability = probabilityOf(score)`（logistic，52 分≈50%）。
 *
 * 数据源（全部零 Key，复用现有模块，不新增第三方依赖）：
 *   · 宏观：`datasources/macro.ts` 的 `macroReport` 原始行
 *     （PMI / CPI / PPI / GDP / 货币供应 / LPR，取最新与上一期算方向）；
 *   · 市场压力：`datasources/registry.ts` 的 `getSeries({range:'1y', interval:'day'})`，
 *     三个代理见 shared 的 `CRISIS_INDEX_PROXIES`（A股 000300 指数；港股/美股上游
 *     指数序列实测不可用，用本市场 ETF 02800 / SPY 代理并标 `proxy:true`）；
 *   · 外部冲击：`registry.getIndices()`（东财优先、腾讯兜底）的全球指数当日涨跌。
 *
 * 容错约定：所有上游用 `Promise.allSettled` 并行 + 每项软超时；单项失败只进
 * `warnings` 并把该信号置缺失（value=null，weight=0）；全部失败返回
 * `emptyCrisisSnapshot(warnings)`（中性 50 分 + 明确“不可判断”，不是 0 风险）。
 * 缓存：`kv[CRISIS_SNAPSHOT_KV_KEY] = {at, snapshot}`，TTL 30 分钟；读写/JSON
 * 损坏一律不得抛出，损坏时退化为重新计算。
 */
import {
  CRISIS_CATEGORY_WEIGHTS,
  CRISIS_HORIZON_MONTHS,
  CRISIS_INDEX_PROXIES,
  CRISIS_REGIMES,
  CRISIS_SIGNAL_CATEGORY_LABELS,
  CRISIS_SNAPSHOT_TTL_MS,
  CRISIS_THRESHOLDS,
} from '@aia/shared';
import type {
  CrisisIndexStress,
  CrisisMeasure,
  CrisisRegime,
  CrisisSignal,
  CrisisSignalCategory,
  CrisisSnapshot,
  CrisisThresholds,
  Quote,
  SeriesPoint,
  SeriesResponse,
} from '@aia/shared';

import { errorMessage } from '../datasources/http.js';
import { macroReport, periodOf } from '../datasources/macro.js';
import { getIndices, getSeries } from '../datasources/registry.js';
import type { Sourced } from '../datasources/types.js';
import type { Repo } from '../types/repo.js';

/** 实时快照的缓存键（`kv` 表；TTL 见 `CRISIS_SNAPSHOT_TTL_MS`）。 */
export const CRISIS_SNAPSHOT_KV_KEY = 'crisis.snapshot';

export interface CrisisSnapshotOptions {
  /** 忽略缓存，强制重新抓取上游。 */
  force?: boolean;
}

/* ═════════════════════════ 一、风险映射阈值（唯一口径） ═════════════════════════
 *
 * 每个常量都回答“为什么这个数算 0 分 / 1 分”。改阈值必须同步
 * `test/crisis-engine.test.ts` 的边界用例，否则风险分不可复盘。
 */

/**
 * 制造业 PMI：52 视为健康扩张（risk 0），44 视为深度收缩（risk 1），跨度 8。
 * 50 是官方荣枯线，恰好落在 (52-50)/8 = 0.25 —— 临界收缩只给四分之一风险，
 * 避免 PMI 刚跌破 50 就把综合分推到“衰退”。
 */
export const PMI_MANUFACTURING_ZERO_RISK = 52;
export const PMI_MANUFACTURING_FULL_RISK = 44;

/**
 * 非制造业 PMI：官方口径同样以 50 为荣枯线，但其历史中枢通常比制造业高约 1 点，
 * 因此阈值整体上移 1 点（53 → 0，45 → 1），跨度保持 8，保证两个 PMI 可比。
 */
export const PMI_NON_MANUFACTURING_ZERO_RISK = 53;
export const PMI_NON_MANUFACTURING_FULL_RISK = 45;

/**
 * GDP 同比：5% 左右是中国经济的潜在增速（risk 0），0% 视为深度收缩（risk 1）。
 * 注意 GDP 是**季度**数据，天然滞后，只用于确认趋势而不是抢跑。
 */
export const GDP_ZERO_RISK = 5;
export const GDP_FULL_RISK = 0;

/**
 * CPI 同比是双向风险：
 *   · 通缩：低于 1% 开始计风险，-1% 满风险（需求塌陷比温和通胀可怕得多）；
 *   · 通胀：高于 3% 开始计风险，5% 满风险（货币政策会被迫收紧）；
 * 取两者较大值，因此 CPI 在 [1%, 3%] 区间内 risk = 0。
 */
export const CPI_DEFLATION_ZERO_RISK = 1;
export const CPI_DEFLATION_FULL_RISK = -1;
export const CPI_INFLATION_ZERO_RISK = 3;
export const CPI_INFLATION_FULL_RISK = 5;

/**
 * PPI 同比：为负即工业品通缩（企业利润被压缩、投资意愿下降），-6% 满风险。
 * 0% 以上不计风险（上游原材料涨价由 CPI 侧覆盖）。
 */
export const PPI_ZERO_RISK = 0;
export const PPI_FULL_RISK = -6;

/**
 * M1-M2 剪刀差（M1 同比 - M2 同比）：为负说明资金“活化不足”（钱停在定期/理财，
 * 没有进入经营与交易），-8 个百分点满风险；为正视为信用扩张健康。
 */
export const M1_M2_SPREAD_ZERO_RISK = 0;
export const M1_M2_SPREAD_FULL_RISK = -8;

/**
 * M2 同比：低于 7% 说明信用扩张偏弱（risk 从 0 起算），3% 视为满风险。
 * 它与剪刀差互补：一个看“钱够不够”，一个看“钱活不活”。
 */
export const M2_ZERO_RISK = 7;
export const M2_FULL_RISK = 3;

/**
 * LPR 1 年期：高于 3.2% 起算融资成本压力（risk 0），5.5% 满风险。
 * 当前低利率环境下 3.2% 是“中性偏松”的上沿，用来捕捉利率反转。
 */
export const LPR_ZERO_RISK = 3.2;
export const LPR_FULL_RISK = 5.5;

/**
 * 市场回撤：距 1 年最高收盘回撤 5% 以内视为正常波动（risk 0），
 * 30% 视为危机级回撤（risk 1）。为什么用收盘而非盘中：避免长上影线制造假回撤。
 */
export const DRAWDOWN_ZERO_RISK = 5;
export const DRAWDOWN_FULL_RISK = 30;

/**
 * 20 个交易日收益率标准差 × √252 的年化波动率：15% 以内视为常态（risk 0），
 * 40% 视为恐慌（risk 1，对应 2008/2015 级别的市场波动）。
 */
export const VOLATILITY_ZERO_RISK = 15;
export const VOLATILITY_FULL_RISK = 40;

/**
 * 收盘价相对 200 日均线偏离：高于均线视为趋势健康（risk 0），
 * 低于 20% 视为趋势破坏（risk 1）。只惩罚负偏离，不把“涨太多”当危机。
 */
export const MA200_DEVIATION_ZERO_RISK = 0;
export const MA200_DEVIATION_FULL_RISK = -20;

/**
 * 全球指数当日平均涨跌幅：0% 无风险，-3% 视为满风险（单日普跌 3% 已是全球risk-off）。
 * 只做一条外部冲击信号：单日涨跌噪声大，权重压到 0.10，用来提示“外部同时出事”。
 */
export const GLOBAL_AVG_CHANGE_ZERO_RISK = 0;
export const GLOBAL_AVG_CHANGE_FULL_RISK = -3;

/** 市场压力指标参数：波动率窗口 20 个交易日、均线 200 日、年化 252 个交易日。 */
export const VOLATILITY_WINDOW_TRADING_DAYS = 20;
export const MA_TRADING_DAYS = 200;
export const TRADING_DAYS_PER_YEAR = 252;
/** 计算市场压力所需的最少收盘价样本（至少要够 20 个收益率 + 一点缓冲）。 */
export const MIN_CLOSES_FOR_STRESS = 21;

/* ═════════════════════════ 二、维度内信号权重（合计 1） ═════════════════════════ */

/**
 * 维度内信号权重。每个维度内部合计为 1，再乘 `CRISIS_CATEGORY_WEIGHTS` 的维度权重。
 *
 * 为什么这样分：
 *   · growth：制造业 PMI 最高频、最灵敏（0.45），GDP 是季度确认（0.30），
 *     非制造业覆盖服务业（0.25）；
 *   · inflation：CPI 是货币政策的第一目标（0.60），PPI 是工业利润的前瞻（0.40）；
 *   · liquidity：剪刀差最能反映“宽货币→宽信用”是否打通（0.40），
 *     M2 总量（0.30）与 LPR 价格（0.30）各看一面；
 *   · market：3 个市场代理各 1/3（A股/港股/美股对中国投资者的实际风险敞口），
 *     每个市场内回撤 0.40 > 波动 0.35 > 均线偏离 0.25（回撤是最直接的损失度量）。
 */
export const SIGNAL_WEIGHTS = {
  pmiManufacturing: 0.45,
  pmiNonManufacturing: 0.25,
  gdpYoy: 0.3,
  cpiYoy: 0.6,
  ppiYoy: 0.4,
  m1M2Spread: 0.4,
  m2Yoy: 0.3,
  lpr1y: 0.3,
  globalAvgChange: 1,
} as const;

/** 市场压力维度内，每个指数代理占 1/3。 */
export const MARKET_PROXY_WEIGHT = 1 / 3;

/** 单个市场代理内部：回撤 / 波动 / 均线偏离。 */
export const MARKET_METRIC_WEIGHTS = {
  drawdown: 0.4,
  volatility: 0.35,
  ma200: 0.25,
} as const;

/** 上游单项软超时（宏观报表 / K 线 / 全球指数各自适用；整体不会超过这个量级）。 */
export const CRISIS_UPSTREAM_TIMEOUT_MS = 18_000;

/** 维度顺序（drivers / 覆盖度输出保持稳定，便于复盘与快照 diff）。 */
const CATEGORY_ORDER: CrisisSignalCategory[] = ['growth', 'inflation', 'liquidity', 'market', 'global'];

/* ═════════════════════════ 三、纯函数：风险映射与聚合 ═════════════════════════ */

/** 把任意数值夹到 [0,1]；非有限数按 0（缺失路径不会走到这里，防御上游脏数据）。 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * 线性风险映射：`zero` → 0，`full` → 1，两侧 clamp 到 [0,1]。
 *
 * 为什么统一用线性而不是 sigmoid：阈值必须能被审计和复现（“为什么 PMI 50 只有
 * 0.25 风险”），线性映射的端点全部写在常量注释与单测里；sigmoid 只保留给
 * 最后的 score→probability 一段（那一段本来就没有硬阈值）。
 */
export function linearRisk(value: number, zero: number, full: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(zero) || !Number.isFinite(full) || zero === full) return 0;
  return clamp01((value - zero) / (full - zero));
}

/** 制造业 PMI：risk = clamp((52 - PMI) / 8)。 */
export function riskOfPmi(pmi: number): number {
  return linearRisk(pmi, PMI_MANUFACTURING_ZERO_RISK, PMI_MANUFACTURING_FULL_RISK);
}

/** 非制造业 PMI：risk = clamp((53 - PMI) / 8)。 */
export function riskOfNonManufacturingPmi(pmi: number): number {
  return linearRisk(pmi, PMI_NON_MANUFACTURING_ZERO_RISK, PMI_NON_MANUFACTURING_FULL_RISK);
}

/** GDP 同比：risk = clamp((5 - yoy) / 5)。 */
export function riskOfGdpYoy(yoy: number): number {
  return linearRisk(yoy, GDP_ZERO_RISK, GDP_FULL_RISK);
}

/** CPI 同比：通缩与高通胀两种风险取较大值（1%~3% 之间为 0）。 */
export function riskOfCpi(yoy: number): number {
  return Math.max(
    linearRisk(yoy, CPI_DEFLATION_ZERO_RISK, CPI_DEFLATION_FULL_RISK),
    linearRisk(yoy, CPI_INFLATION_ZERO_RISK, CPI_INFLATION_FULL_RISK),
  );
}

/** PPI 同比：risk = clamp(-yoy / 6)，仅通缩方向计风险。 */
export function riskOfPpi(yoy: number): number {
  return linearRisk(yoy, PPI_ZERO_RISK, PPI_FULL_RISK);
}

/** M1-M2 剪刀差：risk = clamp(-spread / 8)，仅负剪刀差计风险。 */
export function riskOfM1M2Spread(spread: number): number {
  return linearRisk(spread, M1_M2_SPREAD_ZERO_RISK, M1_M2_SPREAD_FULL_RISK);
}

/** M2 同比：risk = clamp((7 - yoy) / 4)。 */
export function riskOfM2Yoy(yoy: number): number {
  return linearRisk(yoy, M2_ZERO_RISK, M2_FULL_RISK);
}

/** LPR 1 年期：risk = clamp((lpr - 3.2) / 2.3)。 */
export function riskOfLpr(lpr: number): number {
  return linearRisk(lpr, LPR_ZERO_RISK, LPR_FULL_RISK);
}

/** 指数回撤：risk = clamp((drawdown - 5) / 25)。 */
export function riskOfDrawdown(drawdownPct: number): number {
  return linearRisk(drawdownPct, DRAWDOWN_ZERO_RISK, DRAWDOWN_FULL_RISK);
}

/** 20 日年化波动率：risk = clamp((vol - 15) / 25)。 */
export function riskOfVolatility(volatilityPct: number): number {
  return linearRisk(volatilityPct, VOLATILITY_ZERO_RISK, VOLATILITY_FULL_RISK);
}

/** 200 日均线偏离：risk = clamp(-deviation / 20)，只惩罚负偏离。 */
export function riskOfMa200Deviation(deviationPct: number): number {
  return linearRisk(deviationPct, MA200_DEVIATION_ZERO_RISK, MA200_DEVIATION_FULL_RISK);
}

/** 全球指数当日平均涨跌：risk = clamp(-avgChange / 3)。 */
export function riskOfGlobalAverageChange(avgChangePct: number): number {
  return linearRisk(avgChangePct, GLOBAL_AVG_CHANGE_ZERO_RISK, GLOBAL_AVG_CHANGE_FULL_RISK);
}

/** scoreSignals 的输入：引擎把 `CrisisSignal` 拍平后喂进来，便于纯函数单测。 */
export interface SignalRiskInput {
  id: string;
  category: CrisisSignalCategory;
  /** 维度内设计权重；缺失信号传 0 且 `present=false`。 */
  weight: number;
  /** 归一化风险 0-1。 */
  risk: number;
  /** `value !== null`：该信号是否真实取到数（缺失不是 0 风险，而是不参与）。 */
  present: boolean;
}

/** 打分与覆盖度明细（引擎与单测共用同一份实现）。 */
export interface ScoreBreakdown {
  /** 综合风险分 0-100（1 位小数）。 */
  score: number;
  /** 参与打分的维度风险（0-1）。 */
  categoryRisks: Partial<Record<CrisisSignalCategory, number>>;
  /** 重新归一后的维度权重（合计 1；仅含可用维度）。 */
  categoryWeights: Partial<Record<CrisisSignalCategory, number>>;
  /** 信号 id → 对综合分的贡献（0-100，1 位小数）。 */
  contributions: Record<string, number>;
  /** contribution 最大的 3 个信号 id（同分按 id 升序，保证确定性）。 */
  drivers: string[];
  coverage: {
    availableSignals: number;
    totalSignals: number;
    availableCategories: CrisisSignalCategory[];
    missingCategories: CrisisSignalCategory[];
  };
}

/**
 * 维度加权 + 缺失维度归一（纯函数）。
 *
 * 关键约定：
 *   · 维度内只对**可用**信号按设计权重加权（缺失信号不占据分母）；
 *   · 维度内**全部**信号缺失 → 维度整体剔除，剩余维度按 `CRISIS_CATEGORY_WEIGHTS`
 *     重新归一 —— 这是“缺数据不把分数拉向 0”的实现点；
 *   · 所有维度都缺失时 score = 0、drivers = []，调用方必须走
 *     `emptyCrisisSnapshot` 兜底（本函数不负责“不可判断”的语义）。
 */
export function scoreSignals(signals: readonly SignalRiskInput[]): ScoreBreakdown {
  const grouped = new Map<CrisisSignalCategory, SignalRiskInput[]>();
  for (const signal of signals) {
    if (!signal.present || !Number.isFinite(signal.risk) || signal.weight <= 0) continue;
    const bucket = grouped.get(signal.category);
    if (bucket) bucket.push(signal);
    else grouped.set(signal.category, [signal]);
  }

  const categoryRisks: Partial<Record<CrisisSignalCategory, number>> = {};
  const categoryWeightsRaw: Partial<Record<CrisisSignalCategory, number>> = {};
  const availableCategories: CrisisSignalCategory[] = [];
  for (const category of CATEGORY_ORDER) {
    const bucket = grouped.get(category);
    if (!bucket || bucket.length === 0) continue;
    const weightSum = bucket.reduce((sum, signal) => sum + signal.weight, 0);
    if (weightSum <= 0) continue;
    const weighted = bucket.reduce((sum, signal) => sum + signal.weight * clamp01(signal.risk), 0);
    categoryRisks[category] = round4(weighted / weightSum);
    categoryWeightsRaw[category] = CRISIS_CATEGORY_WEIGHTS[category];
    availableCategories.push(category);
  }

  const weightSum = availableCategories.reduce((sum, category) => sum + (categoryWeightsRaw[category] ?? 0), 0);
  const categoryWeights: Partial<Record<CrisisSignalCategory, number>> = {};
  const contributions: Record<string, number> = {};
  if (weightSum <= 0) {
    return {
      score: 0,
      categoryRisks: {},
      categoryWeights: {},
      contributions: {},
      drivers: [],
      coverage: {
        availableSignals: 0,
        totalSignals: signals.length,
        availableCategories: [],
        missingCategories: [...CATEGORY_ORDER],
      },
    };
  }

  let score = 0;
  for (const category of availableCategories) {
    const normalizedCategoryWeight = (categoryWeightsRaw[category] ?? 0) / weightSum;
    categoryWeights[category] = round4(normalizedCategoryWeight);
    const categoryRisk = categoryRisks[category] ?? 0;
    score += normalizedCategoryWeight * categoryRisk;
    const bucket = grouped.get(category) ?? [];
    const withinSum = bucket.reduce((sum, signal) => sum + signal.weight, 0);
    for (const signal of bucket) {
      const normalizedSignalWeight = withinSum > 0 ? signal.weight / withinSum : 0;
      contributions[signal.id] = round1(normalizedCategoryWeight * normalizedSignalWeight * clamp01(signal.risk) * 100);
    }
  }

  const drivers = [...grouped.values()]
    .flat()
    .map((signal) => ({ id: signal.id, contribution: contributions[signal.id] ?? 0 }))
    .sort((a, b) => b.contribution - a.contribution || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, 3)
    .map((entry) => entry.id);

  const availableSignals = [...grouped.values()].reduce((sum, bucket) => sum + bucket.length, 0);
  const missingCategories = CATEGORY_ORDER.filter((category) => !availableCategories.includes(category));

  return {
    score: round1(score * 100),
    categoryRisks,
    categoryWeights,
    contributions,
    drivers,
    coverage: { availableSignals, totalSignals: signals.length, availableCategories, missingCategories },
  };
}

/* ═════════════════════════ 四、风险分 → 阶段 / 概率 ═════════════════════════ */

/** 风险分 → 危机阶段（纯函数，界面与提示词共用同一口径）。 */
export function regimeOf(score: number, thresholds: CrisisThresholds = CRISIS_THRESHOLDS): CrisisRegime {
  if (!Number.isFinite(score)) return 'expansion';
  if (score >= thresholds.crisis) return 'crisis';
  if (score >= thresholds.contraction) return 'contraction';
  if (score >= thresholds.slowdown) return 'slowdown';
  return 'expansion';
}

/**
 * 概率 logistic 的中点：风险分 52 时约 50%。
 *
 * 为什么是 52 而不是区间中点 45：52 分位于「放缓」区间内、接近“不冷不热”的
 * 中性读数（PMI 50 的 risk 是 0.25、维度齐全时综合分大致落在 45-55），把它当
 * 50% 概率比把“刚开始放缓”就报 70% 更符合“未来 6 个月进入衰退/危机”的语义。
 * 与任务口径「52 分 ≈ 50%」一致；45 分的原实现会给出 50%，与本注释自相矛盾。
 */
const PROBABILITY_MID_SCORE = 52;
/** 斜率：每 9 分一个逻辑单位（52→50%、61→73%、43→27%）。 */
const PROBABILITY_SLOPE = 9;

/**
 * 风险分 → 未来 `CRISIS_HORIZON_MONTHS` 个月进入衰退/危机的推算概率（0-1）。
 *
 * 只依赖分数，因此与 `regimeOf` 一样可单测、可复现。`thresholds` 参数保留是为了
 * 冻结签名与未来分档演进（当前概率不随它变化）。
 */
export function probabilityOf(score: number, thresholds: CrisisThresholds = CRISIS_THRESHOLDS): number {
  if (!Number.isFinite(score)) return 0;
  void thresholds;
  const raw = 1 / (1 + Math.exp(-(score - PROBABILITY_MID_SCORE) / PROBABILITY_SLOPE));
  return Math.round(Math.min(0.95, Math.max(0.01, raw)) * 1000) / 1000;
}

/* ═════════════════════════ 五、缓存（kv，容错优先） ═════════════════════════ */

interface StoredCrisisCache {
  /** 写入时间（epoch ms）。 */
  at: number;
  snapshot: CrisisSnapshot;
}

/** 结构自检：只接受形状可信的快照，坏数据/老结构一律视为未命中。 */
function isCrisisSnapshot(value: unknown): value is CrisisSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<CrisisSnapshot>;
  if (!Number.isFinite(snapshot.score) || (snapshot.score as number) < 0 || (snapshot.score as number) > 100) return false;
  if (typeof snapshot.asOf !== 'string' || !snapshot.asOf) return false;
  if (!CRISIS_REGIMES.includes(snapshot.regime as CrisisRegime)) return false;
  if (!Number.isFinite(snapshot.probability)) return false;
  if (!Array.isArray(snapshot.signals) || !Array.isArray(snapshot.indices)) return false;
  if (!Array.isArray(snapshot.warnings) || !Array.isArray(snapshot.notes) || !Array.isArray(snapshot.drivers)) return false;
  return true;
}

/**
 * 读缓存：`undefined` / 坏 JSON / 结构不可信 / 超过 TTL 都返回 null（调用方重算）。
 * 缓存是加速手段，任何异常都不允许冒泡到路由层。
 */
function readCachedSnapshot(repo: Repo): CrisisSnapshot | null {
  let raw: string | undefined;
  try {
    raw = repo.getKv(CRISIS_SNAPSHOT_KV_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredCrisisCache>;
    if (!parsed || typeof parsed !== 'object') return null;
    const at = Number(parsed.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    const age = Date.now() - at;
    // age < 0 说明系统时钟被回拨，缓存并不可信；宁可重算。
    if (age < 0 || age >= CRISIS_SNAPSHOT_TTL_MS) return null;
    return isCrisisSnapshot(parsed.snapshot) ? parsed.snapshot : null;
  } catch {
    return null;
  }
}

/** 写缓存：best-effort，DB 异常不影响本次快照返回。 */
function writeCachedSnapshot(repo: Repo, snapshot: CrisisSnapshot): void {
  const payload: StoredCrisisCache = { at: Date.now(), snapshot };
  try {
    repo.setKv(CRISIS_SNAPSHOT_KV_KEY, JSON.stringify(payload));
  } catch {
    /* 缓存只是加速，不阻塞主流程 */
  }
}

/* ═════════════════════════ 六、上游取数（容错 + 软超时） ═════════════════════════ */

function pushUnique(list: string[], message: string): void {
  if (!message) return;
  if (!list.includes(message)) list.push(message);
}

/** `Promise.race` 软超时：超时只让该项失败并记 warning，不会挂死整个快照。 */
function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（>${Math.round(ms / 1000)}s）`)), ms);
    // 不让计时器持有事件循环（测试/短进程退出时不需要等满 18s）。
    timer.unref?.();
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

/** 从东财原始行里读一个数值字段；空值/非数字返回 null（绝不当作 0）。 */
function rowNumber(row: Record<string, unknown> | undefined, field: string): number | null {
  if (!row) return null;
  const raw = row[field];
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = typeof raw === 'number' ? raw : Number.parseFloat(String(raw).trim().replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

/** 方向：与上一期比较，5% 相对容差内算 flat；没有上一期就是 unknown。 */
export function directionOf(value: number | null, prevValue: number | null): CrisisSignal['direction'] {
  if (value === null || prevValue === null || !Number.isFinite(value) || !Number.isFinite(prevValue)) return 'unknown';
  const diff = value - prevValue;
  const tolerance = Math.abs(prevValue) * 0.05;
  if (Math.abs(diff) <= tolerance) return 'flat';
  return diff > 0 ? 'up' : 'down';
}

/** 宏观报表清单：与 `macroBundle` 相同的六张表，多取几期以便算方向。 */
const MACRO_REPORTS: Array<{ key: string; label: string; report: string; pageSize: number; sortColumn?: string }> = [
  { key: 'pmi', label: 'PMI', report: 'RPT_ECONOMY_PMI', pageSize: 3 },
  { key: 'cpi', label: 'CPI', report: 'RPT_ECONOMY_CPI', pageSize: 3 },
  { key: 'ppi', label: 'PPI', report: 'RPT_ECONOMY_PPI', pageSize: 3 },
  { key: 'gdp', label: 'GDP', report: 'RPT_ECONOMY_GDP', pageSize: 3 },
  { key: 'money', label: '货币供应', report: 'RPT_ECONOMY_CURRENCY_SUPPLY', pageSize: 3 },
  // LPR 按报价日（每月 20 日）排序，没有 REPORT_DATE 列。
  { key: 'lpr', label: 'LPR', report: 'RPTA_WEB_RATE', pageSize: 3, sortColumn: 'TRADE_DATE' },
];

interface ReportResult {
  key: string;
  label: string;
  rows: Array<Record<string, unknown>>;
  /** 非空 = 报表整体不可用（真实故障）；空行也算故障，绝不静默当 0。 */
  failure?: string;
}

async function fetchMacroReports(warnings: string[]): Promise<Map<string, ReportResult>> {
  const settled = await Promise.allSettled(
    MACRO_REPORTS.map((spec) =>
      withTimeout(macroReport(spec.report, spec.pageSize, spec.sortColumn), CRISIS_UPSTREAM_TIMEOUT_MS, `宏观报表 ${spec.label}`),
    ),
  );

  const out = new Map<string, ReportResult>();
  settled.forEach((entry, index) => {
    const spec = MACRO_REPORTS[index]!;
    if (entry.status === 'fulfilled') {
      if (entry.value.length === 0) {
        out.set(spec.key, { key: spec.key, label: spec.label, rows: [], failure: '上游报表返回空' });
        pushUnique(warnings, `宏观：${spec.label} 报表不可用（上游返回空）`);
      } else {
        out.set(spec.key, { key: spec.key, label: spec.label, rows: entry.value });
      }
      return;
    }
    const reason = errorMessage(entry.reason);
    out.set(spec.key, { key: spec.key, label: spec.label, rows: [], failure: reason });
    pushUnique(warnings, `宏观：${spec.label} 报表不可用（${reason}）`);
  });
  return out;
}

interface MarketStressResult {
  proxy: (typeof CRISIS_INDEX_PROXIES)[number];
  points: SeriesPoint[];
  /** 实际命中的数据源（`eastmoney` / `tencent` …）。 */
  source: string;
  failure?: string;
}

/** 三个市场代理的 1 年日线；任何一条失败只影响它自己。 */
async function fetchMarketStress(warnings: string[]): Promise<MarketStressResult[]> {
  const providerWarnings: string[][] = CRISIS_INDEX_PROXIES.map(() => []);
  const settled = await Promise.allSettled(
    CRISIS_INDEX_PROXIES.map((proxy, index) =>
      withTimeout(
        getSeries({
          code: proxy.code,
          market: proxy.market,
          type: proxy.type,
          range: '1y',
          interval: 'day',
          onWarnings: (messages) => providerWarnings[index]!.push(...messages),
        }),
        CRISIS_UPSTREAM_TIMEOUT_MS,
        `市场代理 ${proxy.label} K 线`,
      ),
    ),
  );

  return settled.map((entry, index) => {
    const proxy = CRISIS_INDEX_PROXIES[index]!;
    if (entry.status === 'rejected') {
      const reason = errorMessage(entry.reason);
      pushUnique(warnings, `市场压力：${proxy.label}（${proxy.code}）K 线不可用（${reason}）`);
      return { proxy, points: [], source: '', failure: reason };
    }
    const result: Sourced<SeriesResponse> | null = entry.value;
    if (!result) {
      const tried = providerWarnings[index]!;
      const reason = tried.slice(0, 3).join('；') || '全部数据源不可用';
      pushUnique(warnings, `市场压力：${proxy.label}（${proxy.code}）K 线不可用（${reason}）`);
      return { proxy, points: [], source: '', failure: reason };
    }
    // 命中兜底数据源也是降级，必须可见（与 macroBundle 的指数降级口径一致）。
    if (result.warnings.length > 0) {
      pushUnique(warnings, `市场压力：${proxy.label} 数据源降级（${result.warnings.slice(0, 2).join('；')}）`);
    }
    const sources = [...new Set([...result.sources, ...result.value.sources])].filter(Boolean);
    return { proxy, points: result.value.points, source: sources.join('+') || 'unknown' };
  });
}

interface MarketStressMetrics {
  price: number;
  drawdownPct: number;
  volatilityPct: number;
  ma200DeviationPct: number;
  period: string;
}

/**
 * 用 1 年日线算市场压力三件套（纯函数）：
 *   · 距 1 年最高**收盘价**回撤（%）= (maxClose - lastClose) / maxClose × 100；
 *   · 最近 20 个交易日日收益率样本标准差 × √252 × 100（年化波动率 %）；
 *   · 收盘价相对 200 日均线的偏离（%）；不足 200 个样本时用全部可用收盘价。
 *
 * 样本不足（< 21 个收盘价）返回 null，调用方把三条信号标缺失，不做假计算。
 */
export function computeIndexStress(points: readonly SeriesPoint[]): MarketStressMetrics | null {
  const closes = points
    .filter((point) => typeof point.date === 'string' && point.date && Number.isFinite(point.close) && point.close > 0)
    .slice()
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (closes.length < MIN_CLOSES_FOR_STRESS) return null;

  const last = closes[closes.length - 1]!;
  const price = round2(last.close);
  const highest = closes.reduce((max, point) => Math.max(max, point.close), 0);
  const drawdownPct = highest > 0 ? round2(clamp01((highest - last.close) / highest) * 100) : 0;

  const window = closes.slice(-(VOLATILITY_WINDOW_TRADING_DAYS + 1)).map((point) => point.close);
  const returns: number[] = [];
  for (let index = 1; index < window.length; index += 1) {
    const previous = window[index - 1]!;
    if (previous > 0) returns.push(window[index]! / previous - 1);
  }
  if (returns.length < 2) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
  const volatilityPct = round2(Math.sqrt(variance) * Math.sqrt(TRADING_DAYS_PER_YEAR) * 100);

  const maWindow = closes.slice(-MA_TRADING_DAYS).map((point) => point.close);
  const ma = maWindow.reduce((sum, value) => sum + value, 0) / maWindow.length;
  const ma200DeviationPct = ma > 0 ? round2((last.close / ma - 1) * 100) : 0;

  return { price, drawdownPct, volatilityPct, ma200DeviationPct, period: last.date };
}

interface GlobalStressResult {
  avgChangePct: number | null;
  period: string;
  source: string;
  failure?: string;
}

/** 全球指数当日平均涨跌幅（外部冲击信号）。两家都空才判失败。 */
async function fetchGlobalStress(warnings: string[]): Promise<GlobalStressResult> {
  let result: Sourced<Quote[]>;
  try {
    result = await withTimeout(getIndices(), CRISIS_UPSTREAM_TIMEOUT_MS, '全球指数快照');
  } catch (error) {
    const reason = errorMessage(error);
    pushUnique(warnings, `全球指数快照不可用（${reason}）`);
    return { avgChangePct: null, period: '', source: '', failure: reason };
  }

  if (result.value.length === 0) {
    const reason = result.warnings.join('；') || '两家上游均返回空';
    pushUnique(warnings, `全球指数快照不可用（${reason}）`);
    return { avgChangePct: null, period: '', source: '', failure: reason };
  }
  if (!result.sources.includes('eastmoney')) {
    pushUnique(warnings, `全球指数已降级（${result.warnings.join('；') || '东方财富不可用，腾讯兜底'}）`);
  }

  const valid = result.value.filter((quote) => Number.isFinite(quote.changePct));
  if (valid.length === 0) {
    pushUnique(warnings, '全球指数快照无有效涨跌幅（上游字段缺失）');
    return { avgChangePct: null, period: '', source: '', failure: '无有效涨跌幅' };
  }
  // “外部冲击”只看境外市场：`indices()` 同一批数据里也有上证/深证/沪深300，
  // 把它们算进平均值会与 market 维度重复计分、并稀释真正的海外联动。境外全部
  // 缺失时才退回全部指数（并如实告警，而不是静默改变口径）。
  const external = valid.filter((quote) => quote.market !== 'CN');
  let pool = external;
  if (pool.length === 0) {
    pool = valid;
    pushUnique(warnings, '全球指数快照仅含 A 股指数（外部市场不可用）：外部冲击信号退化为全部指数平均涨跌幅');
  }
  const avg = pool.reduce((sum, quote) => sum + quote.changePct, 0) / pool.length;
  const updatedAt = pool.find((quote) => typeof quote.updatedAt === 'string' && quote.updatedAt)?.updatedAt;
  const period = updatedAt ? updatedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  return {
    avgChangePct: round2(avg),
    period,
    source: [...new Set([...result.sources, ...pool.map((quote) => quote.source)])].join('+') || 'unknown',
  };
}

/* ═════════════════════════ 七、信号构造 ═════════════════════════ */

interface BaseSignalSpec {
  id: string;
  label: string;
  category: CrisisSignalCategory;
  unit: string;
  source: string;
}

interface MacroSignalSpec extends BaseSignalSpec {
  /** 维度内设计权重（见 `SIGNAL_WEIGHTS`）。 */
  weight: number;
  /** 取哪张报表（`MACRO_REPORTS.key`）。 */
  reportKey: string;
  /** 用到的上游字段（缺失时写进 note / warning）。 */
  fields: string[];
  /** 口径说明（写进 note，让 AI 解释“为什么这个数危险”）。 */
  caliber: string;
  riskOf: (value: number) => number;
  /** 默认读 `fields[0]`；复合指标（如 M1-M2 剪刀差）可覆盖。 */
  read?: (row: Record<string, unknown>) => number | null;
}

const readField = (row: Record<string, unknown>, field: string): number | null => rowNumber(row, field);

/** 宏观 8 条信号（growth 3 / inflation 2 / liquidity 3）。 */
const MACRO_SIGNAL_SPECS: MacroSignalSpec[] = [
  {
    id: 'pmi_manufacturing',
    label: '制造业 PMI',
    category: 'growth',
    unit: '',
    weight: SIGNAL_WEIGHTS.pmiManufacturing,
    reportKey: 'pmi',
    source: 'eastmoney-macro:RPT_ECONOMY_PMI',
    fields: ['MAKE_INDEX'],
    caliber: '制造业 PMI 以 50 为荣枯线，52 以上视为健康扩张，44 及以下视为深度收缩',
    riskOf: riskOfPmi,
    read: (row) => readField(row, 'MAKE_INDEX'),
  },
  {
    id: 'pmi_non_manufacturing',
    label: '非制造业 PMI',
    category: 'growth',
    unit: '',
    weight: SIGNAL_WEIGHTS.pmiNonManufacturing,
    reportKey: 'pmi',
    source: 'eastmoney-macro:RPT_ECONOMY_PMI',
    fields: ['NMAKE_INDEX'],
    caliber: '非制造业 PMI 以 50 为荣枯线，53 以上视为健康（其历史中枢约比制造业高 1 点），45 及以下视为深度收缩',
    riskOf: riskOfNonManufacturingPmi,
    read: (row) => readField(row, 'NMAKE_INDEX'),
  },
  {
    id: 'gdp_yoy',
    label: 'GDP 同比',
    category: 'growth',
    unit: '%',
    weight: SIGNAL_WEIGHTS.gdpYoy,
    reportKey: 'gdp',
    source: 'eastmoney-macro:RPT_ECONOMY_GDP',
    fields: ['SUM_SAME'],
    caliber: 'GDP 同比为季度数据，5% 左右视为潜在增速，0% 视为深度收缩（确认趋势用，不抢跑）',
    riskOf: riskOfGdpYoy,
    read: (row) => readField(row, 'SUM_SAME'),
  },
  {
    id: 'cpi_yoy',
    label: 'CPI 同比',
    category: 'inflation',
    unit: '%',
    weight: SIGNAL_WEIGHTS.cpiYoy,
    reportKey: 'cpi',
    source: 'eastmoney-macro:RPT_ECONOMY_CPI',
    fields: ['NATIONAL_SAME'],
    caliber: 'CPI 同比低于 1% 计通缩风险、高于 3% 计通胀风险，取两者较大值',
    riskOf: riskOfCpi,
    read: (row) => readField(row, 'NATIONAL_SAME'),
  },
  {
    id: 'ppi_yoy',
    label: 'PPI 同比',
    category: 'inflation',
    unit: '%',
    weight: SIGNAL_WEIGHTS.ppiYoy,
    reportKey: 'ppi',
    source: 'eastmoney-macro:RPT_ECONOMY_PPI',
    fields: ['BASE_SAME'],
    caliber: 'PPI 同比为负说明工业品通缩（企业利润被压缩），-6% 视为满风险',
    riskOf: riskOfPpi,
    read: (row) => readField(row, 'BASE_SAME'),
  },
  {
    id: 'm1_m2_spread',
    label: 'M1-M2 剪刀差',
    category: 'liquidity',
    unit: '%',
    weight: SIGNAL_WEIGHTS.m1M2Spread,
    reportKey: 'money',
    source: 'eastmoney-macro:RPT_ECONOMY_CURRENCY_SUPPLY',
    fields: ['CURRENCY_SAME', 'BASIC_CURRENCY_SAME'],
    caliber: 'M1-M2 剪刀差= M1 同比 - M2 同比，为负说明资金活化不足，-8 个百分点视为满风险',
    riskOf: riskOfM1M2Spread,
    read: (row) => {
      const m1 = readField(row, 'CURRENCY_SAME');
      const m2 = readField(row, 'BASIC_CURRENCY_SAME');
      return m1 === null || m2 === null ? null : m1 - m2;
    },
  },
  {
    id: 'm2_yoy',
    label: 'M2 同比',
    category: 'liquidity',
    unit: '%',
    weight: SIGNAL_WEIGHTS.m2Yoy,
    reportKey: 'money',
    source: 'eastmoney-macro:RPT_ECONOMY_CURRENCY_SUPPLY',
    fields: ['BASIC_CURRENCY_SAME'],
    caliber: 'M2 同比低于 7% 说明信用扩张偏弱，3% 视为满风险',
    riskOf: riskOfM2Yoy,
    read: (row) => readField(row, 'BASIC_CURRENCY_SAME'),
  },
  {
    id: 'lpr_1y',
    label: 'LPR 1 年期',
    category: 'liquidity',
    unit: '%',
    weight: SIGNAL_WEIGHTS.lpr1y,
    reportKey: 'lpr',
    source: 'eastmoney-macro:RPTA_WEB_RATE',
    fields: ['LPR1Y'],
    caliber: 'LPR 1 年期高于 3.2% 起算融资成本压力，5.5% 视为满风险',
    riskOf: riskOfLpr,
    read: (row) => readField(row, 'LPR1Y'),
  },
];

/** 市场压力三条指标（每个代理各一套）。 */
const MARKET_METRIC_SPECS = [
  {
    suffix: 'drawdown',
    title: '距年内高点回撤',
    unit: '%',
    weight: MARKET_METRIC_WEIGHTS.drawdown,
    caliber: '距 1 年最高收盘回撤 5% 以内视为正常波动，30% 视为危机级回撤',
    riskOf: riskOfDrawdown,
    read: (metrics: MarketStressMetrics) => metrics.drawdownPct,
  },
  {
    suffix: 'volatility',
    title: '20 日年化波动',
    unit: '%',
    weight: MARKET_METRIC_WEIGHTS.volatility,
    caliber: '20 个交易日收益率年化波动率 15% 以内视为常态，40% 视为恐慌',
    riskOf: riskOfVolatility,
    read: (metrics: MarketStressMetrics) => metrics.volatilityPct,
  },
  {
    suffix: 'ma200',
    title: '200 日均线偏离',
    unit: '%',
    weight: MARKET_METRIC_WEIGHTS.ma200,
    caliber: '收盘价相对 200 日均线，高于均线视为趋势健康，低于 20% 视为趋势破坏',
    riskOf: riskOfMa200Deviation,
    read: (metrics: MarketStressMetrics) => metrics.ma200DeviationPct,
  },
] as const;

/** 全球冲击信号（单条）。 */
const GLOBAL_SIGNAL_SPEC: BaseSignalSpec & { weight: number; caliber: string } = {
  id: 'global_avg_change',
  label: '全球指数当日平均涨跌',
  category: 'global',
  unit: '%',
  weight: SIGNAL_WEIGHTS.globalAvgChange,
  source: 'eastmoney/tencent:global-indices',
  caliber: '全球主要指数当日平均涨跌幅，-3% 视为满风险（提示外部同时 risk-off）',
};

/** 风险档位的中文标签（写进 note，让 AI 不必自己猜阈值）。 */
function riskBand(risk: number): string {
  if (risk >= 0.75) return '风险高';
  if (risk >= 0.5) return '风险偏高';
  if (risk >= 0.25) return '风险中性';
  return '风险偏低';
}

function formatNumber(value: number): string {
  return String(round2(value));
}

/** 缺失信号：value=null、weight=0、risk/contribution=0、direction=unknown。 */
function missingSignal(spec: BaseSignalSpec, reason: string, period = ''): CrisisSignal {
  return {
    id: spec.id,
    label: spec.label,
    category: spec.category,
    value: null,
    prevValue: null,
    unit: spec.unit,
    period,
    risk: 0,
    contribution: 0,
    weight: 0,
    direction: 'unknown',
    note: `数据缺失：${spec.label}——${reason}`,
    source: spec.source,
  };
}

function presentSignal(
  spec: BaseSignalSpec,
  value: number,
  prevValue: number | null,
  period: string,
  risk: number,
  weight: number,
  caliber: string,
  source = spec.source,
): CrisisSignal {
  return {
    id: spec.id,
    label: spec.label,
    category: spec.category,
    value: round2(value),
    prevValue: prevValue === null ? null : round2(prevValue),
    unit: spec.unit,
    period,
    risk: round3(risk),
    contribution: 0,
    weight,
    direction: directionOf(round2(value), prevValue === null ? null : round2(prevValue)),
    note: `${caliber}；当前 ${formatNumber(value)}${spec.unit}，${riskBand(risk)}（risk=${risk.toFixed(2)}）`,
    source,
  };
}

/** 宏观 8 条信号：报表级失败只记一条 warning（已在取数阶段），字段级缺失单独 warning。 */
function buildMacroSignals(reports: Map<string, ReportResult>, warnings: string[]): CrisisSignal[] {
  return MACRO_SIGNAL_SPECS.map((spec) => {
    const report = reports.get(spec.reportKey);
    if (!report || report.rows.length === 0) {
      return missingSignal(spec, report?.failure ?? '报表不可用');
    }
    const latest = report.rows[0];
    const previous = report.rows[1];
    const value = (spec.read ?? ((row: Record<string, unknown>) => readField(row, spec.fields[0]!)))(latest);
    const period = periodOf(latest);
    if (value === null) {
      const reason = `上游报表缺少字段 ${spec.fields.join(' / ')}`;
      pushUnique(warnings, `数据缺失：${spec.label}——${reason}`);
      return missingSignal(spec, reason, period);
    }
    const prevValue = previous ? (spec.read ?? ((row: Record<string, unknown>) => readField(row, spec.fields[0]!)))(previous) : null;
    return presentSignal(spec, value, prevValue, period, spec.riskOf(value), spec.weight, spec.caliber);
  });
}

/** 市场压力 9 条信号 + 指数读数；序列失败/样本不足时三条一起置缺失。 */
function buildMarketSignals(
  results: MarketStressResult[],
  warnings: string[],
  indices: CrisisIndexStress[],
): CrisisSignal[] {
  const signals: CrisisSignal[] = [];

  for (const result of results) {
    const { proxy } = result;
    const marketPrefix = proxy.market.toLowerCase();
    const metrics = computeIndexStress(result.points);

    for (const metric of MARKET_METRIC_SPECS) {
      const spec: BaseSignalSpec = {
        id: `${marketPrefix}_${metric.suffix}`,
        label: `${proxy.label}·${metric.title}`,
        category: 'market',
        unit: metric.unit,
        source: result.source || `series:${proxy.code}`,
      };
      if (!metrics) {
        const reason = result.failure
          ? `K 线不可用（${result.failure}）`
          : `K 线样本不足（需≥${MIN_CLOSES_FOR_STRESS} 个交易日）`;
        signals.push(missingSignal(spec, reason));
        continue;
      }
      const raw = metric.read(metrics);
      const weight = MARKET_PROXY_WEIGHT * metric.weight;
      signals.push(presentSignal(spec, raw, null, metrics.period, metric.riskOf(raw), weight, metric.caliber));
    }

    if (metrics) {
      indices.push({
        label: proxy.label,
        code: proxy.code,
        market: proxy.market,
        proxy: proxy.proxy,
        price: metrics.price,
        drawdownPct: metrics.drawdownPct,
        volatilityPct: metrics.volatilityPct,
        ma200DeviationPct: metrics.ma200DeviationPct,
        period: metrics.period,
        source: result.source || `series:${proxy.code}`,
      });
    }
  }

  return signals;
}

function buildGlobalSignal(result: GlobalStressResult): CrisisSignal {
  if (result.avgChangePct === null) {
    return missingSignal(GLOBAL_SIGNAL_SPEC, result.failure ?? '全球指数快照不可用');
  }
  return presentSignal(
    GLOBAL_SIGNAL_SPEC,
    result.avgChangePct,
    null,
    result.period,
    riskOfGlobalAverageChange(result.avgChangePct),
    GLOBAL_SIGNAL_SPEC.weight,
    GLOBAL_SIGNAL_SPEC.caliber,
    result.source,
  );
}

/* ═════════════════════════ 八、快照组装 ═════════════════════════ */

/** 始终写入 `notes` 的口径说明（不是故障，不重复刷 warning）。 */
function caliberNotes(): string[] {
  return [
    '市场压力口径：沪深300 直接取指数序列（000300）；港股/美股指数序列实测不可用（HSI 502 / SPX 404），改用本市场 ETF 代理（盈富基金 02800 / SPY），已在 indices.proxy 标注。',
    'GDP 同比为季度数据（国家统计局口径），更新频率低于月频指标，方向以相邻两期比较。',
    '外部冲击信号取东财/腾讯全球指数中**境外市场**（港股/美股等）当日平均涨跌幅；A 股指数不计入，避免与 market 维度重复计分（境外全部缺失时退回全部指数并写 warning）。',
    '社会融资规模：无可用零 Key 上游报表（已穷举探测），属已知覆盖缺口而非故障；需要时可结合 web_search 检索官方口径并注明发布日期。',
  ];
}

function coverageNotes(breakdown: ScoreBreakdown, indices: CrisisIndexStress[]): string[] {
  const notes: string[] = [];
  const available = breakdown.coverage.availableCategories;
  const missing = breakdown.coverage.missingCategories;
  const categorySummary = available.map((category) => CRISIS_SIGNAL_CATEGORY_LABELS[category]).join('、') || '无';
  notes.push(
    `覆盖度：可用信号 ${breakdown.coverage.availableSignals}/${breakdown.coverage.totalSignals}，可用维度 ${available.length}/${CATEGORY_ORDER.length}（${categorySummary}）` +
      (missing.length > 0
        ? `；缺失维度：${missing.map((category) => CRISIS_SIGNAL_CATEGORY_LABELS[category]).join('、')}，已按剩余维度权重重新归一（缺失不会把分数拉向 0）`
        : '；维度齐全'),
  );
  if (indices.length > 0) {
    notes.push(
      `市场压力覆盖：${indices.map((index) => `${index.code}${index.proxy ? '(ETF代理)' : ''}`).join('、')}（回撤/波动/200 日均线偏离三项均已计算）。`,
    );
  } else {
    notes.push('市场压力覆盖：无可用代理指数序列，market 维度整体剔除，综合分由其余维度归一后给出。');
  }
  return notes;
}

/**
 * 计算一次确定性危机快照（带 30 分钟缓存）。
 *
 * 上游：宏观（PMI/CPI/PPI/GDP/M1/M2/LPR）+ 市场压力代理（沪深300 / 盈富基金 / SPY）
 * + 全球指数快照。任何一项失败只进 `warnings`，不抛出；全部失败返回中性
 * `emptyCrisisSnapshot`（50 分，绝不伪装成 0 风险）。
 */
export async function computeCrisisSnapshot(repo: Repo, options: CrisisSnapshotOptions = {}): Promise<CrisisSnapshot> {
  // 1) 缓存命中直接返回（force 跳过）。缓存损坏/过期/结构不可信 → 重算。
  if (!options.force) {
    const cached = readCachedSnapshot(repo);
    if (cached) return cached;
  }

  const warnings: string[] = [];

  // 2) 三组上游并行（宏观六表 / 三个市场代理 / 全球指数）；单项失败只影响自己。
  const [reports, marketResults, globalResult] = await Promise.all([
    fetchMacroReports(warnings),
    fetchMarketStress(warnings),
    fetchGlobalStress(warnings),
  ]);

  // 3) 构造信号（缺失信号也保留在 signals 里，带 value=null + 原因，供界面/AI 如实展示）。
  const indices: CrisisIndexStress[] = [];
  const signals: CrisisSignal[] = [
    ...buildMacroSignals(reports, warnings),
    ...buildMarketSignals(marketResults, warnings, indices),
    buildGlobalSignal(globalResult),
  ];

  // 4) 维度加权 + 缺失维度归一；回填每条信号的贡献。
  const breakdown = scoreSignals(
    signals.map((signal) => ({
      id: signal.id,
      category: signal.category,
      weight: signal.weight,
      risk: signal.risk,
      present: signal.value !== null,
    })),
  );
  for (const signal of signals) {
    signal.contribution = breakdown.contributions[signal.id] ?? 0;
  }

  // 5) 全部信号缺失 = 上游全挂：中性 50 分 + 明确“不可判断”，且**不缓存**
  //    （否则上游恢复后要等 30 分钟才重算）。
  if (breakdown.coverage.availableSignals === 0) {
    return emptyCrisisSnapshot(warnings);
  }

  const score = breakdown.score;
  const notes = [...caliberNotes(), ...coverageNotes(breakdown, indices)];
  const snapshot: CrisisSnapshot = {
    asOf: new Date().toISOString(),
    score,
    regime: regimeOf(score),
    probability: probabilityOf(score),
    horizonMonths: CRISIS_HORIZON_MONTHS,
    drivers: breakdown.drivers,
    signals,
    indices,
    thresholds: CRISIS_THRESHOLDS,
    warnings,
    notes,
  };

  writeCachedSnapshot(repo, snapshot);
  return snapshot;
}

/* ═════════════════════════ 九、措施触发求值 ═════════════════════════ */

/**
 * 按**当前快照**求值每条措施的触发条件，返回 `active` 已回填的新数组。
 *
 * `immediate` / `manual` 视为已触发；`score_at_least` 与快照 score 比较；
 * `drawdown_at_least` 取快照里对应市场代理指数的**最大**回撤比较（给了
 * `trigger.market` 就只在该市场内取最大，例如只对 A 股持仓生效）。
 * 不修改入参（返回浅拷贝），阈值缺失/非法时用默认值（score 60 / 回撤 15%）。
 */
export function evaluateMeasureTriggers(measures: CrisisMeasure[], snapshot: CrisisSnapshot): CrisisMeasure[] {
  return measures.map((measure) => {
    const trigger = measure.trigger;
    if (trigger.kind === 'immediate' || trigger.kind === 'manual') return { ...measure, active: true };
    if (trigger.kind === 'score_at_least') {
      const threshold = Number(trigger.threshold);
      return { ...measure, active: snapshot.score >= (Number.isFinite(threshold) ? threshold : 60) };
    }
    const threshold = Number(trigger.threshold);
    const drawdown = snapshot.indices
      .filter((index) => !trigger.market || index.market === trigger.market)
      .reduce((max, index) => Math.max(max, Number.isFinite(index.drawdownPct) ? index.drawdownPct : 0), 0);
    return { ...measure, active: drawdown >= (Number.isFinite(threshold) ? threshold : 15) };
  });
}

/* ═════════════════════════ 十、空快照兜底 ═════════════════════════ */

/** 空快照（上游全挂时的兜底）：给中性 50 分并标注「不可判断」，绝不伪装成 0 风险。 */
export function emptyCrisisSnapshot(warnings: string[]): CrisisSnapshot {
  const score = 50;
  return {
    asOf: new Date().toISOString(),
    score,
    regime: regimeOf(score),
    probability: 0.5,
    horizonMonths: CRISIS_HORIZON_MONTHS,
    drivers: [],
    signals: [],
    indices: [],
    thresholds: CRISIS_THRESHOLDS,
    warnings,
    notes: ['上游数据全部不可用：本次快照不可用于判断，请先排查数据源连通性（诊断页有实时探测）。'],
  };
}
