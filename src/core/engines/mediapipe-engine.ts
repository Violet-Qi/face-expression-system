/**
 * MediaPipe 强度引擎 —— 异构双引擎里的「第二双眼」
 *
 * 分工（ADR-003，口径对齐 exp 的 js/cascade-engine.js）：
 *   face-api   → 回答「这是什么表情」（七类概率，进统计/CSV）
 *   MediaPipe  → 回答「这个表情有多用力」（52 维肌肉动作强度，**只做展示**）
 *
 * ⚠️ 判定权隔离是硬约束：本引擎**不产出** expressions / dominant / confidence。
 * 它压根不实现 FaceEngine 接口 —— 因为那会逼着它编一个"情绪"出来，那是撒谎。
 * 强度结果由 cascade 引擎与 face-api 的判定配对后一起交给界面。
 *
 * ── 承接 1.x 踩过的四个坑（备忘录 §7 + cascade-engine.js 注释）──
 *   坑 A  `import()` 的 specifier 必须是**绝对 URL**，相对路径会抛
 *         TypeError: Failed to resolve module specifier
 *   坑 B  GPU delegate 可能失败 → 两层 try 回落 CPU（XNNPACK 的 INFO 日志是正常回落，不是错误）
 *   坑 C  `runningMode:'IMAGE'` + `numFaces` + `outputFaceBlendshapes:true`
 *         三者齐备才拿得到 52 维 blendshape
 *   坑 D  **`res.faceBlendshapes[i]` 是 Classification 对象 `{categories,headIndex,headName}`，
 *         不是 categories 数组本身** —— 1.x 直接把外层对象传进遍历函数，循环一次没进，
 *         返回 `{}`，界面上"强度"全空。必须取 `.categories`。（1.x 最阴的一个 bug）
 */

import type {
  Blendshapes,
  Box,
  DetectOptions,
  DetectSource,
  EngineName,
  ProgressFn,
  StrengthDetail,
  StrengthEngine,
  StrengthResult
} from '../types'

/* ── MediaPipe 全局模块的最小类型（vision_bundle.js 是运行时加载的，不参与打包）── */

interface MpCategory {
  categoryName: string
  score: number
}

/** ⚠️ 坑 D：这是 Classification 对象，不是数组 */
interface MpClassification {
  categories: MpCategory[]
  headIndex?: number
  headName?: string
}

interface MpLandmark {
  x: number
  y: number
  z?: number
}

interface MpFaceLandmarkerResult {
  faceLandmarks: MpLandmark[][]
  faceBlendshapes?: MpClassification[]
}

interface MpFaceLandmarker {
  detect(image: unknown): MpFaceLandmarkerResult
  close?(): void
}

interface MpModule {
  FaceLandmarker: {
    createFromOptions(
      fileset: unknown,
      options: {
        baseOptions: { modelAssetPath: string; delegate: string }
        runningMode: string
        numFaces: number
        outputFaceBlendshapes: boolean
      }
    ): Promise<MpFaceLandmarker>
  }
  FilesetResolver: {
    forVisionTasks(wasmDir: string): Promise<unknown>
  }
}

export interface MediaPipeEngineConfig {
  /** vision_bundle.js 的**绝对** URL（坑 A） */
  bundleUrl: string
  /** wasm 目录的**绝对** URL */
  wasmUrl: string
  /** face_landmarker.task 的**绝对** URL */
  taskUrl: string
  /** 最多检测几张脸，默认 6（与 exp 一致） */
  numFaces?: number
  /**
   * 是否输出 52 维 blendshape，默认 true。
   * 级联（强度）需要它；**enhanced 增强引擎只拿来出框**，
   * 不需要肌肉维度，置 false 可省一点推理开销。
   */
  outputBlendshapes?: boolean
}

/** 四维展示分组 —— 口径与 exp 的 CASCADE_DETAIL_GROUPS 逐字一致，别乱改 */
const DETAIL_GROUPS: Record<keyof StrengthDetail, readonly string[]> = {
  browTension: ['browDownLeft', 'browDownRight', 'browInnerUp'],
  mouthSmile: ['mouthSmileLeft', 'mouthSmileRight'],
  eyeTension: ['eyeSquintLeft', 'eyeSquintRight', 'eyeBlinkLeft', 'eyeBlinkRight'],
  mouthOpen: ['jawOpen']
}

const DEFAULT_NUM_FACES = 6

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/** 取一组键的平均值；缺键跳过，全缺返回 0（口径同 exp 的 _avgCat） */
function avgOfKeys(bs: Blendshapes, keys: readonly string[]): number {
  let sum = 0
  let n = 0
  for (const k of keys) {
    const v = bs[k]
    if (typeof v === 'number' && Number.isFinite(v)) {
      sum += v
      n++
    }
  }
  return n ? sum / n : 0
}

/**
 * ⚠️ 坑 D 的正面修法：**入参是 Classification 对象，必须取 `.categories`**。
 * 1.x 就是因为把外层对象直接当数组遍历，循环一次没进、返回 `{}`，
 * 导致强度全空 —— 而且不报错、不进控制台。
 */
export function blendshapesFrom(categories: MpCategory[] | undefined): Blendshapes {
  const out: Blendshapes = {}
  if (!Array.isArray(categories)) return out
  for (const c of categories) {
    if (c && typeof c.categoryName === 'string') {
      out[c.categoryName] = typeof c.score === 'number' ? c.score : 0
    }
  }
  return out
}

/** 四维展示指标：取相关肌肉平均，**无阈值判断**（口径同 exp 的 cascadeDetailFrom） */
export function detailFrom(bs: Blendshapes): StrengthDetail {
  return {
    browTension: avgOfKeys(bs, DETAIL_GROUPS.browTension),
    mouthSmile: avgOfKeys(bs, DETAIL_GROUPS.mouthSmile),
    eyeTension: avgOfKeys(bs, DETAIL_GROUPS.eyeTension),
    mouthOpen: avgOfKeys(bs, DETAIL_GROUPS.mouthOpen)
  }
}

/** 整体面部动作活跃度：52 维平均，规则无关，纯粹描述"动得多不多" */
export function activationFrom(bs: Blendshapes): number {
  const keys = Object.keys(bs)
  if (!keys.length) return 0
  let sum = 0
  for (const k of keys) sum += bs[k]
  return clamp01(sum / keys.length)
}

/**
 * 从关键点求外接框。
 *
 * MediaPipe 的关键点是 **0~1 归一化**的，face-api 的框是**像素**的 ——
 * 两者必须先统一到像素空间才能配对（1.x 的 P0-2 事故：
 * 归一化框和像素框混着比，级联详情配错脸）。
 */
export function boxFromLandmarks(
  lms: readonly MpLandmark[],
  srcW: number,
  srcH: number
): Box {
  let minX = 1
  let minY = 1
  let maxX = 0
  let maxY = 0
  for (const p of lms) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  // 传了源尺寸就换算成像素框（与 face-api 同一坐标系）；没传则退回归一化框
  if (srcW > 0 && srcH > 0) {
    return {
      x: minX * srcW,
      y: minY * srcH,
      width: (maxX - minX) * srcW,
      height: (maxY - minY) * srcH
    }
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/** 取源元素的固有像素尺寸 —— 归一化关键点乘它才能变成像素 */
export function intrinsicSize(el: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement): {
  w: number
  h: number
} {
  const any = el as unknown as {
    naturalWidth?: number
    naturalHeight?: number
    videoWidth?: number
    videoHeight?: number
    width?: number
    height?: number
  }
  const w = any.naturalWidth || any.videoWidth || any.width || 0
  const h = any.naturalHeight || any.videoHeight || any.height || 0
  return { w, h }
}

export class MediaPipeStrengthEngine implements StrengthEngine {
  readonly name: EngineName = 'mediapipe'
  readonly label = 'MediaPipe 强度引擎'

  private mod: MpModule | null = null
  private landmarker: MpFaceLandmarker | null = null
  private _ready = false
  private _delegate = ''
  /** 加载中的 promise —— 防重入（多个组件 onMounted 同时触发） */
  private inflight: Promise<void> | null = null
  private readonly numFaces: number
  private readonly outputBlendshapes: boolean

  constructor(private readonly config: MediaPipeEngineConfig) {
    this.numFaces = config.numFaces ?? DEFAULT_NUM_FACES
    this.outputBlendshapes = config.outputBlendshapes ?? true
  }

  get ready(): boolean {
    return this._ready
  }

  get delegate(): string {
    return this._delegate
  }

  load(onProgress?: ProgressFn): Promise<void> {
    if (this._ready) return Promise.resolve()
    if (this.inflight) return this.inflight

    this.inflight = this.doLoad(onProgress).finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async doLoad(onProgress?: ProgressFn): Promise<void> {
    onProgress?.(0.1, '加载视觉运行时')
    // 坑 A：specifier 必须是绝对 URL；`@vite-ignore` 阻止 Vite 试图打包它
    const mod = (await import(/* @vite-ignore */ this.config.bundleUrl)) as MpModule
    if (!mod?.FaceLandmarker) {
      throw new Error('vision_bundle.js 里没有 FaceLandmarker')
    }
    this.mod = mod

    onProgress?.(0.35, '准备推理文件集')
    const fileset = await mod.FilesetResolver.forVisionTasks(this.config.wasmUrl)

    onProgress?.(0.6, '启动强度模型')
    this.landmarker = await this.createWithFallback(mod, fileset)

    onProgress?.(1, '就绪')
    this._ready = true
  }

  /**
   * 坑 B 的正面修法：GPU 优先，失败静默回落 CPU。
   * 回落**不是错误** —— XNNPACK 那行 INFO 日志会走 console.error，别把它当异常报给用户。
   */
  private async createWithFallback(mod: MpModule, fileset: unknown): Promise<MpFaceLandmarker> {
    const base = {
      modelAssetPath: this.config.taskUrl,
      runningMode: 'IMAGE', // 坑 C
      numFaces: this.numFaces,
      outputFaceBlendshapes: this.outputBlendshapes
    }
    try {
      const lm = await mod.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: base.modelAssetPath, delegate: 'GPU' },
        runningMode: base.runningMode,
        numFaces: base.numFaces,
        outputFaceBlendshapes: base.outputFaceBlendshapes
      })
      this._delegate = 'gpu'
      return lm
    } catch {
      const lm = await mod.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: base.modelAssetPath, delegate: 'CPU' },
        runningMode: base.runningMode,
        numFaces: base.numFaces,
        outputFaceBlendshapes: base.outputFaceBlendshapes
      })
      this._delegate = 'cpu'
      return lm
    }
  }

  async detectStrength(source: DetectSource, options?: DetectOptions): Promise<StrengthResult[]> {
    if (!this.landmarker) throw new Error('MediaPipeStrengthEngine 尚未 load()')

    const res = this.landmarker.detect(source.element)
    if (!res?.faceLandmarks?.length) return []

    const { w, h } = intrinsicSize(source.element)
    const maxFaces = options?.maxFaces ?? this.numFaces

    const out: StrengthResult[] = []
    for (let i = 0; i < res.faceLandmarks.length; i++) {
      const lms = res.faceLandmarks[i]
      if (!lms?.length) continue

      // 坑 D：这里取的是 `.categories`，不是整个 Classification 对象
      const bs = blendshapesFrom(res.faceBlendshapes?.[i]?.categories)

      out.push({
        box: boxFromLandmarks(lms, w, h),
        blendshapes: bs,
        detail: detailFrom(bs),
        activation: activationFrom(bs)
      })
    }
    return out.slice(0, maxFaces)
  }

  dispose(): void {
    try {
      this.landmarker?.close?.()
    } catch {
      /* 释放失败不影响退出 */
    }
    this.landmarker = null
    this.mod = null
    this._ready = false
    this._delegate = ''
  }
}

/**
 * 按站点根拼出三个绝对 URL —— 坑 A 的集中处理点。
 * @param base 站点根，默认取 <base> 或 location；打包成 file:// 时也应能工作
 * @param overrides 可选：覆盖 numFaces / outputBlendshapes —— enhanced 引擎用它关掉 blendshape 输出
 */
export function createMediaPipeEngine(
  base?: string,
  overrides?: { numFaces?: number; outputBlendshapes?: boolean }
): MediaPipeStrengthEngine {
  const root = base ?? new URL('.', globalThis.location?.href ?? 'http://localhost/').href
  return new MediaPipeStrengthEngine({
    bundleUrl: new URL('lib/mediapipe/vision_bundle.js', root).href,
    wasmUrl: new URL('lib/mediapipe/wasm', root).href,
    taskUrl: new URL('models/face_landmarker.task', root).href,
    numFaces: overrides?.numFaces,
    outputBlendshapes: overrides?.outputBlendshapes
  })
}
