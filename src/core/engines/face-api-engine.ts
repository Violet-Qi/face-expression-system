/**
 * face-api.js 引擎 —— 2.0 保留的「判定」引擎
 *
 * 用途（按用户 2.0 的引擎策略）：
 *   · 图片识别：作为异构双引擎里的「判定端」（谁 + 什么表情）
 *   · 视频 / 摄像头：**不参与**（改走 enhanced 精度优先引擎）
 *
 * 承接 1.x 踩过的坑（备忘录 §7），这里逐条防住：
 *   · 坑 1  backend 'wasm' not initialized → 显式 setBackend('webgl')，失败回退 cpu，再 ready()
 *   · 坑 2  inputSize 512 → 一张脸都检测不到 → 默认 416，且不暴露成「随手可改」的常量
 *   · 坑 4  窗口缩放后框消失 → 引擎只吐数据，重画由视图层负责（数据与绘制分离，结构上不会再犯）
 */

import type {
  Box,
  DetectOptions,
  DetectSource,
  EngineName,
  FaceEngine,
  FaceResult,
  ProgressFn,
  SourceKind
} from '../types'
import { normalizeExpressions } from '../types'

/**
 * ⚠️ 踩坑值，不要改。
 * 512 会让 TinyFaceDetector 输出完全失效（返回 0 张脸），这是 1.x 最隐蔽的一个坑。
 */
const DEFAULT_INPUT_SIZE = 416
const DEFAULT_SCORE_THRESHOLD = 0.5

/** face-api 的全局对象，由 public/lib/face-api.js 挂到 window 上 */
type FaceApiGlobal = {
  nets: Record<string, { loadFromUri(uri: string): Promise<void> }>
  TinyFaceDetectorOptions: new (opts: { inputSize: number; scoreThreshold: number }) => unknown
  detectAllFaces: (el: unknown, opts: unknown) => {
    withFaceLandmarks(): { withFaceExpressions(): Promise<unknown[]> }
  }
}

export interface FaceApiEngineConfig {
  /** face-api.js 脚本地址（相对站点根） */
  scriptUrl: string
  /** 模型目录 */
  modelUri: string
  /** 检测输入尺寸，默认 416，改之前先读上面的警告 */
  inputSize?: number
  scoreThreshold?: number
}

export class FaceApiEngine implements FaceEngine {
  readonly name: EngineName = 'faceapi'
  readonly label = 'face-api 判定引擎'
  readonly supports: readonly SourceKind[] = ['image', 'video', 'camera']

  private api: FaceApiGlobal | null = null
  private _ready = false
  private readonly inputSize: number
  private readonly scoreThreshold: number

  constructor(private readonly config: FaceApiEngineConfig) {
    this.inputSize = config.inputSize ?? DEFAULT_INPUT_SIZE
    this.scoreThreshold = config.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD
  }

  get ready(): boolean {
    return this._ready
  }

  async load(onProgress?: ProgressFn): Promise<void> {
    if (this._ready) return

    onProgress?.(0.05, '加载推理运行时')
    await this.loadScript(this.config.scriptUrl)

    const api = (globalThis as unknown as { faceapi?: FaceApiGlobal }).faceapi
    if (!api) throw new Error('face-api.js 已加载但未暴露 faceapi 全局对象')
    this.api = api

    onProgress?.(0.2, '初始化推理后端')
    await this.initBackend()

    onProgress?.(0.35, '加载人脸检测模型')
    await api.nets.tinyFaceDetector.loadFromUri(this.config.modelUri)

    onProgress?.(0.6, '加载关键点模型')
    await api.nets.faceLandmark68Net.loadFromUri(this.config.modelUri)

    onProgress?.(0.85, '加载表情模型')
    await api.nets.faceExpressionNet.loadFromUri(this.config.modelUri)

    onProgress?.(1, '就绪')
    this._ready = true
  }

  async detect(source: DetectSource, options?: DetectOptions): Promise<FaceResult[]> {
    if (!this.api || !this._ready) throw new Error('FaceApiEngine 尚未 load()')

    const api = this.api
    // 坑 2：inputSize 必须走 416，这里刻意不从 options 透传一个「任意值」的口子给调用方，
    // 只允许显示层覆盖 maxFaces / scoreThreshold 这类安全项。
    const inputSize = this.inputSize
    const scoreThreshold = options?.scoreThreshold ?? this.scoreThreshold
    const maxFaces = options?.maxFaces ?? 1

    const detections = await api
      .detectAllFaces(source.element, new api.TinyFaceDetectorOptions({ inputSize, scoreThreshold }))
      .withFaceLandmarks()
      .withFaceExpressions()

    return detections.slice(0, maxFaces).map((raw) => this.toResult(raw))
  }

  dispose(): void {
    this._ready = false
    this.api = null
  }

  // ── 内部 ──────────────────────────────────────────────

  /**
   * 坑 1 的正面修法：显式指定后端。
   * face-api 默认会挑 wasm 后端，而项目里没有配套 .wasm 文件，
   * 于是启动时报 backend 'wasm' has not yet been initialized。
   */
  private async initBackend(): Promise<void> {
    const tf = (globalThis as unknown as { tf?: { setBackend(b: string): Promise<boolean>; ready(): Promise<void> } }).tf
    if (!tf) return
    try {
      await tf.setBackend('webgl')
    } catch {
      await tf.setBackend('cpu')
    }
    await tf.ready()
  }

  private loadScript(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>(`script[data-engine="face-api"]`)
      if (existing) {
        existing.addEventListener('load', () => resolve())
        // 已加载过则直接放行
        if ((globalThis as unknown as { faceapi?: unknown }).faceapi) resolve()
        return
      }
      const script = document.createElement('script')
      script.src = url
      script.async = true
      script.dataset.engine = 'face-api'
      script.onload = () => resolve()
      script.onerror = () => reject(new Error(`加载失败：${url}`))
      document.head.appendChild(script)
    })
  }

  /** 把 face-api 的裸结果规整成 2.0 的 FaceResult */
  private toResult(raw: unknown): FaceResult {
    const r = raw as {
      detection?: { box?: { x: number; y: number; width: number; height: number } }
      landmarks?: { positions?: Array<{ x: number; y: number }> }
      expressions?: Record<string, number>
    }

    const b = r.detection?.box
    const box: Box = {
      x: b?.x ?? 0,
      y: b?.y ?? 0,
      width: b?.width ?? 0,
      height: b?.height ?? 0
    }

    const { expressions, dominant, confidence } = normalizeExpressions(r.expressions ?? {})
    const positions = r.landmarks?.positions

    return {
      box,
      expressions,
      dominant,
      confidence,
      landmarks: positions?.map((p) => ({ x: p.x, y: p.y })),
      source: this.name
    }
  }
}
