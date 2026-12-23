/**
 * 上报与游客门槛 —— 本服务最容易做错的两块。
 *
 * ── 幂等（本文件的核心）─────────────────────────────────────
 * 客户端是 outbox 模式：离线先落本地，联网再推，推成功才删本地。所以
 * **网络抖动导致重复上报是常态，不是异常**。两条硬要求：
 *   ① 同一个 clientId 重复上报**只能有一行**；
 *   ② 重复上报要回 `{ok:true, duplicate:true}` —— 这是**幂等成功**，不是拒收。
 *      写成 ok:false 的话客户端会一直重试，本地库永远不收敛（用户明确要求过收敛）。
 *
 * 为什么不能只靠唯一索引：索引只能让第二次 **抛错**，而我们需要「安静地当作成功」。
 * 也不能「先查再插」：查与插之间就是竞态窗口，5 个并发请求会一起通过检查。
 * 正解是 `INSERT OR IGNORE` 之后**看 changes**：
 *   changes === 1 → 真的插进去了，可以接着写 expr_items；
 *   changes === 0 → 被别人先插了，直接回 duplicate，**绝不能再写 expr_items**
 *                   （否则表情分布会被重复计数，这个错比多一行更难发现）。
 * 注意 `lastInsertRowid` 在 ignore 时**会回上一个值**，拿它判断是否插入是错的 —— 已实测。
 */

import { EMOTION_KEYS } from './emotions.mjs'

/** 已知的会话模式；未知值不丢，但会规整成短 slug，避免脏字符串进聚合分组 */
const KIND_WHITELIST = new Set(['image', 'video', 'camera', 'batch'])

/**
 * 与 1.x 共享同一份 SQLite 库时的 kind 归一（2026-12-18）。
 *
 * 2.0 前端现在上报的 kind 只有 image / video / camera（见各 view 的 sourceKind），
 * 都在 1.x 白名单 `['image','batch','camera','video']` 内。但历史遗留的本地 IndexedDB
 * 记录里 sourceKind 类型还含 `'cascade'`（storage/types.ts），这些旧记录联网补传时
 * 可能带 kind=cascade 进来。1.x 的 apiReport 会用白名单把非四类的 kind 直接 **400 拒掉**
 * （server-app.js:377），而 cascade 本就是「图片页换了套引擎」的同义（路由 /cascade 已重定向到 /image，
 * router/index.ts:27），语义上归 image 最诚实。所以这里提前把它规整成 image，
 * 让 1.x 与 2.0 看到的是同一个口径，而不是让补传的旧记录在 1.x 那头被拒。
 */
const KIND_ALIASES = { cascade: 'image' }

function normalizeKind(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (KIND_ALIASES[s]) return KIND_ALIASES[s]
  if (KIND_WHITELIST.has(s)) return s
  if (/^[a-z0-9_-]{1,24}$/.test(s)) return s
  return 'unknown'
}

/** 有限数值或 null（0 是合法值，不能因为 falsy 就丢掉） */
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/* ── 数值钳制（2.0 重写时丢掉的 1.x 钳制，须补回）──────────────
 * 依据：1.x 线上 `server-app.js:379-393`（只读参考；`face-expression-system/` 是永久红线，不修改）。
 * 这些字段是从**不可信客户端**来的，直接进库会让管理台聚合/图表出现
 * 越界脏值（topVal>1、faces 天文数字、expr 计数爆表）。钳制到与 1.x 一致的范围，
 * 且**不改变语义**：null 表示「没报」，0 是合法边界值（如置信度 0、无耗时 0），
 * 不能因为 falsy 就把 0 丢掉 —— 现有 numOrNull 已保证 0 不被丢，保留它。
 */

/** 0~1 的置信度。1.x: `Math.max(0, Math.min(1, Number(body.topVal)))`。 */
function clampTopVal(v) {
  const n = numOrNull(v)
  if (n === null) return null
  return Math.max(0, Math.min(1, n))
}

/** 0~100000 的整数（人脸数 / 表情计数上界）。1.x: `Math.max(0, Math.min(100000, …))`。 */
function clampCount(v, { round = false } = {}) {
  const n = numOrNull(v)
  if (n === null) return null
  const cn = round ? Math.round(n) : n
  return Math.max(0, Math.min(100000, cn))
}

/** >= 0 的整数（毫秒耗时）。1.x: `Math.max(0, Math.round(Number(body.costMs)))`。 */
function clampNonNegInt(v) {
  const n = numOrNull(v)
  if (n === null) return null
  return Math.max(0, Math.round(n))
}

/**
 * 写入一次上报。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{clientId:string, kind?:string, faces?:number, top?:string, topVal?:number,
 *          costMs?:number, durMs?:number, client?:string, expr?:Record<string,number>,
 *          userId?:number|null}} input
 * @returns {{ok:true, id:number|null, duplicate:boolean}}
 */
export function insertReport(db, input) {
  const clientId = String(input.clientId)
  const at = Date.now()
  const kind = normalizeKind(input.kind)
  const faces = clampCount(input.faces, { round: true }) ?? 0

  // top 只接受七类之一 —— 否则管理台的表情分布里会出现「未分类的脏键」，
  // 而分布图是按 name 分组的，脏键会让那个图永远对不上总数。
  const top = typeof input.top === 'string' && EMOTION_KEYS.includes(input.top) ? input.top : null
  const topVal = clampTopVal(input.topVal)
  const costMs = clampNonNegInt(input.costMs)
  const durMs = clampNonNegInt(input.durMs)
  // client：没有值域白名单（1.x 是 `/^[A-Za-z0-9_-]{6,40}$/`），2.0 是新客户端、值域未定，
  // 收紧会让现有调用静默变 null，所以只做长度截断防超长字符串撑爆。
  // 将来要收（比如限定 6~40 位标识）就改这一行 —— 1.x 的做法留在注释里作对照。
  const client = typeof input.client === 'string' ? input.client.slice(0, 128) : null
  const userId = Number.isInteger(input.userId) ? input.userId : null

  const ins = db.prepare(
    `INSERT OR IGNORE INTO sessions
       (at, kind, faces, "top", top_val, cost_ms, dur_ms, client, user_id, client_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const r = ins.run(at, kind, faces, top, topVal, costMs, durMs, client, userId, clientId)

  // ★ 判据是 changes，不是 lastInsertRowid
  if (Number(r.changes) === 0) return { ok: true, id: null, duplicate: true }

  const sid = Number(r.lastInsertRowid)
  const expr = input.expr && typeof input.expr === 'object' ? input.expr : null
  if (expr) {
    const insItem = db.prepare('INSERT INTO expr_items (session_id, name, count) VALUES (?, ?, ?)')
    for (const key of EMOTION_KEYS) {
      // 只写七类规范键：既不漏键（下游 GROUP BY 才不会缺项），也不让外部塞任意键进来
      const n = numOrNull(expr[key])
      if (n === null) continue
      // 钳到 [0, 100000] 取整，与 1.x `expr[k] = Math.min(100000, Math.round(v))` 一致
      // （1.x 还要求 v > 0 才写，但 2.0 语义是「0 也合法」，保留 0 用 clampCount 落 0）。
      insItem.run(sid, key, clampCount(n, { round: true }))
    }
  }
  return { ok: true, id: sid, duplicate: false }
}

/**
 * 游客体验消费。**首次 ok:true，第二次 ok:false + reason:'used'**（用户已定：只能体验 1 次）。
 *
 * 这里用 INSERT OR IGNORE + changes，理由与上报完全一样：
 * 前端可能并发点两次，先查再插会让两次都通过。
 * 与 1.x 的差别：1.x 用的是 `ON CONFLICT DO UPDATE SET at=excluded.at`（刷新时间戳、永远 ok）。
 * 那个写法**表达的是「记录最后一次尝试」**，不是「只能一次」，照抄会直接违背用户决定。
 */
export function consumeGuestTrial(db, gid) {
  const r = db.prepare('INSERT OR IGNORE INTO guest_trials (gid, at) VALUES (?, ?)').run(gid, Date.now())
  return Number(r.changes) === 1
}

export function guestUsed(db, gid) {
  const row = db.prepare('SELECT 1 AS one FROM guest_trials WHERE gid = ?').get(gid)
  return Boolean(row)
}
