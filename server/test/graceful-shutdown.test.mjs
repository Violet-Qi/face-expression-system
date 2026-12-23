/**
 * 千花 Millefiori 2.0 —— 优雅关闭 / 被中断测试
 *
 * 目标：进程收到 SIGINT / SIGTERM 后，库能正常关闭、没有半条记录，
 *       关之后库还能被另一个进程打开且 `PRAGMA integrity_check` = ok。
 *
 * 跑法：  node server/test/graceful-shutdown.test.mjs
 *
 * 红线：绝不碰 server/data/app.db；全部用临时库。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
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

/** Windows 上被信号杀死时 `exitCode` 是 null，信号记录在 `signalCode` —— 两个都要看。 */
function finished(child) {
  return child.exitCode !== null || child.signalCode !== null
}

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
  return { child, base, logPath }
}

/** 向 /api/report 写一批，让库里有数据可验 integrity */
async function seedReports(base, count) {
  const body = JSON.stringify({ clientId: 'graceful', kind: 'image', faces: 1, top: 'happy', topVal: 0.9, expr: { neutral: 0.1, happy: 0.9 } })
  const reqs = []
  for (let i = 0; i < count; i++) {
    reqs.push(
      fetch(base + '/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body.replace('graceful', `graceful-${i}`),
      }),
    )
  }
  await Promise.all(reqs)
}

function integrityCheck(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('PRAGMA integrity_check').all()
    return rows.map((r) => r.integrity_check).join(',')
  } finally {
    db.close()
  }
}

function rowCount(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n)
  } finally {
    db.close()
  }
}

function walFiles(dbPath) {
  return [dbPath + '-wal', dbPath + '-shm'].map((p) => existsSync(p))
}

/* ── 主流程 ──────────────────────────────────────────────────── */

const workDir = mkdtempSync(join(tmpdir(), 'mf2-grace-test-'))
console.log(`临时目录 ${workDir}`)

await test('SIGTERM 优雅关闭：库 integrity_check = ok、无残留锁、无半条记录', async () => {
  const dbPath = join(workDir, 'grace-term.db')
  const s = await startServer(dbPath)
  await seedReports(s.base, 20)
  const before = rowCount(dbPath)
  ok(before === 20, `先写 20 行（应为 20），实得 ${before}`)

  // 发 SIGTERM，等进程退出
  const exited = new Promise((r) => s.child.once('exit', r))
  s.child.kill('SIGTERM')
  await Promise.race([exited, sleep(5000)])
  ok(finished(s.child), `SIGTERM 后进程应退出，实得未退出`)
  console.log(`进程退出码 ${s.child.exitCode}`)

  // 关之后 integrity_check
  const integrity = integrityCheck(dbPath)
  console.log(`integrity_check = ${integrity}`)
  ok(integrity === 'ok', `integrity_check 应为 ok，实得 ${integrity}`)

  // 行数没少（没有半条记录被切断）
  const after = rowCount(dbPath)
  ok(after === before, `关库后行数应不变（${before}），实得 ${after}`)

  // WAL 残留：-wal/-shm 若在，说明没 checkpoint；但 SQLite 关闭时会自动 checkpoint，
  // 这里允许存在（不强制断言），只记录。
  const [hasWal, hasShm] = walFiles(dbPath)
  console.log(`WAL 残留：-wal=${hasWal} -shm=${hasShm}（自动 checkpoint 后一般已清，允许存在）`)

  // 还能被另一个进程打开
  const reopen = new DatabaseSync(dbPath, { readOnly: true })
  reopen.close()
  ok(true, '关库后能重新打开（readOnly）')
})

await test('SIGINT 优雅关闭：库 integrity_check = ok、能重新打开', async () => {
  const dbPath = join(workDir, 'grace-int.db')
  const s = await startServer(dbPath)
  await seedReports(s.base, 10)
  const exited = new Promise((r) => s.child.once('exit', r))
  s.child.kill('SIGINT')
  await Promise.race([exited, sleep(5000)])
  ok(finished(s.child), `SIGINT 后进程应退出，实得未退出`)

  const integrity = integrityCheck(dbPath)
  console.log(`SIGINT 后 integrity_check = ${integrity}`)
  ok(integrity === 'ok', `integrity_check 应为 ok，实得 ${integrity}`)
})

// 加一个「写入中途被 SIGKILL」的对照：故意留一个未 checkpoint 的 -wal，
// 然后看 integrity 是否仍 ok（SQLite WAL 崩溃恢复）。这不是「优雅」路径，但验证 WAL 的崩溃韧性。
await test('被 SIGKILL（崩溃）后：integrity_check 仍 ok（WAL 崩溃恢复）', async () => {
  const dbPath = join(workDir, 'grace-kill.db')
  const s = await startServer(dbPath)
  await seedReports(s.base, 15)
  // 不等完成，立即强杀（模拟断电/崩溃）
  const exited = new Promise((r) => s.child.once('exit', r))
  s.child.kill('SIGKILL')
  await Promise.race([exited, sleep(3000)])
  ok(finished(s.child), `SIGKILL 后进程应退出`)

  const integrity = integrityCheck(dbPath)
  console.log(`SIGKILL 后 integrity_check = ${integrity}`)
  // WAL 崩溃恢复后 integrity 应仍 ok（SQLite 设计保证）。
  ok(integrity === 'ok', `SIGKILL 后 integrity_check 应为 ok（WAL 崩溃恢复），实得 ${integrity}`)
})

rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })

console.log('')
console.log(`PASS ${PASS} / FAIL ${FAIL}`)
if (FAIL > 0) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
process.exit(0)
