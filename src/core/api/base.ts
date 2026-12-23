/**
 * API 基址 —— 运行时从文档位置推导，支持子目录部署
 *
 * ── 为什么不能写绝对 `/api/...` ──
 * 线上站点根的 `/api/` **已经是 1.x 的**（返回
 * `{"ok":true,"version":"1.9.5"}`）。子域未建（DNS ENOTFOUND、证书 SAN 不含子域），
 * 所以现在唯一能立刻上线的是**子目录部署**（铺到 `/var/www/html/millefiori/`）。
 * 若前端写死绝对 `/api/...`，子目录下会打到**站点根** = 1.x 的后端 ——
 * 请求进错库甚至 404。必须让基址跟着「页面挂在哪个目录」走。
 *
 * ── 为什么不用 import.meta.env ──
 * 同一份 dist 要能同时铺在站点根和子目录；构建期写死 `VITE_API_BASE` 等于
 * 每次换挂载位置都要重新打包。基址必须在**运行时**由 `window.location` 推出。
 * （`VITE_API_BASE` / `fetch-transport` 的 `options.base` 作为**显式覆盖**仍保留，
 * 优先级：显式 > 推导。见 main.ts / fetch-transport.ts。）
 */
import { siteRoot } from '../engines/bootstrap'

/**
 * API 基址（**不带**尾部斜杠），例如 `http://host/millefiori/api`。
 *
 * 推导：`siteRoot()` 返回站点根（带结尾斜杠，如 `http://host/millefiori/`），
 * `new URL('api/', 站点根).href` = `…/millefiori/api/`，去尾斜杠得到本常量。
 */
export const API_BASE: string = new URL('api/', siteRoot()).href.replace(/\/+$/, '')

/**
 * 把「相对 API 根的路径」拼成完整请求 URL。
 *
 * 接受 `/whoami` 或 `whoami` 两种写法；返回 `${API_BASE}${path}`。
 * 注意 `path` 是**相对 API 根**的（`/whoami`），不是相对站点根的（`/api/whoami`）——
 * 否则会和 `API_BASE` 末尾的 `/api` 叠成 `/api/api/...`。
 */
export function apiUrl(path: string): string {
  return `${API_BASE}${path.startsWith('/') ? path : '/' + path}`
}
