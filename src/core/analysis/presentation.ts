/**
 * 识别结果展示的纯函数层（零 DOM，可单测）
 *
 * 设计约束（ADR-007 §五）：
 *   · 字体不要并排堆 7 个百分比条——那是 1.x 的老做法，已被设计调研判为反模式。
 *   · 主结论给「最可能表情 + 档位（确定 / 较可能 / 存疑）」，不展示假精度。
 *   · 其余概率折成一条归一化分布条，或「其他 N 类共 xx%」。
 *   · 低置信时提示「建议重拍 / 换角度」。
 *
 * 本文件只做数据变换，不 import 任何 DOM / Vue / Pinia。
 */
import { EMOTION_KEYS, type EmotionKey } from '../types'

/**
 * 置信度的统一格式：一位小数（99.7 / 100 / 50）。
 * 全项目只此一处规则 —— 同屏两处用不同精度，会把同一个数显示成 100% 与 99.7%。
 * 返回字符串（**不含 %**，调用方自己拼），整数不带 .0。非有限值返回 '—'。
 */
export function formatConfidence(confidence: number): string {
  if (!Number.isFinite(confidence)) return '—'
  return String(Math.round(confidence * 1000) / 10)
}

/**
 * 上面那个的「带 %」版本。
 *
 * 为什么要有它：`formatConfidence` 对非有限值返回 `'—'`，而调用方全都无条件拼 `%`，
 * 于是会渲染出 `—%` —— 6 个调用点都有这道缝。这里把「判空 + 拼 %」收成一处，
 * 调用方不再各自 `{{ formatConfidence(x) }}%`。
 * 非有限值返回 `'—'`（**不带 %**），因为「没有值」和「百分之多少」不是一回事。
 */
export function formatPercent(confidence: number): string {
  const s = formatConfidence(confidence)
  return s === '—' ? s : `${s}%`
}

/** 三个置信档位：高/中/低。low 用虚线边做形态区分（不只靠颜色） */
export type ConfidenceTier = 'high' | 'medium' | 'low'

export interface ConfidenceLevel {
  tier: ConfidenceTier
  /** 面向用户的中文档位 */
  label: string
}

/**
 * 档位判定：
 *   confidence >= 0.80            → 确定
 *   0.55 <= confidence < 0.80     → 较可能
 *   confidence < 0.55             → 存疑
 */
export function confidenceLevel(confidence: number): ConfidenceLevel {
  if (confidence >= 0.8) return { tier: 'high', label: '确定' }
  if (confidence >= 0.55) return { tier: 'medium', label: '较可能' }
  return { tier: 'low', label: '存疑' }
}

/** 归一化分布条的每一段 */
export interface DistributionSegment {
  key: EmotionKey
  /** 归一化占比 0~1（和为 1）。**只用来算条宽**，不是显示值 */
  ratio: number
  /**
   * 显示用的百分比字符串（一位小数，**不含 %**）。
   *
   * ⚠️ 这是 `formatConfidence()` 的结果，不是取整数。
   *
   * 为什么与 confidence 同一个格式：`confidence` 就是 7 类的**最大值**，
   * 而两套引擎都保证 `expressions` 和为 1 ⇒ `ratio === confidence`，一个字都不差。
   * 同一块屏幕上「判定行 81.2%」和「图例 81%」就是同一个数的两种精度。
   * 之前这里是 `Math.round(v/total*100)`，复算 5 个样本 4 个不一致
   * （0.812→81.2/81、1/7→14.3/14、0.615→61.5/62、0.997→99.7/100）。
   *
   * 反向也不行：让判定行退回整数会把 `99.7` 显示成 `100`，只是把缺陷搬到另一边。
   * 整族（判定行 / 图例 / 其他 N 类 / 分布条 aria-label）统一走该格式。
   */
  percentText: string
}

/**
 * 归一化占比：把 7 类概率转成和为 1 的占比序列。
 * 保留 EMOTION_KEYS 的规范顺序（颜色映射稳定），宽度不写死、按占比算。
 */
export function distributionSegments(
  expressions: Record<EmotionKey, number>
): DistributionSegment[] {
  const raw = EMOTION_KEYS.map((key) => {
    const v = typeof expressions[key] === 'number' && Number.isFinite(expressions[key]) ? expressions[key] : 0
    return { key, v }
  })
  const total = raw.reduce((s, r) => s + r.v, 0)
  if (!(total > 0)) {
    return raw.map((r) => ({ key: r.key, ratio: 0, percentText: formatConfidence(0) }))
  }
  return raw.map((r) => {
    const ratio = r.v / total
    return { key: r.key, ratio, percentText: formatConfidence(ratio) }
  })
}

/** 图例里的单个「前 N 名」 */
export interface TopEmotion {
  key: EmotionKey
  /** 归一化占比 0~1。**只用来算条宽**，不是显示值 */
  ratio: number
  /** 显示用的百分比字符串（一位小数，不含 %）。与 `DistributionSegment.percentText` 同源同格式 */
  percentText: string
}

/** 图例摘要：前 N 名 + 其余合计 */
export interface TopEmotionsSummary {
  tops: TopEmotion[]
  /** 其余类别的数量 */
  othersCount: number
  /** 其余类别占比之和，**已格式化的字符串**（与 tops 同一格式，别一个一位小数一个整数） */
  othersPercentText: string
}

/**
 * 前 N 名 + 其他合计：占比降序取前 N，其余的折成「其他 N 类共 xx%」。
 */
export function topEmotions(
  expressions: Record<EmotionKey, number>,
  topN = 3
): TopEmotionsSummary {
  const sorted = [...distributionSegments(expressions)].sort((a, b) => b.ratio - a.ratio)
  const tops = sorted
    .slice(0, topN)
    .map((s) => ({ key: s.key, ratio: s.ratio, percentText: s.percentText }))
  const rest = sorted.slice(topN)
  const othersRatio = rest.reduce((s, x) => s + x.ratio, 0)
  return {
    tops,
    othersCount: rest.length,
    othersPercentText: formatConfidence(othersRatio)
  }
}
