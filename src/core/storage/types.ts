/**
 * 存储层接口 —— 平台无关
 *
 * 三端各有一个实现：
 *   Web        → IndexedDB
 *   Capacitor  → @capacitor-community/sqlite
 *   Electron   → better-sqlite3
 *
 * 核心层只认这个接口，不认任何具体数据库。
 */

/** 一条待同步记录在本地库里的状态 */
export type SyncState = 'pending' | 'syncing' | 'synced' | 'failed'

/** outbox 条目 —— 所有需要回传服务端的数据都先落这里 */
export interface OutboxItem<T = unknown> {
  /**
   * 幂等键（UUID）。**必须由客户端生成**，服务端按它去重。
   * 没有它，网络抖动导致的重试会把同一条数据重复上报。
   */
  clientId: string
  /** 记录类型，服务端据此路由到不同处理逻辑 */
  kind: 'recognition' | 'stats' | 'userAction'
  /** 业务载荷 */
  payload: T
  state: SyncState
  /** 已尝试次数，用于指数退避 */
  attempts: number
  /** 下次可尝试时间（epoch ms） */
  nextAttemptAt: number
  createdAt: number
  /** 最近一次失败原因，便于诊断 */
  lastError?: string
}

/** 本地识别历史（离线可查） */
export interface HistoryRecord {
  id: string
  createdAt: number
  sourceKind: 'image' | 'video' | 'camera' | 'cascade'
  dominant: string
  confidence: number
  /** 图片缩略图 dataURL（可选；摄像头/视频不留帧） */
  thumbnail?: string
  /**
   * 这一次识别里检出的人脸数（图片=那张图里的人脸数；摄像头/视频=这一次记录对应
   * 的那一帧/那一段的人脸数）。**三个写入方（ImageWorkspace/CameraView/VideoView）
   * 口径必须一致**，否则「检出人脸」总数没意义。
   *
   * ⚠️ 这是**可选**字段：老记录（task-57 之前写入）没有它，从 IndexedDB 读出来是
   * `undefined`，**不是 0**。展示层必须按「—」处理（信息缺失），不许当成 0 混进计数/平均。
   * 只加可选字段不用升 `DB_VERSION`（见 schema.ts 文件头第 3 条）。
   */
  faces?: number
  synced: boolean
}

/** 存储层统一接口 */
export interface LocalStore {
  /** 打开/建库，幂等 */
  open(): Promise<void>
  close(): Promise<void>

  /** 历史记录 */
  addHistory(record: HistoryRecord): Promise<void>
  listHistory(limit?: number, offset?: number): Promise<HistoryRecord[]>
  countHistory(): Promise<number>
  clearHistory(): Promise<void>

  /** outbox */
  enqueue(item: OutboxItem): Promise<void>
  /** 取出当前可发送的条目（state=pending/failed 且 nextAttemptAt <= now） */
  takeSendable(now: number, limit: number): Promise<OutboxItem[]>
  markSyncing(clientIds: string[]): Promise<void>
  markSynced(clientIds: string[]): Promise<void>
  markFailed(clientId: string, error: string, nextAttemptAt: number): Promise<void>
  /**
   * 永久丢弃：服务端明确拒收，或数据本身无法修复 —— 这条**永远不会成功**，留着没有意义。
   *
   * 与 `markSynced` 的区别只在语义（那个是「服务端已接收」，这个是「不可能成功」）；
   * 对本地库来说是同一件事：**物理删除**。两条路径都必须真删，
   * 否则本地库只增不减（ADR-004 §6 / 用户 m07096）。
   */
  discard(clientIds: string[]): Promise<void>
  countPending(): Promise<number>

  /** 简单键值缓存（登录态、设置等） */
  getKV<T>(key: string): Promise<T | null>
  setKV<T>(key: string, value: T): Promise<void>
}

/** 生成幂等键 —— 各处统一走这里，别自己拼字符串 */
export function newClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // 兜底：非安全上下文下 randomUUID 可能不存在
  return `cid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
