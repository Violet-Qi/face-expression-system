/**
 * 千花 Millefiori 2.0 —— 「生产形态」本地预演服务器（零依赖）
 *
 * 用途：在**本机**用和线上一样的分工跑一遍 2.0：
 *   - 静态文件（`dist/`）由这个进程直接供（线上是 Nginx 供）
 *   - `/api/*` 反代到后端 Node（线上是 Nginx `proxy_pass` 反代）
 *
 * ⚠️ 这个文件**不是**生产服务器。生产上静态归 Nginx、`/api/` 归 Nginx 反代，
 *    不会跑这个脚本。它存在的唯一理由是：让我能在把东西传上服务器之前，
 *    用真实浏览器验一遍「相对路径 + 同源 /api」这套组合是不是真的成立 ——
 *    这种错（比如资源 404、cookie 存不上、接口打到静态服务器）只有同源环境下才暴露。
 *
 * 用法：
 *   node tools/serve-dist.mjs                 # http://127.0.0.1:8500，反代到 8400
 *   node tools/serve-dist.mjs --port 8501 --api http://127.0.0.1:8401
 *   node tools/serve-dist.mjs --dir dist      # 指定静态根目录
 */

import { createServer, request as httpRequest } from 'node:http'
import { statSync, createReadStream, existsSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function readFlag(argv, name, fallback) {
  const eq = `--${name}=`
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) return argv[i + 1] ?? fallback
    if (argv[i].startsWith(eq)) return argv[i].slice(eq.length)
  }
  return fallback
}

const PORT = Number(readFlag(process.argv, 'port', 8500))
const API = new URL(readFlag(process.argv, 'api', 'http://127.0.0.1:8400'))
const DIST = resolve(ROOT, readFlag(process.argv, 'dir', 'dist'))
/**
 * 站点挂载前缀（模拟「部署在子目录」）。
 *
 * 为什么要这个开关：线上子域还没建起来（DNS `ENOTFOUND`），而子目录部署**不需要**等 DNS。
 * 但子目录会改变两件事，必须真的跑一遍才知道会不会坏：
 *   ① 产物里的相对路径 `./assets/…` 要能解析到 `/millefiori/assets/…`；
 *   ② 前端打的 `/api/...` 是**绝对路径**，在子目录下会打到站点根的 `/api/`（= 1.x 的后端），
 *      而不是 `/millefiori/api/`。这一条只有真发请求才看得出来。
 * 用法：--prefix /millefiori
 */
const PREFIX = (readFlag(process.argv, 'prefix', '') || '').replace(/\/+$/, '')

if (!existsSync(DIST)) {
  process.stderr.write(`静态目录不存在：${DIST}\n先跑 npm run build。\n`)
  process.exit(1)
}

/**
 * 和 Nginx 对齐的 MIME 表。
 * `.wasm` 必须在表里：MediaPipe / onnxruntime 靠 `application/wasm` 才会走流式编译，
 * 给成 `application/octet-stream` 某些浏览器会拒绝实例化。
 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.onnx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
}

/**
 * 把请求反代到后端。
 * @param {string} upstreamPath 要送给后端的路径（**含 query**）。由调用方决定是否剥掉站点前缀 ——
 *   剥前缀这件事必须是显式的，否则 `/millefiori/api/health` 到了后端会变成不存在的路由。
 */
function proxyApi(req, res, upstreamPath) {
  const upstream = httpRequest(
    {
      hostname: API.hostname,
      port: API.port,
      path: upstreamPath,
      method: req.method,
      headers: { ...req.headers, host: API.host }
    },
    (up) => {
      // 逐字段转发，`set-cookie` 是数组必须原样保留（用对象字面量会把它压成字符串）
      res.writeHead(up.statusCode || 502, up.headers)
      up.pipe(res)
    }
  )
  upstream.on('error', (err) => {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'upstream-unreachable', detail: err.code || err.message }))
  })
  req.pipe(upstream)
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')

  // API 反代：**必须同时认「带前缀」和「不带前缀」两种形态**。
  // 原因：前端现在按运行时位置推导 API 基址（src/core/api/base.ts），子目录部署时它打的是
  // `/millefiori/api/...`，而不是 `/api/...`。只认裸 `/api/` 的话，用 --prefix 预演会得到一片 404，
  // 看着像「前端接错了」，其实是我这个预演工具少匹配了一条。
  // （这个缺口是 engineer 在 task-73 里发现并如实上报的 —— 他没改我的文件，我自己补。）
  if (PREFIX && url.pathname.startsWith(PREFIX + '/api/')) {
    return proxyApi(req, res, url.pathname.slice(PREFIX.length) + url.search)
  }
  if (url.pathname.startsWith('/api/')) return proxyApi(req, res, url.pathname + url.search)

  // 站点前缀：/millefiori/xxx → 去掉前缀后按 dist 根去找
  let rel = decodeURIComponent(url.pathname)
  if (PREFIX) {
    if (rel === PREFIX) {
      res.writeHead(301, { location: PREFIX + '/' }).end()
      return
    }
    if (!rel.startsWith(PREFIX + '/')) {
      // 前缀之外的路径：模拟「站点根还有别的东西」——那正是 1.x 的地盘，回 404 而不是偷偷给 2.0
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 outside prefix: ' + rel)
      return
    }
    rel = rel.slice(PREFIX.length)
  }

  // 路径穿越防护：normalize 之后必须仍在 DIST 内
  if (rel.endsWith('/')) rel += 'index.html'
  const target = normalize(join(DIST, rel))
  if (!target.startsWith(DIST)) {
    res.writeHead(403).end('forbidden')
    return
  }

  let file = target
  let st
  try {
    st = statSync(file)
    if (st.isDirectory()) {
      file = join(file, 'index.html')
      st = statSync(file)
    }
  } catch {
    // hash 路由下不存在「找不到路由」这回事（路径永远是 /），
    // 但真丢文件必须报 404 而不是悄悄回 index.html —— 否则资源缺失会被伪装成页面正常。
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 ' + rel)
    return
  }

  const ext = extname(file).toLowerCase()
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    // 必须显式给 Content-Length —— 这条是和 Nginx 对齐的：
    // Nginx 供静态文件会带它；不给的话响应变成 chunked，
    // 浏览器拿不到总长度（14MB 的 wasm 就没法显示进度），
    // 而且「HEAD 请求 body 长度」这类断言会全部落空。
    // 这是本地预演服务器一开始漏掉的，被 B 段断言抓出来。
    'content-length': String(st.size)
  }
  // 大资产允许缓存，但 html/css/js 不缓存，避免本地预演时看到旧版本
  if (ext === '.html' || ext === '.js' || ext === '.css') headers['cache-control'] = 'no-cache'
  res.writeHead(200, headers)
  createReadStream(file).pipe(res)
})

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`\n静态预演：http://localhost:${PORT}${PREFIX}/  (${DIST})\n`)
  process.stdout.write(`/api/* → ${API.origin}\n`)
  if (PREFIX) process.stdout.write(`站点前缀：${PREFIX}（前缀外一律 404）\n`)
  process.stdout.write(`READY http://localhost:${PORT}\n\n`)
})
