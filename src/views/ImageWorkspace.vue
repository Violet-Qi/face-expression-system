<script setup lang="ts">
/**
 * 图片识别页 —— 2.0 的核心引擎入口
 *
 * 引擎链路（ADR-003）：
 *   图片 → **异构双引擎级联** = face-api 判定（七类概率）+ MediaPipe 强度（52 维肌肉动作）
 *   视频 / 摄像头 → 精度优先 + 增强表情模型，不走 face-api
 *
 * ⚠️ 2026-11-24 修：**异构双引擎不是独立入口，它就是「图片识别」本身。**
 * 用户 m06984 的原话是「普通的图片识别换成异构双引擎」——即同一个功能换引擎，
 * 不是新增一个平行功能。原先代码里引擎表已经对了（`SCENE_ENGINE.image = 'cascade'`），
 * 但**另开了一个 `/cascade` 页面 + 顶栏 tab**，等于同一件事开两个门。
 * 现在把 `/cascade` 独有的能力**逐条搬进来**再删掉那个页面：
 *   · 五项强度明细（眉头紧绷 / 嘴角上扬 / 眼周收紧 / 张口程度 / 面部活跃度）→ 本页「面部强度」区
 *   · 「实验功能 · 未参与正式统计」标识 → **刻意不带过来**（它已不是实验功能了）
 *   · 结果不写 store / 不记历史 → **反过来**：本页的结果就该进 store 与历史
 *
 * 装配集中在 `core/engines/bootstrap.ts`，本页只说「我要 image 场景的引擎」。
 */
import { onMounted, onUnmounted, ref, computed, nextTick, watch } from 'vue'
import AppTopBar from '../components/AppTopBar.vue'
import AuthDialog from '../components/AuthDialog.vue'
import { engineRegistry } from '../core/engines/registry'
import { setupEngines, resolveEngine } from '../core/engines/bootstrap'
import { useRecognitionStore } from '../stores/recognition'
import { useHistoryStore } from '../stores/history'
import { useAuthStore } from '../stores/auth'
import { EMOTION_LABEL, EMOTION_COLOR } from '../core/types'
import type { Box, FaceResult } from '../core/types'
import { confidenceLevel, distributionSegments, topEmotions, formatPercent } from '../core/analysis/presentation'
import { coverMapping, boxToCssCover } from '../core/analysis/overlay'
// 批量汇总复用历史页那套「累计次数」统计（stats.ts 的 topEmotions 与 presentation.ts 的同名函数
// **不同域**：前者接次数、后者接七类概率，别拿错）。
import { emptyEmotionCounts, topEmotions as topEmotionCounts } from '../core/analysis/stats'
import { newClientId } from '../core/storage/types'
import type { HistoryRecord } from '../core/storage/types'

const store = useRecognitionStore()
const history = useHistoryStore()
const auth = useAuthStore()

/* ── 游客门槛（task-61）───────────────────────────────────────────────
 *
 * 游客只能体验 **1 次**（服务端 `guest_trials` 的语义就是「只能一次」）。
 * 判定逻辑在 `core/api/guest.ts`（纯函数、可单测），这里只挂调用点。
 *
 * ⚠️ **为什么门槛不能靠服务端单独决定**：ADR-004 离线优先 + ADR-016 识别
 * 不许依赖 `/api`。够不着服务端时**只信本机计数** —— 断网时把用户挡在门外，
 * 等于产品自己不可用。这是刻意的失败方向，详见 `guest.ts` 文件头。
 *
 * ⚠️ **三个识别入口都接了门槛**：本页（图片）、`CameraView`（摄像头）、
 * `VideoView`（视频）。三页的判定逻辑同一份（`core/api/guest.ts` + `auth.checkGuestGate()`），
 * 时机口径也一致：**进门先查证，出门才盖章** —— 开算前判、真检出人脸之后才扣。
 * task-63 补齐了后两页；改门槛语义时**三页要一起看**，别只改一处。
 */
const authOpen = ref(false)
const guestReason = ref<string | undefined>(undefined)
/** 门槛拦下的提示（显示在页面上，不是弹层 —— 弹层只负责登录这件事） */
const guestBlocked = ref(false)

/**
 * 识别前的门槛。返回 true = 放行。
 *
 * 已登录用户直接放行（`checkGuestGate` 内部判掉），所以这里不需要再判一次。
 */
async function guardGuest(): Promise<boolean> {
  const decision = await auth.checkGuestGate()
  if (decision.allowed) {
    guestBlocked.value = false
    return true
  }
  guestBlocked.value = true
  guestReason.value =
    decision.reason === 'server'
      ? '这台设备的免费体验次数已经用完了。注册或登录后可以继续识别。'
      : '免费体验次数已经用完了。注册或登录后可以继续识别。'
  return false
}

const fileInput = ref<HTMLInputElement | null>(null)
const dragging = ref(false)

/* ── 多图队列（task-65）───────────────────────────────────────────────
 *
 * 用户 m12295：「多图识别这个功能**做进双引擎里面**，识别慢一点就慢一点」
 * ⇒ 多图就是本页的一件事，不用另开页面（异构双引擎本来就是图片页的引擎）。
 *
 * 设计取舍（对着 1.x `js/image-select.js` 抄语义，不抄它的全局变量）：
 *   · 队列是**追加**的：连着拖两批就是 3 + 2 = 5 张。清空由「清空」按钮负责。
 *   · 一次选图/拖放**只自动识别第一张新增的**——保留原来「选图即出结果」的手感；
 *     整批跑由「批量识别」按钮触发（否则一次拖 30 张会直接卡住页面）。
 *   · 每张的 `url` 是 object URL，**移除/清空/换批必须 revoke**。
 *     1.x 踩过：连续换图不 revoke，内存一路涨到标签页被回收。
 */
type QueueStatus = 'idle' | 'done' | 'error'

interface QueueItem {
  id: string
  file: File
  /** object URL —— 生命周期跟着这一项，移除时 revoke */
  url: string
  status: QueueStatus
  results?: FaceResult[]
  costMs?: number
  error?: string
}

const queue = ref<QueueItem[]>([])
const currentIdx = ref(0)
/** 被跳过的文件及原因。1.x 的口径：**逐张列原因，不整批拒绝** */
const skipped = ref<string[]>([])

/** 1.x `config.js:27` 的 `MAX_FILE_MB = 10`，沿用同一个上限（不是新语义） */
const MAX_FILE_MB = 10

/** 当前选中那张的 object URL —— 模板与检测框都只看它 */
const previewUrl = computed<string | null>(() => queue.value[currentIdx.value]?.url ?? null)

const currentItem = computed<QueueItem | null>(() => queue.value[currentIdx.value] ?? null)

/** 图片文件名里最长的那个会撑爆缩略图条，所以只在「第 N / 共 M」旁显示，不塞进每格 */

/**
 * 装配引擎（幂等，整个应用一份）。
 * 这里**只装配不加载** —— 18MB 的强度模型要等到真正识别时才下，
 * 不然一进页面就吃带宽（对应学长说的「模型加载挂 onMounted」，
 * 但加载时机该由「用户要用了」决定，不是「页面出现了」决定）。
 */
onMounted(() => {
  setupEngines()
  scheduleDetBox()
  // ③ 全局错误钩子（task-66）：引擎把异常抛成 pageerror 时，也要把 UI 救回来
  window.addEventListener('error', onGlobalError)
  window.addEventListener('unhandledrejection', onGlobalError)
})

/** 卸载时不销毁引擎（模型是重资源，跨页面复用），只释放本页创建的全部 object URL */
onUnmounted(() => {
  window.removeEventListener('error', onGlobalError)
  window.removeEventListener('unhandledrejection', onGlobalError)
  for (const it of queue.value) URL.revokeObjectURL(it.url)
  queue.value = []
  detBoxObserver?.disconnect()
  detBoxObserver = null
  // 离开页面时不留一个"还在识别"的状态（task-66：busy 是全局 store，不清会带到别的页）
  store.resetBusy()
  detectEpoch += 1
})

/** 主结论的置信档位（确定 / 较可能 / 存疑） */
const confidence = computed(() =>
  store.topFace ? confidenceLevel(store.topFace.confidence) : null
)

/** 一条归一化分布条的 7 段占比 */
const segments = computed(() =>
  store.topFace ? distributionSegments(store.topFace.expressions) : []
)

/** 图例：前 3 名 + 「其他 N 类共 xx%」 */
const legend = computed(() =>
  store.topFace ? topEmotions(store.topFace.expressions, 3) : null
)

/** 低置信时的建议提示（仅档位为「存疑」才显示） */
const lowConfidenceHint = computed(() =>
  store.topFace && confidence.value?.tier === 'low'
)

/** 分布条背景：7 段按占比拼成一条横向渐变（分段用表情色，条上不写数字） */
const distStyle = computed(() => {
  if (!segments.value.length) return {}
  let cursor = 0
  const stops = segments.value.map((seg) => {
    const from = cursor
    const to = cursor + seg.ratio * 100
    cursor = to
    return `${EMOTION_COLOR[seg.key]} ${from.toFixed(2)}% ${to.toFixed(2)}%`
  })
  return { background: `linear-gradient(90deg, ${stops.join(', ')})` }
})

/** 分布条的可访问标签（7 段占比）。与判定行、图例同格式，别这里又换成整数 */
const distAria = computed(() =>
  segments.value
    .map((seg) => `${EMOTION_LABEL[seg.key]}${seg.percentText}%`)
    .join('，')
)

/**
 * 面部强度五项 —— **从原 `/cascade` 页搬过来的能力**。
 *
 * 这是「第二双眼」唯一无法用一句话替代的东西：`intensityText` 给的是人话摘要
 * （「微微一笑」），而这里给的是**逐项数值**，用户能看见「嘴角扬了 0.87、
 * 眼周却只有 0.31」这种分离度。删页面时若不搬这一块，等于静默丢功能。
 *
 * 强度模型没就绪时 `intensities` 为空 → 整段不出现，**不显示五个 0**（那是假数据）。
 */
const meters = computed(() => {
  const raw = store.topFace?.intensities
  if (!raw) return [] as Array<{ name: string; value: number }>
  return Object.entries(raw).map(([name, value]) => ({ name, value }))
})

function pickFile(): void {
  fileInput.value?.click()
}

function onFileChange(e: Event): void {
  const input = e.target as HTMLInputElement
  const files = input.files ? Array.from(input.files) : []
  // 清掉 value：同一个文件再选一次也要能触发 change（否则第二次点击毫无反应）
  input.value = ''
  void acceptFiles(files)
}

function onDrop(e: DragEvent): void {
  dragging.value = false
  const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : []
  void acceptFiles(files)
}

/**
 * 探测一张图**能不能真的解码**（task-66）。
 *
 * ⚠️ 为什么 MIME + 大小不够：浏览器对 `xxx.jpg` 是**按扩展名**给 MIME 的，
 * 一个 28 字节的截断文件照样拿到 `image/jpeg`。它进队列后 `<img>` 的
 * `complete === true` 但 `naturalWidth/Height === 0`，送进 face-api 会从 tfjs
 * 内部抛 `Dimensions.constructor - expected width and height to be valid numbers`
 * —— 而且那个异常**不是从 `await detect()` 里 reject 出来的**，`catch`/`finally`
 * 全都不跑，UI 永久卡在「识别中…」。真正的判据只有一条：**解码后宽高 > 0**。
 *
 * 优先 `createImageBitmap`（不碰 DOM、快），老引擎没有它才退回 `<img>.decode()`。
 * 两条路径都必须把资源**释放**掉（`bitmap.close()` / `revokeObjectURL`）——
 * 拖 200 张进来时这里漏一次就是 200 份解码位图挂着不放。
 */
async function canDecode(file: File): Promise<boolean> {
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null
    try {
      bitmap = await createImageBitmap(file)
      return bitmap.width > 0 && bitmap.height > 0
    } catch {
      return false
    } finally {
      bitmap?.close()
    }
  }

  // 兜底路径：与页面真正渲染用的 <img> 同一套解码器，判据同源
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    if (typeof img.decode === 'function') {
      await img.decode()
    } else {
      await new Promise<void>((res, rej) => {
        img.addEventListener('load', () => res(), { once: true })
        img.addEventListener('error', () => rej(new Error('decode failed')), { once: true })
      })
    }
    return img.naturalWidth > 0 && img.naturalHeight > 0
  } catch {
    return false
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * 逐张校验并**追加**进队列。
 *
 * 坏文件单独列原因、不整批拒绝（1.x `image-select.js:26-31` 的口径）：
 * 拖 5 张进来有 1 张是 PDF，剩下 4 张照样能识别，提示里写明那 1 张为什么被跳过。
 */
async function acceptFiles(files: File[]): Promise<void> {
  if (!files.length) return
  /** 带原始下标的跳过原因 —— 最后按下标排序，提示里的顺序才和用户选的顺序一致 */
  const bad: Array<{ at: number; text: string }> = []
  const candidates: Array<{ at: number; file: File }> = []

  files.forEach((f, at) => {
    if (!f.type.startsWith('image/')) {
      bad.push({ at, text: `${f.name}（不是图片格式）` })
      return
    }
    if (f.size > MAX_FILE_MB * 1024 * 1024) {
      bad.push({ at, text: `${f.name}（${(f.size / 1024 / 1024).toFixed(1)} MB，超过 ${MAX_FILE_MB} MB）` })
      return
    }
    candidates.push({ at, file: f })
  })

  // 并行探测（一张坏解码不了的不影响其它张），但结果按下标回填，顺序稳定
  const probed = await Promise.all(candidates.map((c) => canDecode(c.file)))
  const added: QueueItem[] = []
  candidates.forEach((c, i) => {
    if (!probed[i]) {
      bad.push({ at: c.at, text: `${c.file.name}（图片损坏或无法打开）` })
      return
    }
    added.push({ id: newClientId(), file: c.file, url: URL.createObjectURL(c.file), status: 'idle' })
  })

  skipped.value = bad.sort((a, b) => a.at - b.at).map((b) => b.text)
  if (!added.length) return

  const firstNew = queue.value.length
  queue.value = [...queue.value, ...added]
  selectAt(firstNew)
  // Vue 的 DOM 更新是异步的：此刻 <img> 还没被渲染出来。
  // 不等这一帧，runDetect 里的 getElementById('fe-preview') 会拿到 null 而静默返回。
  await nextTick()
  /*
   * 只在**这一批恰好 1 张**时自动识别。
   *
   * 理由：单张进来还要再点一下按钮，是白白多一步（原来"选图即出结果"的手感要留住）；
   * 而一次拖 20 张若自动跑，用户会看到页面被按住几十秒 —— 用户接受的是
   * 「单张慢一点」，不是「点了没反应」。多张的整批交给「批量识别」按钮，
   * 那也正好说明那个按钮为什么存在。
   */
  if (added.length === 1) await runDetect()
}

/** 切换选中项；把该项已有的结果重新放进 store（切回去不该丢掉上次识别） */
function selectAt(idx: number): void {
  if (!queue.value.length) return
  const n = queue.value.length
  currentIdx.value = ((idx % n) + n) % n
  const item = currentItem.value
  if (item?.results?.length) store.setResults(item.results, item.costMs ?? 0)
  else store.clearResults()
  // 切到一张失败过的图，也要如实告诉用户它为什么没结果（而不是显示成"没识别过"）
  if (item?.status === 'error') store.detectError = item.error ?? '这张图片没能识别出来，换一张试试。'
  scheduleDetBox()}

/** 上一张 / 下一张 —— **到头回绕**（1.x `gotoPrevImage/gotoNextImage` 的语义） */
function gotoPrev(): void {
  if (queue.value.length < 2) return
  selectAt(currentIdx.value - 1)
}

function gotoNext(): void {
  if (queue.value.length < 2) return
  selectAt(currentIdx.value + 1)
}

/** 移除单张：**先 revoke 它的 object URL**，再改数组，最后把选中项夹回合法范围 */
function removeAt(idx: number): void {
  const item = queue.value[idx]
  if (!item) return
  URL.revokeObjectURL(item.url)
  const next = queue.value.filter((_, i) => i !== idx)
  queue.value = next
  if (!next.length) {
    currentIdx.value = 0
    store.clearResults()
    clearDetBox()
    store.resetBusy()
    return
  }
  let ci = currentIdx.value
  if (idx < ci) ci -= 1
  selectAt(Math.min(ci, next.length - 1))
}

/** 清空整队：每一个 object URL 都要 revoke（1.x 就是漏了这步，连续换图内存一路涨） */
function clearAll(): void {
  for (const it of queue.value) URL.revokeObjectURL(it.url)
  queue.value = []
  currentIdx.value = 0
  skipped.value = []
  store.clearResults()
  clearDetBox()
  // 清空是"这件事到此为止"，正在飞的那次识别不该继续占着 UI（task-66）
  store.resetBusy()
  detectEpoch += 1
}

/* ── 识别收尾的兜底（task-66）───────────────────────────────────────
 *
 * 一个 28 字节的坏 jpg 会让 face-api 从 tfjs 内部抛
 * `Dimensions.constructor - expected width and height to be valid numbers`。
 * 要命的是它**不是从 `await loaded.detect()` 里 reject 出来的**：那次的
 * `catch` / `finally` 全都没跑，`store.busy` 永远是 true，按钮永久 disabled
 * 显示「识别中…」—— 页面看着像死了一样。
 *
 * 所以收尾**不能只靠 try/catch/finally**，要有三条互不依赖的路径：
 *   ① 解码自检：尺寸 0×0 的图根本不送进引擎（从源头不制造这个异常）；
 *   ② 超时看门狗：`Promise.race`，引擎就算永不 settle 也能收尾；
 *   ③ 全局错误钩子：真抛成 pageerror 时立刻复位，不让 UI 挂着。
 * 再加换图 / 清空 / 离开页面无条件复位（上面几处）。
 */

/** 单张识别的超时上限。cascade 双引擎在大图上要几秒，20s 是宽松的天花板 */
const DETECT_TIMEOUT_MS = 20_000

/**
 * 识别轮次号。每次收尾 +1，用来**丢弃迟到的结果** ——
 * 看门狗判定超时之后，原来那个 promise 仍然可能返回一个结果，
 * 那时用户可能已经换到别的图了，不能让它把新图的结果盖掉。
 */
let detectEpoch = 0

/**
 * 等图片解码完成，**带超时**。
 * 原来的写法是裸 `await new Promise(load)` —— 图片永远不触发 load 就永远挂着。
 */
function waitImage(img: HTMLImageElement, ms: number): Promise<void> {
  if (img.complete && img.naturalWidth > 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = (): void => {
      img.removeEventListener('load', done)
      img.removeEventListener('error', done)
      resolve()
    }
    img.addEventListener('load', done, { once: true })
    img.addEventListener('error', done, { once: true })
    setTimeout(done, ms)
  })
}

/** 一张图送进引擎之前必须确认它真的解出了像素（不是 `complete === true` 就算数） */
function imageIsUsable(img: HTMLImageElement): boolean {
  return img.complete && img.naturalWidth > 0 && img.naturalHeight > 0
}

/**
 * 当前正在飞的那次识别（用于全局错误钩子复位）。
 * 同时记下轮次号与归属的队列项 id，迟到的事件不会误伤下一次识别。
 */
let inFlight: { epoch: number; itemId: string } | null = null

/**
 * 把一张标成识别失败，并**清掉它上一次的旧结果**。
 *
 * 为什么必须清旧结果：重跑（「重新识别全部」）失败时如果留着上次的 results，
 * 缩略图还是「已完成」的绿点、点进去还显示一个**这次并没有算出来**的结论 ——
 * 界面在替引擎撒谎。失败就是失败，理由说清楚，别拿旧数据充数。
 */
function markDetectFailed(item: QueueItem, reason: string): void {
  item.status = 'error'
  item.error = reason
  item.results = undefined
  item.costMs = undefined
  if (currentItem.value?.id === item.id) store.detectError = reason
}

/** 全局未捕获错误 → 立刻把 UI 从「识别中…」里救出来 */
function onGlobalError(event: ErrorEvent | PromiseRejectionEvent): void {
  if (!inFlight || !store.busy) return
  const target = queue.value.find((it) => it.id === inFlight?.itemId)
  if (target) markDetectFailed(target, '识别过程中引擎报错，已停下。换一张试试。')
  inFlight = null
  store.resetBusy()
}

/**
 * 识别**当前选中那张**。
 *
 * @returns 是否真的识别成功（批量循环靠它决定进度与是否中止）
 */
async function runDetect(): Promise<boolean> {
  const item = currentItem.value
  const img = document.getElementById('fe-preview') as HTMLImageElement | null
  if (!item || !img) return false

  // 门槛在**真正开算之前**判：拦下就不进引擎，也就不消耗算力
  if (!(await guardGuest())) return false

  store.busy = true
  store.modelError = null
  store.detectError = null

  /** 收尾：**幂等**，谁先到谁生效（正常返回 / 超时 / 全局错误 / 换图都会调它） */
  const finish = (): void => {
    inFlight = null
    store.busy = false
  }

  const epoch = ++detectEpoch
  inFlight = { epoch, itemId: item.id }

  try {
    // ① 解码自检 —— 坏图在这里就被拦下，根本不制造那个 tfjs 异常
    await waitImage(img, Math.min(DETECT_TIMEOUT_MS, 8000))
    if (!imageIsUsable(img)) {
      markDetectFailed(item, '这张图片损坏或无法打开，换一张试试。')
      return false
    }

    // 场景 → 引擎，由 registry 的表决定（图片 = cascade 异构双引擎）
    const engine = resolveEngine('image')
    const loaded = await engineRegistry.ensure(engine.name, (r, label) => store.setLoading(r, label))
    if (epoch !== detectEpoch) return false // 期间被清空/换图，本次作废

    const t0 = performance.now()
    // ② 超时看门狗：引擎永不 settle 也必须收尾
    const results = await Promise.race([
      loaded.detect({ kind: 'image', element: img }, { maxFaces: 5 }),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`识别超时（超过 ${DETECT_TIMEOUT_MS / 1000} 秒）`)), DETECT_TIMEOUT_MS)
      )
    ])
    const costMs = Math.round(performance.now() - t0)

    // 迟到的结果：这一轮已经作废（被清空 / 已超时收尾），不许盖新图
    if (epoch !== detectEpoch) return false

    // 结果**挂在队列项上**（每张各一份），store 只是「当前这张」的投影
    item.results = results
    item.costMs = costMs
    item.status = 'done'
    item.error = undefined
    if (currentItem.value?.id === item.id) store.setResults(results, costMs)

    // 识别成功 → 落一条本地历史（不 await：写库不该拖慢出结果的那一帧）
    void remember(results[0], results.length)
    /*
     * 识别**成功之后**才消费游客次数 —— 放在前面的话，模型加载失败 / 图片坏掉
     * 也会把唯一那次机会扣掉，用户还没看到任何结果就用完了。
     * 不 await：记账不该拖慢出结果的那一帧；失败也只是「本机没记上」，
     * 下一次进来服务端那份仍然有效。
     */
    void auth.consumeGuestChance()
    return true
  } catch (err) {
    if (epoch !== detectEpoch) return false
    const msg = err instanceof Error ? err.message : String(err)
    // 超时是「等待结束」不是「识别结论」，说清是超时；其它失败给通用话术（原始 msg 留给 item.error）
    const readable = /超时/.test(msg) ? `${msg}，已停止等待。换一张试试。` : '这张图片没能识别出来，换一张试试。'
    markDetectFailed(item, readable)
    return false
  } finally {
    finish()
  }
}

/** 批量进度。`total`/`done` 都按**这一次要跑的张数**算，不是队列长度 */
const batch = ref({ running: false, done: 0, total: 0, current: '' })
let batchAbort = false

/** 还没识别过的张数（批量按钮据此显示「识别剩余 N 张」还是「重新识别全部」） */
const pendingCount = computed(() => queue.value.filter((it) => it.status !== 'done').length)

/**
 * 批量识别。
 *
 * 三条纪律（卡里点名的）：
 *  ① **不许阻塞 UI**：每张之间 `setTimeout(0)` 让出主线程，否则进度条根本画不出来；
 *  ② **每张都写历史**（ADR-014：图片一次识别 = 一条记录），但**不在循环里全量刷新**列表
 *     （`MAX_HISTORY_RECORDS = 300`，每张 refresh 一次会卡死），批量结束刷一次；
 *  ③ 有结果的不重跑，除非全都识别过了（那时按钮变成「重新识别全部」）。
 */
async function runBatch(): Promise<void> {
  if (batch.value.running || !queue.value.length) return
  const pending = queue.value.map((it, i) => ({ it, i })).filter(({ it }) => it.status !== 'done')
  const list = pending.length ? pending : queue.value.map((it, i) => ({ it, i }))
  if (!list.length) return

  batchAbort = false
  batch.value = { running: true, done: 0, total: list.length, current: '' }
  try {
    for (const { i } of list) {
      if (batchAbort) break
      selectAt(i)
      batch.value.current = queue.value[i]?.file.name ?? ''
      await nextTick()
      const ok = await runDetect()
      if (ok) batch.value.done += 1
      // 被游客门槛拦下：后面每一张都会是同样的结局，整批停住别空转
      if (!ok && guestBlocked.value) break
      await new Promise<void>((r) => setTimeout(r, 0))
    }
  } finally {
    batch.value.running = false
    batch.value.current = ''
    batchAbort = false
    void history.refresh()
  }
}

function stopBatch(): void {
  batchAbort = true
}

/** 批量汇总：只统计**已经有结果**的那些张，没识别的不算（否则等于编数字） */
const batchSummary = computed(() => {
  const done = queue.value.filter((it) => !!it.results)
  const counts = emptyEmotionCounts()
  let faces = 0
  for (const it of done) {
    const top = it.results?.[0]
    faces += it.results?.length ?? 0
    if (top) counts[top.dominant] += 1
  }
  return { images: done.length, faces, tops: topEmotionCounts(counts, 3) }
})

/**
 * 把一次成功的识别记进本地历史。
 *
 * 三条纪律：
 * ① **不存 `thumbnail`** —— dataURL 等于把原图存下来，隐私红线。
 *    人脸特征、姓名同理，一个都不加（`HistoryRecord` 现有字段已合规）。
 * ② `dominant` 存**英文键**（`'happy'`），不存中文 —— `summarize()` 靠
 *    `isEmotionKey()` 分类，存中文会让统计全落进 `unmapped`。
 * ③ 只记**主结论那张脸**（`results[0]`）：历史是"识别过什么"，不是"画面里有几张脸"。
 *    一幅图记一条，否则历史会被同一张图刷屏。
 * ④ `faces` = **这一次识别里检出的人脸数**（图片=那张图里的人脸数）。
 *    **与 CameraView / VideoView 口径一致**（都是本次检出的`results.length`），
 *    否则历史页「检出人脸」总数没意义。
 * ⑤ 批量里**每张记一条**，`sourceKind` 仍然是 `'image'` —— 它就是一次图片识别。
 *    1.x 有个 `batch` kind，但 2.0 的 `sourceKind` 只有 image/video/camera/cascade，
 *    自己发明一个要动 DB 约定与导出白名单，不值得；「批量」只在本页展示层出现。
 */
async function remember(top: FaceResult | undefined, faceCount: number): Promise<void> {
  if (!top) return
  const record: HistoryRecord = {
    id: newClientId(),
    createdAt: Date.now(),
    sourceKind: 'image',
    dominant: top.dominant,
    confidence: top.confidence,
    /**
     * `faces` 是**匿名计数**（本次检出的人脸数），与 ADR-004 §5 允许上报的量同级；
     * **绝不**顺带存人脸位置/特征/姓名（隐私红线，见 `remember` ①）。
     */
    faces: faceCount,
    synced: false
  }
  await history.add(record)
}

/* ── 人脸打码（task-65）──────────────────────────────────────────────
 *
 * 用户 m12295：「人脸打码是可选的就行」⇒ 开关，**默认关**。
 *
 * ⚠️ 硬约束（ADR-015）：**必须是马赛克（缩小再放大），不许用 blur**。
 * blur 是**可逆**的 —— 反卷积能把模糊过的脸还原出来，那等于没打码。
 * 马赛克把一块区域压成常量色块，信息是真丢了。1.x 就是马赛克（`render.js:90`）。
 *
 * 三条边界：
 *  ① 只影响**展示**（画在叠加层 canvas 上），不动 `results`、不动写进历史的记录、
 *     不动检测框坐标；
 *  ② 导出 CSV 不含图像（只有白名单字段），所以打码**不影响导出**，别去改导出；
 *  ③ 状态**不持久化** —— 这是每次会话的显示选择；2.0 还没有设置页，
 *     引 localStorage 就等于又开一个真值来源。
 */
const maskOn = ref(false)

function toggleMask(): void {
  maskOn.value = !maskOn.value
  scheduleDetBox()
}

/* ── 人脸检测框 canvas 叠加层 ─────────────────────────────────────
   1.x / exp 有画框能力，2.0 重构时漏掉了（用户 m10276 确认补回）。
   图片页左列是 `object-fit: cover`（fill-crop），**图片左右被裁掉**，
   直接按原图比例画框会整体错位。必须用 cover 映射把原始像素框
   换算到「裁切后真实显示区」的 CSS 坐标（见 core/analysis/overlay.ts）。 */

const detBoxCanvas = ref<HTMLCanvasElement | null>(null)
/** 监听图片盒尺寸变化 → 重画（ADR-011 教训：只改尺寸不重画 = 图走形） */
let detBoxObserver: ResizeObserver | null = null

/** 清空检测框（不留残影 —— 1.x 有过遮罩残留盖全屏的事故） */
function clearDetBox(): void {
  const c = detBoxCanvas.value
  if (!c) return
  const ctx = c.getContext('2d')
  ctx?.setTransform(1, 0, 0, 1, 0, 0)
  ctx?.clearRect(0, 0, c.width, c.height)
}

/** 马赛克用的离屏画布 —— **复用**，不每次新建。
 *  重画在 resize / 切换打码时都会触发，每次 `createElement('canvas')` 会白白抖内存。 */
let mosaicScratch: HTMLCanvasElement | null = null

/**
 * 把一块人脸区域做成**马赛克**（缩小再放大）。
 *
 * 为什么是常量块而不是渐变：缩小到 cols×rows 时每个格子取的是那一块的平均色，
 * 放大时**关掉插值**（`imageSmoothingEnabled = false`），于是每个格子回到屏幕上是
 * 一片同色方块。若用 `filter: blur()`，像素之间保留梯度 —— 而梯度正是可逆的。
 *
 * 坐标系（本页的坑）：canvas 内部分辨率 = 显示盒 × dpr，且已经 `setTransform(dpr)`
 * 让绘制走 CSS 坐标。马赛克要在**设备像素**里量、才能保证块内严格常量，
 * 所以这里临时把变换重置成单位阵，画完再装回去。
 *
 * @param css 人脸区域在 CSS 坐标（相对图片渲染盒）里的矩形
 * @param nat 人脸区域在**原图像素**里的矩形（`FaceResult.box`，用它取源像素）
 */
function mosaicFace(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  css: Box,
  nat: Box,
  dpr: number
): void {
  // 设备像素矩形取整：块边界落在整数像素上，块内才会是严格常量
  const dx = Math.round(css.x * dpr)
  const dy = Math.round(css.y * dpr)
  const dw = Math.max(1, Math.round(css.width * dpr))
  const dh = Math.max(1, Math.round(css.height * dpr))
  if (dw < 4 || dh < 4) return

  // 源矩形（原图像素）夹进图片实际范围 —— 贴边的脸越界会让 drawImage 抛错
  const sx = Math.max(0, Math.round(nat.x))
  const sy = Math.max(0, Math.round(nat.y))
  const sw = Math.min(img.naturalWidth - sx, Math.round(nat.width))
  const sh = Math.min(img.naturalHeight - sy, Math.round(nat.height))
  if (sw < 1 || sh < 1) return

  // 格子边长按人脸**短边的 1/14**取（1.x `render.js:96` 的口径）：脸大格子大、观感一致
  const block = Math.max(4, Math.round(Math.min(dw, dh) / 14))
  const cols = Math.max(1, Math.round(dw / block))
  const rows = Math.max(1, Math.round(dh / block))

  if (!mosaicScratch) mosaicScratch = document.createElement('canvas')
  const tmp = mosaicScratch
  tmp.width = cols
  tmp.height = rows
  const tctx = tmp.getContext('2d')
  if (!tctx) return
  // 缩小时**开着**平滑：每个格子取那一块的平均色（这是"打码"的信息损失所在）
  tctx.imageSmoothingEnabled = true
  try {
    tctx.drawImage(img, sx, sy, sw, sh, 0, 0, cols, rows)
  } catch {
    return // 图片还没就绪就跳过这一帧，不清空、不报错
  }

  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0) // 设备像素坐标系
  ctx.imageSmoothingEnabled = false // ← 关键：放大不走插值，块内才是常量色
  try {
    ctx.drawImage(tmp, 0, 0, cols, rows, dx, dy, dw, dh)
  } finally {
    ctx.restore() // 恢复 dpr 变换 + imageSmoothingEnabled
  }
}

/**
 * 把 `store.results` 的框画到 canvas 上。
 *
 * 画法（与 cover 裁切自洽）：
 *   · canvas 内部分辨率 = **显示盒尺寸 × devicePixelRatio**（不是自然像素——
 *     cover 会裁切，自然像素的画布无法只显示裁切后那部分而不失真）。
 *   · 用 `setTransform(dpr)` 让后续绘制都在**CSS 坐标**里进行。
 *   · 每个框用 `boxToCssCover` 换算到 CSS 坐标再画，天然对位。
 *   · 只画有结果时；results 为空则清空。
 *   · 打码开启时，先铺马赛克再描框（框线要压在马赛克上面，否则框会被糊掉一半）。
 */
function drawDetBox(): void {
  const c = detBoxCanvas.value
  const img = document.getElementById('fe-preview') as HTMLImageElement | null
  if (!c || !img || !img.naturalWidth || !img.naturalHeight) return

  const imgBox = img.getBoundingClientRect()
  if (imgBox.width <= 0 || imgBox.height <= 0) return
  const mapping = coverMapping(imgBox.width, imgBox.height, img.naturalWidth, img.naturalHeight)

  const dpr = window.devicePixelRatio || 1
  const cw = Math.max(1, Math.round(imgBox.width * dpr))
  const ch = Math.max(1, Math.round(imgBox.height * dpr))
  if (c.width !== cw || c.height !== ch) {
    c.width = cw
    c.height = ch
  }
  // CSS 位置/尺寸 = 图片渲染盒（getBoundingClientRect），叠在图上
  const imgInCol = img.offsetLeft
  const imgInColTop = img.offsetTop
  c.style.left = `${imgInCol}px`
  c.style.top = `${imgInColTop}px`
  c.style.width = `${imgBox.width}px`
  c.style.height = `${imgBox.height}px`

  const ctx = c.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, imgBox.width, imgBox.height)

  const results = store.results
  if (!results?.length) return

  /* 第一遍：打码。必须在描框之前 —— 否则框线会被马赛克盖住。
     只读 `results`（不动它）、只画在叠加层上（不动 <img> 本身）。 */
  if (maskOn.value) {
    for (const r of results) {
      const css = boxToCssCover(r.box, mapping)
      if (css.width <= 0 || css.height <= 0) continue
      mosaicFace(ctx, img, css, r.box, dpr)
    }
    // mosaicFace 里 save/restore 过变换，这里保险起见装回去
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  /* 第二遍：描框 + 标签 */
  for (const r of results) {
    const css = boxToCssCover(r.box, mapping)
    if (css.width <= 0 || css.height <= 0) continue
    const color = EMOTION_COLOR[r.dominant]
    const lineW = Math.max(2, 3)
    const fontPx = Math.max(12, 14)

    ctx.lineWidth = lineW
    ctx.strokeStyle = color
    ctx.strokeRect(css.x, css.y, css.width, css.height)

    // 标签：中文表情名 + 置信百分比，画在框上方（越界钳制到显示盒内）
    const label = `${EMOTION_LABEL[r.dominant]} ${formatPercent(r.confidence)}`
    ctx.font = `600 ${fontPx}px ${getComputedStyle(document.body).fontFamily || 'sans-serif'}`
    const tw = ctx.measureText(label).width
    const pad = 4
    ctx.fillStyle = color
    const lx = Math.min(Math.max(css.x, 0), imgBox.width - tw - pad * 2)
    const ly = Math.max(css.y - fontPx - pad, 0)
    ctx.fillRect(lx, ly, tw + pad * 2, fontPx + pad * 2)
    ctx.fillStyle = '#0b0d12'
    ctx.fillText(label, lx + pad, ly + fontPx)
  }
}

/** 结果或图片变化 → 重画；注册监听图片盒尺寸变化（换图/窗口变化/右列撑高） */
function scheduleDetBox(): void {
  // 让 Vue 先渲染下一帧，确保 canvas/img 都就位
  nextTick(() => {
    drawDetBox()
    if (!detBoxObserver && detBoxCanvas.value) {
      const img = document.getElementById('fe-preview')
      if (img) {
        detBoxObserver = new ResizeObserver(() => {
          drawDetBox()
        })
        detBoxObserver.observe(img)
      }
    }
  })
}

watch(
  () => [store.results, previewUrl.value, store.busy, maskOn.value],
  () => scheduleDetBox(),
  { flush: 'post' }
)
</script>

<template>
  <main class="page">
    <!-- 顶栏：朴素的品牌字 + 右侧导航，不做胶囊岛。
         跨页入口由 AppTopBar 统一渲染（对着路由表过滤，没建好的页不会出死链接），
         页面这里不再手写 RouterLink —— 1.x 就是四处手写、加一个 tab 要改四五个地方。 -->
    <AppTopBar />

    <header class="page__head">
      <h1>图片识别</h1>
      <p>一双眼判断情绪，一双眼度量力度。图片不会离开这台设备。</p>
    </header>

    <!-- 单一表面：整块读作**一个物件**，不叠两层卡片。
         左列图片四周内缩（task-77：用户 2026-12-18 反馈图片贴边被板的圆角
         裁出「一个圆角三个直角」），靠一条竖向分隔线分区。
         2026-11-24 用户选的方案 B —— 「系统设置页」那种读法。 -->
    <section class="surface" :class="{ 'surface--empty': !queue.length }">
      <!-- 左：源 -->
      <div
        class="col col--source"
        :class="{ 'is-dragging': dragging }"
        @dragover.prevent="dragging = true"
        @dragleave.prevent="dragging = false"
        @drop.prevent="onDrop"
      >
        <!-- 被跳过的文件：逐张列原因（不是整批拒绝）。
             ⚠️ 必须在 `queue.length` 判断**之外**（task-66）：只喂一张坏图时队列是空的，
             放进 <template v-else> 里用户就什么都看不到 —— 页面像没反应一样。 -->
        <p v-if="skipped.length" class="skip" role="status" data-queue="skipped">
          以下 {{ skipped.length }} 个文件被跳过：{{ skipped.join('；') }}
        </p>

        <div v-if="!queue.length" class="empty">
          <button class="empty__hit" type="button" @click="pickFile">
            <span class="empty__plus" aria-hidden="true">+</span>
            <span class="empty__title">选择图片</span>
            <span class="empty__meta">可多选，拖进来也行</span>
          </button>
        </div>

        <template v-else>
          <img id="fe-preview" class="preview" :src="previewUrl ?? ''" alt="待识别的图片" draggable="false" />
          <!-- 检测框叠加层：只画有结果时；无结果/换图/清空后清掉（.col--source 是 position:relative） -->
          <canvas ref="detBoxCanvas" class="det-box" aria-hidden="true"></canvas>

          <!-- 队列条：缩略图 + 第 N/M + 前后切换 + 移除/清空。
               缩略图**不是纯装饰** —— 它是"这批里有哪些图"的唯一视图。 -->
          <div class="queue" data-queue="bar">
            <div class="queue__strip" role="list" aria-label="待识别图片">
              <button
                v-for="(it, i) in queue"
                :key="it.id"
                class="thumb"
                :class="{ 'thumb--on': i === currentIdx, 'thumb--done': it.status === 'done' }"
                type="button"
                role="listitem"
                :aria-current="i === currentIdx"
                :title="it.file.name"
                data-queue="thumb"
                @click="selectAt(i)"
              >
                <img class="thumb__img" :src="it.url" alt="" draggable="false" />
                <span v-if="it.status === 'done'" class="thumb__dot thumb__dot--done" aria-hidden="true"></span>
                <span v-else-if="it.status === 'error'" class="thumb__dot thumb__dot--err" aria-hidden="true"></span>
              </button>
            </div>
            <div class="queue__nav">
              <button class="qbtn" type="button" :disabled="queue.length < 2" data-queue="prev" @click="gotoPrev">上一张</button>
              <span class="queue__idx" data-queue="index">第 {{ currentIdx + 1 }} / 共 {{ queue.length }}</span>
              <button class="qbtn" type="button" :disabled="queue.length < 2" data-queue="next" @click="gotoNext">下一张</button>
              <button class="qbtn qbtn--quiet" type="button" data-queue="remove" @click="removeAt(currentIdx)">移除这张</button>
              <button class="qbtn qbtn--quiet" type="button" data-queue="clear" @click="clearAll">清空</button>
            </div>
          </div>

          <!-- 被跳过的文件提示在 `queue.length` 判断之外统一渲染，这里不再重复一份 -->

          <div class="col__bar">
            <button class="ghost ghost--accent" type="button" :disabled="store.busy || batch.running" @click="runDetect">
              {{ store.busy && !batch.running ? '识别中…' : '识别这张' }}
            </button>
            <button
              class="ghost"
              type="button"
              :disabled="batch.running || !queue.length"
              data-queue="batch"
              @click="runBatch"
            >
              {{ pendingCount ? `批量识别（剩余 ${pendingCount}）` : '重新识别全部' }}
            </button>
            <button v-if="batch.running" class="ghost" type="button" data-queue="stop" @click="stopBatch">停下</button>
          </div>

          <!-- 批量进度：只有跑起来才出现，不占静态版面 -->
          <p v-if="batch.running || batch.done > 0" class="prog" role="status" data-queue="progress">
            <span data-queue="progress-num">已识别 {{ batch.done }} / {{ batch.total }}</span>
            <span v-if="batch.current" class="prog__file" data-queue="progress-file">{{ batch.current }}</span>
          </p>

          <!-- 游客用完免费次数：提示 + 就地登录入口（不用导航走，回来还要重选图） -->
          <p v-if="guestBlocked" class="guest-note" role="status" data-guest="blocked">
            {{ guestReason }}
            <button class="guest-note__link" type="button" data-guest="login" @click="authOpen = true">
              去登录
            </button>
          </p>
        </template>

        <input
          ref="fileInput"
          class="sr-only"
          type="file"
          accept="image/*"
          multiple
          data-queue="input"
          @change="onFileChange"
        />
      </div>

      <!-- 右：判定 + 强度 -->
      <div class="col col--result">
        <!-- 加载态：一条进度线 + 一行字，不占大版面 -->
        <div v-if="store.loadRatio >= 0 && !store.modelReady" class="loading">
          <div class="loading__track"><span class="loading__fill" :style="{ width: `${store.loadRatio * 100}%` }"></span></div>
          <span class="loading__label">{{ store.loadLabel }}</span>
        </div>

        <div v-else-if="store.modelError" class="error">
          <span class="error__title">模型没能就绪</span>
          <span class="error__body">{{ store.modelError }}</span>
        </div>

        <!-- 这一张识别失败（坏图 / 引擎报错）—— 与「模型没能就绪」分开说，别嫁祸给模型。
             标题已经说了「这张没能识别」，正文就别再重复一遍"这张图片没能识别"，
             直接讲**为什么**（坏图 / 超时 / 引擎出错）。 -->
        <div v-else-if="store.detectError" class="error" data-queue="detect-error">
          <span class="error__title">这张没能识别</span>
          <span class="error__body">{{ store.detectError }}</span>
        </div>

        <!-- 空态：一行字，不做白块 -->
        <div v-else-if="!store.topFace" class="idle">
          <span class="idle__hint">{{ previewUrl ? '点「识别这张」' : '等待着第一张脸' }}</span>
        </div>

        <template v-else>
          <!-- 标题行 + 档位徽章：徽章推到右端（= mock-b 的 row-between）。
              原先徽章紧贴在「高兴」右边，一行里挤了 点+表情名+徽章+百分比 四样东西，
              读起来是"一串字"而不是"一个结论 + 一个刻度"。 -->
          <div class="result__head">
            <span class="col__label">判定结果</span>
            <span
              v-if="confidence"
              class="badge"
              :class="`badge--${confidence.tier}`"
            >{{ confidence.label }}</span>
          </div>

          <div class="verdict">
            <span
              class="verdict__dot"
              :style="{ background: EMOTION_COLOR[store.topFace.dominant] }"
            ></span>
            <span class="verdict__label">{{ EMOTION_LABEL[store.topFace.dominant] }}</span>
          </div>
          <!-- 百分比与耗时合并成一行（= mock-b 的 meta）：都是"这一次识别"的读数 -->
          <span class="verdict__cost" data-verdict="pct">
            {{ store.dominantPercent }} · {{ store.lastCostMs }}ms · {{ store.faceCount }} 张脸
          </span>

          <!-- 一条归一化分布条：7 段按占比分色，条上不写数字 -->
          <div class="dist" :style="distStyle" role="img" :aria-label="distAria"></div>

          <!-- 图例竖排（= mock-b）：横排时 4 项会挤成一行小字、还要换行，
               竖排每项一行、读起来是"分布清单"而不是"一串标签"。
               ⚠️ 图例的百分比与上面判定行的百分比**是同一个数**（confidence 就是七类最大值，
               而 expressions 和为 1 ⇒ ratio === confidence），所以必须同一个格式。
               以前这里走的是取整，于是 0.812 会出现「判定 81.2% / 图例 81%」。 -->
          <ul v-if="legend" class="legend">
            <li v-for="item in legend.tops" :key="item.key" class="legend__item">
              <span class="legend__swatch" :style="{ background: EMOTION_COLOR[item.key] }"></span>
              <span class="legend__name">{{ EMOTION_LABEL[item.key] }}</span>
              <span class="legend__pct" data-legend="pct">{{ item.percentText }}%</span>
            </li>
            <li v-if="legend.othersCount > 0" class="legend__item legend__item--other">
              <span class="legend__swatch legend__swatch--other"></span>
              <span class="legend__name">其他 {{ legend.othersCount }} 类共 {{ legend.othersPercentText }}%</span>
            </li>
          </ul>

          <!-- 低置信提示（仅「存疑」档） -->
          <p v-if="lowConfidenceHint" class="hint">建议重拍或换个角度</p>

          <!-- 人脸打码开关（task-65）。默认关；只改展示，不动数据。
               放在分布之后：它是"怎么看这张图"的选择，不是结论的一部分。 -->
          <div class="mask">
            <label class="mask__label">
              <input
                class="mask__box"
                type="checkbox"
                :checked="maskOn"
                data-mask="toggle"
                @change="toggleMask"
              />
              <span>人脸打码</span>
            </label>
            <span class="mask__note">马赛克只盖在这张画面的脸上，记录里不含图像</span>
          </div>

          <!-- 第二双眼：面部强度。
               人话摘要（intensityText）+ 五项逐项数值。
               没有 intensities 时整段不出现，不显示五个 0。 -->
          <div v-if="meters.length" class="strength">
            <span class="col__label">面部强度</span>
            <p v-if="store.topFace?.intensityText" class="strength__text">
              {{ store.topFace.intensityText }}
            </p>
            <ul class="meters">
              <li v-for="m in meters" :key="m.name" class="meter">
                <span class="meter__name">{{ m.name }}</span>
                <span class="meter__track">
                  <span class="meter__fill" :style="{ width: `${Math.min(100, m.value * 100)}%` }"></span>
                </span>
                <span class="meter__num">{{ Math.round(m.value * 100) }}</span>
              </li>
            </ul>
          </div>
        </template>

        <!-- 批量汇总（≥2 张才有意义）：只统计已经识别过的那些张。
             表情分布取每张的**主结论**（与写进历史的口径一致，见 remember ③）。 -->
        <div v-if="queue.length > 1 && batchSummary.images" class="summary" data-queue="summary">
          <span class="col__label">这一批</span>
          <p class="summary__line" data-queue="summary-line">
            共 {{ batchSummary.images }} 张已识别 · 检出 {{ batchSummary.faces }} 张脸
          </p>
          <ul class="summary__list">
            <li v-for="t in batchSummary.tops.tops" :key="t.key" class="summary__item">
              <span class="summary__swatch" :style="{ background: EMOTION_COLOR[t.key] }"></span>
              <span class="summary__name">{{ EMOTION_LABEL[t.key] }}</span>
              <span class="summary__count">{{ t.count }}</span>
            </li>
          </ul>
        </div>

        <!-- 历史统计已经独立成页（顶栏右侧入口），这里只留一个轻入口，
             不再把统计卡、趋势图、导出全塞进识别页 —— 那是「一块板」塞不下的东西。 -->
        <RouterLink class="more" to="/history">
          查看历史统计
          <span aria-hidden="true">→</span>
        </RouterLink>
      </div>
    </section>
  </main>

  <!-- 游客门槛的「去登录」开的是**本页**这个弹层，不是顶栏那个 ——
       用户刚被拦下、图还选着，跳去别的页会丢掉这张图。
       ⚠️ 这个组件最初只 import 了没渲染，于是「去登录」点了没反应（e2e 抓到）。 -->
  <AuthDialog v-model:open="authOpen" @done="authOpen = false" />
</template>

<style scoped>
/* ── 单一表面 ───────────────────────────────────────────────
   左图右信息共处**一块板**，靠一条竖向分隔线分区。

   ⚠️ 2026-11-24 去掉了外边框。录屏实测（`_headless_exp\_hyperos_border.js`）：
   HyperOS 卡片边界处逐像素是 `#0d1045`(L19.19) → 下一行 `#2e3166`(L52.19)，
   **一个像素跳完、没有任何亮线** —— 它靠填充与背景的亮度差站立，不靠描边。
   我们原来那根 `1px solid var(--c-line-1)` 是在替一个太弱的填充打补丁
   （填充只有 0.03），现在填充抬到 0.12 之后，边就是多余的一道线。
   注意：**内部**那条分区线保留（`border-left`），那是分区不是轮廓。 */
.surface {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  background: var(--c-surface-1);
  border-radius: var(--r-lg);
  overflow: hidden;
  /* task-77（用户 2026-12-18：「窗口做大一点，随浏览器状态调整自己的比例」）：
     原来这里的 `flex: 0 0 auto` 覆盖了 base.css `.page > section` 的同名声明，
     板高只按内容 / 320 地板走 —— 1440×900 实测 320px 高、下方 244px 死区。
     现在让板吃掉页面剩余高度。scoped 编译后是 `.surface[data-v-x]`，特异性
     (0,2,0) 高于 base.css 的 `.page > section` (0,1,1)，覆盖成立、不用 !important。
     `min-height: 0`：允许内容超长时收缩（超长部分由页面滚动兜底），flex 子项
     不写这条会顶不下、把页面撑出无谓的滚动。
     窄屏单列在文件末尾 media query 里退回按内容高（撑满会把图片拉成超长条）。 */
  flex: 1 1 auto;
  min-height: 0;
  /* 入场：从下方 8px 浮上来。只动 opacity + transform，不碰布局属性。
     与 App.vue 的页面转场叠加但不冲突（那是外层、这是内层，各自 240ms 起步）。 */
  animation: surface-in var(--dur-slow) var(--ease-out) both;
}

@keyframes surface-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

/* 空态地板 320px 保留（视口特别矮、剩余空间不足时兜底）。
   原来配套的 `margin-block:auto` 已删 —— 那是给旧写法 `flex:0 0 auto` 的板
   在页面剩余空间里垂直居中用的（板吊在半空会读成"没做完"）；task-77 之后
   板自己已撑满剩余高度，没有剩余空间可居中，空态内容的垂直居中交给列里的
   `.empty`（本身 flex 居中）。 */
.surface--empty {
  min-height: 320px;
}

.col {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 左列：列本身无内边距，图片自己带 --s-5 内缩（见 `.preview`，task-77），
   底部动作条有自己的内边距。
   `min-height` 是必需的：图片是 `flex:1 1 auto` + `min-height:0`，
   不设下限时 flex 允许它被压到 0（空态、或右列比图片还矮时整张图会消失）。 */
.col--source {
  position: relative;
  min-height: 300px;
}

/* 分隔线只画在**后一列**的左边界上（单向），父容器已经有一圈边框。
   档位：line-1(.06) 深色下实测只有 1.19:1，目视「得盯着看」→ 提到 line-2(.10)。
   **不要再往上跳到 line-3(.16)**：深色玻璃上那会变成一条明晃晃的白线。 */
.col--result {
  padding: var(--s-5);
  gap: var(--s-3);
  border-left: 1px solid var(--c-line-2);
}

.col--source.is-dragging::after {
  content: '';
  position: absolute;
  inset: 0;
  border: 2px solid var(--c-accent);
  border-radius: inherit;
  pointer-events: none;
}

.col__label {
  font-size: var(--fs-sm);
  color: var(--c-text-3);
  letter-spacing: 0.02em;
}

/* 动作条：**左对齐**（= mock-b），贴着图片下缘往左排。
   原来 `justify-content: flex-end` 让它挂在板子右下角 —— 读起来像表单的页脚按钮，
   而 mock-b 里它是"图下面的一排操作"，跟着图片左边缘走。
   多图（task-65）之后按钮变多，窄屏必须能换行，否则 320px 一定横向溢出。 */
.col__bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: var(--s-2);
  padding: var(--s-4) var(--s-5);
}

/* 游客用完免费次数的提示（task-61）。放在动作条下面、贴左缘，与动作条同一份内缩。
   用 `--c-text-3`（可写文字的最低档）而不是更淡的档 —— 这是要用户读的话，
   不是装饰；链接色走 `--c-accent-text`（浅色主题下有配套的深橙，见 tokens.css）。 */
.guest-note {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-2);
  margin: 0;
  padding: 0 var(--s-5) var(--s-4);
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--c-text-3);
}

.guest-note__link {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: var(--c-accent-text);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

.guest-note__link:hover {
  color: var(--c-accent-2);
}

/* ── 多图队列条（task-65）─────────────────────────────────
   贴在图片下缘、动作条上方。三条内容一行放不下时换行（320px 下必然换行），
   所以缩略图条自己横向滚动、导航行自己 wrap。 */
.queue {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: var(--s-3) var(--s-5) 0;
}

.queue__strip {
  display: flex;
  gap: var(--s-2);
  overflow-x: auto;
  padding-bottom: var(--s-1);
  /* 细滚动条，不抢视线（深色底上默认样式是一道亮白条） */
  scrollbar-width: thin;
}

.thumb {
  position: relative;
  flex: 0 0 auto;
  width: 48px;
  height: 48px;
  padding: 0;
  border: 1px solid var(--c-line-2);
  border-radius: var(--r-xs);
  background: var(--c-surface);
  overflow: hidden;
  cursor: pointer;
}

.thumb__img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* 选中态用**描边**而不是填充或放大：缩略图本身颜色不可控，
   填充会盖住图，放大动布局。 */
.thumb--on {
  border-color: var(--c-accent);
  box-shadow: inset 0 0 0 1px var(--c-accent);
}

.thumb__dot {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.thumb__dot--done {
  background: var(--c-happy);
}

.thumb__dot--err {
  background: var(--c-angry);
}

.queue__nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}

.qbtn {
  padding: var(--s-1) var(--s-3);
  font: inherit;
  font-size: var(--fs-xs);
  color: var(--c-text-2);
  border: 1px solid var(--c-line);
  border-radius: var(--r-pill);
  background: transparent;
  cursor: pointer;
  transition:
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out);
}

.qbtn:hover:not(:disabled) {
  color: var(--c-text);
  border-color: var(--c-line-strong);
}

.qbtn:disabled {
  opacity: 0.4;
  cursor: default;
}

.qbtn--quiet {
  color: var(--c-text-3);
  border-color: transparent;
}

.queue__idx {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

.skip {
  margin: 0;
  padding: var(--s-2) var(--s-5) 0;
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--c-angry);
  word-break: break-word;
}

.prog {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-2);
  margin: 0;
  padding: 0 var(--s-5) var(--s-4);
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

.prog__file {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
}

/* 图片**填满左列**并裁切（用户 2026-11-24 选的「填满裁切 = mock-b」）。
   ⚠️ 这里改过一次又改回来了，两次的教训都要留着：
   中间版本写的是 `height:auto; max-height:64vh; object-fit:contain` ——
   想法是「让图片自己决定板子高度，就不会留黑边」。但示例图是横向的
   （477×324），填满 622px 宽之后只有 422px 高，而右列内容把板子撑到 489px，
   **多出来的 67px 就成了图片下方一整块空白**，图片也没贴到板底。
   用户看到的就是那块空白，原话「ui 的分布和样式设计太奇怪了」。

   现在：`flex:1 1 auto` 让图片吃掉左列的剩余高度（列高由**右列内容**决定），
   `object-fit:cover` 保证填满、不出现黑边也不出现空隙。
   代价是极端比例的图会被裁 —— 但「一块板」这个读法成立的前提就是**没有缝**。

   ── task-77（用户 2026-12-18：图片贴边，「一个角被砍成圆角其他还是直角」）
   原因：图片原先**贴着板边**，而 `.surface` 有 border-radius:--r-lg(26px) +
   overflow:hidden。图片上缘两个角落在板子的圆角区内被裁成圆的，下缘两个角
   在圆角半径之外仍是直角 → 四角不一致，看着像缺了一角。
   现在四周内缩 --s-5(24px)（左右与下方 `.queue`/`.col__bar` 已有的 --s-5
   内缩同一值，读成同一列的内容），并给图片**自己** --r-md(18px) 圆角 →
   四角一致，且不再受板子圆角裁剪。
   ⚠️ `width` 必须从 100% 里减掉两份 margin：全局 border-box（base.css）下
   `width:100%` 不含 margin，直接加左右 margin 会顶出 48px 横向溢出。
   下边距留给 `.queue` 自己的 padding-top(--s-3)，图片与缩略图条读成一组。
   检测框 canvas 用 `img.offsetLeft/offsetTop` 定位（drawDetBox），margin 会
   计入 offsetLeft/offsetTop，所以画布自动跟随内缩后的位置 —— 对位由
   `_v2_win_e2e.js` 实测断言（canvas 与 img 的 rect 差 <1px）。 */
.preview {
  flex: 1 1 auto;
  min-height: 0;
  width: calc(100% - 2 * var(--s-5));
  margin: var(--s-5) var(--s-5) 0;
  border-radius: var(--r-md);
  object-fit: cover;
  /* 不用纯黑底：万一 cover 也没铺满（极小图），露出的该是板子本身的颜色 */
  background: transparent;
}

/* 检测框叠加层：绝对定位，位置/尺寸由 JS 按 img 渲染盒（getBoundingClientRect）
   与 offsetLeft/offsetTop 实时设置，盖在图片上（不含底部动作条） */
.det-box {
  position: absolute;
  pointer-events: none;
}

.ghost {
  padding: var(--s-2) var(--s-4);
  font-size: var(--fs-sm);
  color: var(--c-text-2);
  border: 1px solid var(--c-line);
  border-radius: var(--r-pill);
  text-decoration: none;
  transition:
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out);
}

.ghost:hover {
  color: var(--c-text);
  border-color: var(--c-line-strong);
  background: var(--c-surface);
}

.ghost:disabled {
  opacity: 0.5;
  cursor: default;
}

.ghost--accent {
  color: var(--c-accent-2);
  border-color: rgba(255, 178, 77, 0.32);
  background: var(--c-accent-soft);
}

/* ── 空态 ───────────────────────────────────────────────── */
.empty {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 0;
}

.empty__hit {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-2);
  padding: var(--s-6);
  border-radius: var(--r-md);
  transition: background var(--dur-base) var(--ease-out);
}

.empty__hit:hover {
  background: var(--c-surface-3);
}

.empty__plus {
  font-size: 30px;
  font-weight: 300;
  line-height: 1;
  color: var(--c-accent-2);
}

.empty__title {
  font-size: var(--fs-base);
  font-weight: 600;
}

.empty__meta {
  font-size: var(--fs-note);
  color: var(--c-text-3);
}

/* ── 非结果态 ───────────────────────────────────────────── */
.loading,
.error,
.idle {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--s-2);
  text-align: center;
  color: var(--c-text-3);
  font-size: var(--fs-sm);
}

.idle__hint {
  font-weight: 500;
}

.loading__track {
  width: min(240px, 70%);
  height: 3px;
  background: var(--c-surface-strong);
  border-radius: var(--r-pill);
  overflow: hidden;
}

.loading__fill {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, var(--c-accent), var(--c-cool));
  border-radius: inherit;
  transition: width var(--dur-base) var(--ease-out);
}

.error__title {
  color: var(--c-angry);
  font-weight: 600;
}

.error__body {
  font-size: var(--fs-note);
  color: var(--c-text-3);
  max-width: 90%;
  word-break: break-word;
}

/* ── 判定结果 ───────────────────────────────────────────── */
/* 标题行：左「判定结果」右徽章（= mock-b 的 row-between） */
.result__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
}

.verdict {
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
}

.verdict__dot {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  align-self: center;
}

/* 主结论：页面里第二大的字（第一大是 .page__head h1）。
   原先只有 --fs-xl(24px)，与 12/13px 的正文之间断层太陡，所以用 --fs-display(28px)。 */
.verdict__label {
  font-size: var(--fs-display);
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: var(--lh-tight);
}

/* 档位徽章：三档三态，low 用虚线边做形态区分（不只靠颜色） */
.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  font-size: var(--fs-xs);
  font-weight: 600;
  line-height: 1.4;
  border: 1px solid transparent;
}

.badge--high {
  color: var(--c-accent-2);
  border-color: var(--c-accent-2);
  background: var(--c-accent-soft);
}

.badge--medium {
  color: var(--c-cool-text);
  border-color: var(--c-cool);
  background: var(--c-cool-soft);
}

.badge--low {
  color: var(--c-text-2);
  border: 1px dashed var(--c-line-strong);
  background: transparent;
}

/* 百分比已并入 .verdict__cost 那一行（= mock-b 的 meta），单行读数更省版面 */
.verdict__cost {
  font-size: var(--fs-note);
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

/* 一条归一化分布条：横向细条、圆角、7 段按占比分色 */
.dist {
  height: 8px;
  border-radius: var(--r-pill);
  background: var(--c-surface-strong);
  overflow: hidden;
}

/* 图例：竖排（= mock-b），前 3 名 + 其他 N 类共 xx%，不列 7 行 */
.legend {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--fs-note);
}

.legend__item {
  display: flex;
  align-items: center;
  gap: var(--s-1);
}

.legend__name {
  color: var(--c-text-2);
}

.legend__pct {
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

.legend__swatch {
  width: 8px;
  height: 8px;
  /* 用户 18:53：「圆角矩形里面还直来直去的」。8×8 配 2px 就是个小方块。
     3px 在同型色块里统一（HistoryPanel 的 .ranks__swatch、VideoView 的 .legend__swatch 同步）。 */
  border-radius: 3px;
}

.legend__swatch--other {
  background: var(--c-surface-strong);
}

.legend__item--other .legend__name {
  color: var(--c-text-3);
}

/* 低置信提示（仅「存疑」档） */
.hint {
  margin: 0;
  font-size: var(--fs-note);
  color: var(--c-text-3);
}

/* ── 人脸打码开关（task-65）─────────────────────────────────
   原生 checkbox 而不是自绘开关：自绘要自己管键盘、aria 与深浅两套主题，
   而这里它就是"一个勾选项"，原生的够用且无障碍免费。 */
.mask {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-2);
  margin: 0;
}

.mask__label {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  font-size: var(--fs-note);
  color: var(--c-text-2);
  cursor: pointer;
}

.mask__box {
  width: 14px;
  height: 14px;
  accent-color: var(--c-accent);
  cursor: pointer;
}

.mask__note {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

/* ── 批量汇总（task-65）────────────────────────────────────
   只在 ≥2 张且有结果时出现；与判定结果之间用一条分隔线分区。 */
.summary {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin-top: var(--s-2);
  padding-top: var(--s-4);
  border-top: 1px solid var(--c-line-1);
}

.summary__line {
  margin: 0;
  font-size: var(--fs-sm);
  color: var(--c-text-2);
}

.summary__list {
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--fs-note);
}

.summary__item {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}

.summary__swatch {
  width: 8px;
  height: 8px;
  border-radius: 3px;
}

.summary__name {
  color: var(--c-text-2);
}

.summary__count {
  margin-left: auto;
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

/* ── 面部强度（原 /cascade 页的能力）────────────────────────
   与判定之间用一条分隔线，不另加卡片（不叠面板）。 */
.strength {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin-top: var(--s-2);
  padding-top: var(--s-4);
  border-top: 1px solid var(--c-line-1);
}

.strength__text {
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.5;
  color: var(--c-text-2);
}

.meters {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.meter {
  display: grid;
  /* 名字列给足 5 个字的位置：「面部活跃度」不许折行（折了会顶乱整列基线） */
  grid-template-columns: 5.5em 1fr 2.2em;
  align-items: center;
  gap: var(--s-3);
  font-size: var(--fs-note);
}

.meter__name {
  color: var(--c-text-3);
  white-space: nowrap;
}

.meter__track {
  height: 4px;
  background: var(--c-surface-strong);
  border-radius: var(--r-pill);
  overflow: hidden;
}

.meter__fill {
  display: block;
  height: 100%;
  background: var(--c-cool);
  border-radius: inherit;
  transition: width var(--dur-base) var(--ease-out);
}

.meter__num {
  text-align: right;
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

/* 历史统计入口：轻，不抢主结论 */
.more {
  margin-top: auto;
  padding-top: var(--s-4);
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  font-size: var(--fs-sm);
  color: var(--c-cool-text);
  text-decoration: none;
}

.more:hover {
  color: var(--c-text);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* 窄屏：单列堆叠。分隔线从「左侧竖向」改成「上方横向」——
   同一个视觉概念换轴，不是换一种做法。 */
@media (max-width: 860px) {
  .surface {
    grid-template-columns: 1fr;
    /* task-77：单列下**不要**撑满剩余高度。多列时撑满让左图变高是好事；单列时
       整页是「图在上、结果在下」纵向堆叠，若撑满：① 内容本就比视口高时 flex-grow
       不生效；② 内容比视口矮时会突发一大块空白、图片被拉成超长条，很难看。
       所以窄屏退回按内容高（flex:0 0 auto），空态重新用 margin-block:auto 在剩余
       空间里垂直居中 —— 即回到撑满改造之前的行为。 */
    flex: 0 0 auto;
    min-height: auto;
  }

  .col--result {
    border-left: 0;
    border-top: 1px solid var(--c-line-1);
  }

  .surface--empty {
    min-height: 0;
    margin-block: auto;
  }
}
</style>
