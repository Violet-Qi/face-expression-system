/**
 * 历史记录 store —— 本地库（IndexedDB）在应用里的唯一入口
 *
 * ── 为什么要有这一层 ──
 * `core/storage` 是纯 TS、不认识 Vue；`core/analysis` 是纯函数、也不认识 Vue。
 * 组件不该直接 new 一个 IndexedDBStore（那会开第二个连接、两处各自 refresh），
 * 所以在这里**单例持有**一个 store 实例，把「读 / 写 / 导出」三件事收成一处。
 *
 * ── 三个必须守住的点（都有血的来路）──
 * ① **本地库要收敛**：写历史的同时排一条 outbox；上传成功后由 sync-engine 真删。
 *    历史本身也有 300 条上限（`MAX_HISTORY_RECORDS`），不允许无限增长。
 * ② **写库失败不炸页面**：隐私模式 / 禁用 IndexedDB / 配额满，都会让 open() 或
 *    put() 抛错。这里一律捕获 → `ready=false` + `error=消息`，界面如实显示
 *    「本地记录不可用」。**不静默假装成功** —— 那会让用户以为记录存下来了。
 * ③ **隐私边界**：写进去的是 `HistoryRecord` 现有字段，不含缩略图（dataURL 等于存原图）、
 *    不含 128 维人脸特征、不含姓名。outbox 的 payload 只带匿名计数所需的四个字段。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { IndexedDBStore } from '../core/storage/indexeddb-store'
import { MAX_HISTORY_RECORDS } from '../core/storage/schema'
import type { HistoryRecord, LocalStore, OutboxItem } from '../core/storage/types'
import { filterRecords, summarize, trendSeries } from '../core/analysis/stats'
import type { RangeFilter, SourceFilter, StatsSummary, TrendBucket } from '../core/analysis/stats'
import { historyFilename, historyToCsv } from '../core/analysis/csv'

/** 趋势图最多分几个桶（只画有数据的桶，**不补空桶** —— 补空桶等于编造数据点） */
const TREND_BUCKETS = 12

/**
 * 上传用的匿名载荷。
 * 刻意只有这些字段：表情类别、置信度、来源、时间、检出人脸数（可选）。
 * 没有缩略图、没有坐标、没有人脸特征 —— 那些永远不出本机（ADR-004 第 5 条）。
 *
 * `faces`（ADR-014 定的口径）：会话内同时检出人脸数的峰值。它和匿名计数同级，
 * **不越隐私边界**（服务端 sessions.faces 列与「检出人脸」统计都要用）。
 * 可选：老记录没有 faces 就别写这个 key。
 */
export interface RecognitionPayload {
  dominant: string
  confidence: number
  sourceKind: HistoryRecord['sourceKind']
  createdAt: number
  /** 检出人脸数（会话内同时检出的峰值）。服务端 sessions.faces 列靠它 */
  faces?: number
}

/** 导出结果：文件名 + 文本。真正触发下载的是视图层（这里不碰 document） */
export interface CsvExport {
  filename: string
  text: string
}

/**
 * 单例：整个应用一个 IndexedDB 连接。
 * 放模块级而不是 store 内部 —— store 在 HMR / 重新 createPinia 时会被重建，
 * 模块级才真的"一个应用一份"。
 */
let shared: LocalStore | null = null

function localStore(): LocalStore {
  if (!shared) shared = new IndexedDBStore()
  return shared
}

/**
 * 暴露同一个 `IndexedDBStore` 单例给同步引擎 —— **别开第二个连接**。
 * `localStore()` 是模块级私有（防止组件各处 new），但同步引擎需要用它来
 * 读 outbox / markSynced / 删条目，所以给出只读的获取入口。
 * 与 `useHistoryStore` 共用同一个 `shared` 实例，写入方与读取方永远一致。
 */
export function getLocalStore(): LocalStore {
  return localStore()
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

export const useHistoryStore = defineStore('history', () => {
  /** 本地库是否真的可用。false + error 有值 = 界面该显示「本地记录不可用」 */
  const ready = ref(false)
  /**
   * `open()` 是否已经**尝试过**（无论成败）。
   * 为什么和 `ready` 分开：首帧 `ready` 必然是 false（还在异步 open），
   * 只看 `ready` 会在正常环境下闪一下「本地记录不可用」—— 那是误报。
   * 界面判据是 `checked && !ready` 才算真的不可用。
   */
  const checked = ref(false)
  /** 不可用时的原因（原样展示给用户，别翻译成"未知错误"） */
  const error = ref<string | null>(null)

  /** 历史记录，**createdAt 降序**（最新在前），与 `LocalStore.listHistory` 的契约一致 */
  const records = ref<HistoryRecord[]>([])
  /** 还没落地的条数（含正在同步的、含等退避的） */
  const pendingCount = ref(0)
  /** 趋势图用的"现在"。注入而不是让 core 里读时钟 —— core 层不许读时钟 */
  const trendNow = ref(Date.now())

  /** 正在进行的 open()。并发调用共享，避免同时开两个连接 */
  let opening: Promise<boolean> | null = null

  /**
   * 确保库已打开。返回 false 表示本地库不可用（原因在 `error`）。
   * **不抛异常** —— 调用方（组件）不需要写 try/catch。
   */
  async function ensureOpen(): Promise<boolean> {
    if (ready.value) return true
    if (opening) return opening
    opening = (async (): Promise<boolean> => {
      try {
        await localStore().open()
        ready.value = true
        error.value = null
        return true
      } catch (err) {
        ready.value = false
        error.value = describe(err)
        return false
      } finally {
        checked.value = true
        opening = null
      }
    })()
    return opening
  }

  /**
   * 从本地库全量读回。
   * 不用分页：本地库本身就有 300 条上限，统计和趋势要看到"全部"才准；
   * 只看第一页会让总数、占比、趋势全偏。
   */
  async function refresh(): Promise<void> {
    if (!(await ensureOpen())) return
    try {
      records.value = await localStore().listHistory()
      pendingCount.value = await localStore().countPending()
      trendNow.value = Date.now()
      error.value = null
    } catch (err) {
      ready.value = false
      error.value = describe(err)
    }
  }

  /**
   * 写入一条识别历史，并排一条待上传。
   *
   * 返回值：true = 历史已落地。false = 本地库不可用（界面据此提示）。
   *
   * 两件事**故意不放在一个事务里**（跨 store 本来也没法一个事务）：
   * 先写历史、再排 outbox。万一排队失败，历史还在 —— 「本地能看见」比
   * 「传得上去」优先；反过来先排队后写历史，失败就两头空。
   */
  async function add(record: HistoryRecord): Promise<boolean> {
    if (!(await ensureOpen())) return false

    try {
      await localStore().addHistory(record)
    } catch (err) {
      ready.value = false
      error.value = describe(err)
      return false
    }

    try {
      /*
       * clientId 与历史行的 id **同值**，这是有意的：
       * 服务端拒收时 sync-engine 会把 clientId 记进 rejectLog（保留最近 20 条），
       * 同值让"哪条被拒了"能直接对回是哪次识别 —— 不同值就查不回去了。
       */
      const item: OutboxItem<RecognitionPayload> = {
        clientId: record.id,
        kind: 'recognition',
        payload: {
          dominant: record.dominant,
          confidence: record.confidence,
          sourceKind: record.sourceKind,
          createdAt: record.createdAt,
          // faces 只在有值时带（task-57 口径：会话内同时检出人脸数峰值）。
          // 老记录没有 faces，就不写这个 key —— 服务端见过 undefined 不写列。
          ...(record.faces !== undefined ? { faces: record.faces } : {})
        },
        state: 'pending',
        attempts: 0,
        nextAttemptAt: 0,
        createdAt: record.createdAt
      }
      await localStore().enqueue(item)
      pendingCount.value = await localStore().countPending()
    } catch {
      /* 排队失败不回滚历史，也不打断页面 —— 下一条识别还会再排一次 */
    }

    // 内存里同步一份，界面立刻能看到（不必等下一次 refresh）
    const next = [record, ...records.value]
    records.value = next.length > MAX_HISTORY_RECORDS ? next.slice(0, MAX_HISTORY_RECORDS) : next
    return true
  }

  /* ── 筛选（task-52）─────────────────────────────────────────────────────
   *
   * 筛选状态放在 store 里而不是组件里：`/history` 的主题是「看所有模式的数据」，
   * 将来顶栏或别处想带筛选跳进来（`/history?mode=image`）也不需要再搬一次状态。
   *
   * **筛选只有一条路径**：`visible` 是唯一被筛过的数组，统计卡 / 趋势 / 明细表
   * 全部由它派生。三者各自筛一遍的写法迟早会漂移（改了一处忘了另一处），
   * 而「只改表格不改趋势」正是本任务点名要防的假完工。
   */
  const sourceFilter = ref<SourceFilter>('all')
  const rangeFilter = ref<RangeFilter>('all')

  /** 筛过的记录。**统计卡 / 趋势 / 明细表都从它算**，保证三者永远一致 */
  const visible = computed<HistoryRecord[]>(() =>
    filterRecords(records.value, {
      sourceKind: sourceFilter.value,
      range: rangeFilter.value,
      now: trendNow.value
    })
  )

  /** 有筛选在生效吗（用于显示「已筛掉 N 条」这类提示，别让用户以为数据没了） */
  const filtered = computed<boolean>(() => sourceFilter.value !== 'all' || rangeFilter.value !== 'all')

  /** 被筛掉多少条。用来在界面上如实说明「你没看到的那些还在」 */
  const hiddenCount = computed<number>(() => records.value.length - visible.value.length)

  /** 汇总（总数 / 七类计数 / 首位占比 / 平均置信度 / 时间范围）—— 只看当前筛选 */
  const summary = computed<StatsSummary>(() => summarize(visible.value))

  /** 趋势桶。只含**有数据**的桶，不补空桶。跟随筛选一起重算 */
  const trend = computed<TrendBucket[]>(() =>
    trendSeries(visible.value, { buckets: TREND_BUCKETS, now: trendNow.value })
  )

  /** 明细表数据：当前筛选下的**全部**记录（不截断 —— 截断了就没法用它验筛选） */
  const rows = computed<HistoryRecord[]>(() => visible.value)

  /**
   * 生成 CSV 的文件名和文本（**纯数据，不下载**）。
   * BOM 已经在 `historyToCsv` 里拼好了，视图层别再拼一次 —— 拼两次会出现
   * 两个 BOM，Excel 打开第一格就是个不可见字符。
   *
   * 导出**当前筛选**的结果，不是全部：按钮就在筛选器旁边，导出「你看不见的东西」
   * 会让用户以为筛错了。筛选档位在界面上是可见的（chip 高亮 + 「已筛掉 N 条」）。
   */
  function exportCsv(now: number = Date.now()): CsvExport {
    return { filename: historyFilename(now), text: historyToCsv(visible.value) }
  }

  /**
   * 清空本机历史。**不碰 outbox** —— 那是「还没传上去的」，清掉等于丢数据。
   * 二次确认由视图层做（store 不碰 `window.confirm`，那是 DOM 的事）。
   */
  async function clearAll(): Promise<boolean> {
    if (!(await ensureOpen())) return false
    try {
      await localStore().clearHistory()
      records.value = []
      pendingCount.value = await localStore().countPending()
      return true
    } catch (err) {
      ready.value = false
      error.value = describe(err)
      return false
    }
  }

  return {
    ready,
    checked,
    error,
    records,
    pendingCount,
    sourceFilter,
    rangeFilter,
    visible,
    filtered,
    hiddenCount,
    summary,
    trend,
    rows,
    ensureOpen,
    refresh,
    add,
    exportCsv,
    clearAll
  }
})
