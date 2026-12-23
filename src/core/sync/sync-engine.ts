/**
 * 同步引擎（outbox 模式）—— 纯 TS，零 DOM 依赖
 *
 * 用户 2026-11-23 的需求原话：
 *   「做成离线时数据暂存在本地，下次联网的时候上传，因为我们要做后台账号管理」
 *   「离线数据上传之后记得给人家清除了，不然越积越多就搞笑了」
 *
 * 所以本模块有两条不可动摇的规则：
 *   ① 离线不丢数据：识别结果先落本地 + 入 outbox，UI 立刻可用，不等网络。
 *   ② 上传成功就删除：服务端确认接收的那批条目**从 outbox 删掉**，
 *      不是标记成 synced 留着。本地库大小必须收敛，不能单调增长。
 */

import type { LocalStore, OutboxItem } from '../storage/types'

/** 推送结果 —— 传输层只回这三态，不要自己发明第四种 */
export interface PushResult {
  /** 服务端确认接收的 clientId 列表 */
  accepted: string[]
  /** 服务端明确拒收的 clientId → 原因（这类不再重试，直接丢弃并记录） */
  rejected: Array<{ clientId: string; reason: string }>
}

/** 传输层 —— Web 用 fetch，APK/EXE 各自实现，核心层不关心 */
export interface SyncTransport {
  push(items: OutboxItem[]): Promise<PushResult>
}

/** 网络状态来源 —— 由平台层注入（Web 用 navigator.onLine + online/offline 事件） */
export interface NetworkMonitor {
  isOnline(): boolean
  /** 注册「重新可用」回调，返回取消订阅函数 */
  onOnline(cb: () => void): () => void
}

export interface SyncEngineOptions {
  store: LocalStore
  transport: SyncTransport
  network: NetworkMonitor
  /** 每批最多推多少条，默认 50 */
  batchSize?: number
  /** 退避基数（ms），默认 5s */
  backoffBaseMs?: number
  /** 退避上限（ms），默认 10 分钟 —— 上限是必须的，否则离线一整天后退避会算成几年 */
  backoffMaxMs?: number
  /**
   * 排空后待上传条数变化通知（`_pending` 更新后回调）。
   * UI 用它刷新「待上传 N 条」。不传就静默 —— 引擎自己照常跑。
   */
  onPendingChange?: (count: number) => void
}

const DEFAULT_BATCH_SIZE = 50
const DEFAULT_BACKOFF_BASE = 5_000
const DEFAULT_BACKOFF_MAX = 10 * 60 * 1000

/**
 * 拒收档案在本地 kv 里的 key。
 * 定位：**已结案的档案**，不是待发件箱 —— outbox 里只该有待处理的东西，
 * 这条约定别混：往 outbox 塞历史 = 本地库又变成只增不减。
 */
export const REJECT_LOG_KEY = 'outbox.rejectLog'

/** 档案最多留最近多少条。**日志自己也不许无限增长**（ADR-004 §6 对一切都成立）。 */
export const REJECT_LOG_MAX = 20

/** 一条拒收记录 */
export interface RejectLogEntry {
  clientId: string
  /** 记录类型；批次里找不到对应条目时为 'unknown'（不该发生，但不许因此丢档案） */
  kind: OutboxItem['kind'] | 'unknown'
  reason: string
  at: number
}

export class SyncEngine {
  private readonly store: LocalStore
  private readonly transport: SyncTransport
  private readonly network: NetworkMonitor
  private readonly batchSize: number
  private readonly backoffBase: number
  private readonly backoffMax: number
  private readonly onPendingChange?: (count: number) => void

  private running = false
  private unsubscribe: (() => void) | null = null
  /** 最近一次排空的结果，供 UI 显示「待上传 N 条」 */
  private _pending = 0

  constructor(options: SyncEngineOptions) {
    this.store = options.store
    this.transport = options.transport
    this.network = options.network
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
    this.backoffBase = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE
    this.backoffMax = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX
    this.onPendingChange = options.onPendingChange
  }

  get pending(): number {
    return this._pending
  }

  /** 更新 _pending 并通知监听者（不回调不抛，本地库不可用时也不崩） */
  private setPending(count: number): void {
    this._pending = count
    if (typeof this.onPendingChange === 'function') {
      try {
        this.onPendingChange(count)
      } catch {
        /* 监听者崩了不该影响引擎主流程 */
      }
    }
  }

  /** 启动：立刻试一次，并在网络恢复时自动重试 */
  start(): void {
    if (this.running) return
    this.running = true
    this.unsubscribe = this.network.onOnline(() => {
      void this.flush()
    })
    void this.flush()
  }

  stop(): void {
    this.running = false
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  /**
   * 排空 outbox。
   * 可重入安全（同一时刻只跑一趟），失败不抛错（同步失败不该让 UI 崩）。
   */
  async flush(): Promise<void> {
    if (!this.running) return
    if (!this.network.isOnline()) {
      this.setPending(await this.store.countPending())
      return
    }

    const batch = await this.store.takeSendable(Date.now(), this.batchSize)
    if (batch.length === 0) {
      this.setPending(await this.store.countPending())
      return
    }

    await this.store.markSyncing(batch.map((i) => i.clientId))

    let result: PushResult
    try {
      result = await this.transport.push(batch)
    } catch (err) {
      // 整批失败（网络抖动 / 服务端 5xx）→ 全部按可重试处理
      const reason = err instanceof Error ? err.message : String(err)
      await Promise.all(batch.map((item) => this.retryLater(item, reason)))
      this.setPending(await this.store.countPending())
      return
    }

    // ── ① 服务端确认接收 → **删除本地条目**（用户明确要求，别改成标记 synced）
    if (result.accepted.length > 0) {
      await this.store.markSynced(result.accepted)
    }

    // ── ② 服务端明确拒收 → 不再重试，**从 outbox 删除**，档案转存有界拒收日志
    //    早期实现是 markFailed(..., MAX_SAFE_INTEGER)：条目被永久钉在库里，
    //    既违反 ADR-004 §6（本地库必须收敛），又让 countPending() 永远归不了零
    //    —— UI 会一直显示「待上传 N 条」，而这 N 条永远传不上去。
    if (result.rejected.length > 0) {
      await this.discardRejected(batch, result.rejected)
    }

    // ── ③ 既没被接收也没被拒收的 → 下一轮再来（服务端可能限流只吃了一半）
    const handled = new Set([...result.accepted, ...result.rejected.map((r) => r.clientId)])
    const unhandled = batch.filter((i) => !handled.has(i.clientId))
    await Promise.all(unhandled.map((item) => this.retryLater(item, 'not acknowledged')))

    this.setPending(await this.store.countPending())

    // 还有剩的就接着推（分批推进，别一次全塞给服务端）
    if (handled.size > 0 && this._pending > 0) {
      await this.flush()
    }
  }

  /**
   * 指数退避 + 抖动。
   * 抖动是必须的：否则一万个客户端会在同一秒一起去打服务器（惊群）。
   */
  private async retryLater(item: OutboxItem, error: string): Promise<void> {
    const attempt = item.attempts + 1
    const raw = this.backoffBase * 2 ** (attempt - 1)
    const capped = Math.min(raw, this.backoffMax)
    const jitter = Math.random() * capped * 0.3
    await this.store.markFailed(item.clientId, error, Date.now() + capped + jitter)
  }

  /**
   * 服务端拒收 → outbox 删除 + 档案转存有界日志。
   *
   * 为什么不是直接删干净（方案 A）：拒收原因有真实诊断价值 ——
   * 将来管理台要回答「为什么这批设备一直传不上来」，答案就在这里。
   * 但档案**必须落在有界结构里**：日志自己无限增长，就等于把 outbox 的增长换了个地方发生。
   *
   * 顺序有讲究：**先写档案，后删条目**。
   * 反过来的话，delete 成功、写档案失败，这条拒收就彻底无从查证了；
   * 现在这个顺序最坏情况是「档案写了、条目没删掉」——下轮还会被拒一次、再记一条档案，
   * 难看但**不丢信息**，而且不会永久增长（下一轮仍会尝试删除）。
   */
  private async discardRejected(
    batch: OutboxItem[],
    rejected: Array<{ clientId: string; reason: string }>,
  ): Promise<void> {
    const kindOf = new Map(batch.map((i) => [i.clientId, i.kind]))
    const now = Date.now()

    let existing: RejectLogEntry[] = []
    try {
      const saved = await this.store.getKV<RejectLogEntry[]>(REJECT_LOG_KEY)
      if (Array.isArray(saved)) existing = saved
    } catch {
      // 读档案失败不该影响主流程：拒收本身还是要删掉，不能因为「日志读不出来」就把脏数据留着
      existing = []
    }

    const incoming: RejectLogEntry[] = rejected.map((r) => ({
      clientId: r.clientId,
      kind: kindOf.get(r.clientId) ?? 'unknown',
      reason: r.reason,
      at: now,
    }))
    // 新的在前，保留最近 REJECT_LOG_MAX 条。
    // 排序按 `at` 降序：同批 rejected 的 `at` 完全相同（同一个 `now`），
    // 而 `Array.prototype.sort` 是稳定的，于是**同批内保持服务端给的顺序**、新批次仍在前。
    // 这条不变式对读者重要：`rejectLog()[0]` 必须是最近发生的那个批次，
    // 排查时人才不会从列表末尾往回翻。
    const merged = [...incoming, ...existing].sort((a, b) => b.at - a.at).slice(0, REJECT_LOG_MAX)

    try {
      await this.store.setKV(REJECT_LOG_KEY, merged)
    } catch {
      // 档案写不进去（磁盘满 / 配额）也不能让条目留在 outbox 里 —— 收敛优先
    }

    await this.store.discard(rejected.map((r) => r.clientId))
  }

  /**
   * 读拒收档案 —— 有读取方，这份数据才不是死字段。
   * 管理台 / 诊断页用它回答「为什么一直传不上来」；没有它，`lastError` 那种
   * 「写进去没人读」的字段就是白写（1.x `--group-color` 的反面教材）。
   */
  async rejectLog(): Promise<RejectLogEntry[]> {
    try {
      const saved = await this.store.getKV<RejectLogEntry[]>(REJECT_LOG_KEY)
      return Array.isArray(saved) ? saved : []
    } catch {
      return []
    }
  }
}
