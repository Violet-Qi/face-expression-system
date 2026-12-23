/**
 * 引擎注册表 / 调度器
 *
 * 按 ADR-003 的场景策略分派引擎：
 *   image  → cascade（异构双引擎：face-api 判定 + MediaPipe 强度）
 *   video  → enhanced（精度优先 + 增强表情模型）
 *   camera → enhanced（同上，实时性要求更高）
 *
 * 上层只调 resolve(kind)，拿到的永远是一个 FaceEngine 接口 —— 不关心背后是谁。
 */

import type { EngineName, FaceEngine, SourceKind } from '../types'

/** 按场景声明要哪个引擎。改策略只改这一张表，别散落到各处 if。 */
const SCENE_ENGINE: Record<SourceKind, EngineName> = {
  image: 'cascade',
  video: 'enhanced',
  camera: 'enhanced'
}

export class EngineRegistry {
  private readonly engines = new Map<EngineName, FaceEngine>()
  /** 正在加载中的 promise —— 防止并发 onMounted 触发两次模型下载 */
  private readonly loading = new Map<EngineName, Promise<void>>()

  register(engine: FaceEngine): void {
    this.engines.set(engine.name, engine)
  }

  get(name: EngineName): FaceEngine | undefined {
    return this.engines.get(name)
  }

  /** 按场景取引擎 */
  resolve(kind: SourceKind): FaceEngine {
    const name = SCENE_ENGINE[kind]
    const engine = this.engines.get(name)
    if (!engine) {
      throw new Error(`场景「${kind}」需要引擎「${name}」，但它没有注册`)
    }
    return engine
  }

  /**
   * 确保某引擎已加载。
   * 并发安全：多个组件同时 onMounted 时只会真正加载一次。
   */
  async ensure(name: EngineName, onProgress?: (r: number, label: string) => void): Promise<FaceEngine> {
    const engine = this.engines.get(name)
    if (!engine) throw new Error(`引擎「${name}」没有注册`)
    if (engine.ready) return engine

    const inflight = this.loading.get(name)
    if (inflight) {
      await inflight
      return engine
    }

    const task = engine.load(onProgress).finally(() => {
      this.loading.delete(name)
    })
    this.loading.set(name, task)
    await task
    return engine
  }

  /** 释放全部引擎（页面卸载 / 应用退出时调用） */
  disposeAll(): void {
    for (const engine of this.engines.values()) {
      try {
        engine.dispose()
      } catch {
        /* 释放失败不影响退出流程 */
      }
    }
    this.engines.clear()
    this.loading.clear()
  }

  list(): FaceEngine[] {
    return [...this.engines.values()]
  }
}

/** 全局单例 —— 引擎是重资源，整个应用一份就够（对应学长说的"模型贯穿全程"） */
export const engineRegistry = new EngineRegistry()
