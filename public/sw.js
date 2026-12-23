/**
 * 千花 Millefiori 2.0 —— scope 守卫（SERVICE WORKER）
 *
 * ⚠️ 三件必须知道的事：
 *
 * ① 它**不是 PWA**。本项目明确不做 PWA（m08707）：没有 manifest、没有离线缓存、
 *    没有 fetch 处理器。这个文件只有 `install` 的 `skipWaiting()` 和
 *    `activate` 的 `clients.claim()` —— 不拦截任何请求、不缓存任何东西。
 *
 * ② 它存在的**唯一理由**是抢下 `/millefiori/` 这个 scope。
 *    线上 `sw.js`（1.x）用 `register('./sw.js', { scope: './' })` ⇒ scope = 站点根 `/`，
 *    会管这个源下所有页面；更具体的 scope（这里默认就是 `/millefiori/`）会**接管**该范围内
 *    的请求，1.x 的根 SW 就不再插手。否则 2.0 铺到 `/millefiori/` 时，断网首访会被
 *    1.x SW 的兜底 `cache.match('./index.html')`（相对 SW 自身位置解析成 `/index.html`）
 *    返回 **1.x 的首页** —— 在 2.0 的地址上看到 1.x 的产品。
 *
 * ③ **一旦这个文件被删掉，那个污染就会回来**。这不是可清理的垃圾，是防止
 *    「1.x 根 SW 兜底回 1.x 首页」的守卫。别删、别改造、别给它加 PWA 能力。
 */
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
