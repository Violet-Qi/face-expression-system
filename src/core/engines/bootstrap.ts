/**
 * 引擎装配 —— 把「谁是谁、谁配谁」集中在一处
 *
 * 为什么要这个文件：1.x 的引擎初始化散在 `main.js` 的启动流程里，
 * 想知道「图片识别到底用了哪几个引擎」得翻三个文件。
 * 这里一张表读完。
 *
 * 装配关系（ADR-003）：
 *   judge   = FaceApiEngine          （判定：七类概率）
 *   strength= MediaPipeStrengthEngine（强度：52 维肌肉动作）
 *   cascade = CascadeEngine{judge, strength}   ← image 场景用这个
 *
 * ⚠️ 注意 registry 里**只放 FaceEngine**（能 `detect()` 的）。
 * 强度引擎是 cascade 的**依赖**，不是并列的一档 ——
 * 它不产出情绪，不能假装自己是个判定引擎（那正是 ADR-003 要避免的撒谎）。
 * 所以它由本文件创建、直接交给 cascade 持有，不进注册表。
 */

import type { FaceEngine } from '../types'
import { CascadeEngine } from './cascade-engine'
import { FaceApiEngine } from './face-api-engine'
import { createMediaPipeEngine, type MediaPipeStrengthEngine } from './mediapipe-engine'
import { createEnhancedEngine, type EnhancedEngine } from './enhanced-engine'
import { engineRegistry } from './registry'

export interface EngineSetup {
  judge: FaceApiEngine
  strength: MediaPipeStrengthEngine
  cascade: CascadeEngine
  enhanced: EnhancedEngine
}

let setup: EngineSetup | null = null

/** 站点根（带结尾斜杠）—— 资产路径都由它拼。导出给 `core/api/base.ts` 复用（不复制实现）。 */
export function siteRoot(): string {
  return new URL('.', globalThis.location?.href ?? 'http://localhost/').href
}

/**
 * 装配全部引擎。幂等：重复调用返回同一份实例（模型是重资源，绝不能建两份）。
 *
 * 这里**不触发加载** —— 加载交给 `engineRegistry.ensure()`，
 * 这样「什么时候开始下 18MB」由页面的 onMounted 决定，而不是模块导入的副作用。
 */
export function setupEngines(): EngineSetup {
  if (setup) return setup

  const root = siteRoot()

  const judge = new FaceApiEngine({
    scriptUrl: new URL('lib/face-api.js', root).href,
    modelUri: new URL('models', root).href
  })

  const strength = createMediaPipeEngine(root)

  const cascade = new CascadeEngine({ judge, strength })

  // 增强引擎：video / camera 场景。它自带一份「只出框」的 MediaPipe 检测器（关 blendshape），
  // 与级联的强度引擎不共享同一实例 —— 各管各的场景，互不干扰。
  const enhanced = createEnhancedEngine(root)

  engineRegistry.register(judge)
  engineRegistry.register(cascade)
  engineRegistry.register(enhanced)

  setup = { judge, strength, cascade, enhanced }
  return setup
}

/** 按场景取引擎；未装配时先装配（幂等，安全） */
export function resolveEngine(kind: 'image' | 'video' | 'camera'): FaceEngine {
  setupEngines()
  return engineRegistry.resolve(kind)
}

/** 释放全部（应用退出时） */
export function disposeEngines(): void {
  engineRegistry.disposeAll()
  setup = null
}
