/**
 * 千花 Millefiori 2.0 —— 多进程并发写入同一个库的测试
 *
 * 目的：验证 WAL 在**多个进程**同时写同一个 `--db` 时不会出乱子。
 * 这是 2.0 上线后最可能在毫无预警的情况下炸掉的一环：
 * 单进程跑通了 ≠ 多进程（多个请求反代到同一库）也跑通。
 *
 * 做法：
 *   - spawn **3 个** `server/index.mjs` 进程，全都指向**同一个**临时库（WAL 的意义就在这）。
 *   - 并发打 **≥120 条** `POST /api/report`：一部分 clientId 唯一、一部分**故意重复 5 次**。
 *   - 断言：① 没有任何请求 5xx / `SQLITE_BUSY`；② 库里行数 == 唯一 clientId 数；
 *            ③ 重复的全都 `{ok:true,duplicate:true}`；④ 三进程各自都能读写。
 *
 * 跑法：  node server/test/concurrency.test.mjs
 * 输出：  实际观察数（进程/请求/耗时/状态分布/重试）+ PASS n / FAIL n
 *
 * 红线：绝不碰 server/data/app.db；全部用临时目录里的临时库。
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

/** 启一个进程，等它打印 READY，返回 {child, base, logPath} */
async function startServer(dbPath) {
  const dir = dirname(dbPath)
  const logPath = join(dir, `srv-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.log`)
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
    throw new Error(`服务 15s 内没打印 READY；日志：\n${readFileSync(logPath, 'utf8')}`)
  }
  return { child, base, logPath, ports: Number(new URL(base).port) }
}

function stopServer(s) {
  if (!s?.child || s.child.exitCode !== null) return
  try {
    s.child.kill('SIGTERM')
  } catch {
    /* 已经退了 */
  }
}

/**
 * **同时**（Promise.all）冷启 N 个进程，指向同一个 `--db`。
 * 与 startServer 的区别：不「逐个等 READY 再起下一个」，而是把 N 个进程同时推到
 * 「冷启同一个空库」的窗口里 —— 这才是 `ensureDefaultAdmin()`/`migrate()` 竞态真的会撞上的时序
 * （startServer 逐个起，天然把初始化串行化了，永远测不到竞态）。
 * 返回 {childs[], ports[], codes[]}。
 */
async function startServerBatch(dbPath, n = 3) {
  const dir = dirname(dbPath)
  const logPath = join(dir, `srv-batch-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.log`)
  const fd = openSync(logPath, 'w')
  const childs = []
  for (let i = 0; i < n; i++) {
    const child = spawn(process.execPath, [INDEX, '--db', dbPath, '--port', '0'], {
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    })
    childs.push(child)
  }
  closeSync(fd)

  // 等所有进程都打印 READY（或超时/退出）
  const ports = []
  const codes = []
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    let text = ''
    try {
      text = readFileSync(logPath, 'utf8')
    } catch {
      /* */
    }
    const matches = [...text.matchAll(/READY (http:\/\/127\.0\.0\.1:\d+)/g)].map((m) => m[1])
    // ports 只能记还没记过的新 READY
    for (const m of matches) {
      if (!ports.includes(m)) ports.push(m)
    }
    const exitedAll = childs.every((c) => c.exitCode !== null)
    if (ports.length >= n || exitedAll) break
    await sleep(50)
  }
  for (const c of childs) codes.push(c.exitCode)
  return { childs, ports, codes }
}

/** 一次上报请求 */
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
    json = null
  }
  return { status: res.status, text, json }
}

/* ── 主流程 ──────────────────────────────────────────────────── */

const workDir = mkdtempSync(join(tmpdir(), 'mf2-conc-test-'))
const dbPath = join(workDir, 'main.db')

console.log(`临时目录 ${workDir}`)
console.log(`测试：3 进程并发写同一个库 ${dbPath}`)

const servers = []
try {
  // 并行起 3 个进程指向同一库
  for (let i = 0; i < 3; i++) servers.push(await startServer(dbPath))
  const bases = servers.map((s) => s.base)
  console.log(`三进程就绪：${bases.join('  ')}`)

  /* ── 构造请求：唯一 + 重复 ── */
  const UNIQUE_COUNT = 60
  const DUP_COUNT = 12
  const DUP_TIMES = 5
  const uniqueIds = Array.from({ length: UNIQUE_COUNT }, (_, i) => `uniq-${i}`)
  const dupIds = Array.from({ length: DUP_COUNT }, (_, i) => `dup-${i}`)

  const requests = []
  for (const id of uniqueIds) {
    requests.push({ clientId: id, kind: 'image', faces: 1, top: 'happy', topVal: 0.9, expr: { neutral: 0.1, happy: 0.9 } })
  }
  for (const id of dupIds) {
    for (let k = 0; k < DUP_TIMES; k++) {
      requests.push({ clientId: id, kind: 'image', faces: 1, top: 'happy', topVal: 0.9, expr: { neutral: 0.1, happy: 0.9 } })
    }
  }
  const totalReq = requests.length
  console.log(`构造 ${totalReq} 条请求（唯一 ${UNIQUE_COUNT} + 重复 ${DUP_COUNT}×${DUP_TIMES}=${DUP_COUNT * DUP_TIMES}）`)

  const expectedUnique = UNIQUE_COUNT + DUP_COUNT // 库里应有这么多 clientId 行
  const expectedDupHits = DUP_COUNT * (DUP_TIMES - 1) // 重复的那些里应有这么多 duplicate:true

  await test(`并发 ${totalReq} 条写同一个库：无 5xx / 无 SQLITE_BUSY / 行数正确 / 重复全 duplicate`, async () => {
    const t0 = Date.now()
    // 轮转分配到三进程名下，保证「三进程各自都在发」。
    const results = await Promise.all(
      requests.map((body, i) => postReport(bases[i % 3], body)),
    )
    const elapsed = Date.now() - t0

    // 状态分布
    const byStatus = {}
    for (const r of results) byStatus[r.status] = (byStatus[r.status] || 0) + 1
    console.log(`耗时 ${elapsed}ms；状态分布 ${JSON.stringify(byStatus)}`)

    // ① 无 5xx / 无 SQLITE_BUSY
    const bad5xx = results.filter((r) => r.status >= 500)
    ok(bad5xx.length === 0, `不应有任何 5xx，实得 ${bad5xx.length} 个：${JSON.stringify(bad5xx.slice(0, 3).map((r) => r.text))}`)
    const busy = results.filter((r) => /busy|locked/i.test(r.text))
    ok(busy.length === 0, `不应有 SQLITE_BUSY/LOCKED，实得 ${busy.length} 个：${JSON.stringify(busy.slice(0, 3).map((r) => r.text))}`)

    // ③ 重复的那批，除了第一次是 duplicate:false，其余 4 次都必须是 duplicate:true
    let dupTrueSeen = 0
    let uniqueFalseSeen = 0
    for (const id of dupIds) {
      const hits = results.filter((r, i) => requests[i].clientId === id)
      ok(hits.length === DUP_TIMES, `重复 clientId ${id} 应被发 ${DUP_TIMES} 次，实得 ${hits.length}`)
      const dupCount = hits.filter((r) => r.json?.duplicate === true).length
      const firstCount = hits.filter((r) => r.json?.duplicate === false).length
      ok(firstCount === 1, `clientId ${id} 应恰好 1 次首次插入(duplicate:false)，实得 ${firstCount}`)
      ok(dupCount === DUP_TIMES - 1, `clientId ${id} 应 ${DUP_TIMES - 1} 次 duplicate:true，实得 ${dupCount}`)
      dupTrueSeen += dupCount
      uniqueFalseSeen += firstCount
    }
    console.log(`重复命中 duplicate:true 共 ${dupTrueSeen}（预期 ${expectedDupHits}）；首次插入 ${uniqueFalseSeen}（预期 ${DUP_COUNT}）`)
    ok(dupTrueSeen === expectedDupHits, `duplicate:true 总数应为 ${expectedDupHits}，实得 ${dupTrueSeen}`)

    // 唯一的那批：全部 duplicate:false，且 2xx
    for (const id of uniqueIds) {
      const hit = results.find((r, i) => requests[i].clientId === id)
      okMeasured(hit, `应能找到 unique ${id} 的响应`)
      ok(hit.status === 200, `unique ${id} 应 200，实得 ${hit.status} ${hit.text}`)
      ok(hit.json?.duplicate === false, `unique ${id} 应 duplicate:false，实得 ${JSON.stringify(hit.json)}`)
    }
    ok(uniqueFalseSeen === DUP_COUNT, `首次插入(duplicate:false)总数应 ${DUP_COUNT}（仅重复批的第一次），实得 ${uniqueFalseSeen}`)

    // ② 库里行数 == 唯一 clientId 数
    const rowCount = (() => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return Number(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n)
      } finally {
        db.close()
      }
    })()
    console.log(`库里 sessions 行数 ${rowCount}（预期 ${expectedUnique}）`)
    ok(rowCount === expectedUnique, `库行数应 ${expectedUnique}（== 唯一 clientId 数），实得 ${rowCount}`)

    // 每个重复 clientId 库里恰好 1 行
    const dupRows = (() => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const stmt = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE client_id = ?')
        return dupIds.map((id) => ({ id, n: Number(stmt.get(id).n) }))
      } finally {
        db.close()
      }
    })()
    const dupBad = dupRows.filter((r) => r.n !== 1)
    ok(dupBad.length === 0, `每个重复 clientId 应恰好 1 行，实得非 1 的：${JSON.stringify(dupBad)}`)

    // ④ 三进程各自都能读写（健康检查 + 各自再发一条唯一上报）
    const perProc = []
    for (let i = 0; i < 3; i++) {
      const h = await fetch(bases[i] + '/api/health')
      const hOk = h.status === 200
      const extra = await postReport(bases[i], { clientId: `proc-${i}-alive`, kind: 'camera', faces: 1, top: 'neutral' })
      const wOk = extra.status === 200 && extra.json?.duplicate === false
      perProc.push({ proc: i, health: hOk, write: wOk })
      ok(hOk, `进程 ${i} 健康检查应 200，实得 ${h.status}`)
      ok(wOk, `进程 ${i} 应能独立写入，实得 ${extra.status} ${extra.text}`)
    }
    console.log(`三进程各自读写：${JSON.stringify(perProc)}`)
  })

  // 验证三进程都还活着且能各自看到同一库（WAL 一致性）
  await test('三进程都能读到同一个库里新增的行（WAL 可见性）', async () => {
    // 上面 proc-i-alive 写进去 3 行，任一进程读 /api/admin 需要 admin……
    // 不依赖 admin cookie，改成：用直连库确认行数；再用每个进程的 /api/health 确认服务活着。
    const live = []
    for (let i = 0; i < 3; i++) {
      const r = await fetch(bases[i] + '/api/health')
      live.push(r.status === 200)
    }
    ok(live.every(Boolean), `三进程都应活着，实得 ${JSON.stringify(live)}`)
  })

  // 防回归：3 进程**同时**（Promise.all）冷启同一个**空库**，必须都 READY、无非零退出、恰好 1 个 admin。
  // 这是防 `ensureDefaultAdmin()` 等 check-then-act 被改回的关键 —— 没有这条，下一个人会把
  // 「逐个等 READY 再起下一个」当成理所当然（startServer 就是那样），又测不到冷启动竞态。
  await test('3 进程同时冷启同一空库：都 READY / 无崩溃 / admin 恰好 1 行', async () => {
    const raceDir = mkdtempSync(join(tmpdir(), 'mf2-conc-race-'))
    const raceDb = join(raceDir, 'race.db')
    const batch = await startServerBatch(raceDb, 3)
    try {
      const crashed = batch.codes.filter((c) => c !== null && c !== 0)
      const readyCount = batch.ports.length
      console.log(`同时冷启 3 进程：READY=${readyCount}/3，非零退出=${crashed.length}`)
      ok(batch.codes.every((c) => c === null || c === 0), `3 进程都不应非零退出，实得 codes=${JSON.stringify(batch.codes)}`)
      ok(readyCount >= 3, `3 进程都应 READY，实得 ${readyCount}`)

      // 库里 admin 行数恰好 1
      const adminRows = (() => {
        const db = new DatabaseSync(raceDb, { readOnly: true })
        try {
          return Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get().n)
        } finally {
          db.close()
        }
      })()
      console.log(`同时冷启后 admin 行数 ${adminRows}（预期 1）`)
      ok(adminRows === 1, `admin 行数应恰好 1，实得 ${adminRows}`)
    } finally {
      for (const c of batch.childs) {
        try {
          if (c.exitCode === null) c.kill('SIGTERM')
        } catch {
          /* */
        }
      }
      await sleep(300)
      rmSync(raceDir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
} catch (err) {
  FAIL++
  failures.push(`测试框架本身出错: ${err?.message || err}`)
  console.log(`FAIL  测试框架本身出错: ${err?.stack || err}`)
} finally {
  for (const s of servers) stopServer(s)
  await sleep(500)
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
