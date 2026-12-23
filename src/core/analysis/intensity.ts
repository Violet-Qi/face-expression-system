/**
 * 强度文案 —— 把 52 维肌肉动作翻译成一句人话
 *
 * 口径**逐条对齐** exp 的 `js/cascade-engine.js` 里 `cascadeIntensityText()`：
 * 阈值全部沿用，不重新调参（那些数字是 1.x 实拍调出来的）。
 *
 * 为什么需要它：52 维 blendshape 直接摆给用户看，等于把模型的中间量当结论。
 * 用户的母语是「微微一笑」而不是「mouthSmileLeft 0.245」。
 *
 * ⚠️ 这是**展示层**文案，不参与判定、不进统计、不写 CSV。
 * 判定权只在 face-api 那边（ADR-003）。
 */

import type { Blendshapes, EmotionKey, StrengthDetail } from '../types'

/** 取左右嘴角较大者 —— 杜兴式微笑的「嘴」信号 */
function smileMouth(bs: Blendshapes): number {
  return Math.max(bs.mouthSmileLeft ?? 0, bs.mouthSmileRight ?? 0)
}

/**
 * 取脸颊上提 / 眼周挤压 —— 杜兴式微笑的「眼/腮」信号。
 * 用 cheekSquint 而不是 eyeSquint：脸颊上提是皱眼的直接信号，更贴真假笑判定。
 */
function smileCheek(bs: Blendshapes): number {
  return Math.max(bs.cheekSquintLeft ?? 0, bs.cheekSquintRight ?? 0)
}

/**
 * 生成某张脸的强度文案。
 * 阈值与分支顺序均照搬 exp，**不要凭感觉调**。
 *
 * @param topName face-api 判定出的主导情绪
 * @param bs 52 维 blendshape
 * @param detail 四维 detail
 * @param activation 活跃度
 * @returns 例如「微微一笑（嘴角微扬，眼周平静）」；无数据返回空串
 */
export function intensityText(
  topName: EmotionKey,
  bs: Blendshapes,
  detail: StrengthDetail | null,
  activation: number | null
): string {
  if (!bs || !Object.keys(bs).length) return ''

  const mouth = smileMouth(bs)
  const cheek = smileCheek(bs)
  const jaw = bs.jawOpen ?? 0
  const brow = bs.browInnerUp ?? 0
  const act = typeof activation === 'number' ? activation : 0

  // ── 高兴：杜兴式真假笑分级 ──
  if (topName === 'happy') {
    if (mouth >= 0.35 && cheek >= 0.2) return '开怀大笑（嘴角上扬 + 眉头舒展）'
    if (mouth >= 0.2 && cheek >= 0.12) return '眉开眼笑（真笑，眼角有笑意）'
    if (mouth >= 0.15) {
      return cheek >= 0.08 ? '微微一笑（带着眼角的笑意）' : '微微一笑（嘴角微扬，眼周平静）'
    }
    if (mouth >= 0.08) return '浅浅一笑（嘴角微微上扬）'
    return '抿嘴微笑（嘴角几乎未动，可能是礼貌性招呼）'
  }

  // ── 惊讶 ──
  if (topName === 'surprised') {
    if (jaw >= 0.3 && brow >= 0.2) return '目瞪口呆（嘴张大 + 眉头上扬）'
    if (jaw >= 0.15) return '微微惊讶（嘴微微张开）'
    return '略显惊讶（眉头微抬）'
  }

  // ── 愤怒 ──
  if (topName === 'angry') {
    if (detail && detail.browTension >= 0.25) return '眉头紧锁（眉毛下压明显）'
    if (act >= 0.15) return '面带愠色（肌肉紧绷）'
    return '略有不悦（表情波动不大）'
  }

  // ── 悲伤 ──
  if (topName === 'sad') {
    if (detail && detail.browTension >= 0.2) return '眉头微蹙（眉间收紧）'
    return '神情低落（情绪平静）'
  }

  // ── 恐惧 ──
  if (topName === 'fearful') {
    if (brow >= 0.25) return '眉眼惊恐（眉毛上扬明显）'
    return '略带紧张（眉梢微动）'
  }

  // ── 厌恶 ──
  if (topName === 'disgusted') {
    if (detail && detail.mouthOpen >= 0.15) return '眉头微皱（鼻翼嘴角收紧）'
    return '略显厌恶（表情紧绷）'
  }

  // ── 中性 ──
  if (topName === 'neutral') {
    if (act >= 0.12) return '表情平静（面部动作较少）'
    if (cheek >= 0.1) return '似有笑意（嘴角微动）'
    return '表情平和（面部基本放松）'
  }

  return ''
}

/**
 * 四维强度 → 中文标签的展示映射。
 *
 * 放这里的理由：`FaceResult.intensities` 的类型是 `Record<string, number>`，
 * 注释写明「中文标签 → 0~1」。原始 52 维留在引擎返回值里备查，
 * 界面上只该看到这一小撮人话。
 */
export const INTENSITY_LABEL: Record<keyof StrengthDetail, string> = {
  browTension: '眉头紧绷',
  mouthSmile: '嘴角上扬',
  eyeTension: '眼周收紧',
  mouthOpen: '张口程度'
}

/** 把 detail + activation 压成中文标签的展示用记录 */
export function toLabelledIntensities(
  detail: StrengthDetail,
  activation: number
): Record<string, number> {
  return {
    [INTENSITY_LABEL.browTension]: detail.browTension,
    [INTENSITY_LABEL.mouthSmile]: detail.mouthSmile,
    [INTENSITY_LABEL.eyeTension]: detail.eyeTension,
    [INTENSITY_LABEL.mouthOpen]: detail.mouthOpen,
    '面部活跃度': activation
  }
}
