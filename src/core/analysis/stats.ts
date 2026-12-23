/**
 * 统计聚合与趋势分桶（纯函数层，零 DOM、零浏览器 API）
 *
 * 口径来源：1.x `face-expression-system-exp/js/stats-trend.js`
 *   · 累计统计：`stats[top.name]++` / `stats.total++`，占比 = count / total
 *   · 趋势横轴：1.x 用「相对本次开始的毫秒数」（`now - trendStartAt`），
 *     导出 CSV 的列也叫「时间(秒)」—— 所以本文件的趋势标签同样用**相对偏移**，
 *     不用墙上时钟：既与 1.x 一致，又完全时区无关、可复现。
 *
 * 三条纪律（ADR-007 / task-45 卡）：
 *   1. **函数内绝不调 `Date.now()`**，「现在」一律由调用方注入 —— 否则没法测。
 *   2. 空输入返回全 0 结构，**不抛错**（空态界面要用）。
 *   3. 不要 `any`；宁可 `unknown` + 收窄。
 *
 * 与 1.x 有意不同的两处（都不照抄 bug，理由见各自注释）：
 *   · 并列时按 `EMOTION_KEYS` 规范顺序打破 —— 1.x 用 `for...in` 的插入顺序，
 *     同样数据换个键序就换结论，是不稳定的。
 *   · `dominant` 不是七类之一时不静默丢弃，而是记进 `unmapped` ——
 *     1.x 的 `topExpression()` 在开了「不确定阈值」时会返回 `uncertain`，
 *     那种记录若被静默丢掉，`sum(byEmotion)` 就对不上 `total` 了。
 */
import { EMOTION_KEYS, type EmotionKey } from '../types'
import type { HistoryRecord } from '../storage/types'

/** 七类的键集合，用来把 `HistoryRecord.dominant`（它是 `string`）收窄成 `EmotionKey` */
const EMOTION_KEY_SET: ReadonlySet<string> = new Set<string>(EMOTION_KEYS)

/** `dominant` 到底是不是七类之一 */
export function isEmotionKey(value: string): value is EmotionKey {
  return EMOTION_KEY_SET.has(value)
}

/** 七类各 0 次 —— 保证**不漏键**，界面可以直接遍历它画条 */
export function emptyEmotionCounts(): Record<EmotionKey, number> {
  const out = {} as Record<EmotionKey, number>
  for (const key of EMOTION_KEYS) out[key] = 0
  return out
}

/** 一次累计统计的结果 */
export interface StatsSummary {
  /** 记录总条数（真值，恒等于入参长度） */
  total: number
  /** 七类各自出现次数，**永远包含全部 7 个键** */
  byEmotion: Record<EmotionKey, number>
  /**
   * `dominant` 不属于七类时的计数（如 1.x 的 `uncertain`、FERPlus 的 `contempt`）。
   * 不变式：`sum(byEmotion) + sum(unmapped) === total`。
   * 加这个字段是为了**不静默丢数据** —— 丢掉的话占比会算错，而且没人看得出来。
   */
  unmapped: Record<string, number>
  /** 出现最多的那一类占总数的比例，0~1（1.x 的 share / 100） */
  dominantShare: number
  /** 平均置信度，0~1；无可用的有限数值时为 0 */
  avgConfidence: number
  /**
   * 累计检出人脸数。**只累加 `faces` 有值的记录**；`faces === undefined` 的
   * 老记录（task-57 之前写入）不参与、也不当成 0 混进分母 —— 那是「没有这个信息」，
   * 不是「0 张脸」，混为一谈这一栏就是骗人的（见 `HistoryRecord.faces` 注释）。
   */
  totalFaces: number
  /**
   * 有多少条记录**带** `faces` 信息（有值且为合法非负有限数）。
   *
   * ⚠️ 展示层要判断「这一栏该不该显示」时**必须看这个，不能看 `totalFaces > 0`**。
   * 两者在 `faces: 0` 这条记录上会分岔：那时候 `totalFaces === 0` 但信息**是有的**
   * （确实是 0 张脸），而「所有记录都没有这个字段」同样 `totalFaces === 0` 却该显示「—」。
   * 用和值当存在性判据，就是把「0」和「不知道」混成一个 —— 与 `unmapped` 那条
   * 「不静默丢数据」同一类错误。`facesKnown === 0` 才是「一条都没有」。
   */
  facesKnown: number
  /** 最早一条的时间（epoch ms）；空输入为 0 */
  firstAt: number
  /** 最晚一条的时间（epoch ms）；空输入为 0 */
  lastAt: number
}

/**
 * 累计统计：各表情出现次数、占比、平均置信度、时间范围。
 *
 * 1.x 每帧可能有多个 `results`，`stats.total` 数的是**人脸数**；
 * 2.0 的 `HistoryRecord` 一条记录就是一张脸，所以 `total` 就是记录数 —— 口径等价。
 */
export function summarize(records: readonly HistoryRecord[]): StatsSummary {
  const byEmotion = emptyEmotionCounts()
  const unmapped: Record<string, number> = {}

  let confidenceSum = 0
  let confidenceCount = 0
  let firstAt = 0
  let lastAt = 0
  let seen = false
  let facesSum = 0
  let facesKnown = 0

  for (const record of records) {
    if (isEmotionKey(record.dominant)) {
      byEmotion[record.dominant] += 1
    } else {
      const key = record.dominant
      unmapped[key] = (unmapped[key] ?? 0) + 1
    }

    if (Number.isFinite(record.confidence)) {
      confidenceSum += record.confidence
      confidenceCount += 1
    }

    // faces 是可选字段：只累加**有值**且为非负有限数的记录。
    // `undefined`（老记录没有此信息）不参与，也不当成 0 —— 「没有这个信息」≠「0 张脸」。
    // facesKnown 与 facesSum 分开记：faces:0 是**有信息**（和值为 0），faces 缺失是**没信息**。
    if (typeof record.faces === 'number' && Number.isFinite(record.faces) && record.faces >= 0) {
      facesSum += record.faces
      facesKnown += 1
    }

    if (Number.isFinite(record.createdAt)) {
      // 用 min/max 而不是「第一条/最后一条」：调用方可能传降序（listHistory 就是降序）
      if (!seen || record.createdAt < firstAt) firstAt = record.createdAt
      if (!seen || record.createdAt > lastAt) lastAt = record.createdAt
      seen = true
    }
  }

  const total = records.length
  let maxCount = 0
  for (const key of EMOTION_KEYS) {
    if (byEmotion[key] > maxCount) maxCount = byEmotion[key]
  }

  return {
    total,
    byEmotion,
    unmapped,
    dominantShare: total > 0 ? maxCount / total : 0,
    avgConfidence: confidenceCount > 0 ? confidenceSum / confidenceCount : 0,
    totalFaces: facesSum,
    facesKnown,
    firstAt,
    lastAt
  }
}

/** 一个「前 N 名」条目 */
export interface TopEmotionEntry {
  key: EmotionKey
  /** 次数 */
  count: number
  /** 占总数的比例，0~1 */
  share: number
}

export interface TopEmotionsResult {
  /** 降序前 n 名；**并列时按 `EMOTION_KEYS` 规范顺序**，同样输入永远同样输出 */
  tops: TopEmotionEntry[]
  /** 其余类别的次数合计 */
  rest: number
  /** 其余类别（规范顺序） */
  restKeys: EmotionKey[]
}

/**
 * 降序取前 n 名 + 其余合计。
 *
 * 与 `presentation.ts` 的 `topEmotions()` 是**两回事**：那个接收「七类概率」（和为 1），
 * 这个接收「累计次数」。同名不同域，别混用。
 *
 * 排序规则：次数降序 → 并列时按 `EMOTION_KEYS` 的下标升序。
 * 1.x 的 `topExpression()` 用 `for (const key in expressions)`，并列时谁先被插入谁赢 ——
 * 同样的概率、换个键序就换结论。这里不照抄。
 *
 * **0 次的不进 `tops`**：1.x 渲染统计条时有一句 `if (count === 0) return;`
 * （注释写着「没出现过的表情不显示，避免一片空条」）。空库里返回 3 个「0 次」的
 * 前三名，界面就会画出三根空条 —— 与 1.x 的口径不一致，也不像人想看的。
 * 它们仍然计入 `rest`（合计恒为 0，所以数值上没变），并在 `restKeys` 里列出来。
 */
export function topEmotions(byEmotion: Record<EmotionKey, number>, n: number): TopEmotionsResult {
  const total = EMOTION_KEYS.reduce((sum, key) => sum + (byEmotion[key] ?? 0), 0)
  const rank = new Map<EmotionKey, number>()
  EMOTION_KEYS.forEach((key, index) => rank.set(key, index))

  const ranked = EMOTION_KEYS.map((key) => ({ key, count: byEmotion[key] ?? 0 }))
    .slice()
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      return (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0)
    })

  // 降序排列后 0 次的全在尾部，所以「有出现过的」是一段前缀
  const appeared = ranked.findIndex((entry) => entry.count === 0)
  const visible = appeared === -1 ? ranked : ranked.slice(0, appeared)

  const take = Math.max(0, Math.floor(n))
  const head = visible.slice(0, take)
  const tail = ranked.slice(head.length)

  return {
    tops: head.map((entry) => ({
      key: entry.key,
      count: entry.count,
      share: total > 0 ? entry.count / total : 0
    })),
    rest: tail.reduce((sum, entry) => sum + entry.count, 0),
    restKeys: tail.map((entry) => entry.key)
  }
}

/** 趋势里的一个时间桶 */
export interface TrendBucket {
  /**
   * 桶标签。**两种形态**，由 `labelMode` 说明：
   *   · `'relative'` → `+0s` / `+2m`（相对最早一条）
   *   · `'absolute'` → `11-24 09:30`（本地时间）
   * 跨天或跨度 ≥ 10 分钟时一定是绝对标签 —— `+90m` 这种在历史记录里没法读。
   */
  label: string
  /** 本桶用的是哪种标签，UI 据此决定要不要加「过去 N 分钟」的说明 */
  labelMode: TrendLabelMode
  /** 七类各自次数，**永远包含全部 7 个键** */
  counts: Record<EmotionKey, number>
  /** 同 `summarize` 的理由：不属于七类的计数不许丢 */
  unmapped: Record<string, number>
  /** 本桶记录条数 */
  total: number
  /** 本桶左边界（epoch ms），画图定位用 */
  startAt: number
  /** 本桶右边界（epoch ms，开区间） */
  endAt: number
}

/** 标签形态：短时间内用相对偏移，跨天 / 长时间用绝对时间 */
export type TrendLabelMode = 'relative' | 'absolute'

/**
 * 用相对标签的跨度上限：**小于它才用 `+2m`**。
 * 10 分钟是「还在同一次操作里」的直觉边界 —— 一次识别会话通常就几分钟，
 * 超过这个量级用户心里想的是「几点几分」，不是「第 600 秒」。
 */
export const RELATIVE_LABEL_MAX_SPAN_MS = 10 * 60 * 1000

export interface TrendOptions {
  /** 期望的桶数上限（实际桶数还可能受数据分布影响） */
  buckets: number
  /** 「现在」（epoch ms）。**必须由调用方注入**，函数内不读时钟 */
  now: number
  /** 桶宽（ms）。不给就按 `(now - 最早一条) / buckets` 推导 */
  bucketMs?: number
}

/** 把毫秒偏移格式化成 `+30s` / `+5m` / `+1.5h` / `+2d` */
function formatOffset(ms: number): string {
  const abs = Math.max(0, ms)
  const trim = (value: number): string => {
    const fixed = value.toFixed(1)
    return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed
  }
  if (abs < 60_000) return `+${Math.round(abs / 1000)}s`
  if (abs < 3_600_000) return `+${Math.round(abs / 60_000)}m`
  if (abs < 86_400_000) return `+${trim(abs / 3_600_000)}h`
  return `+${trim(abs / 86_400_000)}d`
}

/** 本地时间的 `MM-DD HH:mm` —— 跨天时保留日期，同一天内也不会歧义 */
function formatAbsolute(epochMs: number): string {
  const d = new Date(epochMs)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 本地自然日的标识（年-月-日）。
 * 用**本地**日界而不是 UTC：用户说「跨天」指的是他自己那天，
 * 用 UTC 会让东八区的 00:30 和 23:30 被算成同一天。
 */
function localDayKey(epochMs: number): string {
  const d = new Date(epochMs)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/**
 * 按时间分桶的趋势序列。
 *
 * 约定（都在验收里断言过）：
 *   · **只返回有数据的桶**，不编造空桶 —— 所以 1 条记录 → 长度 1。
 *     调用方拿到长度 1 时显示「再识别一次就会画出趋势」，别指望函数替它凑点。
 *   · 桶按时间**升序**返回。
 *   · 桶边界锚在 `now` 上向左对齐，保证「现在」落在最后一桶、标签间隔均匀。
 *   · `createdAt` 不是有限数的记录被跳过（脏数据不该把整条曲线带歪）。
 *
 * **标签形态**（lead 2026-11-24 定夺）：
 *   `span < 10min` 且**不跨本地自然日** → 相对偏移（`+0s` / `+2m`）；
 *   否则 → 绝对时间（`11-24 09:30`）。
 *   历史记录可以跨天，`+90m` 那种读不出「到底什么时候」；反过来一次几秒的
 *   会话里标绝对时间又全是同一分钟。每个桶都带 `labelMode`，UI 不用猜。
 *   `startAt` / `endAt` 始终是绝对 epoch ms，UI 想自己排版随时可以。
 */
export function trendSeries(records: readonly HistoryRecord[], options: TrendOptions): TrendBucket[] {
  const bucketTarget = Math.max(1, Math.floor(options.buckets))
  const dated = records.filter((record) => Number.isFinite(record.createdAt))
  if (dated.length === 0) return []

  const sorted = dated.slice().sort((a, b) => a.createdAt - b.createdAt)
  const first = sorted[0].createdAt
  const last = sorted[sorted.length - 1].createdAt
  // now 早于最后一条（时钟回拨 / 跨设备导入）时以最后一条为准，否则那几条会被挤出最后一桶
  const right = Math.max(options.now, last)
  const span = right - first

  // 跨天判定和标签阈值**必须用同一个窗口**：都是「桶轴的两端」= first ↔ right。
  // 早先这里一个用 first↔last、一个用 first↔now，两个窗口能给出互相矛盾的结论
  // （数据都在同一天、但 now 在 5 天后 → 阈值说 absolute、跨天说 relative）。
  // 轴是我们要贴标签的东西，所以以轴为准。
  //
  // 顺带说明为什么用 right（含 now）而不是只看数据两端：桶轴是从 now 往左铺的，
  // 5 天前识别过一次、现在看趋势，轴上只有一个桶 —— 标 `+0s` 读不出「是什么时候」，
  // 标 `11-24 09:30` 才对。所以 span 大 → 绝对标签，即使数据本身只集中在几秒内。
  const crossesDay = localDayKey(first) !== localDayKey(right)
  const labelMode: TrendLabelMode =
    span < RELATIVE_LABEL_MAX_SPAN_MS && !crossesDay ? 'relative' : 'absolute'

  const bucketMs =
    options.bucketMs !== undefined && options.bucketMs > 0
      ? options.bucketMs
      : Math.max(1, Math.ceil(span / bucketTarget))

  const alignedStart = right - Math.ceil((right - first) / bucketMs) * bucketMs
  const bucketCount = Math.max(1, Math.ceil((right - alignedStart) / bucketMs))

  const byIndex = new Map<number, TrendBucket>()
  for (const record of sorted) {
    const raw = Math.floor((record.createdAt - alignedStart) / bucketMs)
    const index = Math.min(bucketCount - 1, Math.max(0, raw))
    let bucket = byIndex.get(index)
    if (!bucket) {
      const startAt = alignedStart + index * bucketMs
      bucket = {
        label: labelMode === 'relative' ? formatOffset(startAt - first) : formatAbsolute(startAt),
        labelMode,
        counts: emptyEmotionCounts(),
        unmapped: {},
        total: 0,
        startAt,
        endAt: startAt + bucketMs
      }
      byIndex.set(index, bucket)
    }
    if (isEmotionKey(record.dominant)) {
      bucket.counts[record.dominant] += 1
    } else {
      bucket.unmapped[record.dominant] = (bucket.unmapped[record.dominant] ?? 0) + 1
    }
    bucket.total += 1
  }

  return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, bucket]) => bucket)
}

/* ────────────────────────── 筛选（task-52 新增） ────────────────────────── */

/**
 * 模式筛选值。`'all'` = 不筛。
 *
 * 取值直接用 `HistoryRecord['sourceKind']`，不另抄一份联合类型 —— 抄一份就会
 * 出现「存储层加了新来源、筛选器不知道」的漂移。`cascade` 现在虽是历史遗留值
 * （异构双引擎已并入图片页），但**老记录里真的存在**，所以筛选必须给它留位置。
 */
export type SourceFilter = HistoryRecord['sourceKind'] | 'all'

/** 时间范围筛选值。`'all'` = 不筛 */
export type RangeFilter = 'all' | '7d' | '30d'

/** 一天的毫秒数。用固定 24h，不做「自然日」对齐 —— 见 `rangeCutoff` 注释 */
const DAY_MS = 24 * 60 * 60 * 1000

/** 各档对应的天数，`'all'` 为 `null` */
export const RANGE_DAYS: Record<RangeFilter, number | null> = {
  all: null,
  '7d': 7,
  '30d': 30
}

/**
 * 把时间档位换算成**绝对截止时刻**（epoch ms），`'all'` 返回 `null`。
 *
 * `now` 必须由调用方注入 —— 与 `trendSeries` 同一条纪律：core 里不读时钟，
 * 否则筛不了、也没法测（「相对现在 7 天」换个时刻跑结果就变）。
 *
 * 用「now − 7×24h」而不是「今天 0 点起算」：自然日对齐会让同一份数据在
 * 23:59 和 00:01 得到不同结果，而且用户看的是「最近七天」不是「本周」。
 * 记录时间在 `now` 之后（时钟回拨 / 跨设备导入）算作**在范围内**，
 * 与 `trendSeries` 里 `right = max(now, last)` 的处理保持一致。
 */
export function rangeCutoff(range: RangeFilter, now: number): number | null {
  const days = RANGE_DAYS[range]
  return days === null ? null : now - days * DAY_MS
}

/**
 * 按模式 + 时间范围过滤记录（纯函数：不改入参、不读时钟）。
 *
 * 这是筛选的**唯一真值来源** —— 统计卡、趋势图、明细表全都从它的输出算，
 * 所以三者不可能出现「表变了图没变」的不一致（那种 bug 的根因就是
 * 每个视图各自筛一遍，筛法还略有差别）。
 */
export function filterRecords(
  records: readonly HistoryRecord[],
  filter: { sourceKind: SourceFilter; range: RangeFilter; now: number }
): HistoryRecord[] {
  const cutoff = rangeCutoff(filter.range, filter.now)
  return records.filter((record) => {
    if (filter.sourceKind !== 'all' && record.sourceKind !== filter.sourceKind) return false
    // createdAt 不是有限数的脏记录：时间档位下**排除**（无法判定它属于哪一段），
    // 「全部」档位下**保留**（如实展示，不静默丢）
    if (cutoff !== null) {
      if (!Number.isFinite(record.createdAt)) return false
      if (record.createdAt < cutoff) return false
    }
    return true
  })
}
