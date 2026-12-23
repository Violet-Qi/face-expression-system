/**
 * 千花 Millefiori 2.0 —— /api/report 数值钳制 边界回归测试
 *
 * 背景（回归，非设计选择）：1.x 线上 `server-app.js:379-393` 对 topVal/faces/costMs/durMs/expr
 * 都做了钳制，2.0 重写 `insertReport()` 时丢了 —— `topVal:99`/`faces:1e9` 原样进库。
 * 本文件把这些边界逐一打一遍，并**直读库**断言钳制后的落库值（只看响应体会漏掉
 * 「响应 200 一切正常、脏数据在库里」这种 bug）。
 *
 * 跑法：  node server/test/report-bounds.test.mjs
 * 输出：  PASS n / FAIL n    任一 FAIL → 退出码 1
 *
 * 与 api.test.mjs 同款：自定义 harness（test()/ok()），非 node:test；spawn 真实服务 + 临时库。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

function okMeasured(value, msg) {
  assert.ok(value !== undefined && value !== null, `测量失败（拿不到值）：${msg}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 服务进程 ────────────────────────────────────────────────── */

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

/* ── 直连库助手 ──────────────────────────────────────────────── */

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** 按 client_id 读一条 session 的字段（值 / 类型都从库里直取） */
function getSession(dbPath, clientId) {
  return withDb(dbPath, (db) => {
    const row = db
      .prepare('SELECT top_val, faces, cost_ms, dur_ms, client AS clientRaw, kind FROM sessions WHERE client_id = ?')
      .get(clientId)
    return row || null
  })
}

/** 读一个 client_id 名下某表情的 expr_items.count；没写则返回 null */
function getExprCount(dbPath, clientId, name) {
  return withDb(dbPath, (db) => {
    const row = db
      .prepare(
        `SELECT i.count FROM expr_items i JOIN sessions s ON s.id = i.session_id
         WHERE s.client_id = ? AND i.name = ?`,
      )
      .get(clientId, name)
    return row ? Number(row.count) : null
  })
}

async function postReport(base, body) {
  const res = await fetch(base + '/api/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text }
}

/* ── 主流程 ──────────────────────────────────────────────────── */

const workDir = mkdtempSync(join(tmpdir(), 'mf2-report-bounds-'))
const dbPath = join(workDir, 'bounds.db')
let server = null
const cid = () => 'bounds-' + Math.random().toString(36).slice(2, 10)

console.log(`临时目录 ${workDir}`)

try {
  server = await startServer(dbPath)
  const base = server.base

  /* ── 字段钳制（直读库断言，不只信响应体）───────────────────── */
  await test('topVal 钳制：99→1、-5→0、0→0（不许变 null）、abc→null', async () => {
    const c99 = cid(), cm5 = cid(), c0 = cid(), cabc = cid()
    const cases = [
      ['happy', 99, c99, 1, '99 应钳到 1'],
      ['happy', -5, cm5, 0, '-5 应钳到 0'],
      ['happy', 0, c0, 0, '0 是合法边界，应保留 0（不许变 null）'],
      ['happy', 'abc', cabc, null, 'abc 非数应 null'],
    ]
    for (const [top, v, id, expect, why] of cases) {
      const r = await postReport(base, { clientId: id, top, topVal: v, faces: 1 })
      ok(r.status === 200, `${why}：响应应 200，实得 ${r.status} ${r.text}`)
      const row = getSession(dbPath, id)
      okMeasured(row, `${why}：库里应有 ${id} 这条`)
      ok(row.top_val === expect, `${why}：库里 top_val 应 ${expect}，实得 ${row.top_val}`)
    }
  })

  await test('faces 钳制：1e9→100000、-1→0、abc→0', async () => {
    const big = cid(), neg = cid(), abcf = cid()
    const fcases = [
      [1e9, big, 100000, '1e9 应钳到 100000'],
      [-1, neg, 0, '-1 应钳到 0'],
      ['abc', abcf, 0, '非数应落 0'],
    ]
    for (const [v, id, expect, why] of fcases) {
      const r = await postReport(base, { clientId: id, top: 'happy', topVal: 0.9, faces: v })
      ok(r.status === 200, `${why}：响应应 200，实得 ${r.status} ${r.text}`)
      const row = getSession(dbPath, id)
      okMeasured(row, `${why}：库里应有 ${id}`)
      ok(row.faces === expect, `${why}：库里 faces 应 ${expect}，实得 ${row.faces}`)
    }
  })

  await test('costMs/durMs 钳制：-100→0、1.9→取整', async () => {
    const cNeg = cid(), cFrac = cid()
    let r = await postReport(base, { clientId: cNeg, top: 'happy', faces: 1, costMs: -100 })
    ok(r.status === 200, `costMs -100 响应应 200，实得 ${r.status} ${r.text}`)
    let row = getSession(dbPath, cNeg)
    okMeasured(row, '库里应有 costMs -100 这条')
    ok(row.cost_ms === 0, `costMs -100 应钳到 0，实得 ${row.cost_ms}`)

    r = await postReport(base, { clientId: cFrac, top: 'happy', faces: 1, durMs: 1.9 })
    ok(r.status === 200, `durMs 1.9 响应应 200，实得 ${r.status}`)
    row = getSession(dbPath, cFrac)
    okMeasured(row, '库里应有 durMs 1.9 这条')
    ok(row.dur_ms === 2, `durMs 1.9 应取整为 2，实得 ${row.dur_ms}`)
  })

  await test('expr 计数钳制：happy 1e9→100000、正常值保留', async () => {
    const cBig = cid(), cNorm = cid()
    let r = await postReport(base, {
      clientId: cBig, top: 'happy', faces: 1,
      expr: { happy: 1e9, neutral: 2 },
    })
    ok(r.status === 200, `expr 1e9 响应应 200，实得 ${r.status}`)
    ok(getExprCount(dbPath, cBig, 'happy') === 100000, `expr happy 1e9 应钳到 100000，实得 ${getExprCount(dbPath, cBig, 'happy')}`)
    ok(getExprCount(dbPath, cBig, 'neutral') === 2, `expr neutral 2 应保留，实得 ${getExprCount(dbPath, cBig, 'neutral')}`)

    r = await postReport(base, {
      clientId: cNorm, top: 'happy', faces: 1,
      expr: { happy: 3, neutral: 0.1 },
    })
    ok(r.status === 200, `expr 正常值响应应 200，实得 ${r.status}`)
    ok(getExprCount(dbPath, cNorm, 'happy') === 3, `expr happy 3 应保留，实得 ${getExprCount(dbPath, cNorm, 'happy')}`)
  })

  await test('client 只截断不白名单：200 字符截到 128（且不为 null）', async () => {
    const id = cid()
    const longClient = 'c'.repeat(200)
    const r = await postReport(base, { clientId: id, top: 'happy', faces: 1, client: longClient })
    ok(r.status === 200, `超长 client 响应应 200，实得 ${r.status} ${r.text}`)
    const row = getSession(dbPath, id)
    okMeasured(row, '库里应有该行')
    // client 字段按 2.0 语义只做长度截断（不做 1.x 的 {6,40} 白名单），200 字符应截到 128 且不为 null。
    ok(row.clientRaw === 'c'.repeat(128), `client 应截到 128，实得长度 ${row.clientRaw ? row.clientRaw.length : 'null'}`)
  })
} catch (err) {
  FAIL++
  failures.push(`测试框架本身出错: ${err?.message || err}`)
  console.log(`FAIL  测试框架本身出错: ${err?.stack || err}`)
} finally {
  await stopServer(server)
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
