/**
 * HTTP 层 —— 只做 `/api/*`，不做静态托管。
 *
 * 为什么不做静态：线上是 Nginx 供静态文件、`/api/` 反代到 Node（已实测确认）。
 * 在这里再写一遍静态托管，等于多出一份会和生产不一致的实现，
 * 而且会让「谁负责 range 请求 / 缓存头 / MIME」变得含糊。
 *
 * 本文件只负责三件事：路由分派、请求体解析、统一 JSON 响应。
 * 业务逻辑全在 lib/ 下的纯函数里 —— 它们不认 req/res，可以被测试直接调用。
 */

import { createServer } from 'node:http'
import {
  COOKIE_NAME,
  buildSetCookie,
  clearCookie,
  hashPassword,
  issueToken,
  parseCookies,
  verifyPassword,
  verifyToken,
} from './lib/auth.mjs'
import { consumeGuestTrial, guestUsed, insertReport } from './lib/report.mjs'
import { statsOverview, userDetail, listSessions, exportSessionRowsAll } from './lib/stats.mjs'
import { EMOTION_KEYS } from './lib/emotions.mjs'

export const VERSION = '2.0 beta'

/**
 * 路由清单 —— **契约测试的比对基准**。
 *
 * 这不是装饰：`docs/SERVER-API.md` 是前端唯一能照着写的契约，而写文档的和写实现的是同一个人，
 * 这正是最容易「两边一起记错」的地方。所以把它做成一份**机器能读的清单**，
 * 由 `server/test/contract.test.mjs` 双向比对「文档 ↔ 本清单 ↔ 真实分派」三方。
 *
 * 与真实分派的一致性由测试兜底：它会扫本文件的 `p === '/api/...'` 字面量与这份清单比对，
 * 少一条、多一条都会红。**改路由时这份清单必须同步改** —— 否则契约测试会失败（这是设计意图）。
 */
export const ROUTES = Object.freeze([
  { method: 'GET', path: '/api/health', auth: 'public' },
  { method: 'POST', path: '/api/report', auth: 'public' },
  { method: 'GET', path: '/api/guest-used', auth: 'public' },
  { method: 'POST', path: '/api/guest-use', auth: 'public' },
  { method: 'POST', path: '/api/user/register', auth: 'public' },
  { method: 'POST', path: '/api/user/login', auth: 'public' },
  { method: 'POST', path: '/api/user/logout', auth: 'public' },
  { method: 'GET', path: '/api/whoami', auth: 'public' },
  { method: 'GET', path: '/api/admin/me', auth: 'admin' },
  { method: 'GET', path: '/api/admin/stats', auth: 'admin' },
  { method: 'GET', path: '/api/admin/users', auth: 'admin' },
  { method: 'POST', path: '/api/admin/users', auth: 'admin' },
  { method: 'DELETE', path: '/api/admin/users', auth: 'admin' },
  { method: 'POST', path: '/api/admin/users/status', auth: 'admin' },
  { method: 'GET', path: '/api/admin/users/detail', auth: 'admin' },
  { method: 'POST', path: '/api/admin/password', auth: 'admin' },
  { method: 'GET', path: '/api/admin/sessions', auth: 'admin' },
  { method: 'DELETE', path: '/api/admin/sessions', auth: 'admin' },
  { method: 'GET', path: '/api/admin/export.csv', auth: 'admin' },
  { method: 'POST', path: '/api/admin/users/password', auth: 'admin' },
])

/** 请求体上限。上报体很小，128KB 足够；设上限是为了不让一个坏客户端把内存吃满。 */
const MAX_BODY = 128 * 1024

/* ── 响应助手 ────────────────────────────────────────────────── */

function sendJSON(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    // 接口响应一律不缓存：health 带时间戳、stats 是实时聚合，
    // 任何一层（浏览器/反代）缓存住都会让「明明上报了却看不到」变成排查噩梦。
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(text)
}

/**
 * 读并解析 JSON 请求体。
 *
 * 超限时**不能直接 `req.destroy()`** —— 那会把 socket 掐掉，
 * 413 这个响应根本来不及发出去，客户端只会看到 `ECONNRESET`，
 * 于是「体太大」在客户端眼里和「服务挂了」长得一样（实测踩过这个坑）。
 * 正确做法是继续把剩余数据**收下并丢掉**，让 413 能正常写回；
 * 但也不能无限收，所以再加一道 8 倍上限的硬闸门，超了才真的掐连接。
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    let rejected = false
    const chunks = []
    req.on('data', (c) => {
      if (rejected) {
        // 已经决定回 413，剩余字节只计数不缓冲；越过硬闸门才掐连接
        size += c.length
        if (size > MAX_BODY * 8) req.destroy()
        return
      }
      size += c.length
      if (size > MAX_BODY) {
        rejected = true
        chunks.length = 0 // 立刻把已缓冲的字节放掉，别白占内存
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (rejected) return // 已经 reject 过了，这里什么都不做
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(Object.assign(new Error('invalid json'), { statusCode: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/* ── 业务工厂 ────────────────────────────────────────────────── */

/**
 * 把 epoch 毫秒格式化成**本地时间**字符串 `YYYY-MM-DD HH:mm:ss`。
 *
 * ★ 必须与 `public/js/admin.js` 的表格时间格式**同源**（补零 + 短横线 + 24 小时制）。
 *   曾经这里用过 `new Date(ms).toISOString()` —— 那是 UTC，比本地时间少 8 小时，
 *   导致「管理台表格 09:16 / 导出 CSV 01:16」，同一个值两种时间，正是要消灭的毛病。
 *   注意：不要用 `toLocaleString('zh-CN')`（1.x 那套），它会输出 `2026/12/1 上午9:16:55`
 *   （带「上午」、斜杠、不补零），跟表格还是对不上。
 *
 *   表格显示 `YYYY-MM-DD HH:mm`（到分），CSV 补上 `:ss` 到秒，二者同源、同本地时区。
 * @param {number} ms epoch 毫秒
 * @returns {string}
 */
export function formatLocalTimestamp(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 管理台明细/导出的行 → CSV 文本。
 * ★ 隐私：列只有 id / username / at / kind / faces / top / expr，
 *   绝不含 top_val / cost_ms / client。expr 对象序列化成 "高兴×3 中性×1" 这类可读文本。
 */
function buildCsv(rows) {
  const esc = (v) => {
    const s = String(v ?? '')
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
  }
  const header = ['id', 'username', 'kind', 'faces', 'top', 'at', 'expr']
  const lines = [header.join(',')]
  for (const r of rows) {
    const exprText = (r.expr || []).map((x) => `${x.name}×${x.count}`).join(' ')
    const at = r.at ? formatLocalTimestamp(r.at) : ''
    lines.push(
      [r.id, r.username ?? '游客', r.kind, r.faces, r.top ?? '', at, exprText]
        .map(esc)
        .join(','),
    )
  }
  return lines.join('\r\n') + '\r\n'
}

/**
 * @param {{db: import('node:sqlite').DatabaseSync, secret: string, secureCookies?: boolean,
 *          onLog?: (line:string)=>void}} deps
 */
export function createApp({ db, secret, secureCookies = false }) {
  const stmt = {
    userByName: db.prepare('SELECT id, username, email, pass_hash, role, status FROM users WHERE username = ?'),
    userById: db.prepare('SELECT id, username, email, role, status FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT id FROM users WHERE email = ?'),
    insertUser: db.prepare(
      'INSERT INTO users (username, email, pass_hash, role, created_at, status) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    touchLogin: db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?'),
    listUsers: db.prepare(
      `SELECT u.id, u.username, u.email, u.role, u.status, u.created_at, u.last_login_at,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id) AS sessions,
              (SELECT COALESCE(SUM(s.faces), 0) FROM sessions s WHERE s.user_id = u.id) AS faces
         FROM users u ORDER BY u.id`,
    ),
    guestAgg: db.prepare(
      `SELECT COUNT(*) AS sessions, COALESCE(SUM(faces), 0) AS faces
         FROM sessions WHERE user_id IS NULL`,
    ),
    deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),
    setStatus: db.prepare('UPDATE users SET status = ? WHERE id = ?'),
    setPassword: db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?'),
    clearSessions: db.prepare('DELETE FROM sessions'),
  }

  /** 解析当前登录者。**每个请求都回查一次库** —— 否则禁用账号要等 token 过期才生效。 */
  function currentUser(req) {
    const cookies = parseCookies(req.headers.cookie)
    const payload = verifyToken(cookies[COOKIE_NAME], secret)
    if (!payload) return null
    const row = stmt.userById.get(payload.uid)
    if (!row) return null
    if (String(row.status) !== 'active') return null // 被禁用的账号立刻掉线
    return { id: Number(row.id), username: String(row.username), email: String(row.email), role: String(row.role) }
  }

  function requireAdmin(req, res) {
    const me = currentUser(req)
    if (!me) {
      sendJSON(res, 401, { ok: false, error: 'unauthorized' })
      return null
    }
    if (me.role !== 'admin') {
      sendJSON(res, 403, { ok: false, error: 'forbidden' })
      return null
    }
    return me
  }

  function loginResponse(res, user, status = 200) {
    const { token, ttl, exp } = issueToken({ uid: user.id, role: user.role }, secret)
    return sendJSON(
      res,
      status,
      { ok: true, user: { id: user.id, username: user.username, role: user.role }, exp },
      { 'Set-Cookie': buildSetCookie(token, ttl / 1000, { secure: secureCookies }) },
    )
  }

  /* ── 路由 ──────────────────────────────────────────────────── */

  async function handle(req, res, url) {
    const p = url.pathname
    const method = req.method || 'GET'

    // ── 公开
    if (p === '/api/health' && method === 'GET') {
      return sendJSON(res, 200, { ok: true, version: VERSION, time: Date.now() })
    }

    if (p === '/api/report' && method === 'POST') {
      const body = await readBody(req)
      const clientId = body.clientId
      if (typeof clientId !== 'string' || clientId.trim().length === 0 || clientId.length > 128) {
        return sendJSON(res, 400, { ok: false, error: 'clientId required' })
      }
      const me = currentUser(req)
      const r = insertReport(db, {
        clientId: clientId.trim(),
        kind: body.kind,
        faces: body.faces,
        top: body.top,
        topVal: body.topVal,
        costMs: body.costMs,
        durMs: body.durMs,
        client: body.client,
        expr: body.expr,
        userId: me ? me.id : null,
      })
      // ★ 重复 = 幂等成功：客户端据此把这批从 outbox 删掉。
      //   回 200 + duplicate:true，不是 4xx —— 4xx 会让客户端永远重试、本地库永不收敛。
      if (r.duplicate) return sendJSON(res, 200, { ok: true, duplicate: true, id: null })
      return sendJSON(res, 200, { ok: true, duplicate: false, id: r.id })
    }

    if (p === '/api/guest-used' && method === 'GET') {
      const gid = url.searchParams.get('gid')
      if (!gid) return sendJSON(res, 400, { ok: false, error: 'gid required' })
      return sendJSON(res, 200, { ok: true, used: guestUsed(db, gid) })
    }

    if (p === '/api/guest-use' && method === 'POST') {
      const body = await readBody(req)
      const gid = typeof body.gid === 'string' ? body.gid.trim().slice(0, 128) : ''
      if (!gid) return sendJSON(res, 400, { ok: false, error: 'gid required' })
      const first = consumeGuestTrial(db, gid)
      // 第二次不是错误，是「你已用过」—— 客户端据此把界面切成登录引导
      return sendJSON(res, 200, first ? { ok: true, used: true } : { ok: false, reason: 'used', used: true })
    }

    if (p === '/api/user/register' && method === 'POST') {
      const body = await readBody(req)
      const username = typeof body.username === 'string' ? body.username.trim() : ''
      const email = typeof body.email === 'string' ? body.email.trim() : ''
      const password = typeof body.password === 'string' ? body.password : ''
      if (!/^[A-Za-z0-9_\u4e00-\u9fa5-]{2,24}$/.test(username)) {
        return sendJSON(res, 400, { ok: false, error: 'invalid username' })
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 128) {
        return sendJSON(res, 400, { ok: false, error: 'invalid email' })
      }
      if (password.length < 6 || password.length > 128) {
        return sendJSON(res, 400, { ok: false, error: 'invalid password' })
      }
      if (stmt.userByName.get(username)) {
        return sendJSON(res, 409, { ok: false, error: 'username exists' })
      }
      if (stmt.userByEmail.get(email)) {
        return sendJSON(res, 409, { ok: false, error: 'email exists' })
      }
      const info = stmt.insertUser.run(username, email, hashPassword(password), 'user', Date.now(), 'active')
      return sendJSON(res, 200, { ok: true, user: { id: Number(info.lastInsertRowid), username, role: 'user' } })
    }

    if (p === '/api/user/login' && method === 'POST') {
      const body = await readBody(req)
      const username = typeof body.username === 'string' ? body.username.trim() : ''
      const password = typeof body.password === 'string' ? body.password : ''
      const row = stmt.userByName.get(username)
      // 用户不存在与密码错给**同一个**回复：分开会让接口变成账号枚举器
      if (!row || !verifyPassword(password, String(row.pass_hash))) {
        return sendJSON(res, 401, { ok: false, error: 'invalid credentials' })
      }
      if (String(row.status) !== 'active') {
        return sendJSON(res, 403, { ok: false, error: 'account disabled' })
      }
      const user = { id: Number(row.id), username: String(row.username), role: String(row.role) }
      stmt.touchLogin.run(Date.now(), user.id)
      return loginResponse(res, user)
    }

    if (p === '/api/user/logout' && method === 'POST') {
      return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': clearCookie({ secure: secureCookies }) })
    }

    if (p === '/api/whoami' && method === 'GET') {
      const me = currentUser(req)
      return sendJSON(res, 200, {
        ok: true,
        user: me ? { id: me.id, username: me.username, role: me.role } : null,
      })
    }

    // ── 管理台（role 必须是 admin）
    if (p === '/api/admin/me' && method === 'GET') {
      const me = requireAdmin(req, res)
      if (!me) return
      return sendJSON(res, 200, { ok: true, user: { id: me.id, username: me.username, role: me.role } })
    }

    if (p === '/api/admin/stats' && method === 'GET') {
      const me = requireAdmin(req, res)
      if (!me) return
      return sendJSON(res, 200, { ok: true, ...statsOverview(db, url.searchParams.get('days')) })
    }

    if (p === '/api/admin/users' && method === 'GET') {
      const me = requireAdmin(req, res)
      if (!me) return
      const users = stmt.listUsers.all().map((r) => ({
        id: Number(r.id),
        username: String(r.username),
        email: String(r.email),
        role: String(r.role),
        status: String(r.status),
        createdAt: Number(r.created_at) || 0,
        lastLoginAt: r.last_login_at === null ? null : Number(r.last_login_at),
        sessions: Number(r.sessions) || 0,
        faces: Number(r.faces) || 0,
      }))
      const g = stmt.guestAgg.get()
      users.push({
        id: 'guest',
        username: '游客',
        email: '',
        role: 'guest',
        status: 'active',
        createdAt: 0,
        lastLoginAt: null,
        sessions: Number(g.sessions) || 0,
        faces: Number(g.faces) || 0,
      })
      return sendJSON(res, 200, { ok: true, users })
    }

    if (p === '/api/admin/users' && method === 'POST') {
      const me = requireAdmin(req, res)
      if (!me) return
      const body = await readBody(req)
      const username = typeof body.username === 'string' ? body.username.trim() : ''
      const email = typeof body.email === 'string' ? body.email.trim() : ''
      const password = typeof body.password === 'string' ? body.password : ''
      const role = body.role === 'admin' ? 'admin' : 'user'
      if (!/^[A-Za-z0-9_\u4e00-\u9fa5-]{2,24}$/.test(username)) {
        return sendJSON(res, 400, { ok: false, error: 'invalid username' })
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 128) {
        return sendJSON(res, 400, { ok: false, error: 'invalid email' })
      }
      if (password.length < 6 || password.length > 128) {
        return sendJSON(res, 400, { ok: false, error: 'invalid password' })
      }
      if (stmt.userByName.get(username)) return sendJSON(res, 409, { ok: false, error: 'username exists' })
      if (stmt.userByEmail.get(email)) return sendJSON(res, 409, { ok: false, error: 'email exists' })
      const info = stmt.insertUser.run(username, email, hashPassword(password), role, Date.now(), 'active')
      return sendJSON(res, 200, { ok: true, user: { id: Number(info.lastInsertRowid), username, role } })
    }

    if (p === '/api/admin/users' && method === 'DELETE') {
      const me = requireAdmin(req, res)
      if (!me) return
      const body = await readBody(req)
      const id = Number(body.id)
      if (!Number.isInteger(id)) return sendJSON(res, 400, { ok: false, error: 'id required' })
      // 不许把自己删掉：管理员把自己删了，这个库就再也没人能进管理台了
      if (id === me.id) return sendJSON(res, 400, { ok: false, error: 'cannot delete self' })
      const target = stmt.userById.get(id)
      if (!target) return sendJSON(res, 404, { ok: false, error: 'not found' })
      stmt.deleteUser.run(id)
      // 该用户的会话**不删**：它是统计数据的一部分，删账号不该让总数凭空变小。
      // sessions.user_id 变成悬空整数，聚合按 user_id 分组本就不受影响；
      // 而且列上没有外键，删用户不会级联删统计（这正是我们要的）。
      return sendJSON(res, 200, { ok: true })
    }

    if (p === '/api/admin/users/status' && method === 'POST') {
      const me = requireAdmin(req, res)
      if (!me) return
      const body = await readBody(req)
      const id = Number(body.id)
      const status = body.status === 'disabled' ? 'disabled' : 'active'
      if (!Number.isInteger(id)) return sendJSON(res, 400, { ok: false, error: 'id required' })
      if (id === me.id && status === 'disabled') {
        return sendJSON(res, 400, { ok: false, error: 'cannot disable self' })
      }
      const target = stmt.userById.get(id)
      if (!target) return sendJSON(res, 404, { ok: false, error: 'not found' })
      stmt.setStatus.run(status, id)
      return sendJSON(res, 200, { ok: true, id, status })
    }

    if (p === '/api/admin/users/detail' && method === 'GET') {
      const me = requireAdmin(req, res)
      if (!me) return
      const raw = url.searchParams.get('id')
      if (!raw) return sendJSON(res, 400, { ok: false, error: 'id required' })
      let scope
      if (raw === 'guest') {
        scope = 'guest'
      } else {
        const id = Number(raw)
        if (!Number.isInteger(id)) return sendJSON(res, 400, { ok: false, error: 'invalid id' })
        const target = stmt.userById.get(id)
        if (!target) return sendJSON(res, 404, { ok: false, error: 'not found' })
        scope = id
      }
      const detail = userDetail(db, scope, url.searchParams.get('days'))
      const info =
        scope === 'guest'
          ? { id: 'guest', username: '游客', role: 'guest' }
          : (() => {
              const t = stmt.userById.get(scope)
              return { id: Number(t.id), username: String(t.username), role: String(t.role) }
            })()
      // 只回聚合 —— 没有 top_val / cost_ms / client（见 stats.mjs 文件头）
      return sendJSON(res, 200, { ok: true, user: info, ...detail })
    }

    if (p === '/api/admin/password' && method === 'POST') {
      const me = requireAdmin(req, res)
      if (!me) return
      const body = await readBody(req)
      const current = typeof body.current === 'string' ? body.current : ''
      const next = typeof body.next === 'string' ? body.next : ''
      if (next.length < 6 || next.length > 128) {
        return sendJSON(res, 400, { ok: false, error: 'invalid password' })
      }
      const row = stmt.userByName.get(me.username)
      if (!row || !verifyPassword(current, String(row.pass_hash))) {
        return sendJSON(res, 401, { ok: false, error: 'invalid credentials' })
      }
      stmt.setPassword.run(hashPassword(next), me.id)
      return sendJSON(res, 200, { ok: true })
    }

    // ── 管理台：会话明细（分页 + kind 过滤）★ 隐私：不返回 top_val/cost_ms/client ──
    if (p === '/api/admin/sessions' && method === 'GET') {
      const me = requireAdmin(req, res)
      if (!me) return
      const page = Number(url.searchParams.get('page')) || 1
      const size = Number(url.searchParams.get('size')) || 20
      const kind = url.searchParams.get('kind') || ''
      const data = listSessions(db, { page, size, kind })
      return sendJSON(res, 200, { ok: true, ...data })
    }

    // ── 管理台：清空全部会话统计 ──
    if (p === '/api/admin/sessions' && method === 'DELETE') {
      const me = requireAdmin(req, res)
      if (!me) return
      const info = stmt.clearSessions.run()
      return sendJSON(res, 200, { ok: true, deleted: Number(info.changes) || 0 })
    }

    // ── 管理台：导出 CSV（★ 必须带 UTF-8 BOM；★ 隐私：不含 top_val/cost_ms/client）──
    if (p === '/api/admin/export.csv' && method === 'GET') {
      const me = requireAdmin(req, res)
      if (!me) return
      const rows = exportSessionRowsAll(db)
      const csv = buildCsv(rows)
      // EF BB BF = UTF-8 BOM，Excel 识别中文必需
      const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv, 'utf8')])
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="expression-sessions.csv"',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      })
      return res.end(buf)
    }

    // ── 管理台：重置任一用户密码（不能动自己，自己走 /api/admin/password）──
    if (p === '/api/admin/users/password' && method === 'POST') {
      const me = requireAdmin(req, res)
      if (!me) return
      const body = await readBody(req)
      const id = Number(body.id)
      const next = typeof body.password === 'string' ? body.password : ''
      if (!Number.isInteger(id)) return sendJSON(res, 400, { ok: false, error: 'id required' })
      if (id === me.id) return sendJSON(res, 400, { ok: false, error: 'cannot change self here' })
      if (next.length < 6 || next.length > 128) {
        return sendJSON(res, 400, { ok: false, error: 'invalid password' })
      }
      const target = stmt.userById.get(id)
      if (!target) return sendJSON(res, 404, { ok: false, error: 'not found' })
      stmt.setPassword.run(hashPassword(next), id)
      return sendJSON(res, 200, { ok: true, id })
    }

    // 命中 /api/ 但不认识 → 404；其它路径 → 404（本服务不做静态托管）
    return sendJSON(res, 404, { ok: false, error: 'not found' })
  }

  const server = createServer((req, res) => {
    let url
    try {
      // 只取 pathname/search：这里用假 host 是因为反代可能传来任意 Host 头，
      // 而实际 host 值对本服务毫无用处，不该成为解析失败的来源。
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      return sendJSON(res, 400, { ok: false, error: 'bad request' })
    }
    Promise.resolve(handle(req, res, url)).catch((err) => {
      const status = Number(err?.statusCode) || 500
      if (!res.headersSent) sendJSON(res, status, { ok: false, error: err?.message || 'internal error' })
      else res.end()
    })
  })

  return { server, currentUser }
}

export { EMOTION_KEYS }
