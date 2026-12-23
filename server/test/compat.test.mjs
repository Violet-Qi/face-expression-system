/**
 * 共享数据库兼容层测试（2026-12-18，2.0 beta 上线改造）
 *
 * 背景：2.0 与 1.x（`face-expression-system-exp/server-app.js`，只读参考）会指向
 * **同一个 SQLite 文件**互相读写对方的表。这个文件专门锁住「互通」这件事，
 * 它测的是 2.0 这一侧的行为，但断言里复刻了 1.x 的算法/列清单作为「对面能不能读懂」。
 *
 * 覆盖：
 *   ① SCRYPT_KEYLEN：2.0 新写的哈希必须是 32 字节（= 1.x 口径），且能被 1.x 的
 *      「split salt:hash → scryptSync(pw,salt,32) → 比 hex」验过；反向 1.x 造的哈希
 *      也能被 2.0 的 login 验过（verifyPassword 用 expected.length，向后兼容旧 64）。
 *   ② migrate 对 1.x 结构老库：补列正确、device_settings 旧表不删不碍事、
 *      且**1.x 那份 INSERT/SELECT（原文列清单）在 2.0 启动后仍能跑**。
 *   ③ ensureDefaultAdmin：共享库里若已有普通用户叫 admin → 不抢名、改建 mf-admin。
 *
 * 跑法：node server/test/compat.test.mjs    任一 FAIL → 退出码 1
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, scryptSync } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { hashPassword, verifyPassword } from '../lib/auth.mjs'
import { openDb, migrate, closeDb } from '../lib/db.mjs'
import { insertReport } from '../lib/report.mjs'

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
    console.log(`FAIL  ${name}\n      ${err?.message || err}`)
  }
}
const ok = (c, m) => assert.ok(c, m)
const okMeasured = (v, m) => assert.ok(v !== undefined && v !== null, `测量失败：${m}`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer(dbPath) {
  const dir = dirname(dbPath)
  const logPath = join(dir, `compat-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.log`)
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
    const log = readFileSync(logPath, 'utf8')
    child.kill()
    throw new Error(`服务 15s 内没 READY；日志：\n${log}`)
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
      /* 非 JSON */
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    return { status: res.status, json, text, setCookies }
  }
}
const cookieOf = (r) =>
  r.setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('mf_session=')) || null

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** 复刻 1.x `server-app.js:65-69` 的 hashPassword（固定 32 字节 salt:hash） */
function legacyMakeStored(password) {
  const salt = randomBytes(16)
  const key = scryptSync(String(password), salt, 32)
  return `${salt.toString('hex')}:${key.toString('hex')}`
}
/** 复刻 1.x `server-app.js:690-692` 的登录校验：split → scryptSync(pw,salt,32) → 比 hex */
function legacyVerify1x(password, stored) {
  const [saltHex, hashHex] = String(stored).split(':')
  const calc = scryptSync(String(password), Buffer.from(saltHex, 'hex'), 32).toString('hex')
  return calc === hashHex
}

const workDir = mkdtempSync(join(tmpdir(), 'mf2-compat-'))
console.log(`临时目录 ${workDir}`)

try {
  /* ── ① SCRYPT_KEYLEN 双向互通 ─────────────────────────────── */
  await test('① 2.0 hashPassword 写 32 字节（对齐 1.x），且能被 1.x 算法验过', async () => {
    const stored = hashPassword('P@ssw0rd-123')
    const idx = stored.indexOf(':')
    const hashHex = stored.slice(idx + 1)
    okMeasured(hashHex, 'hashPassword 应返回 salt:hash')
    // 32 字节 = 64 个 hex 字符
    ok(hashHex.length === 64, `2.0 新哈希应是 32 字节（64 hex），实得 ${hashHex.length / 2} 字节 / ${hashHex.length} hex`)
    ok(legacyVerify1x('P@ssw0rd-123', stored), '1.x 的登录算法（scrypt 32）应能验过 2.0 造的哈希')
    ok(!legacyVerify1x('wrong-pass', stored), '错误密码不该被验过（防假通过）')
  })

  await test('①b 1.x 造的哈希能被 2.0 verifyPassword 验过（同库互通的另一半）', async () => {
    const stored = legacyMakeStored('shared-db-pass')
    ok(stored.split(':')[1].length === 64, '前置：1.x 哈希应 32 字节')
    ok(verifyPassword('shared-db-pass', stored), '2.0 verifyPassword 应验得过 1.x 造的哈希')
    ok(!verifyPassword('nope', stored), '错误密码不该过')
  })

  await test('①c 存量 64 字节（旧 2.0）哈希仍被 verifyPassword 接受（向后兼容）', async () => {
    // 老版本 2.0 写过 64 字节的哈希，改 keylen 后不能把它们的登录砸了
    const salt = randomBytes(16)
    const key64 = scryptSync('legacy20', salt, 64)
    const stored64 = `${salt.toString('hex')}:${key64.toString('hex')}`
    ok(key64.length === 64, '前置：造一个 64 字节哈希')
    ok(verifyPassword('legacy20', stored64), '2.0 verifyPassword 应仍验得过存量 64 字节哈希')
    ok(!verifyPassword('wrong', stored64), '错误密码不该过')
  })

  /* ── ② migrate 对 1.x 结构老库 ───────────────────────────── */
  await test('② 1.x 老库经 2.0 migrate 后：补列对 / device_settings 留存 / 1.x 那份 INSERT+SELECT 仍能跑', async () => {
    const dbPath = join(workDir, 'legacy.db')
    const seed = new DatabaseSync(dbPath)
    // 完全照 1.x server-app.js 的建表（users 无 role、sessions 无 client_id、有 device_settings）
    seed.exec(`
      CREATE TABLE sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        faces INTEGER NOT NULL DEFAULT 0,
        "top" TEXT,
        top_val REAL,
        cost_ms INTEGER,
        dur_ms INTEGER,
        client TEXT
      );
      CREATE TABLE expr_items (
        session_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE guest_trials (gid TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        pass_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_login_at INTEGER,
        status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE TABLE device_settings (
        device_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
    // sessions.user_id 是 1.x 用 ALTER 后补的（L165）
    seed.exec('ALTER TABLE sessions ADD COLUMN user_id INTEGER')
    seed
      .prepare('INSERT INTO device_settings (device_id, payload, updated_at) VALUES (?, ?, ?)')
      .run('dev-legacy-1', '{"detectThreshold":0.5}', 1700000000000)
    seed
      .prepare('INSERT INTO sessions (at, kind, faces, "top", top_val, user_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(1700000001000, 'image', 3, 'happy', 0.9, null)
    seed.close()

    // 跑 2.0 的 migrate（补 role / client_id / 建部分唯一索引，且绝不碰 device_settings）
    const db = openDb(dbPath)
    const report = migrate(db)

    const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((r) => String(r.name))
    ok(cols('users').includes('role'), '迁移后 users 应补出 role')
    ok(cols('sessions').includes('client_id'), '迁移后 sessions 应补出 client_id')
    // device_settings 旧表不被删
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => String(r.name))
    ok(tables.includes('device_settings'), '迁移不该删 1.x 的 device_settings 表')
    const ds = db.prepare('SELECT device_id, payload FROM device_settings WHERE device_id = ?').get('dev-legacy-1')
    okMeasured(ds, 'device_settings 旧行应还在')
    ok(ds.payload.includes('detectThreshold'), 'device_settings 内容不该变')

    // ★ 1.x 那份 INSERT（列清单照抄 server-app.js:405，不含 client_id）在迁移后仍能跑
    db.prepare(
      'INSERT INTO sessions (at, kind, faces, top, top_val, cost_ms, dur_ms, client, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(1700000002000, 'camera', 1, 'neutral', 0.7, 50, 3000, 'legacyclient01', null)
    // ★ 1.x 那份 SELECT（照抄 apiReport/apiSessions 用法）能读回，包括它自己写的那行
    const legacyInserted = db
      .prepare('SELECT kind, faces, "top" FROM sessions WHERE at = ?')
      .get(1700000002000)
    okMeasured(legacyInserted, '1.x 风格 INSERT 后应能 SELECT 回')
    ok(legacyInserted.kind === 'camera' && Number(legacyInserted.faces) === 1, '1.x 写入的行列语义应一致')

    // 1.x 风格的 users INSERT（不含 role，列清单照抄 server-app.js:647）也能跑
    db.prepare(
      'INSERT INTO users (username, email, pass_hash, created_at, last_login_at, status) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('legacy-after', 'l@e.com', legacyMakeStored('x'), 1700000003000, null, 'active')
    const after = db.prepare('SELECT username, role FROM users WHERE username = ?').get('legacy-after')
    okMeasured(after, '1.x 风格 users INSERT 后应能读回')
    ok(after.role === 'user', `1.x 写的用户经补列默认应是 role=user，实得 ${after.role}`)

    // 2.0 自己的上报（带 client_id）也仍能写，证明两种写法的列都齐
    const rep = insertReport(db, { clientId: 'compat-2-0001', kind: 'image', faces: 2, top: 'happy', topVal: 0.8 })
    ok(rep.ok === true && rep.duplicate === false, '迁移后 2.0 上报应正常')

    closeDb(db)
  })

  /* ── ③ kind 归一：cascade → image（共享库 1.x 白名单会 400 拒 cascade）─── */
  await test('③ insertReport 把 kind=cascade 规整成 image', async () => {
    const dbPath = join(workDir, 'kind.db')
    const db = openDb(dbPath)
    migrate(db)
    const r = insertReport(db, { clientId: 'kind-cascade-1', kind: 'cascade', faces: 1, top: 'happy', topVal: 0.9 })
    ok(r.ok === true, `cascade 上报应成功，实得 ${JSON.stringify(r)}`)
    const row = db.prepare('SELECT kind FROM sessions WHERE client_id = ?').get('kind-cascade-1')
    okMeasured(row, '应能读回 cascade 上报的行')
    ok(row.kind === 'image', `cascade 应被规整成 image（1.x 白名单只认四类），实得 ${row.kind}`)
    // 四类正常 kind 不许被误伤
    for (const k of ['image', 'video', 'camera', 'batch']) {
      const rr = insertReport(db, { clientId: `kind-${k}-1`, kind: k, faces: 1 })
      const rw = db.prepare('SELECT kind FROM sessions WHERE client_id = ?').get(`kind-${k}-1`)
      ok(rw.kind === k, `kind=${k} 不该被改写，实得 ${rw.kind}`)
      void rr
    }
    closeDb(db)
  })

  /* ── ④ ensureDefaultAdmin：admin 被普通用户占用 → 建 mf-admin 不抢名 ───── */
  await test('④ 共享库里 admin 是普通用户 → 2.0 启动建 mf-admin，admin 不被抢名/不提权', async () => {
    const dbPath = join(workDir, 'hijack.db')
    // 先用 2.0 migrate 建出带 role 的结构（模拟「1.x 库 + 已补列」或本就的 2.0 库都行），
    // 然后塞一个**普通用户**叫 admin（role='user'，1.x 的人注册的典型形态）。
    const setup = openDb(dbPath)
    migrate(setup)
    setup
      .prepare(
        'INSERT INTO users (username, email, pass_hash, role, created_at, status) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('admin', 'person@example.com', hashPassword('their-own-pass'), 'user', Date.now(), 'active')
    setup.close()

    const srv = await startServer(dbPath)
    try {
      const state = withDb(dbPath, (db) => ({
        admin: db.prepare('SELECT role, email FROM users WHERE username = ?').get('admin'),
        mfadmin: db.prepare('SELECT role FROM users WHERE username = ?').get('mf-admin'),
        adminCount: Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get().n),
      }))
      okMeasured(state.admin, '原本那个 admin 用户必须还在')
      ok(state.admin.role === 'user', `admin 必须仍是普通用户（不被抢名/提权），实得 ${state.admin.role}`)
      ok(state.admin.email === 'person@example.com', 'admin 那行的内容不该被动')
      okMeasured(state.mfadmin, '应新建 mf-admin 作为管理员')
      ok(state.mfadmin.role === 'admin', `mf-admin 应是 admin，实得 ${state.mfadmin.role}`)
      ok(state.adminCount === 1, `role=admin 应恰好 1 个（mf-admin），实得 ${state.adminCount}`)

      // 行为印证：用 2.0 默认口令登 admin 不该进管理台（它不是那个 1.x 的人的口令）
      const req = makeClient(srv.base)
      const wrongLogin = await req('/api/user/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } })
      ok(wrongLogin.status === 401, `admin/admin123 不该登进那个普通用户账号（口令是 their-own-pass），实得 ${wrongLogin.status}`)
      // mf-admin/admin123 应能登，且是管理员
      const mfLogin = await req('/api/user/login', { method: 'POST', body: { username: 'mf-admin', password: 'admin123' } })
      ok(mfLogin.status === 200, `mf-admin/admin123 应能登录，实得 ${mfLogin.status} ${mfLogin.text}`)
      const c = cookieOf(mfLogin)
      const stats = await req('/api/admin/stats', { cookie: c })
      ok(stats.status === 200, `mf-admin 应能进管理台，实得 ${stats.status}`)
    } finally {
      await stopServer(srv)
    }
  })

  await test('④b 空库冷启仍建 admin（老行为不破）；admin 已是管理员时不重复建、不谎报', async () => {
    // 空库
    const fresh = join(workDir, 'fresh.db')
    const s1 = await startServer(fresh)
    await stopServer(s1)
    const f = withDb(fresh, (db) => db.prepare("SELECT username, role FROM users WHERE role='admin'").all())
    ok(f.length === 1 && f[0].username === 'admin', `空库应建一个 admin 管理员，实得 ${JSON.stringify(f)}`)

    // 同一个库已经有 role=admin 的 admin，再启一次不该建 mf-admin、不该多管理员
    const s2 = await startServer(fresh)
    await stopServer(s2)
    const g = withDb(fresh, (db) => ({
      admins: db.prepare("SELECT username FROM users WHERE role='admin'").all().map((r) => String(r.username)),
      mfadmin: db.prepare("SELECT 1 AS x FROM users WHERE username='mf-admin'").get(),
    }))
    ok(g.admins.length === 1 && g.admins.includes('admin'), `已有 admin 时不该再建管理员，实得 ${JSON.stringify(g.admins)}`)
    ok(g.mfadmin === undefined, '已有 admin 管理员时不该出现 mf-admin')
  })
} catch (err) {
  FAIL++
  failures.push(`测试框架本身出错: ${err?.stack || err}`)
  console.log(`FAIL  测试框架本身出错: ${err?.stack || err}`)
} finally {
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
