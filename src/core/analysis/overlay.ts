/**
 * 视频 / 摄像头叠加层的纯函数（零 DOM，可单测）
 *
 * 为什么存在（ADR-011 · engineer 通读 1.x 后列的清单，lead 采纳）：
 *   1.x 把「真实画面区」的计算写死在 `render.js` 的 `syncOverlayToVideo` 里，
 *   视频页和摄像头页各抄一遍。这里抽成纯函数，两页共用、可单测。
 *
 * 背景（`object-fit: contain`）：`<video>` 的盒子四周可能有 letterbox（左右或上下留白），
 * 叠加层若直接盖在整个盒子上，检测框会和画面偏心。必须先算出「真实画面区」。
 *
 * 三种坐标系（别混）：
 *   · 原始像素（srcW/srcH = videoWidth/videoHeight）—— 检测框的坐标就是这套。
 *   · CSS 像素（元素盒子内的显示尺寸）—— 画布的位置 / 尺寸用这套。
 *   · 从原始像素到 CSS 像素的换算走 `boxToCss`。
 */
import type { Box } from '../types'

export interface ContainRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * `contain` 布局下的真实画面区（去 letterbox）。
 *
 * @param elW  元素盒子的显示宽度（CSS px）
 * @param elH  元素盒子的显示高度（CSS px）
 * @param srcW 源的固有像素宽（videoWidth / naturalWidth）
 * @param srcH 源的固有像素高（videoHeight / naturalHeight）
 * @returns 画面区在**元素盒子内部**的偏移与尺寸（CSS px）。源或元素无效时返回全 0。
 */
export function containRect(elW: number, elH: number, srcW: number, srcH: number): ContainRect {
  if (!(elW > 0) || !(elH > 0) || !(srcW > 0) || !(srcH > 0)) {
    return { left: 0, top: 0, width: 0, height: 0 }
  }
  const aspect = srcW / srcH
  let w = elW
  let h = elH
  // 盒子比画面宽 → 上下留白，宽度撑满；否则左右留白，高度撑满。
  if (w / h > aspect) {
    w = h * aspect
  } else {
    h = w / aspect
  }
  return {
    left: (elW - w) / 2,
    top: (elH - h) / 2,
    width: w,
    height: h
  }
}

/**
 * 线宽/字号的放大倍数。
 *
 * 约定：画布**内部分辨率 = 原始像素**（canvas.width = videoWidth），
 * 但画布被 CSS 缩小到画面区显示。所以画在原始像素坐标系里的线宽/字号，
 * 要按 `canvasW / displayedW` 放大，才能在屏幕上回到「视觉 1px」。
 * 这正是 1.x `scale = cameraOverlay.width / dispW` 那行的含义。
 */
export function overlayScale(displayedW: number, canvasW: number): number {
  if (!(displayedW > 0)) return 1
  return canvasW / displayedW
}

/**
 * 把「原始像素检测框」换算成 CSS 像素坐标（相对元素盒子）。
 *
 * 供 DOM 型叠加层（div 定位）或其它需要 CSS 坐标的场合用。
 * 注意返回值是相对**元素盒子**（含 letterbox 偏移已在 rect 里）
 * 的 CSS 坐标 —— 传 rect=`containRect` 的结果即可。
 */
export function boxToCss(box: Box, rect: ContainRect, srcW: number, srcH: number): Box {
  if (!(srcW > 0) || !(srcH > 0)) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  return {
    x: rect.left + (box.x / srcW) * rect.width,
    y: rect.top + (box.y / srcH) * rect.height,
    width: (box.width / srcW) * rect.width,
    height: (box.height / srcH) * rect.height
  }
}

/* ─────────────────────────────────────────────────────────────
 * cover 裁切版（图片页专用）—— 与上面的 contain 语义**镜像**。
 *
 * 为什么需要一套新的（ADR-011 · 备忘录 §7 第⑥条）：
 *   contain 是「源比元素小 → 四周留白」；cover 是「源比元素大 → 四周被裁」。
 *   `<img class="preview" style="object-fit:cover">` 填满左列，但图片**左右被裁掉**。
 *   若直接按原图比例画框，框会整体向左/向右偏移（画在「没显示出来的裁切区」里）。
 *   必须先算出「裁切后真实显示区」相对元素盒子的映射，再反算框坐标。
 *
 * 三种坐标系（与文件头一致）：
 *   · 原始像素（natW/natH = naturalWidth/Height）—— FaceResult.box 就是这套。
 *   · CSS 像素（img 渲染盒内部）—— 画布位置 / 尺寸用这套。
 *   · 换算走 `boxToCssCover`。
 * ───────────────────────────────────────────────────────────── */

export interface CoverMapping {
  /** cover：源被放大到「刚好填满元素」的倍数，用 max（fill-crop） */
  scale: number
  /** 被裁掉部分在 CSS 像素里的偏移：能显示的是 [offX, offX+colW] 这段 */
  offX: number
  offY: number
  /** 放大后源的实际显示尺寸（可能比元素盒子大） */
  dispW: number
  dispH: number
}

/**
 * `cover` 布局下的「原图像素 → CSS 像素」映射。
 *
 * @param colW 图片元素盒子的显示宽度（CSS px，getBoundingClientRect().width）
 * @param colH 图片元素盒子的显示高度（CSS px）
 * @param natW 图片固有像素宽（naturalWidth）
 * @param natH 图片固有像素高（naturalHeight）
 * @returns 映射表。任一输入非正时返回 `scale=1, offX=0, offY=0, dispW=0, dispH=0`（调用方自行规避）。
 */
export function coverMapping(colW: number, colH: number, natW: number, natH: number): CoverMapping {
  if (!(colW > 0) || !(colH > 0) || !(natW > 0) || !(natH > 0)) {
    return { scale: 1, offX: 0, offY: 0, dispW: 0, dispH: 0 }
  }
  // cover：填满 → 取最大放大倍数（宽/高各算一个，用大者）
  const scale = Math.max(colW / natW, colH / natH)
  const dispW = natW * scale
  const dispH = natH * scale
  // 被裁掉的部分：放大后的图比元素盒子大，多出来的左右/上下各分一半被裁掉
  const offX = (dispW - colW) / 2
  const offY = (dispH - colH) / 2
  return { scale, offX, offY, dispW, dispH }
}

/**
 * 把「原始像素检测框」换算成 CSS 像素坐标（相对图片元素盒子）。
 *
 * 供 canvas 叠加层 / 任意 DOM 定位用。注意返回值是相对**元素盒子**的坐标
 * （已被裁掉的部分已通过 mapping.offX/offY 归零）。
 */
export function boxToCssCover(box: Box, mapping: CoverMapping): Box {
  if (!(mapping.dispW > 0) || !(mapping.dispH > 0)) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  return {
    x: box.x * mapping.scale - mapping.offX,
    y: box.y * mapping.scale - mapping.offY,
    width: box.width * mapping.scale,
    height: box.height * mapping.scale
  }
}

/**
 * 把「CSS 像素坐标（相对图片元素盒子）」反算回原图像素坐标。
 *
 * 往返验证用：`boxToCssCover(box, coverMapping(...))` 的结果再过一遍
 * `cssToBoxCover`，应还原出原来的 box（误差 < 0.5px）。
 */
export function cssToBoxCover(css: Box, mapping: CoverMapping): Box {
  if (!(mapping.scale > 0)) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  return {
    x: (css.x + mapping.offX) / mapping.scale,
    y: (css.y + mapping.offY) / mapping.scale,
    width: css.width / mapping.scale,
    height: css.height / mapping.scale
  }
}
