/**
 * 契约测试 —— 让**机器**去比「文档 vs 实现」，而不是让写实现的人再读一遍自己的文档。
 *
 * 为什么需要这个：`docs/SERVER-API.md` 是前端唯一能照着写的契约，而写文档的和写实现的是
 * 同一个人 —— 这是整条链上最可能「两边一起记错」的地方。自己校对自己，等于没校对。
 *
 * 三方比对：
 *   ① 文档里的接口表（`| GET | \`/api/...\` | ... |`）
 *   ② `app.mjs` 的 `ROUTES` 清单（机器可读基准）
 *   ③ `app.mjs` 里真实的 `p === '/api/...'` 分派字面量
 * 任意两方不一致就报 FAIL，**双向都查**（文档多写的 / 实现多写的，都算不一致）。
 *
 * 跑法：  node server/test/contract.test.mjs
 * 输出：  PASS n / FAIL n    任一 FAIL → 退出码 1
 *
 * ⚠️ 本文件刻意**不硬编码**接口名与字段名 —— 全部从文档与实现里读出来。
 *    硬编码一份就等于「测了个寂寞」：文档和测试一起写错时，两边都发现不了。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = join(HERE, '..')
const APP_SRC = join(SERVER_DIR, 'app.mjs')
const DOC = join(SERVER_DIR, '..', 'docs', 'SERVER-API.md')
const INDEX = join(SERVER_DIR, 'index.mjs')

/* ── 微型运行器（与 api.test.mjs 同风格）────────────────────── */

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

const ok = (cond, msg) => assert.ok(cond, msg)
const okMeasured = (v, msg) => assert.ok(v !== undefined && v !== null, `测量失败（拿不到值）：${msg}`)

/* ── ① 从文档里抽接口表 ─────────────────────────────────────── */

const docText = readFileSync(DOC, 'utf8')

/**
 * 抽 `| GET | \`/api/health\` | ... |` 这种行。
 * 路径里的 query 要去掉（`/api/guest-used?gid=` → `/api/guest-used`），否则两边永远对不上。
 */
function parseDocRoutes(text) {
  const out = []
  const re = /^\|\s*(GET|POST|DELETE|PUT|PATCH)\s*\|\s*`([^`]+)`\s*\|/gm
  for (const m of text.matchAll(re)) {
    const path = m[2].split('?')[0].trim()
    out.push({ method: m[1], path })
  }
  return out
}

/** 抽 3.4.1 的「成功响应字段」表（标题层级不敏感：### 或 #### 都认） */
function parseDocFields(text) {
  const start = text.indexOf('3.4.1')
  const end = text.indexOf('3.4.2')
  ok(start >= 0 && end > start, '文档里找不到 3.4.1 成功响应字段小节（格式被改了？）')
  const block = text.slice(start, end)
  const map = new Map()
  for (const line of block.split('\n')) {
    const m = /^\|\s*`(GET|POST|DELETE)\s+([^`]+)`\s*\|\s*(.+?)\s*\|\s*$/.exec(line)
    if (!m) continue
    const key = `${m[1]} ${m[2].split('?')[0].trim()}`
    const fields = [...m[3].matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)].map((x) => x[1])
    map.set(key, fields)
  }
  return map
}

/** 抽 3.4.2 的错误状态码表（取到下一个水平线为止，避免越界读到别的表） */
function parseDocErrorCodes(text) {
  const start = text.indexOf('3.4.2')
  ok(start >= 0, '文档里找不到 3.4.2 错误状态码小节（格式被改了？）')
  const nextRule = text.indexOf('\n---', start)
  const block = text.slice(start, nextRule > start ? nextRule : start + 1200)
  const codes = new Set()
  for (const line of block.split('\n')) {
    const m = /^\|\s*`(\d{3})`\s*\|/.exec(line)
    if (m) codes.add(Number(m[1]))
  }
  return codes
}

/* ── ② 从实现里抽真实分派 ───────────────────────────────────── */

const appSrc = readFileSync(APP_SRC, 'utf8')

/** 扫 `if (p === '/api/xxx' && method === 'GET')` 这一族 */
function parseImplRoutes(text) {
  const out = []
  const re = /p\s*===\s*'(\/api\/[^']*)'\s*&&\s*method\s*===\s*'([A-Z]+)'/g
  for (const m of text.matchAll(re)) out.push({ method: m[2], path: m[1] })
  return out
}

/**
 * 从 app.mjs 里抽 `ROUTES` 清单（不 import，避免把整个 http 层拉起来）。
 * 连 `auth` 一起抽 —— 测试 09 要用它判断「哪些路由该要求管理员」。
 */
function parseDeclaredRoutes(text) {
  const start = text.indexOf('export const ROUTES')
  ok(start >= 0, 'app.mjs 里找不到 ROUTES 清单')
  const end = text.indexOf('])', start)
  ok(end > start, 'ROUTES 清单没有正常结束')
  const block = text.slice(start, end)
  const out = []
  const re = /\{\s*method:\s*'([A-Z]+)',\s*path:\s*'([^']+)',\s*auth:\s*'([^']+)'/g
  for (const m of block.matchAll(re)) out.push({ method: m[1], path: m[2], auth: m[3] })
  return out
}

const key = (r) => `${r.method} ${r.path}`
const keyset = (arr) => new Set(arr.map(key))

/**
 * 从源码里判断**哪些路由块真的调用了 `requireAdmin`**。
 *
 * 为什么需要它：ROUTES 清单里的 `auth` 字段如果只被「往一个方向」验证
 * （比如只查「标了 admin 的是不是 401」），那么把一条 admin 路由错标成 public，
 * 它就只是从 admin 列表挪进了 public 列表 —— 而 public 列表没人查，于是**变异存活**。
 * 这正是在变异测试里被抓到的真实漏洞（C9）。所以这里按**真实代码**判定，
 * 再与清单里的标注双向对齐。
 */
function parseEnforcedAdminRoutes(text) {
  const dispatchStart = text.indexOf('function requireAdmin')
  ok(dispatchStart >= 0, 'app.mjs 里找不到 requireAdmin')
  const body = text.slice(dispatchStart)

  // 找到每个路由块的开头位置
  const re = /p\s*===\s*'(\/api\/[^']*)'\s*&&\s*method\s*===\s*'([A-Z]+)'/g
  const marks = [...body.matchAll(re)].map((m) => ({ method: m[2], path: m[1], index: m.index }))

  const enforced = new Set()
  for (let i = 0; i < marks.length; i++) {
    const from = marks[i].index
    const to = i + 1 < marks.length ? marks[i + 1].index : body.length
    const block = body.slice(from, to)
    if (/requireAdmin\s*\(/.test(block)) enforced.add(`${marks[i].method} ${marks[i].path}`)
  }
  return { enforced, total: marks.length }
}

/* ── 服务进程（跑真实请求用）───────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer(dbPath) {
  const dir = dirname(dbPath)
  const logPath = join(dir, `contract-${Date.now()}.log`)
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
    throw new Error(`服务没起起来：\n${readFileSync(logPath, 'utf8')}`)
  }
  return { child, base }
}

async function stopServer(s) {
  if (!s?.child || s.child.exitCode !== null) return
  const done = new Promise((r) => s.child.once('exit', r))
  s.child.kill('SIGTERM')
  await Promise.race([done, sleep(4000)])
  if (s.child.exitCode === null) s.child.kill('SIGKILL')
  await Promise.race([done, sleep(2000)])
}

function makeClient(base) {
  return async function req(path, { method = 'GET', body, cookie } = {}) {
    const headers = {}
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (cookie) headers['Cookie'] = cookie
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* 非 JSON */
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    return { status: res.status, json, text, setCookies }
  }
}

const cookieOf = (r) =>
  r.setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('mf_session=')) || null

function findKeys(value, banned, path = '$', hits = []) {
  if (Array.isArray(value)) value.forEach((v, i) => findKeys(v, banned, `${path}[${i}]`, hits))
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (banned.includes(k)) hits.push(`${path}.${k}`)
      findKeys(v, banned, `${path}.${k}`, hits)
    }
  }
  return hits
}

/* ── 静态比对（不依赖服务）─────────────────────────────────── */

const docRoutes = parseDocRoutes(docText)
const implRoutes = parseImplRoutes(appSrc)
const declaredRoutes = parseDeclaredRoutes(appSrc)
const docFields = parseDocFields(docText)
const docErrorCodes = parseDocErrorCodes(docText)

console.log('── 解析结果（先证明真的抽到东西）──')
console.log(`文档接口行 ${docRoutes.length} 条 | ROUTES 清单 ${declaredRoutes.length} 条 | 代码分派 ${implRoutes.length} 条`)
console.log(`文档响应字段表 ${docFields.size} 个接口 | 文档错误码 ${[...docErrorCodes].sort().join(',')}`)
console.log('')

const workDir = mkdtempSync(join(tmpdir(), 'mf2-contract-'))
let srv = null

try {
  /* ── 三个「下界」护栏：防空集合对空集合 ──────────────────── */
  await test('00 解析下界：抽到的条数不能是 0，且不低于实现路由数的 80%', async () => {
    // ★ 这一条是整个文件的地基。
    //   如果正则因为文档改了格式而抽不到东西，后面所有「两边一致」都会**恒真通过** ——
    //   空集合对空集合永远相等。所以先钉死下界。
    okMeasured(docRoutes.length, '文档接口行')
    okMeasured(implRoutes.length, '代码分派行')
    okMeasured(declaredRoutes.length, 'ROUTES 清单')
    ok(docRoutes.length > 0, `文档里一条接口都没抽到（${docRoutes.length}）—— 正则失效，后面的比对全无意义`)
    ok(implRoutes.length > 0, `代码里一条分派都没抽到（${implRoutes.length}）—— 正则失效`)
    ok(
      docRoutes.length >= implRoutes.length * 0.8,
      `文档接口行(${docRoutes.length}) 明显少于代码分派(${implRoutes.length})，像是抽漏了`,
    )
    ok(
      implRoutes.length >= declaredRoutes.length * 0.8,
      `ROUTES 清单(${declaredRoutes.length}) 与代码分派(${implRoutes.length}) 差太多，像是清单过期`,
    )
  })

  await test('01 ROUTES 清单 == 代码真实分派（清单没写漏也没多写）', async () => {
    const impl = keyset(implRoutes)
    const decl = keyset(declaredRoutes)
    const missingInDecl = [...impl].filter((k) => !decl.has(k))
    const extraInDecl = [...decl].filter((k) => !impl.has(k))
    ok(
      missingInDecl.length === 0,
      `代码里有分派但 ROUTES 清单里没写：${JSON.stringify(missingInDecl)}`,
    )
    ok(extraInDecl.length === 0, `ROUTES 清单里写了但代码里没有分派：${JSON.stringify(extraInDecl)}`)
  })

  await test('02 文档 == 实现（双向都比）', async () => {
    const doc = keyset(docRoutes)
    const impl = keyset(implRoutes)

    const docOnly = [...doc].filter((k) => !impl.has(k))
    const implOnly = [...impl].filter((k) => !doc.has(k))

    ok(
      docOnly.length === 0,
      `★ 文档里写了但实现里没有：${JSON.stringify(docOnly)} —— 前端会照着写一个不存在的接口`,
    )
    ok(
      implOnly.length === 0,
      `★ 实现里有但文档没写：${JSON.stringify(implOnly)} —— 前端不知道它存在`,
    )
  })

  await test('03 接口总数对得上（三方条数相等）', async () => {
    const doc = keyset(docRoutes)
    const impl = keyset(implRoutes)
    const decl = keyset(declaredRoutes)
    ok(
      doc.size === impl.size && impl.size === decl.size,
      `三方条数不等：文档 ${doc.size} / 清单 ${decl.size} / 代码 ${impl.size}`,
    )
    // 真实路由数应 ≥ 16（当前实现值）。这个数字是**下界**，加了接口只会让它更大。
    ok(impl.size >= 16, `实现路由只抽到 ${impl.size} 条，少于当前已知的 16 条 —— 抽漏了`)
  })

  /* ── 起服务，跑真实请求 ───────────────────────────────────── */
  srv = await startServer(join(workDir, 'contract.db'))
  const req = makeClient(srv.base)

  // 准备两类账号
  const adminLogin = await req('/api/user/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })
  const adminCookie = cookieOf(adminLogin)
  okMeasured(adminCookie, '默认管理员应能登录（契约测试依赖它）')

  await req('/api/user/register', {
    method: 'POST',
    body: { username: 'plainuser', email: 'plain@example.com', password: 'secret123' },
  })
  const userLogin = await req('/api/user/login', { method: 'POST', body: { username: 'plainuser', password: 'secret123' } })
  const userCookie = cookieOf(userLogin)
  okMeasured(userCookie, '普通用户应能登录')

  // 让 stats / detail 有真数据，否则「字段在不在」可能因为空结果而误判
  await req('/api/report', {
    method: 'POST',
    cookie: userCookie,
    body: {
      clientId: 'contract-seed-0001',
      kind: 'image',
      faces: 3,
      top: 'happy',
      topVal: 0.9,
      costMs: 300,
      durMs: 1500,
      client: 'contract-probe',
      expr: { neutral: 0.1, happy: 0.6, sad: 0.05, angry: 0.05, fearful: 0.05, disgusted: 0.05, surprised: 0.1 },
    },
  })

  /* ── ② 文档写了响应字段的接口，逐条断言字段真在 ─────────────── */
  await test('04 文档写的成功响应字段，实现里真的都有', async () => {
    ok(docFields.size >= 5, `文档字段表只解析出 ${docFields.size} 个接口，少于预期的 5 个`)

    // 每个接口怎么拿到一份「成功响应」样本 —— 这里必须硬编码「怎么调用」，
    // 但**不断言字段名**（字段名从文档读）。取不到样本就 FAIL，不许跳过。
    const probes = {
      'GET /api/health': () => req('/api/health'),
      'GET /api/whoami': () => req('/api/whoami', { cookie: userCookie }),
      'GET /api/admin/stats': () => req('/api/admin/stats', { cookie: adminCookie }),
      'GET /api/admin/users/detail': () => req('/api/admin/users/detail?id=guest', { cookie: adminCookie }),
      'GET /api/admin/sessions': () => req('/api/admin/sessions', { cookie: adminCookie }),
      'POST /api/admin/users/password': async () => {
        // 先注册一个新用户拿到 id，再重置它的密码（重置不存在用户会 404，测不到字段）
        const reg = await req('/api/user/register', {
          method: 'POST',
          body: { username: 'pwreset-probe', email: 'pwreset@example.com', password: 'secret123' },
        })
        const id = reg.json && reg.json.user ? reg.json.user.id : NaN
        return req('/api/admin/users/password', {
          method: 'POST',
          cookie: adminCookie,
          body: { id, password: 'newpass123' },
        })
      },
      'POST /api/report': () =>
        req('/api/report', {
          method: 'POST',
          cookie: userCookie,
          body: { clientId: 'contract-fields-0001', kind: 'image', faces: 2, top: 'happy', topVal: 0.8, expr: { happy: 1 } },
        }),
    }

    const checked = []
    for (const [endpoint, fields] of docFields) {
      const probe = probes[endpoint]
      ok(probe, `文档字段表里有个接口 ${endpoint}，但测试不知道该怎么调用它 —— 请补 probes`)
      const res = await probe()
      ok(res.status === 200, `${endpoint} 探针应 200，实得 ${res.status} ${res.text.slice(0, 120)}`)
      okMeasured(res.json, `${endpoint} 应返回 JSON`)
      for (const f of fields) {
        ok(
          Object.prototype.hasOwnProperty.call(res.json, f),
          `${endpoint} 的响应里缺文档承诺的字段 \`${f}\`；实得 keys=${JSON.stringify(Object.keys(res.json))}`,
        )
      }
      checked.push(`${endpoint}(${fields.length})`)
    }
    ok(checked.length === docFields.size, `只验了 ${checked.length} 个接口，文档里写了 ${docFields.size} 个`)
    console.log(`      验过：${checked.join(', ')}`)
  })

  await test('05 文档没承诺的字段不许悄悄多出来（health / whoami 精确匹配）', async () => {
    // 只对「形状简单、字段固定」的接口做精确匹配。
    // stats / detail 的聚合形状可能随功能增长，精确匹配会把正常扩展误判成错。
    const exact = ['GET /api/health', 'GET /api/whoami']
    for (const endpoint of exact) {
      const fields = docFields.get(endpoint)
      okMeasured(fields, `文档字段表应有 ${endpoint}`)
      const res = endpoint === 'GET /api/health' ? await req('/api/health') : await req('/api/whoami', { cookie: userCookie })
      const actual = Object.keys(res.json).sort()
      const expected = [...fields].sort()
      ok(
        JSON.stringify(actual) === JSON.stringify(expected),
        `${endpoint} 字段集与文档不完全一致：文档 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`,
      )
    }
  })

  /* ── ③ 文档写的错误码要与实现一致 ──────────────────────────── */
  await test('06 文档里的每个错误码都能被真实触发，且状态码相符', async () => {
    ok(docErrorCodes.size >= 5, `文档错误码表只解析出 ${docErrorCodes.size} 个，少于预期的 5 个`)

    // 每个错误码一个真实触发路径
    const triggers = {
      400: () => req('/api/report', { method: 'POST', body: { kind: 'image' } }), // 缺 clientId
      401: () => req('/api/admin/stats'), // 无 cookie
      403: () => req('/api/admin/stats', { cookie: userCookie }), // 普通用户
      404: () => req('/api/definitely-not-a-route'), // 未知路径
      409: () =>
        req('/api/user/register', {
          method: 'POST',
          body: { username: 'plainuser', email: 'another@example.com', password: 'secret123' },
        }),
      413: () =>
        req('/api/report', {
          method: 'POST',
          body: JSON.stringify({ clientId: 'x'.repeat(200 * 1024) }),
        }),
    }

    const seen = []
    for (const code of [...docErrorCodes].sort((a, b) => a - b)) {
      const trigger = triggers[code]
      ok(trigger, `文档写了错误码 ${code}，但测试没有对应的触发路径 —— 请补 triggers`)
      const res = await trigger()
      ok(
        res.status === code,
        `文档说 ${code}，但这条触发路径实得 ${res.status} ${res.text.slice(0, 100)}`,
      )
      seen.push(code)
    }
    ok(seen.length === docErrorCodes.size, `只验了 ${seen.length} 个错误码，文档写了 ${docErrorCodes.size} 个`)
    console.log(`      验过错误码：${seen.join(', ')}`)
  })

  await test('07 实现会返回的状态码，文档都有记载（反向）', async () => {
    // 反向检查：把已知会出现的状态码都触发一遍，断言文档里都写了。
    // 否则会出现「前端拿到 409 但文档从没提过」的情况。
    const observed = new Set()
    const cases = [
      ['/api/health', {}],
      ['/api/admin/stats', {}],
      ['/api/admin/stats', { cookie: userCookie }],
      ['/api/definitely-not-a-route', {}],
      ['/api/report', { method: 'POST', body: { kind: 'image' } }],
      ['/api/report', { method: 'POST', body: JSON.stringify({ clientId: 'y'.repeat(200 * 1024) }) }],
      [
        '/api/user/register',
        { method: 'POST', body: { username: 'plainuser', email: 'x@example.com', password: 'secret123' } },
      ],
    ]
    for (const [p, opts] of cases) {
      const res = await req(p, opts)
      observed.add(res.status)
    }
    // 200 是成功码，不在错误码表里
    const undocumented = [...observed].filter((c) => c !== 200 && !docErrorCodes.has(c))
    ok(
      undocumented.length === 0,
      `实现返回了文档没记载的状态码：${JSON.stringify(undocumented)}（实测观察到的全部：${JSON.stringify([...observed].sort())}）`,
    )
    console.log(`      实测观察到的状态码：${[...observed].sort().join(', ')}`)
  })

  await test('08 隐私字段在契约层面再确认一次（聚合接口不含明细键）', async () => {
    // 与 api.test.mjs 的第 6 条重复是有意的：那条验「实现对不对」，
    // 这条验「文档承诺的隐私约束在契约里也成立」，两条一起才说明文档没撒谎。
    const detail = await req('/api/admin/users/detail?id=guest', { cookie: adminCookie })
    ok(detail.status === 200, `detail 应 200，实得 ${detail.status}`)
    okMeasured(detail.json, 'detail 应返回 JSON')
    const hits = findKeys(detail.json, ['top_val', 'cost_ms', 'client'])
    ok(hits.length === 0, `detail 不该含明细键，实得 ${JSON.stringify(hits)}`)

    const stats = await req('/api/admin/stats', { cookie: adminCookie })
    const statsHits = findKeys(stats.json, ['top_val', 'cost_ms', 'client'])
    ok(statsHits.length === 0, `stats 不该含明细键，实得 ${JSON.stringify(statsHits)}`)
  })

  await test('09 auth 标注 == 代码里真实的 requireAdmin（双向）', async () => {
    const declared = new Map(declaredRoutes.map((r) => [key(r), r.auth]))
    const { enforced, total } = parseEnforcedAdminRoutes(appSrc)

    ok(total >= 16, `只解析出 ${total} 个路由块，少于已知的 16 个 —— 解析失效`)
    ok(enforced.size > 0, '代码里一条 requireAdmin 都没找到 —— 解析失效（防空集合对空集合）')

    const declaredAdmin = new Set([...declared].filter(([, a]) => a === 'admin').map(([k]) => k))
    const declaredPublic = new Set([...declared].filter(([, a]) => a === 'public').map(([k]) => k))

    // 方向一：清单标 admin，代码里必须真的调了 requireAdmin
    const labeledButNotEnforced = [...declaredAdmin].filter((k) => !enforced.has(k))
    ok(
      labeledButNotEnforced.length === 0,
      `★ 清单标了 admin 但代码里没调 requireAdmin：${JSON.stringify(labeledButNotEnforced)} —— 越权漏洞`,
    )

    // 方向二：代码里调了 requireAdmin，清单必须标 admin（否则前端不知道要带管理员身份）
    const enforcedButNotLabeled = [...enforced].filter((k) => !declaredAdmin.has(k))
    ok(
      enforcedButNotLabeled.length === 0,
      `★ 代码里有 requireAdmin 但清单没标 admin：${JSON.stringify(enforcedButNotLabeled)} —— 标注不实`,
    )

    // 方向三：标 public 的不能出现在 enforced 里（这是 C9 变异体专门打的方向）
    const publicButEnforced = [...declaredPublic].filter((k) => enforced.has(k))
    ok(
      publicButEnforced.length === 0,
      `★ 清单标成 public 但代码里其实要管理员：${JSON.stringify(publicButEnforced)} —— 标注不实`,
    )

    // 再加一条行为层的印证：标 admin 的路由，无 cookie 必须 401
    for (const k of declaredAdmin) {
      const [method, path] = k.split(' ')
      const res = await req(path, { method, body: method === 'GET' ? undefined : {} })
      ok(res.status === 401, `admin 路由 ${k} 无 cookie 应 401，实得 ${res.status}`)
    }
    console.log(
      `      代码里 requireAdmin ${enforced.size} 条 / 清单 admin ${declaredAdmin.size} 条，双向对齐且无 cookie 全 401`,
    )
  })
} catch (err) {
  FAIL++
  failures.push(`测试框架本身出错: ${err?.message || err}`)
  console.log(`FAIL  测试框架本身出错: ${err?.stack || err}`)
} finally {
  await stopServer(srv)
  rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
}

console.log('')
console.log(`PASS ${PASS} / FAIL ${FAIL}`)
if (FAIL > 0) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
process.exit(0)
