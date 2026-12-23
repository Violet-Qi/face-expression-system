/**
 * 增强引擎（FERPlus）—— video / camera 场景用，**不用 face-api**（ADR-009）
 *
 * 分工（用户 m06984 拍板「放弃 face-api」）：
 *   MediaPipe FaceLandmarker → 出框（这双引擎只认像素框）
 *   FERPlus ONNX            → 表情分类（7 类概率，进统计/CSV）
 *
 * 为什么不用 face-api 做这一档：face-api 的 7 类对「视频 / 摄像头」这种
 * 连续帧、角度多变、光照不稳的场景不够稳；FERPlus 是按更大数据训练的，
 * 1.x 实测识别率明显更高（0~255 输入 57.1% vs 0~1 只有 14.3%）。
 *
 * ⚠️ 承接 1.x expression-engine.js 踩死的六个坑（备忘录 §7 · 别"优化"）：
 *   坑 1  **输入 0~255，不归一化** —— 归一化反而全错（模型按 0~255 训练）。
 *   坑 2  **输入尺寸 64×64**，不是 48×48。
 *   坑 3  灰度权重 0.299R + 0.587G + 0.114B。
 *   坑 4  会话输入名 `Input3`、输出名 `Plus692_Output_0`（编译产物层名，不是语义名）。
 *   坑 5  输出是 logits，**要自己 softmax**（先减 max 再 exp 再归一）。
 *   坑 6  8 类标签顺序 {neutral,happy,surprise,sad,angry,disgust,fear,contempt}，
 *         丢弃 contempt 后重归一化 7 类。
 *
 * ⚠️ 优雅退化（同 cascade-engine.ts 的 hasStrength 哲学）：
 *   本引擎由「检测器（MediaPipe）+ 分类器（FERPlus）」组成。
 *   load() **从不抛错** —— 谁没起来就如实标记谁（hasBoxes / hasClassification），
 *   页面照常渲染，只是那一档功能缺位。**绝不回退 face-api**（ADR-009）。
 */

import type {
  Box,
  DetectOptions,
  DetectSource,
  EmotionKey,
  EngineName,
  FaceEngine,
  FaceResult,
  ProgressFn,
  SourceKind
} from '../types'
import { normalizeExpressions } from '../types'
import type { MediaPipeStrengthEngine } from './mediapipe-engine'
import { createMediaPipeEngine } from './mediapipe-engine'

/* ── FERPlus 常量（1.x 实测，逐字保留，别改） ───────────────────── */

/** FERPlus 的 8 类标签顺序（**不能改**，必须与训练时一致） */
const FERPLUS_LABELS = [
  'neutral',
  'happy',
  'surprise',
  'sad',
  'angry',
  'disgust',
  'fear',
  'contempt'
] as const

/** FERPlus 类名 → 2.0 EmotionKey 键名 */
const FERPLUS_TO_KEY: Record<string, EmotionKey | null> = {
  neutral: 'neutral',
  happy: 'happy',
  surprise: 'surprised', // face-api / 2.0 用 surprised
  sad: 'sad',
  angry: 'angry',
  disgust: 'disgusted', // 2.0 用 disgusted
  fear: 'fearful', // 2.0 用 fearful
  contempt: null // FERPlus 独有，2.0 没有 → 丢弃后重归一化
}

/** 裁脸外扩比例（含下巴与发际线，经验上更准；1.x 同值） */
const FACE_PAD = 0.12
/** FERPlus 输入边长 */
const FER_INPUT_SIZE = 64

/* ── onnxruntime 全局对象的最小类型（ort.min.js 运行时挂 window，不参与打包） ── */

interface OrtTensor {
  data: Float32Array | number[]
}
interface OrtSession {
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>
}
interface OrtGlobal {
  env: {
    wasm: { wasmPaths: string; numThreads: number }
  }
  InferenceSession: {
    create(
      modelPath: string,
      options: { executionProviders: string[] }
    ): Promise<OrtSession>
  }
  Tensor: new (type: string, data: Float32Array, dims: number[]) => OrtTensor
}

/* ── 纯函数（可单测；导出便于与 exp 基线对拍） ───────────────────── */

/**
 * softmax：模型输出是 logits，不是概率。
 * 先减 max 防溢出，再 exp、归一（1.x classifyWithEnhanceEngine 同款）。
 */
export function ferplusSoftmax(logits: number[]): number[] {
  if (!logits.length) return []
  const mx = Math.max.apply(null, logits)
  const exps = logits.map((v) => Math.exp(v - mx))
  const sum = exps.reduce((a, b) => a + b, 0)
  return sum > 0 ? exps.map((v) => v / sum) : new Array(logits.length).fill(0)
}

/**
 * 把 FERPlus 的 8 类概率映射成 2.0 的 7 类。
 * 丢弃 contempt 后**重归一化**（否则和不是 1）。
 */
export function mapFerplusToExpressions(probs8: number[]): Record<EmotionKey, number> {
  const out = {} as Record<EmotionKey, number>
  let kept = 0
  for (let i = 0; i < FERPLUS_LABELS.length; i++) {
    const key = FERPLUS_TO_KEY[FERPLUS_LABELS[i]]
    if (!key) continue // contempt：丢弃
    out[key] = probs8[i] ?? 0
    kept += probs8[i] ?? 0
  }
  if (kept > 0) {
    for (const k of Object.keys(out) as EmotionKey[]) out[k] = out[k] / kept
  }
  return out
}

/**
 * 把一张 64×64 RGBA 的 ImageData 转成 FERPlus 输入：
 * 灰度 0~255、Float32Array(64*64)。**不归一化**（坑 1）。
 */
export function grayscaleInput(px: Uint8ClampedArray): Float32Array {
  const data = new Float32Array(FER_INPUT_SIZE * FER_INPUT_SIZE)
  for (let i = 0; i < FER_INPUT_SIZE * FER_INPUT_SIZE; i++) {
    data[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]
  }
  return data
}

/** 裁脸框外扩（1.x applyEnhanceExpressions 同款） */
export function paddedBox(box: Box): Box {
  const pad = FACE_PAD
  return {
    x: box.x - box.width * pad,
    y: box.y - box.height * pad,
    width: box.width * (1 + pad * 2),
    height: box.height * (1 + pad * 2)
  }
}

/* ── 引擎 ─────────────────────────────────────────────────────── */

export interface EnhancedEngineConfig {
  /** ort.min.js 的**绝对** URL */
  ortScriptUrl: string
  /** onnxruntime 的 wasm 目录（**绝对**，带结尾斜杠） */
  wasmDirUrl: string
  /** emotion-ferplus-12-int8.onnx 的**绝对** URL */
  modelUrl: string
  /** 出框用的 MediaPipe 强度引擎（关掉 blendshape 输出，只取框） */
  detector: MediaPipeStrengthEngine
  /** 最多几张脸，默认 1（video/camera 单脸最常见） */
  maxFaces?: number
}

export class EnhancedEngine implements FaceEngine {
  readonly name: EngineName = 'enhanced'
  readonly label = '增强引擎（FERPlus）'
  readonly supports: readonly SourceKind[] = ['video', 'camera']

  private ort: OrtGlobal | null = null
  private session: OrtSession | null = null
  private _ortReady = false
  private _classifyReady = false
  private readonly maxFaces: number

  /** 加载中的 promise —— 防重入 */
  private inflight: Promise<void> | null = null

  constructor(private readonly config: EnhancedEngineConfig) {
    this.maxFaces = config.maxFaces ?? 1
  }

  /** 检测器（MediaPipe）是否就绪 */
  get hasBoxes(): boolean {
    return this.config.detector.ready
  }

  /** 分类器（FERPlus）是否就绪 */
  get hasClassification(): boolean {
    return this._classifyReady
  }

  get ready(): boolean {
    return this.hasBoxes && this.hasClassification
  }

  get ortReady(): boolean {
    return this._ortReady
  }

  load(onProgress?: ProgressFn): Promise<void> {
    if (this.ready) return Promise.resolve()
    // 已经加载过（哪怕部分失败）就不重复下载 18MB —— 优雅退化后不反复拉
    if (this._attempted) return Promise.resolve()
    if (this.inflight) return this.inflight

    this._attempted = true
    this.inflight = this.doLoad(onProgress).finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private _attempted = false

  async detect(source: DetectSource, options?: DetectOptions): Promise<FaceResult[]> {
    if (!this.hasBoxes) throw new Error('增强引擎：MediaPipe 检测器未加载')
    if (!this.hasClassification) throw new Error('增强引擎：FERPlus 分类器未加载')

    // ① MediaPipe 出框（关掉 blendshape 输出，只取像素框）
    const boxes = await this.config.detector.detectStrength(source, options)
    if (!boxes.length) return []

    const maxFaces = options?.maxFaces ?? this.maxFaces
    const results: FaceResult[] = []
    for (const b of boxes.slice(0, maxFaces)) {
      const expressions = await this.classifyFace(source, b.box)
      if (!expressions) continue
      const { expressions: exps, dominant, confidence } = normalizeExpressions(expressions)
      results.push({ box: b.box, expressions: exps, dominant, confidence, source: this.name })
    }
    return results
  }

  dispose(): void {
    this._classifyReady = false
    this._ortReady = false
    this.session = null
    this.ort = null
    this._attempted = false
  }

  // ── 内部 ──────────────────────────────────────────────

  private async doLoad(onProgress?: ProgressFn): Promise<void> {
    // 检测器（MediaPipe）先起 —— 这是出框的前提，且与级联共用同一套资产
    onProgress?.(0.05, '加载检测器')
    if (!this.config.detector.ready) {
      try {
        await this.config.detector.load((r, label) => onProgress?.(0.05 + r * 0.35, label))
      } catch {
        /* 检测器失败：detect() 会如实抛错，这里不吞不报 */
      }
    } else {
      onProgress?.(0.4, '检测器已就绪')
    }

    // ② 加载 onnxruntime + FERPlus 模型（分类器，优雅退化核心）
    onProgress?.(0.45, '加载推理运行时')
    await this.loadOrt()
    if (!this.ort) {
      onProgress?.(1, '就绪（分类模型未加载）')
      return
    }

    onProgress?.(0.7, '加载增强表情模型')
    try {
      this.session = await this.ort.InferenceSession.create(this.config.modelUrl, {
        executionProviders: ['wasm']
      })
      this._classifyReady = true
      onProgress?.(1, '就绪')
    } catch (err) {
      // 坑——分类器加载失败：**不抛错**，如实标记，页面照常
      this.session = null
      this._classifyReady = false
      onProgress?.(1, '就绪（分类模型未加载）')
    }
  }

  private loadOrt(): Promise<void> {
    if (this._ortReady) return Promise.resolve()
    return new Promise((resolve) => {
      const g = globalThis as unknown as { ort?: OrtGlobal }
      if (g.ort) {
        this.ort = g.ort
        this._ortReady = true
        this.configureOrt()
        resolve()
        return
      }
      const existing = document.querySelector<HTMLScriptElement>('script[data-engine="onnxruntime"]')
      const onLoose = () => {
        const gg = globalThis as unknown as { ort?: OrtGlobal }
        if (!gg.ort) return
        this.ort = gg.ort
        this._ortReady = true
        this.configureOrt()
        resolve()
      }
      if (existing) {
        existing.addEventListener('load', onLoose)
        if (g.ort) resolve()
        return
      }
      const script = document.createElement('script')
      script.src = this.config.ortScriptUrl
      script.async = true
      script.dataset.engine = 'onnxruntime'
      script.onload = onLoose
      script.onerror = () => resolve() // 加载失败不抛，分类器自然缺位
      document.head.appendChild(script)
    })
  }

  /**
   * 坑：ORT 的两个必须设置。
   *  · wasmPaths 必须指向本地目录（不能用 CDN）
   *  · numThreads=1 —— 多线程需要 COOP/COEP 响应头，我们没有
   */
  private configureOrt(): void {
    if (!this.ort) return
    this.ort.env.wasm.wasmPaths = this.config.wasmDirUrl
    this.ort.env.wasm.numThreads = 1
  }

  /** 对一张脸：从源元素裁出（外扩）→ 64×64 灰度 → FERPlus → 7 类概率 */
  private async classifyFace(source: DetectSource, box: Box): Promise<Record<EmotionKey, number> | null> {
    if (!this.session || !this.ort) return null

    const pb = paddedBox(box)
    const c = document.createElement('canvas')
    c.width = Math.max(8, Math.round(pb.width))
    c.height = Math.max(8, Math.round(pb.height))
    const cx = c.getContext('2d', { willReadFrequently: true })
    if (!cx) return null
    try {
      cx.drawImage(source.element, pb.x, pb.y, pb.width, pb.height, 0, 0, c.width, c.height)
    } catch {
      return null // 视频未就绪 / 跨域等异常，跳过
    }

    return this.classifyCanvas(c)
  }

  /**
   * 对一张「已裁好的脸 canvas」做 FERPlus 分类 —— **公共接缝**。
   * 与 exp 的 `classifyWithEnhanceEngine(c)` 一一对应，便于喂同一张裁脸做逐类对拍。
   */
  async classifyCanvas(faceCanvas: HTMLCanvasElement): Promise<Record<EmotionKey, number> | null> {
    if (!this.session || !this.ort) return null

    // 缩到 64×64 转灰度（坑 1/2/3）
    const small = document.createElement('canvas')
    small.width = FER_INPUT_SIZE
    small.height = FER_INPUT_SIZE
    const sx = small.getContext('2d', { willReadFrequently: true })
    if (!sx) return null
    sx.imageSmoothingEnabled = true
    sx.drawImage(faceCanvas, 0, 0, FER_INPUT_SIZE, FER_INPUT_SIZE)
    const px = sx.getImageData(0, 0, FER_INPUT_SIZE, FER_INPUT_SIZE).data
    const data = grayscaleInput(px)

    // 推理（坑 4：层名 Input3 / Plus692_Output_0）
    const tensor = new this.ort.Tensor('float32', data, [1, 1, FER_INPUT_SIZE, FER_INPUT_SIZE])
    const out = await this.session.run({ Input3: tensor })
    const logits = Array.from(out['Plus692_Output_0'].data)

    // softmax（坑 5）+ 映射 7 类（坑 6）
    const probs = ferplusSoftmax(logits)
    return mapFerplusToExpressions(probs)
  }
}

/**
 * 按站点根拼出增强引擎所需 URL，并建一份「只出框、不 output blendshape」的检测器。
 * @param base 站点根，默认取 <base> 或 location
 */
export function createEnhancedEngine(base?: string): EnhancedEngine {
  const root = base ?? new URL('.', globalThis.location?.href ?? 'http://localhost/').href
  const detector = createBoxDetector(root)
  return new EnhancedEngine({
    ortScriptUrl: new URL('lib/onnxruntime/ort.min.js', root).href,
    wasmDirUrl: new URL('lib/onnxruntime/', root).href,
    modelUrl: new URL('models/emotion-ferplus-12-int8.onnx', root).href,
    detector,
    maxFaces: 1
  })
}

/** 建一份只出框（关 blendshape）的 MediaPipe 检测器 —— 避免与级联的强度引擎抢内存时重复算 52 维 */
function createBoxDetector(root: string): MediaPipeStrengthEngine {
  return createMediaPipeEngine(root, { outputBlendshapes: false })
}
