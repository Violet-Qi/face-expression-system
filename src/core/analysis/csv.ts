/**
 * 识别历史 → CSV（纯函数层，零 DOM、零浏览器 API）
 *
 * 口径来源：1.x `face-expression-system-exp/js/stats-trend.js` 的 `exportTrendCsv()`
 *   · 字段转义：`/[",\r\n]/` 命中就用双引号包起来、内部 `"` → `""`（RFC4180）
 *   · 字符串拼接 `'\uFEFF' + rows.join('\r\n')`
 *   · 置信度写成 `(v * 100).toFixed(1)`
 *   · 带一列「相对首条记录的秒数」
 *
 * 三条纪律：
 *   1. **必须带 UTF-8 BOM**（`\uFEFF`）。备忘录 §7 第 ⑦ 条：不带 BOM 时 Excel 会按本地编码
 *      （中文 Windows 猜 GBK）打开，中文全是乱码。文件头注释写在这里，改的人看得见。
 *   2. **时间一律由参数注入**，函数内不调 `Date.now()`。
 *   3. **隐私红线**（备忘录「五条绝对不能碰」）：只导出 `HistoryRecord` 已有的
 *      时间/表情/置信度/来源/同步状态。**绝不导出** `thumbnail`（dataURL 就是图像数据）、
 *      128 维人脸特征、姓名、box 坐标、关键点。见下方 `EXPORTED_FIELDS` 的显式白名单。
 */
import { EMOTION_LABEL } from '../types'
import { isEmotionKey } from './stats'
import type { HistoryRecord } from '../storage/types'

/**
 * 只导出这些字段 —— **显式白名单**，不是为了好看，是为了让「多导出一个字段」这件事
 * 必须来这里改一行、必须被 code review 看见。`HistoryRecord` 里唯一被排除的是
 * `thumbnail`（它是 `data:image/...;base64,...`，等于把原图导出，隐私红线）。
 */
export const EXPORTED_FIELDS = [
  'id',
  'createdAt',
  'dominant',
  'confidence',
  'sourceKind',
  'faces',
  'synced'
] as const

/** CSV 表：表头 + 数据行，都是字符串 */
export interface CsvTable {
  header: string[]
  rows: string[][]
}

/** `sourceKind` → 中文模式名。1.x 只有「摄像头实时 / 图片识别」两种，2.0 细分成四类 */
const SOURCE_LABEL: Record<HistoryRecord['sourceKind'], string> = {
  image: '图片识别',
  video: '视频文件',
  camera: '摄像头实时',
  // `cascade` 是历史遗留来源：异构双引擎现在是图片页的引擎，不再是一次单独的识别来源
  // （用户 m09215）。但**老记录里可能存在这个值**，所以类型与标签都保留 ——
  // 删掉它会让老记录导出时落进「原样透出」分支，显示成一个英文词。
  // 标签用全称（用户 m04934：对外一律叫「异构双引擎级联」）。
  cascade: '异构双引擎级联'
}

/**
 * 已知来源 → 中文；未知来源**原样透出**（不猜、不吞）。
 * 存储层将来加了新来源而这里没同步时，宁可让用户看见一个英文词，也别显示成错的分类。
 */
function sourceLabel(kind: string): string {
  return Object.prototype.hasOwnProperty.call(SOURCE_LABEL, kind)
    ? SOURCE_LABEL[kind as HistoryRecord['sourceKind']]
    : kind
}

/** 表情中文名：七类走 `EMOTION_LABEL`，其余（如 `uncertain`）原样透出 */
function emotionLabel(dominant: string): string {
  return isEmotionKey(dominant) ? EMOTION_LABEL[dominant] : dominant
}

/** epoch ms → `2026-11-24 09:30:15`（本地时间，便于人眼看；不写时区后缀，与 1.x 一致） */
function formatLocalStamp(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return ''
  const d = new Date(epochMs)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  )
}

/**
 * 把历史记录排成 CSV 表。
 *
 * 列：序号 / 时间 / 相对首条(秒) / 表情 / 置信度(%) / 来源 / 是否已同步
 *
 * **先按 `createdAt` 升序排**（再按 `id` 兜底保证确定性）：
 *   · 相对秒数必须有稳定的基准（1.x 用 `trendData[0].time`，这里用**最早一条**）；
 *   · 存储层 `listHistory()` 返回的是**降序**，直接导出会让「相对首条」变成递减的负数。
 */
export function toCsvRows(records: readonly HistoryRecord[]): CsvTable {
  const sorted = records.slice().sort((a, b) => {
    const at = Number.isFinite(a.createdAt) ? a.createdAt : 0
    const bt = Number.isFinite(b.createdAt) ? b.createdAt : 0
    if (at !== bt) return at - bt
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

  const header = ['序号', '时间', '相对首条(秒)', '表情', '置信度(%)', '来源', '人脸数', '是否已同步']
  const baseMs = sorted.length > 0 && Number.isFinite(sorted[0].createdAt) ? sorted[0].createdAt : 0

  const rows = sorted.map((record, index) => {
    const offsetSec = Number.isFinite(record.createdAt) ? (record.createdAt - baseMs) / 1000 : 0
    return [
      String(index + 1),
      formatLocalStamp(record.createdAt),
      offsetSec.toFixed(2),
      emotionLabel(record.dominant),
      /*
       * ⚠️ 这里是**刻意的例外**：不走 `presentation.ts` 的 `formatConfidence()`。
       *
       * CSV 的这一列是**数据列**，不是界面文案。界面文案要「整数不带 .0」是为了
       * 好看（「90%」比「90.0%」干净），而数据列的诉求正相反：**定长一位小数**
       * 才能让 Excel 里整列左对齐、排序与画图都稳。混进 `90` / `81.2` / `100`
       * 这种变长字符串，Excel 会按文本排（`100` 排在 `81.2` 前面），画图也断。
       *
       * 所以同一个置信度在**界面**与**导出**里格式不同，这是设计不是疏漏。
       * `_headless_exp/_v2_confidence_guard.js` 对本文件的豁免**要求注释里
       * 必须写明理由**（数据列 + Excel + 对齐 + 刻意）—— 拿掉这段注释，
       * 守卫立刻转红，豁免不能是无声的。
       */
      Number.isFinite(record.confidence) ? (record.confidence * 100).toFixed(1) : '',
      sourceLabel(record.sourceKind),
      /*
       * 「人脸数」列。空值写**空字符串**，与上面 `confidence` 非有限值写 `''` 同一口径。
       *
       * ⚠️ **不要写 0**。`faces === undefined` 是「这条老记录没有这个信息」（task-57
       * 之前写入的记录都没有），不是「检出 0 张脸」。写成 0 的话，Excel 里 SUM 出来的
       * 「总检出人脸」会把一堆「不知道」当成 0 加进去 —— 数字看着更完整，其实是错的。
       * 空单元格在 Excel 里天然不参与 SUM/AVERAGE，正好就是我们要的语义。
       * 这是与 `confidence` 那条例外**同源**的理由：CSV 是数据列，宁可留空也不编数。
       */
      typeof record.faces === 'number' && Number.isFinite(record.faces) ? String(record.faces) : '',
      record.synced ? '是' : '否'
    ]
  })

  return { header, rows }
}

/**
 * 单字段转义（RFC4180）：含逗号 / 双引号 / CR / LF 时用双引号包起来，内部 `"` → `""`。
 * 与 1.x `csvField()` 同一规则。
 */
export function csvField(value: unknown): string {
  const s = value === undefined || value === null ? '' : String(value)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** UTF-8 BOM —— Excel 认它才不会把中文当 GBK 猜。**删掉它 = 中文乱码事故。** */
export const UTF8_BOM = '\uFEFF'

/**
 * 表格 → CSV 文本。
 *
 * · 第一行是表头，其后是数据行；
 * · 行尾统一 `\r\n`（Excel 友好，也满足 RFC4180）；
 * · 开头带 UTF-8 BOM。
 *
 * 也接受裸的 `string[][]`（此时不额外加表头），方便调用方只导数据行。
 */
/** 运行时区分「表对象」与「裸二维数组」—— `Array.isArray` 在这里收窄不干净，写个显式守卫 */
function isCsvTable(value: CsvTable | readonly (readonly string[])[]): value is CsvTable {
  return !Array.isArray(value)
}

export function toCsvText(table: CsvTable | readonly (readonly string[])[]): string {
  // 注意别写成 `[...header.map(...), ...rows.map(...)]`：
  // 展开 `string[]` 会把表头**拆成一个个单元格**，跟数据行混成一层。表头是一整行，得包起来。
  const lines: readonly (readonly string[])[] = isCsvTable(table)
    ? [table.header, ...table.rows]
    : (table as readonly (readonly string[])[])

  const body = lines
    .map((row) => row.map((cell) => csvField(cell)).join(','))
    .join('\r\n')
  return UTF8_BOM + body
}

/** 便捷组合：历史记录直接出 CSV 文本（等价于 `toCsvText(toCsvRows(records))`） */
export function historyToCsv(records: readonly HistoryRecord[]): string {
  return toCsvText(toCsvRows(records))
}

/**
 * 导出文件名：`千花_识别记录_20261124-0930.csv`
 *
 * 规则**定死**（改这里等于改用户看得到的名字，别随手改）：
 *   · 前缀固定 `千花_识别记录_`；
 *   · 时间戳 `YYYYMMDD-HHmm`，用**本地时间** —— 文件名是给用户对表用的，
 *     要跟他的墙上时钟一致（1.x 也是本地时间）；
 *   · 到分钟为止，不含秒：同名冲突由调用方加序号，别塞到这里；
 *   · 只含中文、数字、下划线、连字符、点 —— 没有空格 / 冒号 / 斜杠，
 *     这三种在 Windows 上要么非法要么让人头疼。
 *
 * `now` 必须由调用方注入（纪律 2）。
 */
export function historyFilename(now: number): string {
  const d = new Date(now)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}`
  return `千花_识别记录_${stamp}.csv`
}
