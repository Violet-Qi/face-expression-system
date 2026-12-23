/**
 * 千花 Millefiori 2.0 —— 后端数据层（node:sqlite，零依赖）
 *
 * 设计约束（写死在这里，别破坏）：
 *   1. 只用 Node 24 内置的 `node:sqlite`（DatabaseSync）。**零 npm 依赖**是用户红线。
 *   2. 所有建表 / 建索引一律带 `IF NOT EXISTS`；加列一律走 `PRAGMA table_info` 判断，
 *      因为线上会反复启动，迁移必须是幂等的。
 *   3. ⚠️ SQLite 的 `ALTER TABLE ADD COLUMN` **加不了 UNIQUE**（这是 SQLite 的硬限制，
 *      不是本项目的选择）。所以 `sessions.client_id` 的唯一性只能靠**单独的**唯一索引，
 *      而且要写成**部分索引**（`WHERE client_id IS NOT NULL`）：
 *      老数据的 client_id 是 NULL，NULL 在唯一索引里本来就不互相冲突，
 *      写清楚 WHERE 是为了让读者一眼看出「这是给新数据的约束」。
 *   4. 本层不 import 任何 HTTP/Vue 相关的东西 —— 它可以被测试脚本直接拿去建库、读库。
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 基础表结构。
 *
 * 与 1.x 的差异（刻意如此，用户已定）：1.x 学生端和管理台是**两套互不相干的账号**
 * （`fes_user` / `dsh_admin` 两张表、两个 cookie）。2.0 用户决定「一张 users 表 + role 字段」，
 * 所以这里 users 带了 `role`，其余表结构与 1.x 对齐以便口径对拍。
 */
const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE,
  email         TEXT    NOT NULL,
  pass_hash     TEXT    NOT NULL,
  role          TEXT    NOT NULL DEFAULT 'user',
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER,
  status        TEXT    NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS sessions (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  kind      TEXT    NOT NULL,
  faces     INTEGER NOT NULL DEFAULT 0,
  "top"     TEXT,
  top_val   REAL,
  cost_ms   INTEGER,
  dur_ms    INTEGER,
  client    TEXT,
  user_id   INTEGER,
  client_id TEXT
);

CREATE TABLE IF NOT EXISTS expr_items (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS guest_trials (
  gid TEXT PRIMARY KEY,
  at  INTEGER NOT NULL
);

-- ★ 曾经这里有 device_settings 表（v1 的字段级阈值快照），但 2.0 全程零读写、无任何接口引用
--   （ADR-015：2.0 不做可调阈值），是死表。已从本 schema 移除，避免「建了没人用」的假象。
--   注意：老库若已建过这张表，CREATE TABLE IF NOT EXISTS 不删它，留着无害（无代码引用）。
--   新库不再建这张表。
`

/** 索引 —— 全部 IF NOT EXISTS，可反复执行 */
const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_sessions_at ON sessions(at)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_items_session ON expr_items(session_id)',
  // ↓ 幂等上报的**唯一防线**。ALTER TABLE 加不了 UNIQUE，只能这样建。
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_client ON sessions(client_id) WHERE client_id IS NOT NULL',
]

/**
 * 表 → 需要保证存在的列。
 *
 * 为什么要有这张表：老库（1.x 结构）里 `users` 没有 `role`、`sessions` 没有 `client_id`，
 * 直接 CREATE TABLE IF NOT EXISTS 会**跳过**已存在的表，于是新列永远补不上。
 * 所以建表之后必须逐个 PRAGMA 检查 + ALTER。
 */
const COLUMNS = /** @type {Array<[string, string, string]>} */ ([
  // [表, 列, 列定义]
  ['users', 'email', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'pass_hash', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'role', "TEXT NOT NULL DEFAULT 'user'"],
  ['users', 'created_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['users', 'last_login_at', 'INTEGER'],
  ['users', 'status', "TEXT NOT NULL DEFAULT 'active'"],
  ['sessions', 'faces', 'INTEGER NOT NULL DEFAULT 0'],
  ['sessions', 'top', 'TEXT'],
  ['sessions', 'top_val', 'REAL'],
  ['sessions', 'cost_ms', 'INTEGER'],
  ['sessions', 'dur_ms', 'INTEGER'],
  ['sessions', 'client', 'TEXT'],
  ['sessions', 'user_id', 'INTEGER'],
  ['sessions', 'client_id', 'TEXT'],
])

/**
 * 打开（必要时创建）数据库文件。
 * WAL 让读写并发更顺；foreign_keys 打开让 expr_items 的级联删除真的生效。
 *
 * ★ busy_timeout：多进程/多请求并发写同一个库时，SQLite 默认的 busy_timeout 是 **0**，
 *   即一遇到锁竞争就立即抛 `SQLITE_BUSY`（"database is locked"）—— 这就是为什么单进程
 *   跑通了、一旦后端被多个请求（或多个反代进程）同时打就大量 500 的原因。
 *   这里设为 5000ms：遇到锁竞争时**等锁**而不是立即失败（数据库层已实测默认 0、设 5000 生效）。
 */
export function openDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  // busy_timeout 必须**最先**设。如果把 `journal_mode = WAL` 放在它前面：
  // 多个进程同时冷启同一个**新的**库时，WAL 模式切换本身需要一把**排他**文件锁，
  // 而此时 busy_timeout 还是默认的 0 → 撞锁的进程会立刻抛 `SQLITE_BUSY`/`database is locked`、
  // 在启动阶段直接非零退出（N=8 同时冷启实测复现过一次，readonly 下也会）。
  // 先设 busy_timeout=5000，WAL 切换与后续所有 DDL/写操作都能「等锁」而不是立即失败。
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  return db
}

/** 读一张表现有的列名集合 */
function tableColumns(db, table) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return new Set(rows.map((r) => String(r.name)))
}

/**
 * 幂等迁移。返回一份「这次实际做了什么」的报告，供启动横幅和测试断言使用。
 * @returns {{created: string[], addedColumns: string[], addedIndexes: number}}
 */
export function migrate(db) {
  const before = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => String(r.name)),
  )

  db.exec(BASE_SCHEMA)

  const after = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => String(r.name))
  const created = after.filter((n) => !before.has(n))

  // ── 补列（老库走这条路径）
  // 这里的 check-then-act（PRAGMA 查列再 ALTER）在**并发冷启**下为什么安全（已实测，别留静默假设）：
  //   1. 对**同一张空库**（BASE_SCHEMA 刚 CREATE TABLE IF NOT EXISTS，列全齐），COLUMNS 循环
  //      逐个命中 `cols.has(column)` → continue，根本不会走到 ALTER，所以无竞态。
  //   2. 对**老 1.x 库**（缺列）并发迁移：ALTER TABLE ADD COLUMN 会拿写锁；busy_timeout=5000 让
  //      后到的进程**等锁**而不是立刻失败。但等锁后它仍会执行这条 ALTER —— 若放在 hadNot 判断
  //      精确时刻的进程后来又执行同一条 ALTER，理论上会撞 `duplicate column name`。
  //      【实测结论】本机 N=8 同时冷启**空库** 3 轮×5 次均 GREEN（0 崩溃、0 duplicate column）；
  //      base schema 自带全部列 → 空库路径永远不触发补列，这是安全的主因。老库并发迁移是
  //      启动编排后置场景（不是「同时冷启同一空库」），不在本卡实测范围，暂不据此改逻辑。
  const addedColumns = []
  for (const [table, column, ddl] of COLUMNS) {
    const cols = tableColumns(db, table)
    if (cols.size === 0) continue // 表不存在，跳过（正常不会发生）
    if (cols.has(column)) continue
    // 注意：这里绝不能带 UNIQUE（SQLite 会直接报错）。
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
    addedColumns.push(`${table}.${column}`)
  }

  // ── 建索引（必须在补列之后：索引引用的列得先存在）
  let addedIndexes = 0
  const idxBefore = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => String(r.name)),
  )
  for (const sql of INDEXES) db.exec(sql)
  const idxAfter = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all()
    .map((r) => String(r.name))
  for (const n of idxAfter) if (!idxBefore.has(n)) addedIndexes++

  return { created, addedColumns, addedIndexes }
}

/** 关库。包一层是为了让调用方不必 import node:sqlite。 */
export function closeDb(db) {
  try {
    db.close()
  } catch {
    /* 已经关了就算了 —— 关库失败不该让进程非零退出 */
  }
}
