<script setup lang="ts">
/**
 * 视频文件页 —— 2.0 的视频分析窗口（`/video`）
 *
 * 引擎链路（ADR-003 + registry SCENE_ENGINE）：
 *   video → **增强引擎（enhanced）** = MediaPipe 出框 + FERPlus 分类（不用 face-api）。
 *
 * 分层（ADR-011，见 docs/notes-1x-media.md）：
 *   引擎只 `detect(source) → FaceResult[]`；本页管：
 *     · 文件载入 / object URL 生命周期 / loadedmetadata 等时长
 *     · 播放 / 暂停 / 逐帧调度（requestAnimationFrame 自排 + busy 防堆积）
 *     · overlay 对齐（原始像素画布 + CSS 缩到真实画面区 + scale 反向放大线宽）
 *     · 统计节流（1000ms，视图层职责，引擎不掺和）
 *     · 趋势：横轴用**视频内时间**（currentTime * 1000），结束时强制重绘
 *     · onUnmounted 取消 rAF + 清 src + video.pause()
 *
 * 四态（同一块位置，不跳版）：
 *   empty（未选文件）→ loading（解码 / 引擎加载中）→ playing（播放检测中）→ error（出错）
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import AppTopBar from '../components/AppTopBar.vue'
import AuthDialog from '../components/AuthDialog.vue'
import { engineRegistry } from '../core/engines/registry'
import { setupEngines, resolveEngine } from '../core/engines/bootstrap'
import { EMOTION_COLOR, EMOTION_LABEL, EMOTION_KEYS, type FaceResult, type EmotionKey } from '../core/types'
import { confidenceLevel, distributionSegments, topEmotions, formatPercent } from '../core/analysis/presentation'
import { containRect, overlayScale } from '../core/analysis/overlay'
import { useHistoryStore } from '../stores/history'
import { useAuthStore } from '../stores/auth'
import { newClientId, type HistoryRecord } from '../core/storage/types'

type VidState = 'empty' | 'loading' | 'playing' | 'error'

const state = ref<VidState>('empty')
const errorMsg = ref('')
const results = ref<FaceResult[]>([])
const loadRatio = ref(-1)
const loadLabel = ref('')

/** 当前视频文件 / 时长 / 是否已加载 */
const videoUrl = ref<string | null>(null)
const fileName = ref('')
const duration = ref(0)

/** 趋势：按视频内时间采样（t 为 currentTime * 1000，毫秒）。ADR-011：横轴用视频内时间，非墙钟 */
interface TrendSample {
  t: number
  dominant: EmotionKey
}
const trendSamples = ref<TrendSample[]>([])

const stageEl = ref<HTMLDivElement | null>(null)
const videoEl = ref<HTMLVideoElement | null>(null)
const overlayEl = ref<HTMLCanvasElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

/** 循环调度（视图层）：rAF 自排 + busy 防堆积 */
const DETECT_INTERVAL = 120 // ms —— 增强检测约 50~150ms，留足够余量
const STATS_INTERVAL = 1000 // ms —— 统计/趋势采样限流（防分布虚高）
let rafHandle: number | null = null
let running = false
let busy = false
let frames = 0
let framesThisWindow = 0
let fpsWindowStart = 0
let fpsNow = 0
let lastSampleAt = 0

/* ── 会话级历史聚合（ADR-014 会话边界，见 docs/notes-1x-media.md）────
   一次会话 = `loadFile()`（载入）→ 换文件 / 离开页面（**跨 pause/seek，不因暂停就断**
   —— 按暂停切会切出一堆碎片记录）。`faces` 取**峰值**同时检出人脸数；
   `dominant` 取会话内采样帧出现次数最多的表情；`confidence` 取这些帧的均值。
   只有会话内至少检出过 1 张脸才写记录。一条会话 = 一条记录。 */
const session = { peak: 0, counts: {} as Partial<Record<EmotionKey, number>>, confSum: 0, confCount: 0, recorded: false }

function resetSession(): void {
  session.peak = 0
  session.counts = {}
  session.confSum = 0
  session.confCount = 0
  session.recorded = false
}

/** 把本帧的检出结果累进会话聚合（只在检到脸时） */
function accumulateSession(list: FaceResult[]): void {
  if (!list.length) return
  if (list.length > session.peak) session.peak = list.length
  for (const r of list) {
    session.counts[r.dominant] = (session.counts[r.dominant] ?? 0) + 1
    session.confSum += r.confidence
    session.confCount++
  }
}

/** 会话结束：峰值人脸数 + 众数表情 + 平均置信度写一条历史。幂等（换文件/离开只写一次）。 */
async function finalizeSession(): Promise<void> {
  if (session.recorded || session.confCount === 0) return
  session.recorded = true
  let dominant: EmotionKey = EMOTION_KEYS[0]
  let best = 0
  for (const key of EMOTION_KEYS) {
    const c = session.counts[key] ?? 0
    if (c > best) {
      best = c
      dominant = key
    }
  }
  const record: HistoryRecord = {
    id: newClientId(),
    createdAt: Date.now(),
    sourceKind: 'video',
    dominant,
    confidence: session.confSum / session.confCount,
    /** `faces` = 这次会话里**同时**检出的人脸数峰值（匿名计数，同 ADR-004 口径）；绝不留帧/特征 */
    faces: session.peak,
    synced: false
  }
  await history.add(record)
  /*
   * 游客次数在**这里**扣，不在载入/播放时扣 —— 与图片页、摄像头页口径一致：
   * 识别成功之后才扣。函数开头 `if (session.recorded || session.confCount === 0) return`
   * 保证「本场至少检出过 1 张脸」才走得到这一行。
   *
   * ⚠️ 放在 `loadFile()` / `start()` 里都会白扣：选了个没有人脸的视频、
   * 或者选完马上换掉，都会扣掉那唯一一次机会（且不可逆）。
   */
  void auth.consumeGuestChance()
}

const history = useHistoryStore()
const auth = useAuthStore()

/* ── 游客门槛（task-63，三个识别入口同一套）───────────────────────────
 *
 * 判定逻辑在 `core/api/guest.ts` + `auth.checkGuestGate()`，本页只挂调用点。
 * 时机与摄像头页相同：**进门先查证**（`loadFile()` 最前面，别先解码/解析视频），
 * **出门才盖章**（`finalizeSession()` 里、真检出人脸之后）。
 */
const authOpen = ref(false)
const guestReason = ref<string | undefined>(undefined)
/** 门槛拦下的提示（显示在页面上，不是弹层 —— 弹层只负责登录这件事） */
const guestBlocked = ref(false)

/** 载入视频前的门槛。返回 true = 放行。已登录用户由 `checkGuestGate` 内部直通。 */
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

/** 装配引擎（幂等，整个应用一份）。只装配不加载 —— 加载在首次播放时触发。 */
onMounted(() => {
  setupEngines()
})

/** 离开页面：取消 rAF + 暂停视频 + 清 src + 释放 object URL + 落定本次会话历史 */
onUnmounted(() => {
  stopLoop()
  void finalizeSession()
  const video = videoEl.value
  if (video) {
    video.pause()
    video.removeAttribute('src')
    video.load()
  }
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
})

const isPlaying = computed(() => state.value === 'playing')
const fpsText = computed(() => `${fpsNow} fps`)
const faceCount = computed(() => results.value.length)

const topFace = computed<FaceResult | null>(() => results.value[0] ?? null)
const confidence = computed(() =>
  topFace.value ? confidenceLevel(topFace.value.confidence) : null
)
const segments = computed(() =>
  topFace.value ? distributionSegments(topFace.value.expressions) : []
)
const legend = computed(() =>
  topFace.value ? topEmotions(topFace.value.expressions, 3) : null
)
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
const distAria = computed(() =>
  segments.value.map((seg) => `${EMOTION_LABEL[seg.key]}${seg.percentText}%`).join('，')
)
const dominantPercent = computed(() =>
  topFace.value ? formatPercent(topFace.value.confidence) : '—'
)

/** 趋势条背景：按视频内时间比例铺主导表情颜色。结束时强制重绘 -> 此计算随 samples 更新 */
const timelineStyle = computed(() => {
  if (!trendSamples.value.length || !(duration.value > 0)) return {}
  // 每段时间占视频总时长的百分比，从左到右铺开
  let cursor = 0
  const stops = trendSamples.value.map((sample) => {
    const to = Math.min(100, (sample.t / duration.value) * 100)
    const from = cursor
    cursor = to
    return `${EMOTION_COLOR[sample.dominant]} ${from.toFixed(2)}% ${to.toFixed(2)}%`
  })
  return { background: `linear-gradient(90deg, ${stops.join(', ')})` }
})

function pickFile(): void {
  fileInput.value?.click()
}

function onFileChange(e: Event): void {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (file) void loadFile(file)
}

function onDrop(e: DragEvent): void {
  const file = e.dataTransfer?.files?.[0]
  if (file) void loadFile(file)
}

function videoErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: number }).code
    if (code === 4) return '该视频的编码格式不支持，请换一个常见格式（如 MP4 / WebM）。'
    if (code === 3) return '视频解码失败，文件可能已损坏。'
  }
  return err instanceof Error ? err.message : String(err)
}

async function loadFile(file: File): Promise<void> {
  if (!file.type.startsWith('video/')) {
    state.value = 'error'
    errorMsg.value = '请选择一个视频文件，图片要切到「图片识别」页。'
    return
  }

  /*
   * 门槛在**真正载入/解析之前**判：被拦就直接 return，别先解码一段视频
   * 再告诉人家不能用（白耗一次解码，用户还会以为是自己文件有问题）。
   * 与 `finalizeSession()` 里的消费时机不矛盾：进门先查证，出门才盖章。
   */
  if (!(await guardGuest())) return

  state.value = 'loading'
  errorMsg.value = ''
  // 清掉上一次的文件与结果，并落定上一场会话（换文件 = 一场新会话）
  stopLoop()
  void finalizeSession()
  resetSession() // 开一场新会话（ADR-014）
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
  results.value = []
  trendSamples.value = []
  fileName.value = file.name
  videoUrl.value = URL.createObjectURL(file)
  await new Promise<void>((res) => {
    // 等组件重新渲染出 <video>，再设 src 并等待时长元数据
    requestAnimationFrame(() => {
      const video = videoEl.value
      if (!video) {
        res()
        return
      }
      const hadError = (): void => {
        state.value = 'error'
        errorMsg.value = '视频加载失败，文件可能已损坏。'
        res()
      }
      if (video.readyState >= 1) {
        duration.value = video.duration
        res()
        return
      }
      // 设置 :src 之后 video.load() 才会去读元数据；用 loadedmetadata 拿时长
      const onMeta = (): void => {
        duration.value = video.duration
        res()
      }
      const onErr = (): void => {
        video.removeEventListener('loadedmetadata', onMeta)
        hadError()
      }
      video.addEventListener('loadedmetadata', onMeta, { once: true })
      video.addEventListener('error', onErr, { once: true })
      video.load()
    })
  }).catch(() => {
    /* 兜底 */
  })
  // 解码失败会在上面 error 回调里置 error 态；能走到这说明元数据拿到了
  if (state.value === 'loading') {
    state.value = 'empty' // 有文件、加载就绪，等用户点「播放」
  }
}

function start(): void {
  if (state.value === 'loading' || state.value === 'playing') return
  const video = videoEl.value
  if (!video || !videoUrl.value) return
  state.value = 'playing'
  errorMsg.value = ''
  void (async () => {
    try {
      const engine = resolveEngine('video')
      await engineRegistry.ensure(engine.name, (r, label) => {
        loadRatio.value = r
        loadLabel.value = label
      })
    } catch {
      state.value = 'error'
      errorMsg.value = '识别引擎没能就绪，请重试。'
      return
    }
    // 引擎就绪后才真正开播、起循环
    try {
      await video.play()
    } catch {
      /* 自动播放被拒：静音重试，模板用 muted + playsinline */
      video.muted = true
      void video.play().catch(() => {})
    }
    running = true
    frames = 0
    framesThisWindow = 0
    fpsWindowStart = performance.now()
    fpsNow = 0
    lastSampleAt = 0
    rafHandle = requestAnimationFrame(tick)
  })()
}

function pause(): void {
  const video = videoEl.value
  if (video) video.pause()
  stopLoop()
  state.value = 'empty' // 停下，回到「可播放」态（有文件）
}

/** 循环体：先排下一帧，再做本帧（busy 防堆积，单帧失败不中断循环） */
function tick(): void {
  if (!running) return
  rafHandle = requestAnimationFrame(tick)
  void processFrame()
}

function stopLoop(): void {
  running = false
  if (rafHandle !== null) {
    cancelAnimationFrame(rafHandle)
    rafHandle = null
  }
  busy = false
}

async function processFrame(): Promise<void> {
  const video = videoEl.value
  if (!video || video.readyState < 2) return
  if (busy) return // 上一帧还没算完，跳过本帧（防堆积）
  busy = true
  try {
    // 视频放完了：结束检测，强制重绘趋势，并落定本场会话历史
    if (video.ended || video.paused) {
      if (video.ended) void finalizeSession()
      stopLoop()
      state.value = 'empty'
      return
    }
    const engine = resolveEngine('video')
    const loaded = await engineRegistry.ensure(engine.name, (r, label) => {
      loadRatio.value = r
      loadLabel.value = label
    })
    const t = video.currentTime
    const found = await loaded.detect(
      { kind: 'video', element: video, time: t },
      { maxFaces: 5 }
    )
    results.value = found
    accumulateSession(found)
    drawOverlay(video, found)
    recordSample(t)

    // FPS（视图自己算）
    frames++
    framesThisWindow++
    const now = performance.now()
    if (now - fpsWindowStart >= 1000) {
      fpsNow = Math.round((framesThisWindow * 1000) / (now - fpsWindowStart))
      framesThisWindow = 0
      fpsWindowStart = now
    }
    updateOverlayDataset(now)
  } catch {
    /* 单帧失败不中断循环 —— 出框/分类偶尔错误不影响下一帧 */
  } finally {
    busy = false
  }
}

/**
 * 趋势采样：至多每 1000ms 记一次「主导情 + 视频内时间」。
 * 这是视图层职责（1.x camera `addStats(results,1000)` 同款口径）——
 * 引擎只吐 FaceResult[]，节流不应该进引擎。
 * 横轴用视频内时间（t = currentTime * 1000），不是墙钟（ADR-011）。
 */
function recordSample(tSec: number): void {
  const tMs = tSec * 1000
  if (tMs - lastSampleAt < STATS_INTERVAL) return
  lastSampleAt = tMs
  const dominant = topFace.value?.dominant
  if (dominant) {
    trendSamples.value.push({ t: tMs, dominant })
    // 趋势条强制重绘：computed 依赖 trendSamples，push 即更新
  }
}

function updateOverlayDataset(now: number): void {
  const overlay = overlayEl.value
  if (!overlay) return
  overlay.dataset.frames = String(frames)
  overlay.dataset.fps = String(fpsNow)
  overlay.dataset.faces = String(results.value.length)
  overlay.dataset.samples = String(trendSamples.value.length)
}

/**
 * overlay 尺寸：画布**内部分辨率 = 原始像素**（canvas.width = videoWidth），
 * 但 CSS 把它缩到「真实画面区」（containRect 去 letterbox）—— 这就是
 * 1.x `syncOverlayToVideo` 那段最易翻车的逻辑，2.0 抽成纯函数复用。
 * 线宽/字号按 overlayScale 放大回视觉 1px。
 */
function drawOverlay(video: HTMLVideoElement, list: FaceResult[]): void {
  const overlay = overlayEl.value
  const ctx = overlay?.getContext('2d')
  if (!overlay || !ctx) return
  const vw = video.videoWidth
  const vh = video.videoHeight
  if (!vw || !vh) return

  if (overlay.width !== vw) overlay.width = vw
  if (overlay.height !== vh) overlay.height = vh

  const box = stageEl.value?.getBoundingClientRect()
  const elW = box ? box.width : overlay.clientWidth
  const elH = box ? box.height : overlay.clientHeight
  const rect = containRect(elW, elH, vw, vh)
  overlay.style.left = `${rect.left}px`
  overlay.style.top = `${rect.top}px`
  overlay.style.width = `${rect.width}px`
  overlay.style.height = `${rect.height}px`

  const scale = overlayScale(rect.width, vw)
  ctx.clearRect(0, 0, overlay.width, overlay.height)
  for (const r of list) {
    drawBox(ctx, r.box, EMOTION_LABEL[r.dominant], scale, EMOTION_COLOR[r.dominant])
  }
}

/** 画一个检测框 + 右上角标牌（仅展示，不碰统计） */
function drawBox(
  ctx: CanvasRenderingContext2D,
  box: { x: number; y: number; width: number; height: number },
  label: string,
  scale: number,
  color: string
): void {
  const lineW = Math.max(2, 2.5 * scale)
  const fontS = Math.max(11, 14 * scale)
  ctx.lineWidth = lineW
  ctx.strokeStyle = color
  ctx.strokeRect(box.x, box.y, box.width, box.height)

  ctx.font = `600 ${fontS}px "Segoe UI", system-ui, sans-serif`
  const tx = Math.max(0, Math.min(box.x, overlayEl.value!.width - ctx.measureText(label).width - 6))
  const ty = box.y - 4
  ctx.fillStyle = color
  ctx.fillText(label, tx, ty > fontS ? ty : box.y + fontS + 4)
}

function formatDuration(sec: number): string {
  if (!(sec > 0) || !Number.isFinite(sec)) return '--'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

function reset(): void {
  stopLoop()
  const video = videoEl.value
  if (video) {
    video.pause()
    video.removeAttribute('src')
    video.load()
  }
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
  videoUrl.value = null
  fileName.value = ''
  duration.value = 0
  results.value = []
  trendSamples.value = []
  state.value = 'empty'
  errorMsg.value = ''
  loadRatio.value = -1
  loadLabel.value = ''
}

function retry(): void {
  void start()
}
</script>

<template>
  <main class="page">
    <AppTopBar />

    <header class="page__head">
      <h1>视频文件</h1>
      <p>逐帧分析一段视频，结果留在这台设备上。</p>
    </header>

    <!-- 单一表面：整块读作一个物件（方案 B，用户已选定）。
         左列舞台贴到板的边缘（无内边距），靠一条竖向分隔线分区。 -->
    <section class="surface" :class="{ 'surface--empty': !videoUrl }">
      <!-- 左：视频画面 -->
      <div class="col col--source">
        <div ref="stageEl" class="stage">
          <!-- controls 只在真的有片子时给。
               2026-11-24 收尾验收截图抓到：只要写了 `controls`，即使 src 为空，
               Chromium 也会把原生播放条（▶ 0:00 + 进度槽）画出来，
               正好压在空态文案「选一个视频，看看它是什么表情」上面（两个都糊在一起）。
               camera 页没这个毛病就是因为它没写 controls。 -->
          <video
            ref="videoEl"
            class="stage__video"
            :controls="!!videoUrl"
            playsinline
            muted
            :src="videoUrl ?? undefined"
          ></video>
          <canvas ref="overlayEl" class="stage__overlay"></canvas>

          <!-- 非播放态：状态覆盖层（同一块位置，不跳版） -->
          <div v-if="state !== 'playing' && !videoUrl" class="stage__status">
            <template v-if="state === 'empty' || state === 'loading'">
              <button v-if="state === 'empty'" class="start" type="button" @click="pickFile">
                选择视频
              </button>
              <div v-else class="status__spinner" aria-hidden="true"></div>
              <span class="status__meta">
                {{ state === 'loading' ? '正在准备视频…' : '选一个视频，看看它是什么表情' }}
              </span>
            </template>
            <template v-else>
              <span class="status__errtitle">视频没能打开</span>
              <span class="status__meta prompt">{{ errorMsg }}</span>
              <button class="start" type="button" @click="pickFile">重新选择</button>
            </template>
          </div>
        </div>

        <!-- 已加载文件的操作条：贴板底，与图片页 .col__bar 同语言 -->
        <div v-if="videoUrl" class="col__bar">
          <span class="filemeta">{{ fileName }} · {{ formatDuration(duration) }}</span>
          <button class="ghost" type="button" @click="reset">换一个</button>
          <button v-if="state === 'playing'" class="ghost" type="button" @click="pause">暂停</button>
          <button v-else class="ghost ghost--accent" type="button" @click="start">
            {{ state === 'error' ? '重试' : '播放分析' }}
          </button>
        </div>

        <!-- 游客门槛提示。
             ⚠️ 位置比摄像头页讲究：被拦时**可能已经有一段视频加载着**
             （第一次载入放行 → 播完 → 点「换一个」再选 → 这时才被拦），
             所以提示不能只放在「未选文件」那个覆盖层里 —— 那样被拦时
             用户根本看不到任何解释，只会觉得「换一个」这个按钮坏了。
             放在操作条下面，两种情形都在视野里。 -->
        <p v-if="guestBlocked" class="guest-note" role="status" data-guest="blocked">
          {{ guestReason }}
          <button class="guest-note__link" type="button" data-guest="login" @click="authOpen = true">
            去登录
          </button>
        </p>

        <input
          ref="fileInput"
          class="sr-only"
          type="file"
          accept="video/*"
          @change="onFileChange"
        />
      </div>

      <!-- 右：结果 -->
      <div class="col col--result">
        <p class="flag">
          <span class="flag__dot" :class="{ 'flag__dot--idle': !isPlaying }" aria-hidden="true"></span>
          {{ isPlaying ? `播放分析中 · ${fpsText}` : '视频文件' }}
        </p>

        <div v-if="loadRatio >= 0 && loadRatio < 1" class="loading">
          <div class="loading__track">
            <span class="loading__fill" :style="{ width: `${loadRatio * 100}%` }"></span>
          </div>
          <span class="loading__label">{{ loadLabel }}</span>
        </div>

        <div v-else-if="state === 'error'" class="error">
          <span class="error__title">没能分析</span>
          <span class="error__body">{{ errorMsg }}</span>
        </div>

        <div v-else-if="!topFace" class="idle">
          <span class="idle__hint">{{ videoUrl ? '点「播放分析」开始逐帧识别' : '选一个视频文件' }}</span>
        </div>

        <template v-else>
          <div class="verdict">
            <span
              class="verdict__dot"
              :style="{ background: EMOTION_COLOR[topFace.dominant] }"
            ></span>
            <span class="verdict__label">{{ EMOTION_LABEL[topFace.dominant] }}</span>
            <span v-if="confidence" class="badge" :class="`badge--${confidence.tier}`">
              {{ confidence.label }}
            </span>
            <span class="verdict__pct" data-verdict="pct">{{ dominantPercent }}</span>
            <span class="verdict__cost">{{ faceCount }} 张脸</span>
          </div>

          <div class="dist" :style="distStyle" role="img" :aria-label="distAria"></div>

          <!-- 趋势（阅读理解走视频内时间轴，结束即强制重绘） -->
          <div v-if="trendSamples.length" class="trend">
            <p class="trend__label">时间轴 · {{ trendSamples.length }} 个采样点</p>
            <div class="timeline" :style="timelineStyle" aria-hidden="true"></div>
          </div>

          <ul v-if="legend" class="legend">
            <li v-for="item in legend.tops" :key="item.key" class="legend__item">
              <span class="legend__swatch" :style="{ background: EMOTION_COLOR[item.key] }"></span>
              <span class="legend__name">{{ EMOTION_LABEL[item.key] }}</span>
              <!-- 与上面 verdict__pct 同一个数（ratio === confidence），必须同格式 -->
              <span class="legend__pct" data-legend="pct">{{ item.percentText }}%</span>
            </li>
            <li v-if="legend.othersCount > 0" class="legend__item">
              <span class="legend__swatch legend__swatch--other"></span>
              <span class="legend__name">
                其他 {{ legend.othersCount }} 类共 {{ legend.othersPercentText }}%
              </span>
            </li>
          </ul>
        </template>
      </div>
    </section>
  </main>

  <!-- 门槛的「去登录」开本页这个弹层：用户刚被拦下，跳走会丢掉他当前的页面状态 -->
  <AuthDialog v-model:open="authOpen" @done="authOpen = false" />
</template>

<style scoped>
/* ── 单一表面（方案 B，对照 ImageWorkspace.vue 的 .surface）──────
   左舞台右信息共处**一块板**，靠一条竖向分隔线分区。
   纪律（ADR-007）：容器有边框时，子项分隔线只写**单向**，别两边都画。 */

.surface {
  display: grid;
  /* 舞台偏左，比图片页（1.35fr）更宽：取景框需要呼吸感，
     实测 1.6fr/1fr 在 1440/768/375 都不溢出、不压小画面。 */
  grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
  background: var(--c-surface-1);
  border-radius: var(--r-lg);
  overflow: hidden;
  /* task-77（用户 2026-12-18：「窗口做大一点，随浏览器状态调整自己的比例」）：
     原 `flex: 0 0 auto`（覆盖 base.css `.page > section`）→ 板只按内容/320 地板走，
     1440×900 实测 320px、下方 244px 死区。现在吃掉页面剩余高度撑满成"大窗口"。
     scoped `.surface[data-v-x]` 特异性 (0,2,0) 高于 base.css `.page > section`
     (0,1,1)，覆盖成立、不用 !important。`min-height:0` 允许超长时收缩。
     窄屏单列在文件末尾 media query 里退回按内容高。 */
  flex: 1 1 auto;
  min-height: 0;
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

/* ADR-010 空态地板 320px（矮视口兜底）。
   原 `margin-block:auto` 已删 —— 那是给旧写法 `flex:0 0 auto` 的板在剩余空间
   垂直居中用的；task-77 后板自己撑满剩余高度，没有剩余空间可居中。
   窄屏单列在文件末尾 media query 里恢复这套行为。 */
.surface--empty {
  min-height: 320px;
}

.col {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 左列：舞台填满列（列高由撑满后的板决定），stage 自己带内缩见 `.stage` */
.col--source {
  position: relative;
  min-height: 0;
}

/* 分隔线只画在**后一列**的左边界上（单向），父容器已经有一圈边框 */
.col--result {
  padding: var(--s-5);
  gap: var(--s-3);
  border-left: 1px solid var(--c-line-1);
}

/* 底部动作条：贴板底居中偏右（与图片页 .col__bar 同语言），
   图上缘一起构成"贴边"的读法 */
.col__bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--s-2);
  padding: var(--s-4) var(--s-5);
}

/* 舞台：填满列 + 四周内缩 + 自圆角（task-77，用户 2026-12-18：画面贴边被板圆角
   裁角）。原来 stage 无 margin、贴板边，被 `.surface` 的 --r-lg + overflow 裁角。
   现在 stage 自己带 --s-5 内缩（与右列 --s-5 同一档）+ --r-md 圆角，四角一致。
   ⚠️ overlay 对位：drawOverlay 用 `stageEl.getBoundingClientRect()` 的宽高喂
   `containRect`（VideoView.vue:458），画布按真实画面区定位（去 letterbox）。这要求
   stage 盒子 = video 显示盒，所以 `.stage__video` 必须 `height:100%` 铺满 stage，
   不能再用旧的 `height:auto` —— 否则撑满后的 stage 比 video 显示盒高，containRect
   以为画面区比实际大，框整体偏移。由 `_v2_win_video.js` 实测：overlay 框落在真实
   画面内。stage 是列里 flex:1 的项，下面的 `.col__bar`/`.guest-note` 在它下面。 */
.stage {
  position: relative;
  flex: 1 1 auto;
  width: auto;
  min-height: 0;
  margin: var(--s-5);
  border-radius: var(--r-md);
  overflow: hidden;
  background: var(--c-bg-elev);
}

.stage__video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: var(--c-bg-elev);
}

.stage__overlay {
  position: absolute;
  left: 0;
  top: 0;
  pointer-events: none;
}

/* 非播放态状态覆盖层：铺满舞台，内容居中，四态同位置不跳版 */
.stage__status {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--s-3);
  text-align: center;
  padding: var(--s-5);
  background: var(--c-surface);
  color: var(--c-text-3);
}

.start {
  padding: var(--s-2) var(--s-5);
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--c-accent-2);
  border: 1px solid rgba(255, 178, 77, 0.32);
  border-radius: var(--r-pill);
  background: var(--c-accent-soft);
  cursor: pointer;
  transition:
    border-color var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out);
}

.start:hover {
  border-color: var(--c-accent);
}

.status__meta {
  font-size: var(--fs-sm);
  /* 同 CameraView：卡片抬亮后，卡上弱文字要显式抬到第 2 档（原继承第 3 档 4.15:1）。 */
  color: var(--c-text-2);
}

.status__meta.prompt {
  max-width: 90%;
  font-size: var(--fs-xs);
  word-break: break-word;
}

.status__errtitle {
  color: var(--c-angry);
  font-weight: 600;
}

.status__spinner {
  width: 22px;
  height: 22px;
  border: 2px solid var(--c-line-strong);
  border-top-color: var(--c-accent);
  border-radius: 50%;
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* 操作条（.col__bar 已在上面定义，这里只留 .filemeta 细节） */
.filemeta {
  flex: 0 1 auto;
  min-width: 0;
  margin-right: auto;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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

/* 游客用完免费次数的提示（task-63）。
   文字色第 2 档 —— 它坐在 `.surface` 这块比页面底更亮的面上，
   而 `.status__meta` 的注释已经记过这笔账：**卡片一变亮，卡上的弱文字
   就得跟着抬一档**（0.52 在这块面上只有 4.15:1，不达标）。 */
.guest-note {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-2);
  margin: 0;
  padding: 0 var(--s-5) var(--s-4);
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--c-text-2);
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

.flag {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

.flag__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--c-accent);
}

.flag__dot--idle {
  background: var(--c-text-4);
}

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

.loading__label {
  font-size: var(--fs-xs);
}

.error__title {
  color: var(--c-angry);
  font-weight: 600;
}

.error__body {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  max-width: 90%;
  word-break: break-word;
}

.verdict {
  display: flex;
  align-items: baseline;
  gap: var(--s-2);
  padding-bottom: var(--s-3);
  border-bottom: 1px solid var(--c-line);
}

.verdict__dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  align-self: center;
}

.verdict__label {
  font-size: var(--fs-xl);
  font-weight: 700;
}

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

.verdict__pct {
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--c-text-3);
}

.verdict__cost {
  margin-left: auto;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

.dist {
  height: 8px;
  border-radius: var(--r-pill);
  background: var(--c-surface-strong);
  overflow: hidden;
}

/* 趋势：一条按视频内时间铺色的时间轴（与 dist 同语言，不占卡片） */
.trend {
  margin-top: var(--s-2);
  padding-top: var(--s-3);
  border-top: 1px solid var(--c-line);
}

.trend__label {
  margin: 0 0 var(--s-2);
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

.timeline {
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--c-surface-strong);
  overflow: hidden;
}

.legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2) var(--s-4);
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--fs-xs);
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
  /* 与 ImageWorkspace / HistoryPanel 的同型色块统一为 3px（用户 18:53 的圆角反馈）。 */
  border-radius: 3px;
}

.legend__swatch--other {
  background: var(--c-surface-strong);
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

@media (max-width: 860px) {
  .surface {
    grid-template-columns: 1fr;
    /* task-77：单列下不撑满（同 ImageWorkspace 的理由：纵向堆叠撑满会在内容矮于
       视口时突发大空洞、舞台被拉成超长条）。退回按内容高，空态恢复 margin-block:auto。
       不写 min-height：让基类 `.surface--empty`(320px 地板) 生效。若写 `min-height:auto`，
       它与 `.surface--empty` 同为 (0,2,0) 特异性、在文件里更靠后，会反向压掉地板 → 实测塌成 290。 */
    flex: 0 0 auto;
  }

  .col--source {
    min-height: 0;
  }

  /* 列不拉伸时，stage 的 flex:1 拿不到多余高度 → 显式退回按内容（video 源比例） */
  .stage {
    flex: 0 0 auto;
    width: auto;
    height: auto;
  }

  .stage__video {
    height: auto;
  }

  .col--result {
    border-left: 0;
    border-top: 1px solid var(--c-line-1);
  }

  .surface--empty {
    /* 窄屏保持 320 地板（这里原本就没有窄屏覆盖，对所有宽度生效）。只补回
       margin-block:auto 让空态在单列不撑满时居中；min-height 不动仍是基类 320，
       塌到 0 会成细缝（改坏后实测 surfaceH=290 < 基线 320）。 */
    margin-block: auto;
  }
}
</style>
