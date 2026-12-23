/**
 * 2.0 核心层类型定义
 *
 * 设计约束（写死在这里，别破坏）：
 *   1. 本文件及其所在 core/ 目录 **不 import 任何 DOM 类型以外的东西**，不碰 document / window 查询。
 *   2. 引擎只负责「给我一个源，还我一批结果」，不认识 Vue、不认识路由、不认识 Pinia。
 *   3. 结果结构里**不含任何全局状态**，纯数据 —— 这样 Web / Capacitor / Electron 三端可直接复用。
 */

/** 七类基础表情（与 face-api 的 expression 键一致） */
export type EmotionKey =
  | 'neutral'
  | 'happy'
  | 'sad'
  | 'angry'
  | 'fearful'
  | 'disgusted'
  | 'surprised'

export const EMOTION_KEYS: readonly EmotionKey[] = [
  'neutral',
  'happy',
  'sad',
  'angry',
  'fearful',
  'disgusted',
  'surprised'
] as const

/** 中文显示名 —— 只做映射，不做判断 */
export const EMOTION_LABEL: Record<EmotionKey, string> = {
  neutral: '中性',
  happy: '高兴',
  sad: '悲伤',
  angry: '愤怒',
  fearful: '恐惧',
  disgusted: '厌恶',
  surprised: '惊讶'
}

/** 表情类别对应的显示色（与 1.x 统计条形图同源，避免两处不一致） */
export const EMOTION_COLOR: Record<EmotionKey, string> = {
  neutral: '#8C93A8',
  happy: '#FFB020',
  sad: '#5B8DEF',
  angry: '#F2555A',
  fearful: '#9B6BFF',
  disgusted: '#3FBF8F',
  surprised: '#FF7AB8'
}

/** 像素坐标框（相对源元素的**内容区**，不含 object-fit 留白） */
export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** 关键点（归一化的 0~1 或像素，由引擎在 reading 里声明） */
export interface Landmark {
  x: number
  y: number
}

/** 单张人脸的识别结果 */
export interface FaceResult {
  /** 像素框 */
  box: Box
  /** 七类概率，和为 1 */
  expressions: Record<EmotionKey, number>
  /** 概率最大的那类 */
  dominant: EmotionKey
  /** dominant 的概率，0~1 */
  confidence: number
  /** 68 点关键点（有则填） */
  landmarks?: Landmark[]
  /** 面部强度分量 —— MediaPipe blendshapes 的中文标签 → 0~1，双引擎级联专有 */
  intensities?: Record<string, number>
  /**
   * 强度文案（级联专有）—— 一句人话，如「微微一笑（嘴角微扬，眼周平静）」。
   * 由 `core/analysis/intensity.ts` 生成。**纯展示**：不参与判定、不进统计、不写 CSV。
   */
  intensityText?: string
  /** 这条结果由哪个引擎产出，便于在界面上标注来源 */
  source: EngineName
}

export type EngineName = 'faceapi' | 'mediapipe' | 'cascade' | 'enhanced'

/** 识别源 —— 只接受这三个，别扩散 */
export type SourceKind = 'image' | 'video' | 'camera'

export interface DetectSource {
  kind: SourceKind
  /** 图片/视频元素，或摄像头下已被绘制的 canvas */
  element: HTMLImageElement | HTMLVideoElement | HTMLCanvasElement
  /** 视频/摄像头当前时间（秒），用于结果按帧对齐 */
  time?: number
}

export interface DetectOptions {
  /** 最多识别几张脸，默认 1（1.x 的行为），批量场景可调大 */
  maxFaces?: number
  /** 检测输入尺寸 —— ⚠️ 416 是踩过坑的值，改 512 会返回 0 张脸 */
  inputSize?: number
  /** 置信度门槛，默认 0.5 */
  scoreThreshold?: number
}

/* ────────────────────────────────────────────────────────────
   强度引擎（MediaPipe）—— 刻意**不**复用 FaceEngine
   ────────────────────────────────────────────────────────────
   理由：MediaPipe 不回答「这是什么表情」，它回答「这个表情有多用力」。
   硬塞进 FaceEngine 会逼着它编一个 expressions 出来，那是撒谎。
   所以给它自己的接口，再由 cascade 引擎把两端缝起来（ADR-003）。
*/

/** 52 维 blendshape，键是 MediaPipe 的 categoryName（如 mouthSmileLeft） */
export type Blendshapes = Record<string, number>

/** 一张脸的强度结果 */
export interface StrengthResult {
  /** 像素框（与 FaceResult.box 同一坐标系，便于配对） */
  box: Box
  /** 52 维原始 blendshape */
  blendshapes: Blendshapes
  /** 四维展示指标：眉头紧绷 / 嘴角上扬 / 眼周收紧 / 张口程度 */
  detail: StrengthDetail
  /** 整体面部动作活跃度：52 维平均，0~1 */
  activation: number
}

/** 四维展示指标 —— 只是"取相关肌肉平均"，不含任何阈值判断（口径同 exp） */
export interface StrengthDetail {
  browTension: number
  mouthSmile: number
  eyeTension: number
  mouthOpen: number
}

export interface StrengthEngine {
  readonly name: EngineName
  readonly label: string
  readonly ready: boolean
  /** 实际拿到的推理后端：'gpu' | 'cpu' | ''（未加载）—— 诊断面板显示用 */
  readonly delegate: string
  load(onProgress?: ProgressFn): Promise<void>
  /** 对一张图/视频帧取强度。不判断表情，只报肌肉动作。 */
  detectStrength(source: DetectSource, options?: DetectOptions): Promise<StrengthResult[]>
  dispose(): void
}

/** 进度回调：模型加载时给 UI 用（对应 onMounted 阶段的加载条） */
export type ProgressFn = (ratio: number, label: string) => void

/**
 * 引擎统一接口。
 * 三端（Web / APK / EXE）各自实现或复用同一份实现，上层只认这个接口。
 */
export interface FaceEngine {
  readonly name: EngineName
  /** 人类可读名，用于界面显示 */
  readonly label: string
  /** 是否已加载完成 */
  readonly ready: boolean
  /** 适用场景，注册表据此挑选引擎 */
  readonly supports: readonly SourceKind[]
  load(onProgress?: ProgressFn): Promise<void>
  detect(source: DetectSource, options?: DetectOptions): Promise<FaceResult[]>
  /** 释放推理会话与显存/内存 */
  dispose(): void
}

/** 安全取值：把 face-api 的 expressions 对象规整成受控的七类 */
export function normalizeExpressions(raw: Record<string, number>): {
  expressions: Record<EmotionKey, number>
  dominant: EmotionKey
  confidence: number
} {
  const expressions = {} as Record<EmotionKey, number>
  let dominant: EmotionKey = 'neutral'
  let confidence = 0
  for (const key of EMOTION_KEYS) {
    const v = typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? raw[key] : 0
    expressions[key] = v
    if (v > confidence) {
      confidence = v
      dominant = key
    }
  }
  return { expressions, dominant, confidence }
}
