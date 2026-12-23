/**
 * IndexedDB 实现 —— Web 端的 LocalStore
 *
 * ── 三端共用同一个接口，只换实现 ──
 *   Web        → 本文件（IndexedDB）
 *   Capacitor  → @capacitor-community/sqlite（Android APK）
 *   Electron   → better-sqlite3（桌面 EXE）
 * 换实现时**不改 `LocalStore` 接口**，只换 `platform/` 里注入的实例。
 * 本文件是唯一直接用浏览器 `indexedDB` 的存储文件，核心层其它地方不许碰这个 API。
 *
 * ── 设计要点（对应 ADR-004 的六条硬约束）──
 * ① 幂等键即主键：outbox 的 keyPath = `clientId`，重试用 `put` 覆盖同一行，不产生重复。
 * ② 取件规则集中在 `takeSendable`：state ∈ {pending, failed} 且 nextAttemptAt <= now，
 *    按 createdAt 升序（先落后发，保证服务端看到的顺序和用户操作顺序一致），最多 limit 条。
 * ③ `markSynced` = **物理删除**（用户 m07096「离线数据上传之后记得给人家清除了」）。
 *    不是标记 synced 留着 —— 那样本地库只增不减，用一个月就是个垃圾堆。
 * ④ `markFailed` 记 attempts+1 / lastError / state='failed' / nextAttemptAt。
 * ⑤ `open()` 幂等；`close()` 后新操作给出可捕获的错误，**不产生 unhandledrejection**。
 * ⑥ 所有方法立刻返回 Promise，不做同步长任务；事务全部挂 onerror + onabort，
 *    绝不允许出现「Promise 永久挂起」（IndexedDB 最经典的坑：漏了 onabort 就永远等下去）。
 *
 * ── 隐私边界（1.x 备忘录「五条绝对不能碰」，继续遵守）──
 * 历史记录只存 `HistoryRecord` 现有字段，**不存 128 维人脸特征、不存姓名**。
 * 人脸特征只在内存、刷新即清空（ADR-004 第 5 条）。往这里加字段前先读一遍 ADR-004。
 */

import type { HistoryRecord, LocalStore, OutboxItem, SyncState } from './types'
import {
  DB_NAME,
  DB_VERSION,
  HISTORY_CREATED_AT_INDEX,
  MAX_HISTORY_RECORDS,
  OUTBOX_CREATED_AT_INDEX,
  OUTBOX_STATE_INDEX,
  STORE_HISTORY,
  STORE_KV,
  STORE_OUTBOX,
  migrate,
} from './schema'
import type { KVRecord } from './schema'

/** 事务失败时兜底用的错误构造 —— 保证抛出来的永远是 Error，不是 DOMException 或裸字符串 */
function toError(err: unknown): Error {
  if (err instanceof Error) return err
  if (typeof err === 'string') return new Error(err)
  return new Error(String(err))
}

function requestError(err: DOMException | null, fallback: string): Error {
  if (!err) return new Error(fallback)
  return new Error(`${fallback}：${err.name} ${err.message}`)
}

/** 把 IDBRequest 包成 Promise —— 两个回调都挂上，缺一个就可能永久挂起 */
function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(requestError(req.error, 'IndexedDB 请求失败'))
  })
}

export class IndexedDBStore implements LocalStore {
  private db: IDBDatabase | null = null
  /** 正在进行的 open()，并发调用共享同一个 Promise，避免开两个连接 */
  private opening: Promise<void> | null = null

  // ────────────────────────────── 生命周期 ──────────────────────────────

  /**
   * 打开（必要时建库升级），**幂等**：连着调 N 次只会真的开一次。
   * close() 之后可以再 open()，会重新建立连接（不是重新建库）。
   */
  open(): Promise<void> {
    if (this.db) return Promise.resolve()
    if (this.opening) return this.opening
    if (typeof indexedDB === 'undefined') {
      return this.guard(
        Promise.reject(
          new Error('当前环境没有 indexedDB —— Web 端才用 IndexedDBStore；APK/EXE 请换 SQLite 实现'),
        ),
      )
    }

    const p = new Promise<void>((resolve, reject) => {
      let req: IDBOpenDBRequest
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION)
      } catch (err) {
        reject(toError(err))
        return
      }

      req.onupgradeneeded = () => {
        // 只在版本变化时触发：建 store / 索引，或做数据搬迁。见 schema.ts 文件头。
        migrate(req.result)
      }

      req.onsuccess = () => {
        const db = req.result
        // 另一个标签页要升级版本时，本页必须让路，否则两边都卡住
        db.onversionchange = () => {
          db.close()
          if (this.db === db) this.db = null
        }
        // 连接被浏览器单方面关掉（清站点数据 / 磁盘压力）——如实置空，后续操作会给出明确错误
        db.onclose = () => {
          if (this.db === db) this.db = null
        }
        this.db = db
        resolve()
      }

      req.onerror = () => reject(requestError(req.error, `打开 IndexedDB「${DB_NAME}」失败`))

      // 被旧标签页挡着升级：**不是错误**，等它让路即可。
      // 这里若 reject，用户会永久卡在「存储初始化失败」——1.x 的教训是不许静默，但也不许误报。
      req.onblocked = () => {
        /* 有意留空：等旧页面的 onversionchange 关闭连接后，onsuccess 自然会来 */
      }
    })

    this.opening = this.guard(p)
    void this.opening.then(
      () => {
        this.opening = null
      },
      () => {
        this.opening = null
      },
    )
    return this.opening
  }

  /**
   * 关闭连接。
   * - 已在途的事务：IndexedDB 的规矩是 `close()` 会等它们跑完，正常 resolve。
   * - close() 之后**新发起**的操作：立刻返回一个可捕获的 Error，不静默、不挂起。
   */
  close(): Promise<void> {
    const db = this.db
    this.db = null
    if (!db) return Promise.resolve()
    try {
      db.close()
    } catch {
      /* 已经关过了，无所谓 */
    }
    return Promise.resolve()
  }

  // ────────────────────────────── 历史记录 ──────────────────────────────

  /** 追加一条历史；超过 MAX_HISTORY_RECORDS 时淘汰最旧的（ADR-004 第 6 条：本地不许无限增长） */
  addHistory(record: HistoryRecord): Promise<void> {
    return this.withTx([STORE_HISTORY], 'readwrite', (tx) => {
      return new Promise<void>((resolve, reject) => {
        const store = tx.objectStore(STORE_HISTORY)
        store.put(record)

        const countReq = store.count()
        countReq.onsuccess = () => {
          const excess = countReq.result - MAX_HISTORY_RECORDS
          if (excess <= 0) {
            resolve()
            return
          }
          // 从最旧的开始删，直到不超过上限。逐条 delete 而不是 clear —— clear 会把新记录也删掉。
          let remaining = excess
          const cursorReq = store.index(HISTORY_CREATED_AT_INDEX).openCursor() // 升序 = 最旧在前
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result
            if (!cursor || remaining <= 0) {
              resolve()
              return
            }
            cursor.delete()
            remaining -= 1
            if (remaining <= 0) {
              resolve()
              return
            }
            cursor.continue()
          }
          cursorReq.onerror = () => reject(requestError(cursorReq.error, '淘汰旧历史失败'))
        }
        countReq.onerror = () => reject(requestError(countReq.error, '统计历史条数失败'))
      })
    })
  }

  /**
   * 分页读取历史。
   * **顺序契约：createdAt 降序（最新的在前）** —— 历史列表是给人看的，新的该在顶上。
   * 趋势图 / CSV 需要时间升序时自行 `reverse()`（或拿到全量后按 createdAt 排），别指望这里补。
   */
  listHistory(limit?: number, offset = 0): Promise<HistoryRecord[]> {
    if (limit !== undefined && limit <= 0) return Promise.resolve([])
    return this.withTx([STORE_HISTORY], 'readonly', (tx) => {
      return new Promise<HistoryRecord[]>((resolve, reject) => {
        const index = tx.objectStore(STORE_HISTORY).index(HISTORY_CREATED_AT_INDEX)
        const out: HistoryRecord[] = []
        const cap = limit === undefined ? Number.POSITIVE_INFINITY : limit
        const skip = Math.max(0, offset)
        let skipped = 0
        const req = index.openCursor(null, 'prev') // 降序
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) {
            resolve(out)
            return
          }
          if (skipped < skip) {
            skipped += 1
            cursor.continue()
            return
          }
          out.push(cursor.value as HistoryRecord)
          if (out.length >= cap) {
            resolve(out)
            return
          }
          cursor.continue()
        }
        req.onerror = () => reject(requestError(req.error, '读取历史失败'))
      })
    })
  }

  countHistory(): Promise<number> {
    return this.withTx([STORE_HISTORY], 'readonly', (tx) =>
      requestToPromise(tx.objectStore(STORE_HISTORY).count()),
    )
  }

  clearHistory(): Promise<void> {
    return this.withTx([STORE_HISTORY], 'readwrite', (tx) =>
      requestToPromise(tx.objectStore(STORE_HISTORY).clear()),
    )
  }

  // ─────────────────────────────── outbox ───────────────────────────────

  /**
   * 入队。
   * 主键是 `clientId`，所以同一条记录重入队 = **覆盖**而不是新增 —— 这正是「重试不产生重复行」的保证。
   */
  enqueue(item: OutboxItem): Promise<void> {
    if (!item || typeof item.clientId !== 'string' || item.clientId.length === 0) {
      return this.guard(
        Promise.reject(new Error('enqueue 需要非空的 clientId（幂等键），否则服务端无法去重')),
      )
    }
    const normalized: OutboxItem = {
      ...item,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      nextAttemptAt: Number.isFinite(item.nextAttemptAt) ? item.nextAttemptAt : 0,
      attempts: Number.isFinite(item.attempts) ? item.attempts : 0,
    }
    // 注意：body 直接返回 void，**不要**在 withTx(...) 后面接 .then() ——
    // .then() 会产生一个派生的、没有 guard 的新 Promise，未 await 时照样冒 unhandledrejection。
    return this.withTx([STORE_OUTBOX], 'readwrite', async (tx) => {
      await requestToPromise(tx.objectStore(STORE_OUTBOX).put(normalized))
    })
  }

  /**
   * 取出当前可发送的条目：state ∈ {pending, failed} 且 nextAttemptAt <= now，
   * 按 createdAt **升序**（先产生先上报），最多 limit 条。
   * `syncing` 不会被取到 —— 否则同一批会被重复上报（幂等键能兜住数据，但浪费带宽）。
   */
  takeSendable(now: number, limit: number): Promise<OutboxItem[]> {
    if (!Number.isFinite(limit) || limit <= 0) return Promise.resolve([])
    return this.withTx([STORE_OUTBOX], 'readonly', (tx) => {
      return new Promise<OutboxItem[]>((resolve, reject) => {
        const out: OutboxItem[] = []
        const index = tx.objectStore(STORE_OUTBOX).index(OUTBOX_CREATED_AT_INDEX)
        const req = index.openCursor() // 升序
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) {
            resolve(out)
            return
          }
          const item = cursor.value as OutboxItem
          const sendableState = item.state === 'pending' || item.state === 'failed'
          if (sendableState && item.nextAttemptAt <= now) {
            out.push(item)
            if (out.length >= limit) {
              resolve(out)
              return
            }
          }
          cursor.continue()
        }
        req.onerror = () => reject(requestError(req.error, '取待发送条目失败'))
      })
    })
  }

  /** 标记为「正在发送」——被取走后到结果回来之前，不该被第二批重复取走 */
  markSyncing(clientIds: string[]): Promise<void> {
    if (clientIds.length === 0) return Promise.resolve()
    return this.withTx([STORE_OUTBOX], 'readwrite', (tx) =>
      this.mutateEach(tx, clientIds, (item) => ({ ...item, state: 'syncing' })),
    )
  }

  /**
   * 服务端确认接收 → **物理删除本地条目**（ADR-004 硬约束 6 / 用户 m07096 原话）。
   * 别改成 `state='synced'` 留在库里：本地库必须收敛，不能单调增长。
   */
  markSynced(clientIds: string[]): Promise<void> {
    return this.deleteOutbox(clientIds, '删除已同步条目失败')
  }

  /**
   * 永久丢弃（服务端拒收 / 数据不可修复）—— 与 `markSynced` 同样是**物理删除**。
   * 语义不同（那个是「已接收」，这个是「不可能成功」），但对本地库的要求一致：必须真删。
   * 早期实现把它做成 `markFailed(..., Number.MAX_SAFE_INTEGER)`，等于把条目永久钉在库里：
   * 既不收敛，又让 countPending() 永远归不了零（UI 会一直显示「待上传 N 条」却永远传不上去）。
   */
  discard(clientIds: string[]): Promise<void> {
    return this.deleteOutbox(clientIds, '丢弃拒收条目失败')
  }

  /**
   * 记一次失败：attempts+1、写 lastError、state='failed'、写下次可尝试时间。
   * 条目已经不在库里（比如它其实同步成功、已被 markSynced 删除）→ 什么都不做，**不复活**。
   */
  markFailed(clientId: string, error: string, nextAttemptAt: number): Promise<void> {
    return this.withTx([STORE_OUTBOX], 'readwrite', (tx) => {
      return new Promise<void>((resolve, reject) => {
        const store = tx.objectStore(STORE_OUTBOX)
        const getReq = store.get(clientId)
        getReq.onsuccess = () => {
          const current = getReq.result as OutboxItem | undefined
          if (!current) {
            resolve()
            return
          }
          const next: OutboxItem = {
            ...current,
            state: 'failed',
            attempts: current.attempts + 1,
            lastError: error,
            nextAttemptAt,
          }
          const putReq = store.put(next)
          putReq.onsuccess = () => resolve()
          putReq.onerror = () => reject(requestError(putReq.error, '写入失败状态失败'))
        }
        getReq.onerror = () => reject(requestError(getReq.error, '读取待标记条目失败'))
      })
    })
  }

  /**
   * **仍未同步完成**的条数 = pending + syncing + failed。
   * 供 UI 显示「待上传 N 条」——failed（等退避重试）也算待上传，否则界面会骗用户「都传完了」。
   * 注意：`synced` 的条目在这里不存在（`markSynced` 是删除，不是改状态）。
   */
  countPending(): Promise<number> {
    return this.withTx([STORE_OUTBOX], 'readonly', (tx) => {
      return new Promise<number>((resolve, reject) => {
        const index = tx.objectStore(STORE_OUTBOX).index(OUTBOX_STATE_INDEX)
        const states: SyncState[] = ['pending', 'syncing', 'failed']
        let total = 0
        let i = 0
        const step = (): void => {
          if (i >= states.length) {
            resolve(total)
            return
          }
          const state = states[i]
          i += 1
          const req = index.count(IDBKeyRange.only(state))
          req.onsuccess = () => {
            total += req.result
            step()
          }
          req.onerror = () => reject(requestError(req.error, '统计待上传条数失败'))
        }
        step()
      })
    })
  }

  // ─────────────────────────────── 键值 ───────────────────────────────

  getKV<T>(key: string): Promise<T | null> {
    return this.withTx<T | null>([STORE_KV], 'readonly', async (tx) => {
      const rec = await requestToPromise(tx.objectStore(STORE_KV).get(key))
      const row = rec as KVRecord | undefined
      return row === undefined ? null : (row.value as T)
    })
  }

  setKV<T>(key: string, value: T): Promise<void> {
    const row: KVRecord = { key, value }
    return this.withTx([STORE_KV], 'readwrite', async (tx) => {
      await requestToPromise(tx.objectStore(STORE_KV).put(row))
    })
  }

  // ────────────────────────────── 内部工具 ──────────────────────────────

  /**
   * 挂一个空 catch：保证**任何路径都不会冒出 unhandledrejection**
   * （尤其是 close() 之后调用方没 await 的那些操作）。
   * 调用方拿到的还是原 Promise，`await` / `.catch` 照样能拿到错误 —— 不是吞错。
   */
  private guard<T>(p: Promise<T>): Promise<T> {
    void p.catch(() => {
      /* 调用方自行处理；这里只为阻止 unhandledrejection 上报 */
    })
    return p
  }

  /**
   * 开一个事务并把 body 的结果带出来。
   * 三个结束事件全挂：`oncomplete` 成功、`onerror` 失败、`onabort` 中止。
   * **少挂任何一个都可能永久挂起**，这是 IndexedDB 最容易踩的坑，也是本文件的核心纪律。
   * body 抛错（含同步抛错）→ 主动 abort 并立刻 reject，不等 onabort（极端情况下它可能不来）。
   */
  private withTx<T>(
    names: string[],
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    const db = this.db
    if (!db) {
      return this.guard(
        Promise.reject(
          new Error('LocalStore 未 open() 或已 close() —— 请先 await store.open() 再操作'),
        ),
      )
    }

    let tx: IDBTransaction
    try {
      tx = db.transaction(names, mode)
    } catch (err) {
      return this.guard(Promise.reject(toError(err)))
    }

    const p = new Promise<T>((resolve, reject) => {
      let result: T | undefined
      let bodyError: Error | null = null
      let settled = false
      const settle = (fn: () => void): void => {
        if (settled) return
        settled = true
        fn()
      }

      tx.oncomplete = () => settle(() => resolve(result as T))
      tx.onerror = () => settle(() => reject(bodyError ?? requestError(tx.error, 'IndexedDB 事务失败')))
      tx.onabort = () => settle(() => reject(bodyError ?? requestError(tx.error, 'IndexedDB 事务被中止')))

      Promise.resolve()
        .then(() => body(tx))
        .then(
          (value) => {
            result = value
          },
          (err: unknown) => {
            bodyError = toError(err)
            try {
              tx.abort()
            } catch {
              /* 事务可能已经结束，忽略 */
            }
            settle(() => reject(bodyError as Error))
          },
        )
    })

    return this.guard(p)
  }

  /**
   * 从 outbox 物理删除一批条目 —— `markSynced` 与 `discard` 共用。
   * 条目不存在（已删/从没写进去）不算错误：delete 对不存在的 key 就是 no-op，天然幂等。
   */
  private deleteOutbox(clientIds: string[], failMsg: string): Promise<void> {
    if (clientIds.length === 0) return Promise.resolve()
    return this.withTx([STORE_OUTBOX], 'readwrite', (tx) => {
      return new Promise<void>((resolve, reject) => {
        const store = tx.objectStore(STORE_OUTBOX)
        let i = 0
        const step = (): void => {
          if (i >= clientIds.length) {
            resolve()
            return
          }
          const req = store.delete(clientIds[i])
          i += 1
          req.onsuccess = () => step()
          req.onerror = () => reject(requestError(req.error, failMsg))
        }
        step()
      })
    })
  }

  /** 对一批 clientId 逐个「读出→改写→写回」；条目不存在就跳过 */
  private mutateEach(    tx: IDBTransaction,
    clientIds: string[],
    map: (item: OutboxItem) => OutboxItem,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const store = tx.objectStore(STORE_OUTBOX)
      let i = 0
      const step = (): void => {
        if (i >= clientIds.length) {
          resolve()
          return
        }
        const id = clientIds[i]
        i += 1
        const getReq = store.get(id)
        getReq.onsuccess = () => {
          const current = getReq.result as OutboxItem | undefined
          if (!current) {
            step()
            return
          }
          const putReq = store.put(map(current))
          putReq.onsuccess = () => step()
          putReq.onerror = () => reject(requestError(putReq.error, '更新条目状态失败'))
        }
        getReq.onerror = () => reject(requestError(getReq.error, '读取条目失败'))
      }
      step()
    })
  }
}
