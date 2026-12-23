<script setup lang="ts">
/**
 * 历史记录面板 —— 筛选 + 统计卡 + 趋势图 + 明细表 + CSV 导出 + 清空
 *
 * ── 趋势图为什么手绘 ──
 * 只为一条寥寥几个点的趋势引一个 100KB 的图表库不划算；图表库的默认样式
 * （网格、图例、tooltip）跟 ADR-007 那套视觉纪律是两种语言，改起来比画还慢。
 *
 * ── 「resize 后走形」这一课（1.x 的老问题）──
 * 1.x 的趋势图是固定宽度的 canvas，窗口变窄时靠 CSS 压扁 —— **几何没重算**，
 * 柱宽、间距全变成非整数比例，看着就糊。这里用 `ResizeObserver` 盯容器宽度，
 * 一变就**重新算每根柱子的 x / width**。验收脚本断言的是柱子几何真的变了，
 * 而不是只断言 SVG 的 CSS 宽度变了 —— 后者 CSS 拉伸也能过，等于白测。
 *
 * ── 筛选为什么走 store.visible（task-52）──
 * 统计卡、趋势图、明细表**全部**从 `history.visible` 派生，本组件不自己筛。
 * 三个视图各筛一遍的写法迟早漂移，而「只改表格不改趋势」正是本任务
 * 点名要防的假完工 —— 根因就是筛法有第二份实现。
 *
 * ── 置信度为什么必须走 formatConfidence（task-54）──
 * 本组件曾经有两个自己的百分比格式器（`pct` 整数、`pct1` 一位小数），
 * 于是同一屏把 0.9 显示成统计卡的「90%」和明细表的「90.0%」。
 * `presentation.ts` 的文件头写着「全项目只此一处规则」—— 规则立了没执行，
 * 编译器和小 lint 都看不见。现在**置信度一律走 `formatConfidence`**；
 * 本组件自己的 `pct` **只服务「占比/份额」**（见其注释）。
 * 静态守卫 `_headless_exp/_v2_confidence_guard.js` 盯着这条。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useHistoryStore } from '../stores/history'
import { topEmotions } from '../core/analysis/stats'
import type { RangeFilter, SourceFilter } from '../core/analysis/stats'
import { formatPercent } from '../core/analysis/presentation'
import { EMOTION_KEYS, EMOTION_COLOR, EMOTION_LABEL } from '../core/types'
import type { EmotionKey } from '../core/types'
import type { HistoryRecord } from '../core/storage/types'

const history = useHistoryStore()

/** 画布逻辑高度（宽度交给 ResizeObserver 量） */
const HEIGHT = 96
const PAD_TOP = 8
/** 底部留给标签 */
const LABEL_H = 18
/** 柱子之间的最小间隙 */
const MIN_GAP = 2
/**
 * 相邻两个趋势标签之间必须留的最小水平间隔（px）。
 * 任务 62 的判据：<4px 算重叠，故设计值用 4，另留一点余量。
 */
const MIN_LABEL_GAP = 4

const host = ref<HTMLElement | null>(null)
const width = ref(0)
/**
 * 标签实际用的 font 简写串（computed 的**响应式依赖**）。
 * 没有它的话，字号在运行时变化（响应式提字号 / 主题切换）不会让 `labelStep` 重算 ——
 * DOM 读取不是响应式的，几何会停在旧值上。
 */
const labelFont = ref('')
let observer: ResizeObserver | null = null

/** 量容器宽度 —— 值变了才会触发下面的几何重算 */
function measure(): void {
  const el = host.value
  if (!el) return
  // clientWidth 取整：亚像素会让柱子落在半像素上，边缘深浅不一
  const next = Math.round(el.clientWidth)
  if (next > 0 && next !== width.value) width.value = next
  // 顺带重读字号/字体：容器尺寸没变但字号变了时，也要让几何重算
  const font = resolvedLabelFont()
  if (font !== labelFont.value) labelFont.value = font
}

onMounted(() => {
  void history.ensureOpen().then(() => history.refresh())
  measure()
  if (typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(measure)
  if (host.value) observer.observe(host.value)
})

onUnmounted(() => {
  observer?.disconnect()
  observer = null
})

/* ── 筛选 ── */

/**
 * 模式筛选项。**取值必须与 `HistoryRecord['sourceKind']` 对齐** ——
 * 这里刻意不写死成另一份联合类型，`SourceFilter` 直接取自存储层的类型，
 * 存储层将来加了新来源，这里会跟着一起窄化（漏了就编译不过，不会静默漂移）。
 *
 * `cascade`（异构双引擎级联）现在已不是独立的识别来源页，但**老记录里真的有**，
 * 所以筛选必须给它留位置 —— 不给的话那些记录只能靠「全部模式」看到。
 */
const MODE_OPTIONS: ReadonlyArray<{ value: SourceFilter; label: string }> = [
  { value: 'all', label: '全部模式' },
  { value: 'image', label: '图片' },
  { value: 'camera', label: '摄像头' },
  { value: 'video', label: '视频' },
  { value: 'cascade', label: '级联' }
]

const RANGE_OPTIONS: ReadonlyArray<{ value: RangeFilter; label: string }> = [
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'all', label: '全部' }
]

/**
 * 短模式名（胶囊 / 表内用）。**刻意短**：`cascade` 的全称是「异构双引擎级联」，
 * 放进 375px 宽的表里会把左边的时间列挤走。
 *
 * 注意 `csv.ts` 里另有一份私有的 `SOURCE_LABEL`（导出用全称）。两处没有合并
 * 是因为 `csv.ts` 不在 task-52 的写范围内；**若将来要改模式名，两处都要改。**
 */
const MODE_LABEL: Record<HistoryRecord['sourceKind'], string> = {
  image: '图片',
  camera: '摄像头',
  video: '视频',
  cascade: '级联'
}

function modeOf(kind: HistoryRecord['sourceKind']): string {
  return MODE_LABEL[kind] ?? kind
}

function setMode(value: SourceFilter): void {
  history.sourceFilter = value
}

function setRange(value: RangeFilter): void {
  history.rangeFilter = value
}

/** 一键回到「全部模式 / 全部时间」。筛选把数据看没了时给用户一条退路 */
function resetFilters(): void {
  history.sourceFilter = 'all'
  history.rangeFilter = 'all'
}

/* ── 统计卡 ── */

const summary = computed(() => history.summary)

/** 出现次数前 3 名。0 次的不列（1.x 的老毛病：列一排空条） */
const topThree = computed(() => topEmotions(summary.value.byEmotion, 3).tops)

/**
 * 占比 / 份额专用：整数百分比。
 *
 * **只管「占比」，不管「置信度」。** 这两者长得像但语义不同：
 *   · 占比（某表情占全部识别的比例、首位占比）—— 分母是**条数**，
 *     整数就够读，「33%」比「33.3%」干净。
 *   · 置信度（模型对这次判断的把握）—— 走 `formatConfidence()`，
 *     它是全项目唯一规则，一位小数、整数不带 `.0`。
 *
 * 曾经这里还有个 `pct1`（一位小数）被明细表的置信度列用着，
 * 于是同一屏 0.9 显示成「90%」和「90.0%」两个样子（task-54）。
 * `pct1` 已删除 —— 置信度不许再有任何本地格式器。
 */
function pct(value: number): string {
  return `${Math.round(value * 100)}%`
}

/**
 * `HistoryRecord.dominant` 存的是**英文键**（`'happy'`），不是中文。
 * 这是必须的：`summarize()` 靠 `isEmotionKey()` 分类，存中文会让统计全部落进
 * `unmapped`，「最常出现的表情」永远是空。展示时在这里映射。
 * 认不出来就原样透出 —— 不静默吞掉一个真实的类别（与 `unmapped` 同一条原则）。
 */
function labelOf(dominant: string): string {
  return (EMOTION_LABEL as Record<string, string | undefined>)[dominant] ?? dominant
}

/** 表情色点。非七类（如 1.x 的 `uncertain`）给中性色，不假装它是某一类 */
function dotColor(dominant: string): string {
  return EMOTION_COLOR[dominant as EmotionKey] ?? 'var(--c-text-4)'
}

/** 本地时间的 `MM-DD HH:mm`。0 表示还没有记录 */
function stamp(epochMs: number): string {
  if (!epochMs) return '—'
  const d = new Date(epochMs)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const range = computed(() => {
  const s = summary.value
  if (!s.total) return '—'
  return `${stamp(s.firstAt)} → ${stamp(s.lastAt)}`
})

/* ── 趋势几何 ── */

interface Bar {
  key: string
  x: number
  w: number
  /** 整根柱子的顶（堆叠段里最高的那个的 y） */
  topY: number
  /** 整根柱子的高（从 topY 到基线） */
  totalH: number
  /** 自下而上的堆叠段，只含 >0 的类别 */
  segments: Array<{ emotion: EmotionKey; y: number; h: number; color: string }>
  label: string
  labelX: number
}

const maxTotal = computed(() => {
  let m = 0
  for (const b of history.trend) if (b.total > m) m = b.total
  return m
})

const bars = computed<Bar[]>(() => {
  const list = history.trend
  const n = list.length
  const w = width.value
  if (n === 0 || w <= 0) return []

  const plotH = HEIGHT - PAD_TOP - LABEL_H
  const slot = w / n
  const gap = Math.min(Math.max(MIN_GAP, slot * 0.18), slot / 2)
  const barW = Math.max(1, slot - gap)
  const mx = Math.max(1, maxTotal.value)

  return list.map((b, i) => {
    const x = i * slot + gap / 2
    let cursor = PAD_TOP + plotH
    const segments: Bar['segments'] = []
    // 自下而上按七类规范顺序堆叠；0 次的不画（0 高段只是噪声）
    for (const key of EMOTION_KEYS) {
      const count = b.counts[key]
      if (count <= 0) continue
      const h = (count / mx) * plotH
      cursor -= h
      segments.push({ emotion: key, y: cursor, h, color: EMOTION_COLOR[key] })
    }
    // 不属于七类的计数不许丢 —— 画成中性色顶段。
    // 这里的 `--c-text-4` 是**非文字**用途（唯一被允许的用途）。
    const unmappedTotal = Object.values(b.unmapped).reduce((s, v) => s + v, 0)
    if (unmappedTotal > 0) {
      const h = (unmappedTotal / mx) * plotH
      cursor -= h
      segments.push({ emotion: 'neutral', y: cursor, h, color: 'var(--c-text-4)' })
    }
    return {
      key: String(b.startAt),
      x,
      w: barW,
      topY: cursor,
      totalH: PAD_TOP + plotH - cursor,
      segments,
      label: b.label,
      labelX: x + barW / 2
    }
  })
})

/**
 * 量一个趋势标签在**实际字号/字体**下的渲染宽度（px）。
 *
 * 为什么必须量而不是「字符数 × 常数」估：
 *   · `Math.ceil((n * 52) / w)` 那个 52 是**拍脑袋** —— 是相对档短标签（`+15m`≈23px）
 *     和绝对档长标签（`11-24 07:06`≈64px）之间的某个数，两头的错都怪它。
 *     相对档用它估会**少显示**标签（白白抽稀），绝对档用它估会**少算挤**（叠字）。
 *   · 何况绝对值只有 64px 也不是常数：`12-31 23:59` 与 `01-01 00:00` 都 11 字符但内容不同，
 *     等宽字体下每个字符宽度固定，所以「字符数 × 单字符宽度」才准。
 *   · 真正准的是**在标签实际字号/字体下量一字符的宽**，再乘字符数。这里用 canvas
 *     `measureText` 量 `0`（等宽下所有字符同宽），干净、零 DOM 依赖。
 *
 * ── 字号/字体必须从真实渲染读，不能写死（task-68）──
 * 这里曾经写死 `ctx.font = \`10px ${fontFamily}\``，而标签的真实字号来自
 * 样式表里的 `.trend__label { font-size: 10px }` —— **同一个数写在两处**。
 * 实测：只把 CSS 调到 12px / 14px、源码一字不改，估算值冻在 64.45 不动，
 * 而标签实测宽涨到 77.34 / 90.23，相邻最小间隔从 4.43 掉到 **−8.32 / −21.21**
 * （负值 = 字形真的压在一起）。`_headless_exp/trend_stress/RED-fontsize-coupling.md` 存了原始数字。
 *
 * 这类隐患**不会因为代码变化而变红**，只在有人动了那个常量时才现形 ——
 * 所以判据必须覆盖「常量被改」这一维（`_v2_trend_stress.js` 的「字号维度」段）。
 *
 * 现在从**轴上真实存在的标签元素**读 computed 字号 + 字体栈；量不到元素时
 * 才退到「CSS 变量 + 显式常量」，且注释写明那是回退。
 *
 * ⚠️ 刻意**不引入新的 CSS 变量来「约定」字号** —— 那还是两处写一遍，只是把耦合换个地方。
 */
/** 回退路径的字号（只在量不到真实标签元素时用） */
const FALLBACK_LABEL_FONT_PX = 10

/**
 * 解析出标签实际用的 font 简写串。
 * 首选真实渲染的元素；回退时读 `--font-mono` + `FALLBACK_LABEL_FONT_PX`。
 */
function resolvedLabelFont(): string {
  const el =
    host.value?.querySelector('text.trend__label') ?? document.querySelector('text.trend__label')
  if (el) {
    const cs = getComputedStyle(el)
    if (cs.fontSize && cs.fontFamily) return `${cs.fontSize} ${cs.fontFamily}`
  }
  const cs = getComputedStyle(document.documentElement)
  const family = cs.getPropertyValue('--font-mono').trim() || 'monospace'
  return `${FALLBACK_LABEL_FONT_PX}px ${family}`
}

/**
 * 缓存 **以 font 串为键** —— 只缓存一个值是不够的：字号在运行时可变
 * （响应式提字号、主题切换），缓存不跟着失效就等于把刚修掉的耦合又请回来。
 */
let _charW: { key: string; w: number } | null = null
function monoCharWidth(): number {
  // 现解析（DOM 读取本身不是响应式的，所以每次都读，避免读到过期的字号）。
  // **刻意不在这里写 ref**：在 computed 求值过程中改响应式状态会引发重算循环，
  // 依赖关系改由 `labelStep` 显式读 `labelFont` 建立（见那里）。
  const font = resolvedLabelFont()
  if (_charW !== null && _charW.key === font) return _charW.w
  let w = 0
  try {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.font = font
      w = ctx.measureText('0').width
    }
  } catch {
    w = 0
  }
  if (!(w > 0)) w = 5.9
  _charW = { key: font, w }
  return w
}

/**
 * 量一个趋势标签字符串的渲染宽度（px）= 字符数 × 单字符宽。
 * 用于夹取（`:x`）和算 `labelStep`。
 */
function trendLabelWidth(text: string): number {
  if (!text) return 0
  return text.length * monoCharWidth()
}

/** 当前轴上最长的标签 —— 用它算 step，保证最挤的那个也不叠字 */
function longestLabel(): string {
  let longest = ''
  for (const b of history.trend) {
    if (b.label.length > longest.length) longest = b.label
  }
  return longest
}

/**
 * 标签太挤就隔几个显示一个，避免字叠字。
 *
 * 显示哪几个由**从右端往回数**决定（`(n-1-bi) % step === 0`），不是从左端数。
 * 踩过的坑：第一版写的是「`bi % step === 0` 或 `bi === n-1`」—— 末尾那个
 * 被无条件加上，于是 n=6、step=2 时显示 0/2/4 **加 5**，4 和 5 挨在一起，
 * `+6m` 和 `+7m` 直接叠字。从右端锚定后，相邻标签恒差 step 个槽位，不可能挤。
 * 另外从右端锚定还有个附带好处：最右边（最新）那个永远有标签 —— 那是最该读的。
 *
 * `step` 怎么定（task-62 修正）：不拍脑袋估 52px，而是取**本轴上最长标签**的
 * 实际渲染宽。相邻两个被显示的标签中心相距 `step * slot`（`slot = w / n`），
 * 要保证它们之间至少有 `MIN_LABEL_GAP` 的空隙，就得让
 * `step * slot >= 最长标签宽 + MIN_LABEL_GAP`，
 * 即 `step >= ceil( n * (maxLabelW + MIN_LABEL_GAP) / w )`。
 * 这样短标签（相对档）不白白抽稀，长标签（绝对档）也不会叠字。
 */
const labelStep = computed(() => {
  // ⚠️ 这一行是**依赖声明**，不是在用这个值：`monoCharWidth()` 每次都现读 DOM 字号，
  // 而 DOM 读取不是响应式的 —— 不显式把 `labelFont` 读进来，字号变化就不会让本
  // computed 重算，几何会停在旧值上（恢复「估算与被测对象脱钩」那个隐患）。
  void labelFont.value

  const n = history.trend.length
  const w = width.value
  if (n === 0 || w <= 0) return 1
  const maxLabelW = trendLabelWidth(longestLabel())
  if (maxLabelW <= 0) return 1
  const slot = w / n
  const half = maxLabelW / 2
  // 最右/最左的标签会因「不出界」被往中心拽（见 clampLabelX）。
  // 夹取量最坏是 `half + 2 - slot/2`（标签中心本该在边界外）。把这个量加进
  // 所需的中心距，保证夹完之后的相邻标签仍有 >= MIN_LABEL_GAP 的空隙。
  const edgeShift = Math.max(0, half + 2 - slot / 2)
  const requiredCenterGap = maxLabelW + MIN_LABEL_GAP + edgeShift
  return Math.max(1, Math.ceil((n * requiredCenterGap) / w))
})

/**
 * 夹取一个标签的 x 中心，让它的**整条文字**保持在画布内（左右各留 2px）。
 *
 * 为什么按标签自身半宽夹、而不是固定数字：
 *   · `text-anchor="middle"` 表示 `x` 是文字**中心**。原来写死 14 是「默认标签约 28px 宽」
 *     的假设 —— 相对档短标签（`+15m` 23px）时中心离边界 14 反而让它贴边；
 *     绝对档长标签（`11-24 07:06` 64px）时 14 根本容不下，文字半个身子伸出画布。
 *   · 按半宽夹后，长标签的中心会被正确拉回，短标签也不会被硬拽到贴边，
 *     两边标签都完整可见，不会互相挤成同一根边界线。
 *
 * 注意：标签已由 `labelStep` 抽稀过（相邻中心距 ≥ 标签宽 + MIN_LABEL_GAP），
 * 所以这里只负责「不出界」，不能再把它挤得和隔壁叠字 —— 夹取是边界保护，不是间距来源。
 */
function clampLabelX(text: string, labelX: number): number {
  const w = width.value
  if (w <= 0) return labelX
  const half = trendLabelWidth(text) / 2
  const minX = 2 + half
  const maxX = w - 2 - half
  if (minX >= maxX) return w / 2
  return Math.min(Math.max(labelX, minX), maxX)
}

const trendAria = computed(() => {
  const list = history.trend
  if (list.length === 0) return '趋势：暂无数据'
  return `识别趋势，${list[0].label} 到 ${list[list.length - 1].label}，共 ${list.length} 个时间段`
})

/* ── 导出 / 清空 ── */

const exportFailed = ref<string | null>(null)

/**
 * 下载 CSV。
 * BOM 已在 `historyToCsv` 里拼好，**这里不再拼第二次** —— 两个 BOM 会让
 * Excel 第一格多一个不可见字符。
 */
function onExport(): void {
  exportFailed.value = null
  try {
    const { filename, text } = history.exportCsv()
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    // 立刻 revoke 会让部分浏览器来不及取数据，下一帧再放
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  } catch (err) {
    exportFailed.value = err instanceof Error ? err.message : String(err)
  }
}

/**
 * 清空本机历史 —— **不可逆**，所以先二次确认。
 *
 * 为什么确认文案要专门说「不影响已上传的统计」：用户看到「清空」会担心把
 * 后台账号里的数据一起删了。实际只删这台设备的 IndexedDB，服务端那份早就
 * 被删干净了（上传成功后本地条目就删掉了，ADR-004 §6）。
 *
 * `window.confirm` 返回 false（用户点取消）时**什么都不做** —— 验收脚本
 * 专门断言这一条（`page.on('dialog', d => d.dismiss())` 之后数据一条不少）。
 */
function onClear(): void {
  const n = history.records.length
  if (n === 0) return
  const ok = window.confirm(
    `清空这台设备上的 ${n} 条识别记录？\n\n` +
      '只清本机，不影响已经上传到后台的统计。此操作不可撤销。'
  )
  if (!ok) return
  void history.clearAll()
}
</script>

<template>
  <section class="hist" aria-labelledby="hist-title">
    <header class="hist__head">
      <h2 id="hist-title" class="hist__title">识别记录</h2>
      <span class="hist__total" data-hist="total">{{ summary.total }} 条</span>
      <span v-if="history.hiddenCount > 0" class="hist__scope" data-hist="scope">
        已筛掉 {{ history.hiddenCount }} 条
      </span>
      <button
        class="hist__btn"
        type="button"
        data-hist="export"
        :disabled="!summary.total || !history.ready"
        @click="onExport"
      >
        导出 CSV
      </button>
      <button
        class="hist__btn"
        type="button"
        data-hist="clear"
        :disabled="!history.records.length || !history.ready"
        @click="onClear"
      >
        清空
      </button>
    </header>

    <!-- 本地库不可用：如实说，不静默假装成功。
         判据是 `checked && !ready` —— 首帧还在异步 open，只看 ready 会闪一下误报。 -->
    <p v-if="history.checked && !history.ready" class="hist__broken">
      本地记录不可用{{ history.error ? `：${history.error}` : '' }}
    </p>

    <template v-else>
      <!-- 筛选。两组 chip，靠 aria-pressed 表达激活态（无障碍与测试都读它） -->
      <div class="filters">
        <div class="chips" role="group" aria-label="按模式筛选">
          <button
            v-for="opt in MODE_OPTIONS"
            :key="opt.value"
            class="chip"
            type="button"
            :class="{ 'chip--on': history.sourceFilter === opt.value }"
            :aria-pressed="history.sourceFilter === opt.value"
            :data-filter-mode="opt.value"
            @click="setMode(opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>
        <div class="chips" role="group" aria-label="按时间范围筛选">
          <button
            v-for="opt in RANGE_OPTIONS"
            :key="opt.value"
            class="chip"
            type="button"
            :class="{ 'chip--on': history.rangeFilter === opt.value }"
            :aria-pressed="history.rangeFilter === opt.value"
            :data-filter-range="opt.value"
            @click="setRange(opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>

      <!-- 概览。顺序对齐 mockup d 的四栏：总识别次数 / 检出人脸 / 最常出现 / 平均置信度，
           后面补 首位占比 与 时间范围。
           「检出人脸」= summary.totalFaces；**判据是 summary.facesKnown，不是 totalFaces > 0**：
           `faces: 0` 是「确实 0 张脸」（要显示 0），老记录没有该字段才是「不知道」（显示 —）。
           两者和值都是 0，拿和值当存在性判据会把它们混成一个。 -->
      <dl class="stats">
        <div class="stats__item">
          <dt class="stats__k">总识别次数</dt>
          <dd class="stats__v" data-stat="total">{{ summary.total }}</dd>
        </div>
        <div class="stats__item">
          <dt class="stats__k">检出人脸</dt>
          <dd class="stats__v" data-stat="faces">
            {{ summary.facesKnown > 0 ? summary.totalFaces : '—' }}
          </dd>
        </div>
        <div class="stats__item">
          <dt class="stats__k">最常出现</dt>
          <dd class="stats__v">
            <template v-if="topThree.length">
              {{ EMOTION_LABEL[topThree[0].key] }}
              <span class="stats__sub">{{ topThree[0].count }} 次 · {{ pct(topThree[0].share) }}</span>
            </template>
            <template v-else>—</template>
          </dd>
        </div>
        <div class="stats__item">
          <dt class="stats__k">平均置信度</dt>
          <!-- 置信度走全项目统一规则 formatConfidence（一位小数、整数不带 .0），
               与正下方明细表逐字符一致。`formatConfidence` 不含 %，这里自己拼。
               以前用 `pct`（整数）会把 81.2% 压成 81% —— 那是真丢信息，不只是难看。 -->
          <dd class="stats__v">{{ summary.total ? formatPercent(summary.avgConfidence) : '—' }}</dd>
        </div>
        <div class="stats__item">
          <dt class="stats__k">首位占比</dt>
          <dd class="stats__v">{{ summary.total ? pct(summary.dominantShare) : '—' }}</dd>
        </div>
        <div class="stats__item stats__item--wide">
          <dt class="stats__k">时间范围</dt>
          <dd class="stats__v stats__v--mono" data-stat="range">{{ range }}</dd>
        </div>
      </dl>

      <!-- 前三名明细：只列出现过的 -->
      <ul v-if="topThree.length" class="ranks">
        <li v-for="item in topThree" :key="item.key" class="ranks__item">
          <span class="ranks__swatch" :style="{ background: EMOTION_COLOR[item.key] }"></span>
          <span class="ranks__name">{{ EMOTION_LABEL[item.key] }}</span>
          <span class="ranks__count">{{ item.count }}</span>
          <span class="ranks__share">{{ pct(item.share) }}</span>
        </li>
      </ul>

      <!-- 趋势：纯 SVG，宽度变了真重画 -->
      <div class="trend-block">
        <div class="trend-block__head">
          <h3 class="trend-block__title">情绪趋势</h3>
          <span class="trend-block__note" data-trend="note">
            {{ range }} · 共 {{ summary.total }} 次
          </span>
        </div>
        <div
          ref="host"
          class="trend"
          :class="{ 'trend--chart': bars.length > 0 }"
          :style="bars.length > 0 ? { height: `${HEIGHT}px` } : undefined"
          data-trend="host"
        >
          <svg
            v-if="width > 0 && bars.length"
            class="trend__svg"
            data-trend="chart"
            :width="width"
            :height="HEIGHT"
            :viewBox="`0 0 ${width} ${HEIGHT}`"
            role="img"
            :aria-label="trendAria"
          >
            <line
              :x1="0"
              :y1="HEIGHT - LABEL_H"
              :x2="width"
              :y2="HEIGHT - LABEL_H"
              stroke="var(--c-line-2)"
              stroke-width="1"
            />
            <g v-for="(bar, bi) in bars" :key="bar.key">
              <!--
                整根柱子**整体**圆角，不是每段各自圆角。
                用户 18:53 原话：「我们那么多圆角矩形，结果再圆角矩形里面还直来直去的」——
                堆叠柱原来 rx=1，在 18px 圆角的面板里就是「直来直去」。
                但直接把每段的 rx 调大会得到一串珠子（每段四个角都圆），
                所以用 clipPath 把整根柱子的外形裁成圆角矩形，段与段之间仍是直线缝合。
                rect 的 rx 在 clipPath 里按形状几何生效，各浏览器一致。
              -->
              <defs>
                <clipPath :id="`bar-clip-${bar.key}`">
                  <rect :x="bar.x" :y="bar.topY" :width="bar.w" :height="bar.totalH" rx="3" />
                </clipPath>
              </defs>
              <g :clip-path="`url(#bar-clip-${bar.key})`">
                <rect
                  v-for="(seg, si) in bar.segments"
                  :key="`${bar.key}-${si}`"
                  :x="bar.x"
                  :y="seg.y"
                  :width="bar.w"
                  :height="seg.h"
                  :fill="seg.color"
                />
              </g>
              <text
                v-if="(bars.length - 1 - bi) % labelStep === 0"
                class="trend__label"
                :x="clampLabelX(bar.label, bar.labelX)"
                :y="HEIGHT - 5"
                text-anchor="middle"
              >
                {{ bar.label }}
              </text>
            </g>
          </svg>
          <p v-else class="trend__empty">数据还不够画趋势</p>
        </div>
      </div>

      <!-- 明细表 -->
      <div class="table">
        <table class="table__t">
          <thead>
            <tr>
              <th scope="col" class="col-time">时间</th>
              <th scope="col" class="col-mode">模式</th>
              <th scope="col" class="col-faces">人脸</th>
              <th scope="col" class="col-emo">主导表情</th>
              <th scope="col" class="col-conf">置信度</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="rec in history.rows" :key="rec.id" class="table__row" data-hist="row">
              <td class="table__time">{{ stamp(rec.createdAt) }}</td>
              <td><span class="pill">{{ modeOf(rec.sourceKind) }}</span></td>
              <!-- 人脸数：老记录没有 faces 字段 → 「—」。
                   不能写 0 —— `faces: 0` 是「确实一张脸都没有」，
                   老记录是「不知道」，两者和值都是 0，写成同一个数就是编数据。
                   与概览「检出人脸」栏同一口径（summary.facesKnown）。 -->
              <td class="table__faces" data-hist="faces-cell">
                {{ typeof rec.faces === 'number' && Number.isFinite(rec.faces) ? rec.faces : '—' }}
              </td>
              <td class="table__emo">
                <span class="edot" :style="{ background: dotColor(rec.dominant) }"></span>
                <span class="table__emo-name">{{ labelOf(rec.dominant) }}</span>
              </td>
              <td class="table__conf">{{ formatPercent(rec.confidence) }}</td>
            </tr>
          </tbody>
        </table>

        <!-- 两种「空」要分开说：
             ① 一条记录都没有 → 引导去识别
             ② 有记录但被筛没了 → 告诉用户数据还在，并给一条退路
             合并成一句话会让用户以为记录被删了。 -->
        <p v-if="history.rows.length === 0 && history.records.length === 0" class="table__empty">
          还没有记录。识别一张图片、或用摄像头看一眼，这里就会出现。
        </p>
        <p v-else-if="history.rows.length === 0" class="table__empty" data-hist="filtered-empty">
          当前筛选没有记录。
          <button class="table__reset" type="button" data-hist="reset" @click="resetFilters">
            显示全部
          </button>
        </p>
      </div>

      <p v-if="history.pendingCount > 0" class="hist__pending">
        待上传 {{ history.pendingCount }} 条
      </p>
      <p v-if="exportFailed" class="hist__broken">导出失败：{{ exportFailed }}</p>
    </template>
  </section>
</template>

<style scoped>
/* 面板：半透明面 + 1px 半透明线（ADR-007）。不用不透明实色底、不用纯 #fff */
.hist {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  margin-top: var(--s-2);
  padding: var(--s-4);
  background: var(--c-surface-1);
  border: 1px solid var(--c-line-1);
  border-radius: var(--r-md);
  min-width: 0;
}

.hist__head {
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
  flex-wrap: wrap;
  min-width: 0;
}

.hist__title {
  margin: 0;
  font-size: var(--fs-sm);
  font-weight: 650;
  color: var(--c-text-2);
}

.hist__total {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

/* 「已筛掉 N 条」的提示文字。用第 2 档（清楚但不抢视线） */
.hist__scope {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

.hist__btn {
  padding: 4px var(--s-3);
  font-size: var(--fs-xs);
  color: var(--c-text-2);
  border: 1px solid var(--c-line-2);
  border-radius: var(--r-pill);
  transition:
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out);
}

/* 第一个按钮推到右边，后面的跟着排 */
.hist__btn[data-hist='export'] {
  margin-left: auto;
}

.hist__btn:hover:not(:disabled) {
  color: var(--c-text);
  border-color: var(--c-line-3);
}

.hist__btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.hist__broken {
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--c-text-2);
  word-break: break-word;
}

.hist__pending {
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

/* ── 筛选 chips ── */
.filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  flex-wrap: wrap;
}

.chips {
  display: flex;
  gap: var(--s-1);
  flex-wrap: wrap;
}

.chip {
  padding: 4px var(--s-3);
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  border: 1px solid var(--c-line-2);
  border-radius: var(--r-pill);
  transition:
    color var(--dur-fast) var(--ease-out),
    background-color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out);
}

.chip:hover {
  color: var(--c-text-2);
  border-color: var(--c-line-3);
}

/* 激活态：升一档面 + 亮一档边 + 正文色。不用实色底、不用强调色铺满 */
.chip--on {
  color: var(--c-text);
  background: var(--c-surface-3);
  border-color: var(--c-line-3);
}

/* ── 统计卡 ── */
.stats {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-2) var(--s-3);
  margin: 0;
  min-width: 0;
}

.stats__item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.stats__item--wide {
  grid-column: 1 / -1;
}

.stats__k {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

.stats__v {
  margin: 0;
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--c-text);
}

.stats__v--mono {
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  font-weight: 500;
}

.stats__sub {
  margin-left: var(--s-1);
  font-size: var(--fs-xs);
  font-weight: 400;
  color: var(--c-text-3);
}

/* ── 前三名 ── */
.ranks {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  margin: 0;
  padding: 0;
  list-style: none;
}

.ranks__item {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  font-size: var(--fs-xs);
}

.ranks__swatch {
  width: 8px;
  height: 8px;
  /* 用户 18:53 原话：「我们那么多圆角矩形，结果再圆角矩形里面还直来直去的」。
     8×8 配 2px 圆角，视觉上就是个小方块；3px 在 8px 的边上已经能读出圆。
     不用 var(--r-xs)=8px —— 那会让 8×8 变成正圆，和旁边 8px 的表情圆点撞型。 */
  border-radius: 3px;
  flex: 0 0 auto;
}

.ranks__name {
  color: var(--c-text-2);
}

.ranks__count {
  margin-left: auto;
  color: var(--c-text);
  font-family: var(--font-mono);
}

.ranks__share {
  min-width: 34px;
  text-align: right;
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

/* ── 趋势 ── */
.trend-block {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  min-width: 0;
}

.trend-block__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-2);
  flex-wrap: wrap;
}

.trend-block__title {
  margin: 0;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--c-text-2);
}

.trend-block__note {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

.trend {
  width: 100%;
  min-width: 0;
}

/*
 * ⚠️ 这里必须把 SVG **脱离文档流**，不能用「给 SVG 一个 width 属性」的办法。
 *
 * 踩过的坑（task-48 实测）：SVG 带了 `:width="width"`，而 `width` 是
 * ResizeObserver 从**容器**量来的 —— 于是「量容器 → 写进 SVG 宽度 → SVG 的
 * 固有宽度又变成容器的 min-content 下限 → 容器量出来只会更大」形成正反馈。
 * 症状有两个，根因只有一个：
 *   ① 容器卡在 422px 不动，resize 时柱子几何完全不变（看着像 CSS 拉伸）；
 *   ② 375px 视口下整页溢出 163px（workspace 被撑到 538px）。
 *
 * 绝对定位的元素不参与 min-content 计算，正反馈被切断：
 * 容器宽度由父级决定（= 可用宽度），SVG 只管按量到的宽度画。
 * viewBox 仍是 `0 0 width HEIGHT`，CSS 尺寸也恰好等于 width × HEIGHT，
 * 所以缩放比是 1:1 —— 几何是 JS 算出来的，CSS 只是摆放。
 */
.trend--chart {
  position: relative;
}

.trend__svg {
  display: block;
}

.trend--chart .trend__svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

.trend__label {
  font-size: 10px;
  font-family: var(--font-mono);
  /* 第 3 档（约 5.2:1）是「可以写文字」的最低档；第 4 档只给非文字用 */
  fill: var(--c-text-3);
}

.trend__empty {
  margin: 0;
  padding: var(--s-4) 0;
  text-align: center;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

/* ── 明细表 ── */
.table {
  min-width: 0;
}

.table__t {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fs-xs);
  table-layout: fixed;
}

.table__t th {
  text-align: left;
  font-weight: 500;
  color: var(--c-text-3);
  padding: 6px var(--s-2);
  /* 表头不许折行：折成两行会把表头高度撑开、和下面的数据行错位
     （375px 下「置信度」这么折过）。折行 = 宽度不够，该调列宽而不是让它折。 */
  white-space: nowrap;
  /* 表头下沿一条线即可 —— 行分隔用 td 的 border-bottom，
     两处都画会得到「双线」（ADR-007 相邻元素只画一次边） */
  border-bottom: 1px solid var(--c-line-2);
}

.table__t td {
  padding: 6px var(--s-2);
  color: var(--c-text-2);
  border-bottom: 1px solid var(--c-line-1);
  /* 长内容截断而不是撑宽表格 —— 撑宽会顶破 375px 视口 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 最后一行不画底线，否则和面板/容器边叠成双线 */
.table__t tbody tr:last-child td {
  border-bottom: none;
}

/*
 * 默认列宽（>480px）。五列：时间 / 模式 / 人脸 / 主导表情 / 置信度。
 * 「人脸」列最窄 —— 内容最多两位数字，但表头「人脸」两个字要 24px。
 */
.col-time {
  width: 26%;
}

.col-mode {
  width: 18%;
}

.col-faces {
  width: 10%;
}

.col-emo {
  width: 26%;
}

.col-conf {
  width: 20%;
  text-align: right;
}

/*
 * 时间列**允许折行**（"11-27" / "19:39" 两行），只在装不下时才折。
 *
 * ⚠️ 选择器必须带上 `.table__t td` 前缀，不能只写 `.table__time`。
 * 基础规则 `.table__t td { white-space: nowrap }` 的权重高于 `.table__time`
 * （scoped 后分别是 `.table__t td[data-v]` 与 `.table__time[data-v]`），
 * 只写类名会被 nowrap 压掉 —— 我第一版就这么写，320px 下量出来仍是
 * scrollWidth 85 > clientWidth 68，折行根本没生效。
 *
 * 为什么让时间折行而不是继续挤别的列：`MM-DD HH:mm` 等宽 11 字符实需 ~85px，
 * 320px 下整表可用才 ~262px，硬塞必然截成「11-27 1…」—— 那是**丢信息**；
 * 折成两行保住全部信息，代价只是行高多一点。宽屏下装得下就完全不折，自适应。
 */
.table__t td.table__time {
  color: var(--c-text-3);
  font-family: var(--font-mono);
  white-space: normal;
  word-break: keep-all;
}

/* 「—」与数字都用等宽，列宽不会随内容跳动 */
.table__faces {
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

.table__conf {
  text-align: right;
  color: var(--c-text);
  font-family: var(--font-mono);
}

.table__emo {
  display: flex;
  align-items: center;
  gap: var(--s-1);
}

.table__emo-name {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 表情色点。8px 圆点 —— 与趋势图的柱子同色系，扫一眼能对上 */
.edot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: 0 0 auto;
}

/* 模式胶囊：短标签 + 一档面 + 一档边 */
.pill {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 var(--s-2);
  border-radius: var(--r-pill);
  background: var(--c-surface-2);
  border: 1px solid var(--c-line-1);
  color: var(--c-text-3);
}

.table__empty {
  margin: 0;
  padding: var(--s-3) 0;
  text-align: center;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

/* 被筛空时的退路按钮。做成 inline，句子读得通 */
.table__reset {
  margin-left: var(--s-1);
  font-size: var(--fs-xs);
  color: var(--c-text-2);
  border-bottom: 1px solid var(--c-line-2);
}

.table__reset:hover {
  color: var(--c-text);
  border-bottom-color: var(--c-line-3);
}

/*
 * 窄屏 421–480px：五列重排。
 * ⚠️ 这里必须**列出全部五列**。`table-layout: fixed` 下没写宽度的列只会分到
 * 「剩余空间」，而其余列已经占满 100% ⇒ 剩下的正好是 0，「人脸」列会被压没。
 * 加列时最容易漏的就是这一处。
 */
@media (max-width: 480px) {
  .hist {
    padding: var(--s-3);
  }

  .col-time {
    width: 24%;
  }

  .col-mode {
    width: 20%;
  }

  .col-faces {
    width: 13%;
  }

  .col-emo {
    width: 22%;
  }

  .col-conf {
    width: 21%;
  }
}

/*
 * 320px 极窄屏（task-57 P1，独立审计员带放大截图给的硬证据）。
 *
 * 实测到的两个真缺陷，**横向溢出都是 0**，全靠 `scrollWidth > clientWidth` 才量出来：
 *   ① `td.table__time` scrollWidth=93 > clientWidth=79，"11-27 18:45" 渲染成「11-27 1…」；
 *   ② 「摄像头」三字胶囊宽 54px，而列内容宽只有 52px → 右圆角被削平成硬边。
 *      只有三字模式会破，宽屏测不出来。
 *
 * 这里同时要装下第 5 列（人脸），所以列宽是**一起重排**的，不是先加列再回头挤。
 * 三个手段，缺一不可：
 *   · 横向 padding 从 8px 收到 4px —— 5 列 × 8px = 40px，占 320px 下表格宽度的 ~15%，
 *     这是最大的一笔；
 *   · 时间列**允许折行**（"11-27" / "18:45" 两行）。320px 下 11 字符等宽时间要 ~80px，
 *     硬塞进 ~70px 必然截断；折行保住了全部信息，比截断「11-27 1…」好得多。
 *     表头仍然 nowrap（折行会让表头变高、和数据行错位）；
 *   · 模式胶囊 padding 收到 6px，「摄像头」从 54px 降到 50px 刚好进得去。
 */
@media (max-width: 420px) {
  .table__t th,
  .table__t td {
    padding-inline: var(--s-1);
  }

  /*
   * 320px 下整表可用宽只有 ~250px，五列分摊后每列内容宽都只有 30~50px，
   * 所以每一列都必须按**表头文字实测宽度**倒推，不能凭比例感觉分：
   *   时间「11-27」折行后单行 ~35px · 模式「摄像头」胶囊 48px ·
   *   人脸「人脸」24px · 主导表情「主导表情」48px（这是最宽的表头）·
   *   置信度「置信度」36px。
   * 之前 col-emo 给 20% 时「主导表情」文字 48 > 内容 44.39，被切 3.61px ——
   * 这个数只有用 Range 量真实文字宽才看得见（scrollWidth 判据全程报 PASS）。
   */
  .col-time {
    width: 18%;
  }

  .col-mode {
    width: 24%;
  }

  .col-faces {
    width: 14%;
  }

  .col-emo {
    width: 23%;
  }

  .col-conf {
    width: 21%;
  }

  .table__t td.table__time {
    white-space: normal;
  }

  .table__t .pill {
    padding: 0 5px;
  }
}
</style>
