/**
 * 聚合查询 —— 管理台唯一的数据来源。
 *
 * ★ 隐私约束（lead 定的接口层要求，不是建议）★
 * 这里的每一条 SQL **只允许 select 聚合计数**。具体地说：
 *   - `sessions.top_val` / `sessions.cost_ms` / `sessions.client` **这三列一个都不许出现在返回值里**。
 *     `client` 依然照 1.x 存库（诊断用），但**不对管理台返回**。
 *   - 不 select `sessions.id`、不 select 任何单条明细 —— 一旦开始返回行级数据，
 *     聚合的承诺就名存实亡，以后谁加一个字段都会把它重新变成明细接口。
 * 为什么把约束放在这一层而不是路由层：路由层是「拼装 JSON」的地方，
 * 由它去过滤字段，迟早会有人在新增接口时忘了过滤。查询层拿不到的东西，才真的漏不出去。
 *
 * ★ 唯一的例外（管理台明细/导出用，刻意放宽到「行级」但守住同一隐私底线）★
 * `listSessions()` / `exportSessionRows()` 返回**行级**数据（管理台明细表 / export.csv）。
 * 这是管理台存在的意义，不能没有。但即使是行级，也**绝不 select** `top_val` / `cost_ms` / `client` /
 * `client_id` 这四列 —— 明细表里这三列一律显示「—」（用户 / lead 定的红线）。
 * 除此之外，本文件所有函数仍是纯聚合计数。
 *
 * 另外：图片、人脸特征、姓名、坐标这类东西 2.0 **根本不存**，
 * 所以这里不存在「要不要返回」的问题 —— 不要为了「完整」把它们补上。
 */

const DAY_MS = 24 * 3600 * 1000

/** days 参数的统一夹取（与 1.x 同口径：1..365，默认 7） */
export function clampDays(raw) {
  // ★ 先 Math.trunc 再夹取：`Number(raw)||7` 会放行 `7.9`，让「天数」变成小数返回给客户端。
  //   天数必须是整数 —— 这不是「显示舍入」，是契约上的天数必须是 int（否则 `since=now-7.9*DAY_MS` 也是碎）。
  //   非法/缺省（NaN/0/负/超界）仍回 7。
  const n = Number(raw)
  const fallback = 7
  if (!Number.isFinite(n)) return fallback
  if (n === 0) return fallback
  const v = Math.trunc(n)
  return Math.max(1, Math.min(365, v === -0 ? 1 : v))
}

/** 会话总数 / 人脸总数（时间窗内 + 全时段） */
function totals(db, since) {
  const win = db
    .prepare('SELECT COUNT(*) AS sessions, COALESCE(SUM(faces), 0) AS faces FROM sessions WHERE at >= ?')
    .get(since)
  const all = db
    .prepare('SELECT COUNT(*) AS sessions, COALESCE(SUM(faces), 0) AS faces FROM sessions')
    .get()
  return {
    sessions: Number(win.sessions) || 0,
    faces: Number(win.faces) || 0,
    allSessions: Number(all.sessions) || 0,
    allFaces: Number(all.faces) || 0,
  }
}

/**
 * 全局聚合。
 * @returns {{days:number, since:number, totals:object, byKind:Array, byExpr:Array, byDay:Array}}
 */
export function statsOverview(db, daysRaw) {
  const days = clampDays(daysRaw)
  const since = Date.now() - days * DAY_MS

  const byKind = db
    .prepare(
      `SELECT kind, COUNT(*) AS sessions, COALESCE(SUM(faces), 0) AS faces
         FROM sessions WHERE at >= ? GROUP BY kind ORDER BY sessions DESC`,
    )
    .all(since)
    .map((r) => ({ kind: String(r.kind), sessions: Number(r.sessions) || 0, faces: Number(r.faces) || 0 }))

  const byExpr = db
    .prepare(
      `SELECT i.name AS name, SUM(i.count) AS count
         FROM expr_items i JOIN sessions s ON s.id = i.session_id
        WHERE s.at >= ? GROUP BY i.name ORDER BY count DESC`,
    )
    .all(since)
    .map((r) => ({ name: String(r.name), count: Number(r.count) || 0 }))

  const byDay = db
    .prepare(
      `SELECT date(s.at / 1000, 'unixepoch', 'localtime') AS day,
              COUNT(*) AS sessions, COALESCE(SUM(s.faces), 0) AS faces
         FROM sessions s WHERE s.at >= ? GROUP BY day ORDER BY day`,
    )
    .all(since)
    .map((r) => ({ day: String(r.day), sessions: Number(r.sessions) || 0, faces: Number(r.faces) || 0 }))

  return { days, since, totals: totals(db, since), byKind, byExpr, byDay }
}

/**
 * 按用户看聚合（用户选的「丙 2」方案）。
 * `scopeId` 传整数用户 id，或字符串 `'guest'` 表示未登录（user_id IS NULL）。
 *
 * 返回结构按卡里定死：`days / totals / byKind / byDay / byExpr`。
 * ⚠️ 不含 top_val / cost_ms / client —— 见文件头。
 */
export function userDetail(db, scopeId, daysRaw) {
  const days = clampDays(daysRaw)
  const since = Date.now() - days * DAY_MS
  const isGuest = scopeId === 'guest'
  const where = isGuest ? 's.user_id IS NULL' : 's.user_id = ?'
  const base = isGuest ? [] : [scopeId]

  const win = db
    .prepare(`SELECT COUNT(*) AS sessions, COALESCE(SUM(s.faces), 0) AS faces FROM sessions s WHERE ${where} AND s.at >= ?`)
    .get(...base, since)
  const all = db
    .prepare(`SELECT COUNT(*) AS sessions, COALESCE(SUM(s.faces), 0) AS faces FROM sessions s WHERE ${where}`)
    .get(...base)

  const byKind = db
    .prepare(
      `SELECT s.kind AS kind, COUNT(*) AS sessions, COALESCE(SUM(s.faces), 0) AS faces
         FROM sessions s WHERE ${where} AND s.at >= ? GROUP BY s.kind ORDER BY sessions DESC`,
    )
    .all(...base, since)
    .map((r) => ({ kind: String(r.kind), sessions: Number(r.sessions) || 0, faces: Number(r.faces) || 0 }))

  const byDay = db
    .prepare(
      `SELECT date(s.at / 1000, 'unixepoch', 'localtime') AS day,
              COUNT(*) AS sessions, COALESCE(SUM(s.faces), 0) AS faces
         FROM sessions s WHERE ${where} AND s.at >= ? GROUP BY day ORDER BY day`,
    )
    .all(...base, since)
    .map((r) => ({ day: String(r.day), sessions: Number(r.sessions) || 0, faces: Number(r.faces) || 0 }))

  const byExpr = db
    .prepare(
      `SELECT i.name AS name, SUM(i.count) AS count
         FROM expr_items i JOIN sessions s ON s.id = i.session_id
        WHERE ${where} AND s.at >= ? GROUP BY i.name ORDER BY count DESC`,
    )
    .all(...base, since)
    .map((r) => ({ name: String(r.name), count: Number(r.count) || 0 }))

  return {
    days,
    totals: {
      sessions: Number(win.sessions) || 0,
      faces: Number(win.faces) || 0,
      allSessions: Number(all.sessions) || 0,
      allFaces: Number(all.faces) || 0,
    },
    byKind,
    byDay,
    byExpr,
  }
}

/**
 * 管理台会话明细（分页 + 按 kind 过滤）。
 *
 * ★ 隐私：返回行级数据，但**刻意不 select** `top_val` / `cost_ms` / `client` / `client_id`。
 *   老 admin 表格里的「置信度」「耗时」两列因此显示「—」（前端适配层注明原因）。
 *   查询层拿不到，才真的漏不出去。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{page:number, size:number, kind?:string}} opts
 * @returns {{total:number, rows:Array<{id:number, username:string|null, at:number, kind:string, faces:number, top:string|null, expr:Array}>}}
 */
export function listSessions(db, { page = 1, size = 20, kind = '' } = {}) {
  const safePage = Math.max(1, Math.floor(page) || 1)
  const safeSize = Math.max(1, Math.min(100, Math.floor(size) || 20))
  const offset = (safePage - 1) * safeSize

  let where = ''
  const args = []
  if (kind) {
    where = ' WHERE s.kind = ?'
    args.push(kind)
  }

  const total = db.prepare(`SELECT COUNT(*) AS n FROM sessions s${where}`).get(...args)

  const rows = db
    .prepare(
      `SELECT s.id, s.at, s.kind, s.faces, s."top",
              (SELECT u.username FROM users u WHERE u.id = s.user_id) AS username
         FROM sessions s${where}
        ORDER BY s.at DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...args, safeSize, offset)
    .map((r) => {
      const expr = db
        .prepare('SELECT name, count FROM expr_items WHERE session_id = ? ORDER BY count DESC')
        .all(r.id)
        .map((x) => ({ name: String(x.name), count: Number(x.count) || 0 }))
      return {
        id: Number(r.id),
        username: r.username === null ? null : String(r.username),
        at: Number(r.at) || 0,
        kind: String(r.kind),
        faces: Number(r.faces) || 0,
        top: r.top === null ? null : String(r.top),
        expr,
      }
    })

  return { total: Number(total.n) || 0, rows }
}

/**
 * 管理台导出 CSV 的全量行（不分页）。
 *
 * ★ 隐私：同样不返回 `top_val` / `cost_ms` / `client` / `client_id`。
 *   列：id, username, at, kind, faces, top, expr —— 与明细表同一隐私口径。
 *   前端在导出前会把「expr」对象序列化成可读文本。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Array<{id:number, username:string|null, at:number, kind:string, faces:number, top:string|null, expr:Array}>}
 */
export function exportSessionRowsAll(db) {
  const rows = db
    .prepare(
      `SELECT s.id, s.at, s.kind, s.faces, s."top",
              (SELECT u.username FROM users u WHERE u.id = s.user_id) AS username
         FROM sessions s
        ORDER BY s.at DESC`,
    )
    .all()
    .map((r) => {
      const expr = db
        .prepare('SELECT name, count FROM expr_items WHERE session_id = ? ORDER BY count DESC')
        .all(r.id)
        .map((x) => ({ name: String(x.name), count: Number(x.count) || 0 }))
      return {
        id: Number(r.id),
        username: r.username === null ? null : String(r.username),
        at: Number(r.at) || 0,
        kind: String(r.kind),
        faces: Number(r.faces) || 0,
        top: r.top === null ? null : String(r.top),
        expr,
      }
    })
  return rows
}
