/**
 * IndexedDB schema —— 库名 / 版本 / objectStore / 索引，集中放这里
 *
 * 为什么要单独一个文件：库名与版本号散落在实现里，升级时最容易漏改一处。
 * 1.x 的教训（WORKORDER 红线）：Service Worker 的 `CACHE_VERSION` 与资源 `?v=` 没同步升，
 * 用户拿到的是旧缓存 —— 版本号这种「两边都要改」的东西，必须只有一个真相来源。
 *
 * ── 升级时怎么办（IndexedDB 特有的规矩，别拍脑袋）──
 * 1. **改结构**（加/删 objectStore、加/删索引、改 keyPath）→ `DB_VERSION + 1`，
 *    并在 `migrate()` 里补上对应分支。老库会带着数据走 `onupgradeneeded`，**不许删库重建**
 *    （用户历史记录会丢，违反 ADR-004「离线不丢数据」）。
 * 2. **改字段语义**（不是加字段，是同一个 key 换了含义）→ 同样要升版本 + 在 migrate 里搬迁数据。
 * 3. **只加可选字段** → 不用升版本：IndexedDB 存的是结构化克隆对象，旧行读出来该字段就是 undefined。
 *    例如 outbox 的 `syncingAt` 就是这么加的。
 * 4. **升级被别的标签页挡住**：新版页面会收到 `onblocked`，旧页面收到 `db.onversionchange`。
 *    store 里已经给旧页面挂上「自己关库」的处理，所以 onblocked 不需要报错 —— 等它让路即可。
 *    绝对不能把 onblocked 当成错误直接 reject，否则用户永远卡在「升级失败」。
 * 5. 降级（用户装回旧版本）IndexedDB 会拒绝打开（VersionError）—— Web 上无解，
 *    只能靠 store 把错误如实抛出来，别静默。
 */

/** 库名。改它 = 换一个全新的库，老数据不会跟过来 —— 除非真的想弃库，否则只改 DB_VERSION。 */
export const DB_NAME = 'qianyanwanhua-2.0'

/**
 * schema 版本。**加/删/改 store 或索引必须 +1**，见文件头第 1、2 条。
 * 1 = 初始版本：outbox / history / kv 三个 store。
 */
export const DB_VERSION = 1

/** outbox（发件箱）：所有要回传服务端的数据先落这里 */
export const STORE_OUTBOX = 'outbox'
/** 本地识别历史：离线可查，有上限（ADR-004 第 6 条） */
export const STORE_HISTORY = 'history'
/** 简单键值：登录态、设置、诊断日志 */
export const STORE_KV = 'kv'

/** outbox 按创建时间取件（takeSendable 的排序依据） */
export const OUTBOX_CREATED_AT_INDEX = 'by_createdAt'
/** outbox 按状态计数/排查用 */
export const OUTBOX_STATE_INDEX = 'by_state'
/** history 按创建时间分页（listHistory 的排序依据） */
export const HISTORY_CREATED_AT_INDEX = 'by_createdAt'

/**
 * 历史记录条数上限。超过就淘汰最旧的。
 * 取值沿用 1.x 的 `TREND_MAX = 300`（face-expression-system-exp/js/config.js:56）——
 * 那边趋势数组也是 `while (trendData.length > TREND_MAX) trendData.shift()`，
 * 2.0 与 1.x 保持同一个量级，用户不会觉得「怎么历史突然短了」。
 */
export const MAX_HISTORY_RECORDS = 300

/** kv 表里的一行 */
export interface KVRecord {
  key: string
  value: unknown
}

/**
 * 建库/升级。
 *
 * 写成「缺什么建什么」而不是「switch (oldVersion)」，是为了将来加 v2 分支时不用回头改这里，
 * 但**语义变化的搬迁必须按 oldVersion 分支写**（见文件头第 2 条），不能靠 contains 判断糊过去。
 */
export function migrate(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
    // keyPath = clientId：幂等键即主键，重试 put 同一条不会产生第二行（ADR-004 硬约束 1）
    const outbox = db.createObjectStore(STORE_OUTBOX, { keyPath: 'clientId' })
    outbox.createIndex(OUTBOX_CREATED_AT_INDEX, 'createdAt', { unique: false })
    outbox.createIndex(OUTBOX_STATE_INDEX, 'state', { unique: false })
  }

  if (!db.objectStoreNames.contains(STORE_HISTORY)) {
    const history = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' })
    history.createIndex(HISTORY_CREATED_AT_INDEX, 'createdAt', { unique: false })
  }

  if (!db.objectStoreNames.contains(STORE_KV)) {
    db.createObjectStore(STORE_KV, { keyPath: 'key' })
  }
}
