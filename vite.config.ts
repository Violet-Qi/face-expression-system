import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

/*
 * 后端地址：默认 8400（与 `server/index.mjs` 的默认端口一致），
 * 可用环境变量 `MF_API_TARGET` 覆盖。
 *
 * 为什么留这个口子：多人/多任务并行时，别人可能把后端起在别的端口上跑测试，
 * 而这个值**只在 dev 生效**，不影响产物 —— 所以没必要为了改一个测试端口
 * 去改共享配置文件（改了就是一次所有人都会看到的无谓 diff）。
 */
const API_TARGET = process.env.MF_API_TARGET || 'http://127.0.0.1:8400'

// 2.0 目标：一套 Web 代码，三种载体（Web / Capacitor-APK / Electron-EXE）
// 所以这里刻意保持最小配置：相对基础路径，产物可直接被原生壳加载。
export default defineConfig({
  base: './',
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  build: {
    target: 'es2022',
    // 模型与 wasm 体积大，不打进 JS 包，走 public/ 静态目录
    assetsInlineLimit: 4096,
    chunkSizeWarningLimit: 1200
  },
  server: {
    port: 8300,
    strictPort: false,
    watch: {
      // 编辑器/工具做原子写时会留下 .xxx.tmpdir，Windows 上 watch 它会 EBUSY 让 dev server 崩掉
      ignored: ['**/.*.tmpdir/**', '**/*.tmp', '**/.git/**']
    },
    /*
     * 开发期把 /api 转给后端。
     *
     * ── 为什么必须有这一段 ──
     * 前端代码里写的是**相对路径** `/api/...`（这是对的：生产是同源部署，
     * `dist/` 与 Node 后端挂在同一个域名下，相对路径天然正确）。
     * 但 dev 环境里 Vite 在 8300、后端在 8400 段，**是两个源**：
     * 没有这段代理时，浏览器里的 `/api/xxx` 会打到 Vite 自己，
     * 拿回 Vite 的 404/HTML —— 于是「后端不在」和「后端在但我接错了」
     * 在开发者眼里长得一模一样，排查会绕大圈。
     *
     * 后端也没有 CORS 头（`grep -i cors server/` 零命中），
     * 而**这是对的** —— 加 CORS 等于为了开发方便在生产开一个口子。
     * 代理只存在于 dev server，生产走 Nginx 反代（见
     * `docs/SERVER-API.md` 与 `服务器提示词_双子域并行.md`），两边行为一致。
     *
     * 目标端口默认跟后端默认值（8400）一致；
     * 后端换了 `--port` 就跑 `MF_API_TARGET=http://127.0.0.1:<port> npm run dev`，
     * **别改这个文件**（改了会影响所有人）。
     * ⚠️ 代理**只在 dev 生效**，`dist/` 里没有它 —— 所以任何
     * 「本地能跑、打包后 404」的怀疑都该先看这一条。
     */
    proxy: {
      '/api': {
        target: API_TARGET,
        changeOrigin: false,
        // 后端自己管理 cookie 的 Path/HttpOnly，代理不许改写
        cookieDomainRewrite: '',
        cookiePathRewrite: '/'
      }
    }
  }
})
