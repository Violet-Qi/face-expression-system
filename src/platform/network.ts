/**
 * 网络状态 —— Web 实现
 *
 * 注入给 SyncEngine 的 `NetworkMonitor`。核心引擎只认 `isOnline()` / `onOnline()`，
 * 不认任何浏览器 API。这里用 `navigator.onLine` + `online`/`offline` 事件，
 * 前端抽象与实现彻底分离（APK/EXE 各自写自己的实现，core 不动）。
 */
export class WebNetworkMonitor {
  /** 当前是否在线。非浏览器环境（SSR/测试）一律按在线处理，别因 `navigator` 不存在而误断网 */
  isOnline(): boolean {
    if (typeof navigator === 'undefined') return true
    return navigator.onLine
  }

  /** 注册「重新可用」回调，返回取消订阅函数 */
  onOnline(cb: () => void): () => void {
    if (typeof window === 'undefined') return () => {}
    window.addEventListener('online', cb)
    return () => window.removeEventListener('online', cb)
  }
}
