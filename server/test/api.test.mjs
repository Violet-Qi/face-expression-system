/**
 * 千花 Millefiori 2.0 —— 后端 API 测试
 *
 * 纯 Node：`node:assert` + 全局 `fetch`，**零依赖、不装任何测试框架**。
 * 自己 spawn 一个真实服务进程，用临时目录里的临时库 —— 绝不碰 server/data/app.db。
 *
 * 跑法：  node server/test/api.test.mjs
 * 输出：  PASS n / FAIL n    任一 FAIL → 退出码 1
 *
 * 为什么用文件而不是 pipe 接子进程输出：本机某些受限模式下 Node 的 `stdio:'pipe'`
 * 会因命名管道被拒而 EPERM，写文件在所有模式下都能用，顺手还留下了启动日志可供排查。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatLocalTimestamp } from '../app.mjs'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX = join(HERE, '..', 'index.mjs')

/* ── 微型测试运行器 ──────────────────────────────────────────── */

let PASS = 0
let FAIL = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    PASS++
    console.log(`PASS  ${name}`)
  } catch (err) {
    FAIL++
    failures.push(`${name}: ${err?.message || err}`)
    console.log(`FAIL  ${name}`)
    console.log(`      ${err?.message || err}`)
  }
}

function ok(cond, msg) {
  assert.ok(cond, msg)
}

/** 「量不到东西的断言」护栏：先证明这一步真的拿到了数据，否则后面的「不含 X」等于没说。 */
function okMeasured(value, msg) {
  assert.ok(value !== undefined && value !== null, `测量失败（拿不到值）：${msg}`)
}

/* ── 服务进程 ────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer(dbPath) {
  const dir = dirname(dbPath)
  const logPath = join(dir, `server-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.log`)
  const fd = openSync(logPath, 'w')
  const child = spawn(process.execPath, [INDEX, '--db', dbPath, '--port', '0'], {
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  })
  closeSync(fd)

  let base = null
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break
    let text = ''
    try {
      text = readFileSync(logPath, 'utf8')
    } catch {
      /* 还没写出来 */
    }
    const m = /READY (http:\/\/127\.0\.0\.1:\d+)/.exec(text)
    if (m) {
      base = m[1]
      break
    }
    await sleep(50)
  }

  if (!base) {
    child.kill()
    throw new Error(`服务 15s 内没打印 READY；启动日志：\n${readFileSync(logPath, 'utf8')}`)
  }
  return { child, base, logPath }
}

async function stopServer(s) {
  if (!s?.child || s.child.exitCode !== null) return
  const done = new Promise((r) => s.child.once('exit', r))
  s.child.kill('SIGTERM')
  await Promise.race([done, sleep(4000)])
  if (s.child.exitCode === null) s.child.kill('SIGKILL')
  await Promise.race([done, sleep(2000)])
}

/* ── HTTP 助手 ───────────────────────────────────────────────── */

function makeClient(base) {
  return async function req(path, { method = 'GET', body, cookie } = {}) {
    const headers = {}
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (cookie) headers['Cookie'] = cookie
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* 非 JSON 就留 null，由断言去说 */
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    return { status: res.status, json, text, setCookies }
  }
}

/** 从 Set-Cookie 里抠出 `mf_session=...` 那一段 */
function sessionCookie(res) {
  for (const c of res.setCookies) {
    const first = c.split(';')[0]
    if (first.startsWith('mf_session=')) return first
  }
  return null
}

/* ── 直连库的助手（用于核对「真的只写了 1 行」）───────────────── */

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function countRows(dbPath, sql, ...params) {
  return withDb(dbPath, (db) => Number(db.prepare(sql).get(...params).n))
}

/** 递归找 key 名 —— 隐私断言用它，不靠字符串全文搜（全文搜会被值里的同名字符串骗过）。 */
function findKeys(value, banned, path = '$', hits = []) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findKeys(v, banned, `${path}[${i}]`, hits))
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (banned.includes(k)) hits.push(`${path}.${k}`)
      findKeys(v, banned, `${path}.${k}`, hits)
    }
  }
  return hits
}

const EXPR7 = { neutral: 0.1, happy: 0.6, sad: 0.05, angry: 0.05, fearful: 0.05, disgusted: 0.05, surprised: 0.1 }

/* ── 主流程 ──────────────────────────────────────────────────── */

const workDir = mkdtempSync(join(tmpdir(), 'mf2-api-test-'))
const mainDb = join(workDir, 'main.db')
let main = null
let old = null

console.log(`临时目录 ${workDir}`)

try {
  main = await startServer(mainDb)
  const req = makeClient(main.base)

  /* ── 9) 错误路径（含一个真实踩过的回归）─────────────────────── */
  await test('09 错误路径：404 / 400 / 413 都是「有响应」而不是掐连接', async () => {
    const unknown = await req('/api/nope')
    ok(unknown.status === 404 && unknown.json?.ok === false, `未知路径应 404 JSON，实得 ${unknown.status} ${unknown.text}`)

    const staticPath = await req('/index.html')
    ok(staticPath.status === 404, `本服务不做静态托管，/index.html 应 404，实得 ${staticPath.status}`)

    const noClientId = await req('/api/report', { method: 'POST', body: { kind: 'image' } })
    ok(noClientId.status === 400, `缺 clientId 应 400，实得 ${noClientId.status} ${noClientId.text}`)

    // 注意：走 req() 助手发不出坏 JSON（它自己会 JSON.stringify），所以这里直接 fetch 原始字符串
    const bad = await fetch(main.base + '/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    })
    const badText = await bad.text()
    ok(bad.status === 400, `非法 JSON 应 400，实得 ${bad.status} ${badText}`)

    // ★ 回归：超大 body 必须回一个**能读到的 413**，而不是 ECONNRESET。
    //   第一版在 readBody 里直接 req.destroy()，socket 被提前掐掉，
    //   413 根本发不出去 —— 客户端看到的和「服务挂了」一模一样。
    let oversize
    try {
      const res = await fetch(main.base + '/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: 'x'.repeat(200 * 1024) }),
      })
      oversize = { status: res.status, text: await res.text() }
    } catch (err) {
      oversize = { status: 'NET-ERROR', text: `${err.name}: ${err.message}` }
    }
    ok(
      oversize.status === 413,
      `超大 body 应回 413（不是连接被掐），实得 ${oversize.status} ${oversize.text}`,
    )
    ok(/body too large/.test(oversize.text), `413 应带可读的错误信息，实得 ${oversize.text}`)
  })

  await test('09b 脏 kind 与非法 top 会被清洗（不让脏键污染统计）', async () => {
    const dirty = await req('/api/report', {
      method: 'POST',
      body: { clientId: 'dirty-kind-001', kind: 'Weird Kind!!', faces: 1, top: 'not-an-emotion', expr: EXPR7 },
    })
    ok(dirty.status === 200, `脏值上报本身应成功（只是被清洗），实得 ${dirty.status} ${dirty.text}`)
    const row = withDb(mainDb, (db) =>
      db.prepare('SELECT kind, "top", top_val FROM sessions WHERE client_id = ?').get('dirty-kind-001'),
    )
    okMeasured(row, '应能查到刚才那条脏值上报')
    ok(row.kind === 'unknown', `'Weird Kind!!' 应被 slug 化后落到 'unknown'，实得 ${row.kind}`)
    ok(row.top === null, `非法 top 应存 NULL（否则统计图里会出现对不上的脏键），实得 ${row.top}`)
    ok(row.top_val === null, `非法 top 时 top_val 也该是 NULL，实得 ${row.top_val}`)
  })

  /* ── 8) health ─────────────────────────────────────────────── */
  await test('08 health 返回版本与时间戳，且不缓存', async () => {
    const r = await req('/api/health')
    ok(r.status === 200, `期望 200，实得 ${r.status}`)
    ok(r.json?.ok === true, `ok 应为 true，实得 ${JSON.stringify(r.json)}`)
    ok(r.json.version === '2.0 beta', `version 应为 2.0 beta，实得 ${r.json.version}`)
    ok(typeof r.json.time === 'number' && r.json.time > 0, `time 应为毫秒时间戳，实得 ${r.json.time}`)
  })

  /* ── 1) 幂等 ───────────────────────────────────────────────── */
  const idemId = 'a1a1a1a1-b2b2-4c3c-8d4d-e5e5e5e5e5e5'
  await test('01 幂等：同一 clientId 第二次上报返回 duplicate:true 且不新增行', async () => {
    const payload = {
      clientId: idemId,
      kind: 'image',
      faces: 3,
      top: 'happy',
      topVal: 0.91,
      costMs: 380,
      durMs: 1200,
      client: 'test-runner',
      expr: EXPR7,
    }
    const first = await req('/api/report', { method: 'POST', body: payload })
    ok(first.status === 200, `首次期望 200，实得 ${first.status} ${first.text}`)
    ok(first.json?.ok === true && first.json.duplicate === false, `首次应 duplicate:false，实得 ${first.text}`)
    okMeasured(first.json.id, '首次上报应返回新行 id')
    ok(Number.isInteger(first.json.id), `id 应为整数，实得 ${JSON.stringify(first.json.id)}`)

    const rowsAfterFirst = countRows(mainDb, 'SELECT COUNT(*) AS n FROM sessions WHERE client_id = ?', idemId)
    ok(rowsAfterFirst === 1, `首次后应恰好 1 行，实得 ${rowsAfterFirst}`)

    const second = await req('/api/report', { method: 'POST', body: payload })
    // ★ 关键：重复是**幂等成功**，不是拒收。回 4xx 会让客户端永远重试、本地库永不收敛。
    ok(second.status === 200, `重复期望 200（幂等成功），实得 ${second.status}`)
    ok(second.json?.ok === true, `重复应 ok:true，实得 ${second.text}`)
    ok(second.json.duplicate === true, `重复应 duplicate:true，实得 ${second.text}`)

    const rowsAfterSecond = countRows(mainDb, 'SELECT COUNT(*) AS n FROM sessions WHERE client_id = ?', idemId)
    ok(rowsAfterSecond === 1, `重复后仍应 1 行，实得 ${rowsAfterSecond}`)
  })

  await test('01b 重复上报不重复累计表情分布（expr_items 只写一次）', async () => {
    const n = countRows(
      mainDb,
      'SELECT COUNT(*) AS n FROM expr_items WHERE session_id = (SELECT id FROM sessions WHERE client_id = ?)',
      idemId,
    )
    ok(n === 7, `expr_items 应有 7 行（七类各一条），实得 ${n}`)
  })

  /* ── 2) 并发幂等 ───────────────────────────────────────────── */
  const raceId = 'f9f9f9f9-1111-4222-8333-444444444444'
  await test('02 并发幂等：同一 clientId 同时 5 个请求只产生 1 行', async () => {
    const payload = {
      clientId: raceId,
      kind: 'video',
      faces: 10,
      top: 'neutral',
      topVal: 0.77,
      costMs: 900,
      durMs: 5000,
      client: 'test-runner',
      expr: EXPR7,
    }
    const results = await Promise.all(
      Array.from({ length: 5 }, () => req('/api/report', { method: 'POST', body: payload })),
    )
    ok(
      results.every((r) => r.status === 200 && r.json?.ok === true),
      `5 个请求都该 200/ok:true，实得 ${JSON.stringify(results.map((r) => [r.status, r.json]))}`,
    )
    const fresh = results.filter((r) => r.json.duplicate === false)
    const dup = results.filter((r) => r.json.duplicate === true)
    ok(fresh.length === 1, `应恰好 1 个「真插入」，实得 ${fresh.length}`)
    ok(dup.length === 4, `应有 4 个 duplicate，实得 ${dup.length}`)

    const rows = countRows(mainDb, 'SELECT COUNT(*) AS n FROM sessions WHERE client_id = ?', raceId)
    ok(rows === 1, `并发后应恰好 1 行，实得 ${rows}`)

    // 更强的证据：就算跳过 HTTP 层直接写库，唯一索引也必须挡住 —— 这才证明防线在**库里**，
    // 而不是碰巧靠单进程事件循环把请求排了序。
    const db = new DatabaseSync(mainDb)
    let threw = null
    try {
      db.prepare('INSERT INTO sessions (at, kind, client_id) VALUES (?, ?, ?)').run(Date.now(), 'video', raceId)
    } catch (e) {
      threw = e
    } finally {
      db.close()
    }
    ok(threw !== null, '直接 INSERT 同一 client_id 应被唯一索引拒绝，实际没报错')
    ok(
      /UNIQUE|constraint/i.test(String(threw?.message || '')),
      `拒绝理由应是 UNIQUE 约束，实得 ${threw?.message}`,
    )
  })

  /* ── 3) 游客门槛 ───────────────────────────────────────────── */
  await test('03 游客门槛：首次 ok:true，第二次 used + used:false', async () => {
    const gid = 'guest-abc-123'
    const before = await req(`/api/guest-used?gid=${encodeURIComponent(gid)}`)
    ok(before.status === 200 && before.json.used === false, `未用过应为 used:false，实得 ${before.text}`)

    const first = await req('/api/guest-use', { method: 'POST', body: { gid } })
    ok(first.status === 200 && first.json.ok === true, `首次应 ok:true，实得 ${first.text}`)

    const after = await req(`/api/guest-used?gid=${encodeURIComponent(gid)}`)
    ok(after.json.used === true, `用过之后 used 应为 true，实得 ${after.text}`)

    const second = await req('/api/guest-use', { method: 'POST', body: { gid } })
    ok(second.json.ok === false, `第二次应 ok:false，实得 ${second.text}`)
    ok(second.json.reason === 'used', `第二次 reason 应为 'used'，实得 ${second.text}`)

    // 3 并发也不再放行（INSERT OR IGNORE + changes 判据）
    const gid2 = 'guest-race-9'
    const rs = await Promise.all(Array.from({ length: 3 }, () => req('/api/guest-use', { method: 'POST', body: { gid: gid2 } })))
    const granted = rs.filter((r) => r.json.ok === true).length
    ok(granted === 1, `同一 gid 并发 3 次只应放行 1 次，实得 ${granted}`)
    const gRows = countRows(mainDb, 'SELECT COUNT(*) AS n FROM guest_trials WHERE gid = ?', gid2)
    ok(gRows === 1, `guest_trials 应 1 行，实得 ${gRows}`)
  })

  /* ── 4) 注册 → 登录 → whoami → 登出 ────────────────────────── */
  let aliceCookie = null
  let aliceId = null
  await test('04 注册→登录→whoami→登出 全链路', async () => {
    const reg = await req('/api/user/register', {
      method: 'POST',
      body: { username: 'alice', email: 'alice@example.com', password: 'secret123' },
    })
    ok(reg.status === 200 && reg.json.ok === true, `注册应成功，实得 ${reg.status} ${reg.text}`)
    aliceId = reg.json.user.id
    okMeasured(aliceId, '注册应返回 user.id')
    ok(reg.json.user.role === 'user', `注册出来的角色必须是 user（不能自封管理员），实得 ${reg.json.user.role}`)

    const dupName = await req('/api/user/register', {
      method: 'POST',
      body: { username: 'alice', email: 'other@example.com', password: 'secret123' },
    })
    ok(dupName.status === 409, `重名注册应 409，实得 ${dupName.status}`)

    const badPw = await req('/api/user/login', { method: 'POST', body: { username: 'alice', password: 'wrong' } })
    ok(badPw.status === 401, `错密码应 401，实得 ${badPw.status}`)
    const noUser = await req('/api/user/login', { method: 'POST', body: { username: 'nobody', password: 'wrong' } })
    ok(noUser.status === 401, `不存在的用户应 401，实得 ${noUser.status}`)
    ok(noUser.text === badPw.text, `「用户不存在」与「密码错」的响应体必须完全一致（否则是账号枚举器）`)

    const login = await req('/api/user/login', { method: 'POST', body: { username: 'alice', password: 'secret123' } })
    ok(login.status === 200 && login.json.ok === true, `登录应成功，实得 ${login.status} ${login.text}`)
    aliceCookie = sessionCookie(login)
    okMeasured(aliceCookie, '登录应下发 mf_session cookie')
    const rawCookie = login.setCookies.find((c) => c.startsWith('mf_session=')) || ''
    ok(/HttpOnly/i.test(rawCookie), `cookie 应带 HttpOnly，实得 ${rawCookie}`)
    ok(/SameSite=Lax/i.test(rawCookie), `cookie 应带 SameSite=Lax，实得 ${rawCookie}`)
    ok(/Path=\//i.test(rawCookie), `cookie 应带 Path=/，实得 ${rawCookie}`)

    const me = await req('/api/whoami', { cookie: aliceCookie })
    ok(me.json?.user?.username === 'alice', `whoami 应认得出 alice，实得 ${me.text}`)
    ok(me.json.user.role === 'user', `whoami 的角色应为 user，实得 ${me.text}`)

    const loggedOut = await req('/api/user/logout', { method: 'POST', cookie: aliceCookie })
    ok(loggedOut.status === 200, `登出应 200，实得 ${loggedOut.status}`)
    ok(
      loggedOut.setCookies.some((c) => /mf_session=;/.test(c) && /Max-Age=0/i.test(c)),
      `登出应清 cookie（Max-Age=0），实得 ${JSON.stringify(loggedOut.setCookies)}`,
    )

    const anon = await req('/api/whoami')
    ok(anon.json?.user === null, `未登录 whoami 的 user 应为 null，实得 ${anon.text}`)
  })

  /* ── 5) 越权 ───────────────────────────────────────────────── */
  let adminCookie = null
  await test('05 越权：普通用户打管理台接口 → 403；无 cookie → 401', async () => {
    const relogin = await req('/api/user/login', { method: 'POST', body: { username: 'alice', password: 'secret123' } })
    aliceCookie = sessionCookie(relogin)
    okMeasured(aliceCookie, '重新登录应拿到 cookie')

    const asUser = await req('/api/admin/stats', { cookie: aliceCookie })
    ok(asUser.status === 403, `普通用户打 /api/admin/stats 应 403，实得 ${asUser.status} ${asUser.text}`)

    for (const p of ['/api/admin/me', '/api/admin/users', '/api/admin/users/detail?id=guest']) {
      const r = await req(p, { cookie: aliceCookie })
      ok(r.status === 403, `${p} 应 403，实得 ${r.status}`)
    }
    const writeAsUser = await req('/api/admin/users/status', {
      method: 'POST',
      body: { id: 1, status: 'disabled' },
      cookie: aliceCookie,
    })
    ok(writeAsUser.status === 403, `普通用户改账号状态应 403，实得 ${writeAsUser.status}`)

    const anon = await req('/api/admin/stats')
    ok(anon.status === 401, `无 cookie 应 401，实得 ${anon.status}`)

    const fake = await req('/api/admin/stats', { cookie: 'mf_session=forged.token' })
    ok(fake.status === 401, `伪造 token 应 401，实得 ${fake.status}`)

    const login = await req('/api/user/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })
    ok(login.status === 200, `默认管理员应能登录（启动时自动创建），实得 ${login.status} ${login.text}`)
    adminCookie = sessionCookie(login)
    okMeasured(adminCookie, '管理员登录应下发 cookie')
    const adminMe = await req('/api/admin/me', { cookie: adminCookie })
    ok(adminMe.json?.user?.role === 'admin', `管理员 role 应为 admin，实得 ${adminMe.text}`)
  })

  /* ── 6) 隐私 ───────────────────────────────────────────────── */
  await test('06 隐私：detail 只回聚合，递归搜不到 top_val / cost_ms / client', async () => {
    // 先让 alice 名下真有一条带敏感字段的上报 —— 否则「不含某 key」在空响应上恒真，等于没测。
    const mine = 'c0c0c0c0-d1d1-4e2e-8f3f-a4a4a4a4a4a4'
    const rep = await req('/api/report', {
      method: 'POST',
      cookie: aliceCookie,
      body: {
        clientId: mine,
        kind: 'image',
        faces: 4,
        top: 'sad',
        topVal: 0.88,
        costMs: 654,
        durMs: 2100,
        client: 'secret-device-name',
        expr: EXPR7,
      },
    })
    ok(rep.status === 200 && rep.json.duplicate === false, `上报应成功，实得 ${rep.text}`)

    // 反向对照：这三个字段**确实存在库里**，所以下面「接口不返回」才是有意义的结论。
    const stored = withDb(mainDb, (db) =>
      db.prepare('SELECT top_val, cost_ms, client, user_id FROM sessions WHERE client_id = ?').get(mine),
    )
    okMeasured(stored, '应当能从库里读到刚才那条 session')
    ok(Number(stored.top_val) === 0.88, `库里 top_val 应为 0.88，实得 ${stored.top_val}`)
    ok(Number(stored.cost_ms) === 654, `库里 cost_ms 应为 654，实得 ${stored.cost_ms}`)
    ok(String(stored.client) === 'secret-device-name', `库里 client 应为 secret-device-name，实得 ${stored.client}`)
    ok(Number(stored.user_id) === Number(aliceId), `库里 user_id 应指向 alice(${aliceId})，实得 ${stored.user_id}`)

    const detail = await req(`/api/admin/users/detail?id=${aliceId}`, { cookie: adminCookie })
    ok(detail.status === 200 && detail.json.ok === true, `detail 应 200，实得 ${detail.status} ${detail.text}`)

    // 测量护栏：必须真拿到这次上报的计数，否则后面的「不含」断言无意义
    okMeasured(detail.json.totals?.sessions, 'detail.totals.sessions')
    ok(detail.json.totals.sessions >= 1, `alice 名下应至少有 1 次会话，实得 ${detail.json.totals.sessions}`)
    ok(detail.json.totals.faces >= 4, `alice 名下至少 4 张脸，实得 ${detail.json.totals.faces}`)

    const hits = findKeys(detail.json, ['top_val', 'cost_ms', 'client'])
    ok(hits.length === 0, `detail 响应里不该出现这些 key，实得 ${JSON.stringify(hits)}`)
    ok(!detail.text.includes('secret-device-name'), `detail 正文里不该泄露 client 的值`)
    ok(!/"top_val"/.test(detail.text) && !/"cost_ms"/.test(detail.text), `detail 正文里不该出现 top_val/cost_ms`)

    // 汇总接口同样只给聚合
    const stats = await req('/api/admin/stats', { cookie: adminCookie })
    ok(stats.status === 200, `stats 应 200，实得 ${stats.status}`)
    okMeasured(stats.json.totals?.sessions, 'stats.totals.sessions')
    const statsHits = findKeys(stats.json, ['top_val', 'cost_ms', 'client'])
    ok(statsHits.length === 0, `stats 响应里不该出现这些 key，实得 ${JSON.stringify(statsHits)}`)

    // 账号列表也不该泄露
    const users = await req('/api/admin/users', { cookie: adminCookie })
    ok(users.status === 200, `users 应 200，实得 ${users.status}`)
    const userHits = findKeys(users.json, ['top_val', 'cost_ms', 'client', 'pass_hash'])
    ok(userHits.length === 0, `users 响应里不该出现这些 key，实得 ${JSON.stringify(userHits)}`)
    ok(!/"pass_hash"/.test(users.text), `users 响应不该泄露 pass_hash`)

    // detail 的 days 参数与结构
    const d7 = await req(`/api/admin/users/detail?id=guest&days=7`, { cookie: adminCookie })
    ok(d7.status === 200 && d7.json.user?.id === 'guest', `游客 detail 应可用，实得 ${d7.text}`)
    ok(Array.isArray(d7.json.byDay), `byDay 应是数组，实得 ${typeof d7.json.byDay}`)
    ok(d7.json.byExpr && typeof d7.json.byExpr === 'object', `byExpr 应是对象，实得 ${typeof d7.json.byExpr}`)
    ok(d7.json.days === 7, `days 应为 7，实得 ${d7.json.days}`)
  })

  /* ── 7) 迁移 ───────────────────────────────────────────────── */
  await test('07 迁移：老库（无 client_id / role）启动一次后补列且老数据还在', async () => {
    const oldDb = join(workDir, 'old.db')
    // 造一个「1.x 结构」的库：users 没有 role，sessions 没有 client_id
    const seed = new DatabaseSync(oldDb)
    seed.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        pass_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_login_at INTEGER,
        status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE TABLE sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        faces INTEGER NOT NULL DEFAULT 0,
        "top" TEXT,
        top_val REAL,
        cost_ms INTEGER,
        dur_ms INTEGER,
        client TEXT,
        user_id INTEGER
      );
    `)
    seed
      .prepare('INSERT INTO users (username, email, pass_hash, created_at, status) VALUES (?, ?, ?, ?, ?)')
      .run('legacy', 'legacy@example.com', 'deadbeef:00', 1700000000000, 'active')
    seed
      .prepare('INSERT INTO sessions (at, kind, faces, "top", top_val) VALUES (?, ?, ?, ?, ?)')
      .run(1700000001000, 'image', 7, 'happy', 0.5)
    seed.close()

    const colsBefore = withDb(oldDb, (db) => ({
      users: db.prepare('PRAGMA table_info(users)').all().map((r) => String(r.name)),
      sessions: db.prepare('PRAGMA table_info(sessions)').all().map((r) => String(r.name)),
    }))
    ok(!colsBefore.users.includes('role'), `前置条件：老库 users 不该有 role，实得 ${colsBefore.users}`)
    ok(!colsBefore.sessions.includes('client_id'), `前置条件：老库 sessions 不该有 client_id`)

    old = await startServer(oldDb)
    const oldReq = makeClient(old.base)
    const health = await oldReq('/api/health')
    ok(health.status === 200, `迁移后的库也要能正常起服务，实得 ${health.status}`)

    const colsAfter = withDb(oldDb, (db) => ({
      users: db.prepare('PRAGMA table_info(users)').all().map((r) => String(r.name)),
      sessions: db.prepare('PRAGMA table_info(sessions)').all().map((r) => String(r.name)),
      idx: db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => String(r.name)),
    }))
    ok(colsAfter.users.includes('role'), `迁移后 users 应补出 role，实得 ${colsAfter.users}`)
    ok(colsAfter.sessions.includes('client_id'), `迁移后 sessions 应补出 client_id，实得 ${colsAfter.sessions}`)
    ok(
      colsAfter.idx.includes('idx_sessions_client'),
      `迁移后应建出部分唯一索引 idx_sessions_client，实得 ${colsAfter.idx}`,
    )

    // 老数据必须还在，且补出来的列有默认值
    const legacyUser = withDb(oldDb, (db) => db.prepare('SELECT username, role FROM users WHERE username = ?').get('legacy'))
    okMeasured(legacyUser, '老用户应还在')
    ok(legacyUser.role === 'user', `补列后老用户 role 应为默认 'user'，实得 ${legacyUser.role}`)
    const legacySession = withDb(oldDb, (db) => db.prepare('SELECT kind, faces, "top", client_id FROM sessions WHERE at = ?').get(1700000001000))
    okMeasured(legacySession, '老会话应还在')
    ok(Number(legacySession.faces) === 7 && legacySession.kind === 'image', `老会话内容不该变，实得 ${JSON.stringify(legacySession)}`)
    ok(legacySession.client_id === null, `老会话的 client_id 应为 NULL，实得 ${legacySession.client_id}`)

    // 老库也能正常上报（证明迁移出来的结构是可用的，不只是列名对）
    const rep = await oldReq('/api/report', {
      method: 'POST',
      body: { clientId: 'legacy-0001', kind: 'image', faces: 1, top: 'neutral', topVal: 0.4, expr: EXPR7 },
    })
    ok(rep.status === 200 && rep.json.duplicate === false, `老库上报应成功，实得 ${rep.status} ${rep.text}`)
    const n = countRows(oldDb, 'SELECT COUNT(*) AS n FROM sessions')
    ok(n === 2, `老库应有 2 行（1 老 + 1 新），实得 ${n}`)

    // 迁移是幂等的：再跑一次不该报错、也不该「又补了一遍列」
    const { openDb, migrate, closeDb } = await import('../lib/db.mjs')
    const db2 = openDb(oldDb)
    const second = migrate(db2)
    ok(second.addedColumns.length === 0, `第二次迁移不该再补列，实得 ${JSON.stringify(second.addedColumns)}`)
    ok(second.created.length === 0, `第二次迁移不该再建表，实得 ${JSON.stringify(second.created)}`)
    closeDb(db2)
  })

  /* ── 10) 管理台会话明细 / 导出 / 清空 / 重置密码 ─────────────── */
  await test('10 管理台：sessions 明细不泄露隐私 & 分页 & CSV 带 BOM & 清空 & 重置密码', async () => {
    // 先给 alice 制造几条带敏感字段的会话（复用测试 06 那条 mine + 再补几条 unsent）
    const extra = ['sess-10-1', 'sess-10-2', 'sess-10-3']
    for (const cid of extra) {
      const rep = await req('/api/report', {
        method: 'POST',
        cookie: aliceCookie,
        body: { clientId: cid, kind: cid.endsWith('3') ? 'video' : 'image', faces: 2, top: 'happy', topVal: 0.91, costMs: 322, client: 'secret-probe', expr: EXPR7 },
      })
      ok(rep.status === 200 && rep.json.duplicate === false, `上报 ${cid} 应成功，实得 ${rep.text}`)
    }

    // ── GET /api/admin/sessions：分页 + 全部返回里不含敏感键 ──
    const all = await req('/api/admin/sessions?page=1&size=100', { cookie: adminCookie })
    ok(all.status === 200, `sessions 应 200，实得 ${all.status} ${all.text.slice(0, 120)}`)
    okMeasured(all.json.total, 'sessions.total')
    ok(all.json.total >= 4, `应当至少有 4 条会话（test06 1 条 + extra 3 条），实得 ${all.json.total}`)
    ok(Array.isArray(all.json.rows) && all.json.rows.length > 0, 'sessions.rows 应是非空数组')
    // 隐私：行级也不许含 top_val / cost_ms / client / client_id
    const rowsHits = findKeys(all.json, ['top_val', 'cost_ms', 'client', 'client_id'])
    ok(rowsHits.length === 0, `sessions 明细响应不该含敏感键，实得 ${JSON.stringify(rowsHits)}`)
    ok(!all.text.includes('secret-probe'), `sessions 响应正文不该泄露 client 值`)
    // 每行必须有可用的聚合字段（faces/top/kind/at/expr）
    const row = all.json.rows.find((r) => r.kind === 'video')
    okMeasured(row, '应能按 kind 找到一条 video 会话')
    ok(Number(row.faces) === 2, `video 会话 faces 应为 2，实得 ${row.faces}`)
    ok(Array.isArray(row.expr) && row.expr.length === 7, `expr 应有 7 类，实得 ${JSON.stringify(row.expr)}`)

    // 分页：page=1&size=2 应只回 2 条，且 total 不变
    const paged = await req('/api/admin/sessions?page=1&size=2', { cookie: adminCookie })
    ok(paged.json.rows.length === 2, `page=1&size=2 应回 2 条，实得 ${paged.json.rows.length}`)
    ok(paged.json.total === all.json.total, `分页 total 应不变，实得 ${paged.json.total}`)

    // kind 过滤
    const onlyImg = await req('/api/admin/sessions?kind=image&size=100', { cookie: adminCookie })
    ok(onlyImg.json.rows.every((r) => r.kind === 'image'), 'kind=image 应只回 image')

    // ── GET /api/admin/export.csv：带 UTF-8 BOM + 不含敏感键 ──
    const csvResp = await req('/api/admin/export.csv', { cookie: adminCookie })
    ok(csvResp.status === 200, `export.csv 应 200，实得 ${csvResp.status}`)
    // req() 已把 body 转成 string，BOM 会被当普通字符；所以单独裸 fetch 一次拿原始字节。
    const rawResp = await fetch(main.base + '/api/admin/export.csv', { headers: { Cookie: adminCookie } })
    ok(rawResp.status === 200, `裸 fetch export.csv 应 200，实得 ${rawResp.status}`)
    const raw = Buffer.from(await rawResp.arrayBuffer())
    ok(raw.length >= 3, `CSV 至少 3 字节，实得 ${raw.length}`)
    ok(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, `CSV 必须以 EF BB BF 开头，实得 ${[raw[0], raw[1], raw[2]].join(',')}`)
    const csvText = raw.toString('utf8')
    ok(csvText.includes('secret-probe') === false, `CSV 不该含 client 值 secret-probe`)
    ok(csvText.includes('top_val') === false && csvText.includes('cost_ms') === false, `CSV 不该含 top_val/cost_ms 列名`)

    // ── 时区回归：CSV 的 at 必须是**本地**时间，不是 UTC（防「8 小时差」）──
    // 用一条已知 epoch 的记录，验双向：at == 本地字符串 且 at != UTC 字符串。
    // 只验「等于本地」在测试机 TZ=UTC 时会恒真（判据空转），所以必须同时验「不等于 UTC」。
    const KNOWN_EPOCH = 1764559000000 // 固定值（2025-12-01 附近），不依赖 Date.now()
    const localStr = formatLocalTimestamp(KNOWN_EPOCH)
    const utcStr = new Date(KNOWN_EPOCH).toISOString().replace('T', ' ').slice(0, 19)
    ok(localStr !== utcStr, `预检：本机 TZ 本地( ${localStr} ) 与 UTC( ${utcStr} ) 必须不同，否则断言会空转`)
    // 直插一条带已知 at 的会话（绕过 /api/report 的 Date.now()，拿到确定 epoch）
    // 注意：withDb 是只读连接，这里必须开一个**可写**连接来 INSERT。
    {
      const wdb = new DatabaseSync(mainDb)
      wdb.exec('PRAGMA journal_mode = WAL')
      wdb
        .prepare('INSERT INTO sessions (at, kind, faces, "top", top_val, cost_ms, client) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(KNOWN_EPOCH, 'image', 1, 'happy', 0.62, 111, 'tz-check-client')
      wdb.close()
    }
    const tzResp = await fetch(main.base + '/api/admin/export.csv', { headers: { Cookie: adminCookie } })
    const tzCsv = Buffer.from(await tzResp.arrayBuffer()).toString('utf8')
    // 直接查格式化串（client 列被隐私剔除，不能用 client 值定位行；at=localStr 是该 epoch 唯一值）
    ok(tzCsv.includes(localStr), `CSV 应含本地时间 ${localStr}（UTC 泄漏会缺这个）`)
    ok(!tzCsv.includes(utcStr), `CSV 不应含 UTC 时间 ${utcStr}（实得表里不含它才对）`)

    // ── POST /api/admin/users/password：重置别人密码 ──
    const beforeLogin = await req('/api/user/login', { method: 'POST', body: { username: 'alice', password: 'secret123' } })
    ok(beforeLogin.status === 200, `重置前 alice 用旧密码应能登录，实得 ${beforeLogin.status}`)
    const reset = await req('/api/admin/users/password', {
      method: 'POST',
      cookie: adminCookie,
      body: { id: Number(aliceId), password: 'newpass456' },
    })
    ok(reset.status === 200 && reset.json.ok === true, `重置 alice 密码应 200，实得 ${reset.status} ${reset.text}`)
    const oldLogin = await req('/api/user/login', { method: 'POST', body: { username: 'alice', password: 'secret123' } })
    ok(oldLogin.status === 401, `重置后旧密码应失效，实得 ${oldLogin.status}`)
    const newLogin = await req('/api/user/login', { method: 'POST', body: { username: 'alice', password: 'newpass456' } })
    ok(newLogin.status === 200, `重置后新密码应能登录，实得 ${newLogin.status}`)
    // 越权：普通用户 alice 重置别人应 403；无 cookie 应 401；重置自己应 400
    const asUser = await req('/api/admin/users/password', {
      method: 'POST',
      cookie: aliceCookie,
      body: { id: Number(aliceId), password: 'whatever123' },
    })
    ok(asUser.status === 403, `普通用户重置别人应 403，实得 ${asUser.status}`)
    const noCookie = await req('/api/admin/users/password', { method: 'POST', body: { id: 1, password: 'whatever123' } })
    ok(noCookie.status === 401, `无 cookie 应 401，实得 ${noCookie.status}`)
    const adminMe = await req('/api/admin/me', { cookie: adminCookie })
    okMeasured(adminMe.json?.user?.id, '应能拿到管理员自己的 id')
    const selfReset = await req('/api/admin/users/password', {
      method: 'POST',
      cookie: adminCookie,
      body: { id: Number(adminMe.json.user.id), password: 'whatever123' },
    })
    ok(selfReset.status === 400, `重置自己应 400（走 /api/admin/password），实得 ${selfReset.status}`)

    // ── DELETE /api/admin/sessions：清空全部 ──
    const del = await req('/api/admin/sessions', { method: 'DELETE', cookie: adminCookie })
    ok(del.status === 200 && del.json.ok === true, `清空会话应 200，实得 ${del.status} ${del.text}`)
    ok(Number(del.json.deleted) >= 4, `清空应删除至少 4 条，实得 ${del.json.deleted}`)
    const afterDel = await req('/api/admin/sessions?size=100', { cookie: adminCookie })
    ok(afterDel.json.total === 0, `清空后 total 应为 0，实得 ${afterDel.json.total}`)
    // 越权：普通用户不能清空
    const delAsUser = await req('/api/admin/sessions', { method: 'DELETE', cookie: aliceCookie })
    ok(delAsUser.status === 403, `普通用户清空应 403，实得 ${delAsUser.status}`)
  })

  /* ── 10b) days 边界：任何输入都该 2xx 且 days 是 [1,365] 的整数 ── */
  await test('10b days 边界：缺省/0/-5/366/99999/abc/1e999/7.9/空/1e-7/0x10 全 2xx 且为整数', async () => {
    // ⚠️ 断言必须同时存在：缺省值要能落入 [1,365]，而 7.9 这类小数是契约毛刺（days 必须整数）。
    //    如果 clampDays 直接用 Number(raw)||7 放行 7.9，这条会红 —— 用「真请求」验，别信推导。
    const cases = [
      { label: '缺省', qs: '' },
      { label: '0', qs: '?days=0' },
      { label: '-5', qs: '?days=-5' },
      { label: '366', qs: '?days=366' },
      { label: '99999', qs: '?days=99999' },
      { label: 'abc', qs: '?days=abc' },
      { label: '1e999', qs: '?days=1e999' },
      { label: '7.9', qs: '?days=7.9' },
      { label: '空', qs: '?days=' },
      { label: '1e-7', qs: '?days=1e-7' },
      { label: '0x10', qs: '?days=0x10' },
    ]
    for (const c of cases) {
      // 两条路径共用 clampDays：statsOverview 与 userDetail 都要测。
      const stats = await req(`/api/admin/stats${c.qs}`, { cookie: adminCookie })
      ok(stats.status >= 200 && stats.status < 300, `stats days=${c.label} 应 2xx，实得 ${stats.status} ${stats.text}`)
      okMeasured(stats.json?.days, `stats days=${c.label} 应回 days 字段`)
      const d = stats.json.days
      ok(Number.isInteger(d), `stats days=${c.label} 应为整数，实得 ${JSON.stringify(d)}`)
      ok(d >= 1 && d <= 365, `stats days=${c.label} 应在 [1,365]，实得 ${d}`)

      const detail = await req(`/api/admin/users/detail?id=guest${c.qs.replace('?days=', '&days=')}`, { cookie: adminCookie })
      ok(detail.status >= 200 && detail.status < 300, `detail days=${c.label} 应 2xx，实得 ${detail.status} ${detail.text}`)
      okMeasured(detail.json?.days, `detail days=${c.label} 应回 days 字段`)
      const dd = detail.json.days
      ok(Number.isInteger(dd), `detail days=${c.label} 应为整数，实得 ${JSON.stringify(dd)}`)
      ok(dd >= 1 && dd <= 365, `detail days=${c.label} 应在 [1,365]，实得 ${dd}`)
    }
  })

  /* ── 10c 路由边角 + export.csv BOM 回归 ── */
  await test('10c 路由边角：404 是 JSON 非 HTML、401 不泄漏业务信息、CSV BOM=ef bb bf', async () => {
    // 不存在的路径 → 404 且是 JSON（不是 HTML）
    for (const p of ['/api/nope', '/index.html', '/no/such/path']) {
      const r = await req(p)
      ok(r.status === 404, `${p} 应 404，实得 ${r.status}`)
      okMeasured(r.json, `${p} 404 响应体应是 JSON`)
      ok(r.json?.ok === false && r.json?.error === 'not found', `${p} 404 应为 {"ok":false,"error":"not found"}，实得 ${r.text}`)
      ok(!/\<html/i.test(r.text), `${p} 404 响应体不应是 HTML，实得 ${r.text.slice(0, 60)}`)
    }

    // 错误方法（DELETE/PUT/POST 打到只接受特定方法的路径）→ 404 JSON（本服务按 method 分派，未注册即 404）
    for (const [m, p] of [
      ['DELETE', '/api/report'],
      ['PUT', '/api/admin/stats'],
      ['POST', '/api/whoami'],
    ]) {
      const r = await req(p, { method: m })
      ok(r.status === 404, `${m} ${p} 应 404（未注册方法），实得 ${r.status} ${r.text}`)
      ok(r.json?.ok === false, `${m} ${p} 404 响应体应是 JSON，实得 ${r.text}`)
    }

    // 未授权访问管理台 → 401 且不泄漏任何业务信息（响应体只有 ok/error，无业务字段）
    const anon = await req('/api/admin/stats')
    ok(anon.status === 401, `无 cookie 访问管理台应 401，实得 ${anon.status}`)
    okMeasured(anon.json, '401 响应体应是 JSON')
    const keys = Object.keys(anon.json || {})
    ok(keys.length === 2 && keys.includes('ok') && keys.includes('error'), `401 响应体应只有 ok/error 两个键，实得 ${JSON.stringify(keys)}`)
    ok(anon.json.error === 'unauthorized', `401 error 应为 unauthorized，实得 ${anon.json.error}`)

    // 普通用户访问管理台 → 403 且同样不泄漏业务信息
    const forbid = await req('/api/admin/stats', { cookie: aliceCookie })
    ok(forbid.status === 403, `普通用户访问管理台应 403，实得 ${forbid.status}`)
    const fkeys = Object.keys(forbid.json || {})
    ok(fkeys.length === 2 && fkeys.includes('ok') && fkeys.includes('error'), `403 响应体应只有 ok/error，实得 ${JSON.stringify(fkeys)}`)

    // export.csv BOM 回归：必须用 Buffer 读原始字节（res.text() 会剥掉 BOM 验不出来）
    const rawResp = await fetch(main.base + '/api/admin/export.csv', { headers: { Cookie: adminCookie } })
    ok(rawResp.status === 200, `export.csv 应 200，实得 ${rawResp.status}`)
    ok(rawResp.headers.get('content-type')?.startsWith('text/csv'), `Content-Type 应为 text/csv，实得 ${rawResp.headers.get('content-type')}`)
    ok(rawResp.headers.get('content-disposition')?.includes('attachment'), `Content-Disposition 应为 attachment，实得 ${rawResp.headers.get('content-disposition')}`)
    const buf = Buffer.from(await rawResp.arrayBuffer())
    ok(buf.length >= 3, `CSV 至少 3 字节，实得 ${buf.length}`)
    ok(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, `CSV 前 3 字节必须为 ef bb bf（UTF-8 BOM），实得 ${[buf[0], buf[1], buf[2]].join(',')}`)
  })
} catch (err) {
  FAIL++
  failures.push(`测试框架本身出错: ${err?.message || err}`)
  console.log(`FAIL  测试框架本身出错: ${err?.stack || err}`)
} finally {
  await stopServer(main)
  await stopServer(old)
  rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
}

/* ── 汇总 ────────────────────────────────────────────────────── */

console.log('')
console.log(`PASS ${PASS} / FAIL ${FAIL}`)
if (FAIL > 0) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
process.exit(0)
