/**
 * 级联引擎 —— 异构双引擎的缝合点
 *
 * 这里是 2.0 与 1.x 在「判定权」上最容易出事的地方，所以先把边界写死：
 *
 *   ┌────────────────┬──────────────────────────┬────────────────────────┐
 *   │                │ 回答什么                  │ 产出字段                │
 *   ├────────────────┼──────────────────────────┼────────────────────────┤
 *   │ face-api       │ 这是什么表情（七类概率）    │ expressions / dominant  │
 *   │                │                          │ / confidence / landmarks│
 *   │ MediaPipe      │ 这个表情有多用力（52 维）   │ intensities            │
 *   │                │                          │ / intensityText         │
 *   └────────────────┴──────────────────────────┴────────────────────────┘
 *
 * ⚠️ **判定权隔离是硬约束**：本文件**绝不**允许 MediaPipe 的任何数值参与
 *    dominant / confidence / expressions 的计算，也不让它进统计与 CSV。
 *    1.x 的 `attachCascadeDetail()` 就是这么做的（只写 `_cascade*` 字段）；
 *    2.0 用类型系统把它固定下来 —— 强度只走 `intensities` / `intensityText` 两个字段，
 *    它们是**可选展示字段**，统计层读的是 expressions，结构上碰不到。
 *
 * 为什么强度有意义：face-api 给「高兴 99.7%」，但这句话没说这人是在**微笑**还是**大笑**。
 * 52 维肌肉动作能补上这一层 —— 「微微一笑（嘴角微扬，眼周平静）」比「99.7%」有用。
 */

import type {
  Box,
  DetectOptions,
  DetectSource,
  EngineName,
  FaceEngine,
  FaceResult,
  ProgressFn,
  SourceKind,
  StrengthEngine,
  StrengthResult
} from '../types'
import { intensityText, toLabelledIntensities } from '../analysis/intensity'

export interface CascadeEngineConfig {
  /** 判定端（face-api） */
  judge: FaceEngine
  /** 强度端（MediaPipe），可缺 —— 缺了就退化成纯 face-api，不报错 */
  strength?: StrengthEngine
}

/** 两个框的交并比 */
export function iou(a: Box, b: Box): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  if (inter <= 0) return 0
  const union = a.width * a.height + b.width * b.height - inter
  return union > 0 ? inter / union : 0
}

function centerOf(b: Box): { cx: number; cy: number } {
  return { cx: b.x + b.width / 2, cy: b.y + b.height / 2 }
}

function centerDistance(a: Box, b: Box): number {
  const p = centerOf(a)
  const q = centerOf(b)
  return Math.hypot(p.cx - q.cx, p.cy - q.cy)
}

/**
 * 把强度结果按框配到判定结果上。
 *
 * 为什么不能按下标配：两个引擎各自独立检测，
 * 数量可能不同（一个检出 2 张、另一个检出 1 张）、顺序也不保证一致。
 * 1.x 就吃过这个亏 —— 归一化框和像素框混着比，详情配错了脸。
 *
 * 策略：先按 IoU 找最佳匹配；IoU 全为 0 时退化为「中心距最近且不超过较大框半径」。
 * 匹配不上的判定结果**照常返回，只是没有强度**（不是错误）。
 */
export function pairStrength(
  judged: readonly FaceResult[],
  strengths: readonly StrengthResult[]
): Array<StrengthResult | null> {
  const used = new Set<number>()
  return judged.map((face) => {
    let bestIdx = -1
    let bestIou = 0
    for (let i = 0; i < strengths.length; i++) {
      if (used.has(i)) continue
      const v = iou(face.box, strengths[i].box)
      if (v > bestIou) {
        bestIou = v
        bestIdx = i
      }
    }

    // IoU 没命中（脸贴太近或框大小差太多）→ 退回中心距
    if (bestIdx < 0) {
      const minDist = Math.max(face.box.width, face.box.height) * 0.75
      let bestDist = Infinity
      for (let i = 0; i < strengths.length; i++) {
        if (used.has(i)) continue
        const d = centerDistance(face.box, strengths[i].box)
        if (d < bestDist) {
          bestDist = d
          bestIdx = i
        }
      }
      if (bestDist > minDist) bestIdx = -1
    }

    if (bestIdx < 0) return null
    used.add(bestIdx)
    return strengths[bestIdx]
  })
}

export class CascadeEngine implements FaceEngine {
  readonly name: EngineName = 'cascade'
  readonly label = '异构双引擎级联'
  readonly supports: readonly SourceKind[] = ['image']

  /** 强度端是否真的挂上了 —— 界面据此决定要不要显示强度区 */
  private strengthActive = false

  constructor(private readonly config: CascadeEngineConfig) {}

  get ready(): boolean {
    return this.config.judge.ready
  }

  /** 强度端是否可用（加载成功且支持当前场景） */
  get hasStrength(): boolean {
    return this.strengthActive
  }

  /** 实际拿到的推理后端，诊断面板用 */
  get strengthDelegate(): string {
    return this.config.strength?.delegate ?? ''
  }

  /**
   * 加载两端。
   * 进度上把 0~0.7 分给判定端、0.7~1 分给强度端 —— 后者是 18MB，
   * 界面上那条进度线要能反映真实等待（不然用户以为卡死了）。
   */
  async load(onProgress?: ProgressFn): Promise<void> {
    await this.config.judge.load((r, label) => onProgress?.(r * 0.7, label))

    const strength = this.config.strength
    if (!strength) {
      this.strengthActive = false
      onProgress?.(1, '就绪（仅判定）')
      return
    }

    try {
      await strength.load((r, label) => onProgress?.(0.7 + r * 0.3, label))
      this.strengthActive = true
      onProgress?.(1, '就绪')
    } catch {
      // 强度端加载失败不该让整个页面瘫痪 —— 退化成纯判定，并且**如实**标记没挂上
      this.strengthActive = false
      onProgress?.(1, '就绪（强度模型未加载）')
    }
  }

  async detect(source: DetectSource, options?: DetectOptions): Promise<FaceResult[]> {
    const judged = await this.config.judge.detect(source, options)
    if (!judged.length) return judged

    const strength = this.config.strength
    if (!this.strengthActive || !strength) return judged

    let rows: StrengthResult[] = []
    try {
      rows = await strength.detectStrength(source, options)
    } catch {
      // 单次强度推理失败就当没有强度，判定结果照常返回
      return judged
    }
    if (!rows.length) return judged

    const paired = pairStrength(judged, rows)

    return judged.map((face, i) => {
      const s = paired[i]
      if (!s || !Object.keys(s.blendshapes).length) return face

      /* ⚠️ 只**新增**两个展示字段。expressions / dominant / confidence / box
         一个字节都不动 —— 判定权完全留在 face-api 那边。 */
      return {
        ...face,
        intensities: toLabelledIntensities(s.detail, s.activation),
        intensityText: intensityText(face.dominant, s.blendshapes, s.detail, s.activation)
      }
    })
  }

  dispose(): void {
    try {
      this.config.judge.dispose()
    } catch {
      /* 忽略 */
    }
    try {
      this.config.strength?.dispose()
    } catch {
      /* 忽略 */
    }
    this.strengthActive = false
  }
}
