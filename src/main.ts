import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { watch } from 'vue'
import App from './App.vue'
import router from './router'
import { SyncEngine } from './core/sync/sync-engine'
import { createFetchTransport } from './core/sync/fetch-transport'
import { WebNetworkMonitor } from './platform/network'
import { getLocalStore, useHistoryStore } from './stores/history'
import { API_BASE } from './core/api/base'
import { siteRoot } from './core/engines/bootstrap'

import './styles/tokens.css'
import './styles/base.css'

/**
 * 同步引擎注入点（ADR-016）。
 *
 * 为什么放 main.ts 而不是某个组件：
 *  - 同步是无 UI 的后台任务，跟「哪个页面打开」无关，不该挂在某个页面组件的 onMounted 里
 *    （页面切走就把引擎停了 = 离线数据永远传不上去）。
 *  - main.ts 是应用唯一一次启动的地方，引擎与 app 生命周期一致。
 *  - 组件在 HMR / 路由切换时会重建，而引擎需要稳定单例（否则反复 start/连接）。
 *
 * API base 默认由 `siteRoot()` 运行时推导（支持子目录部署，见 `core/api/base.ts`），
 * 可用 `VITE_API_BASE` 显式覆盖（优先级：显式 > 推导）。
 */
const apiBase = (import.meta.env.VITE_API_BASE as string | undefined) || API_BASE

const app = createApp(App)
const pinia = createPinia()
app.use(pinia)
app.use(router)

/**
 * 注册 2.0 自己的 scope 守卫 SW（见 `public/sw.js`）。
 *
 * 为什么：1.x 的根 SW `scope = /` 会管这个源下所有页面；断网首访 `/millefiori/` 时
 * 它的兜底 `cache.match('./index.html')`（相对 SW 自身位置 → `/index.html`）会返回
 * **1.x 的首页**。在 `/millefiori/` 注册一个更具体 scope（默认即 `/millefiori/`）的
 * 空守卫 SW，就能抢下这个 scope，让 1.x 的根 SW 不再插手。
 *
 * 三条纪律：
 *  - 路径用 `siteRoot()` 运行时推导，**绝不写死 `/sw.js`**（子目录下写死会注册到
 *    站点根 = 1.x 的 SW，反而更糟）。
 *  - 特性检测：`file://` 打包形态下 `navigator.serviceWorker` 是 `undefined`
 *    （ADR-016：dist 解压即用、file:// 可用）⇒ 没有就静默跳过，**不抛错**。
 *  - 注册失败（Safari 隐私模式、不安全上下文等）吞掉，不影响主流程；成功时也不刷无关日志。
 */
async function registerScopeGuard(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  try {
    const swUrl = new URL('sw.js', siteRoot()).href
    await navigator.serviceWorker.register(swUrl)
  } catch {
    // 隐私模式 / 不安全上下文 / file:// 等场景无法注册 —— 静默跳过，绝不干扰主流程
  }
}

/**
 * 启动同步引擎。
 * 本地库不可用（隐私模式 / 禁用 IndexedDB / 后端未起）时**静默停用**：
 * 识别、历史、导出照常工作（正是 ADR-004 / ADR-016 的硬约束）。
 * 这里记一条 warn 但不弹错、不抛未捕获异常。
 */
async function bootSync(): Promise<void> {
  let engine: SyncEngine
  try {
    const store = getLocalStore()
    await store.open()
    const history = useHistoryStore(pinia)
    engine = new SyncEngine({
      store,
      // base 可配置；push 失败时 transport 会 throw，引擎按退避重试
      transport: createFetchTransport({ base: apiBase }),
      network: new WebNetworkMonitor(),
      onPendingChange: (n) => {
        history.pendingCount = n
      },
    })
    engine.start()
    // 暴露给验收脚本（检查引擎状态 / 手动触发 flush）。非测试环境无副作用。
    ;(window as unknown as { __syncEngine?: SyncEngine }).__syncEngine = engine

    // 新排进 outbox 时立刻触发一次 flush（在线时把刚识别的那条马上送出去）。
    // 引擎自己在 start() 和 online 事件会 flush，但「在线时新入一条」没有触发点 ——
    // 不接这个 watcher，用户每识别一次都要等下次 start/online，体验上就是「传不上去」。
    // 监听 pendingCount：它只在排入/排空时变化，不会高频触发。
    watch(
      () => history.pendingCount,
      () => {
        void engine.flush()
      },
    )
  } catch (err) {
    // 本地存储不可用：同步静默停用。识别/历史/导出不受影响。
    console.warn('[同步] 同步引擎未启动（本地存储不可用）：', err)
  }
}

app.mount('#app')
void bootSync()
void registerScopeGuard()
