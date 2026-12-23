<script setup lang="ts">
/**
 * 摄像头实时页 —— 2.0 的实时识别窗口（`/camera`）
 *
 * 引擎链路（ADR-009 + registry SCENE_ENGINE）：
 *   camera → **增强引擎（enhanced）** = MediaPipe 出框 + FERPlus 分类（不用 face-api）。
 *
 * 分层（engineer 通读 1.x 后与 lead 对齐，见 docs/notes-1x-media.md）：
 *   引擎只 `detect(source) → FaceResult[]`；本页管：
 *     · getUserMedia（流源）+ 错误翻译（NotAllowedError 等 → 人话）
 *     · 循环调度（setTimeout 自排 + busy 防堆积）—— 视图层职责，引擎不掺和
 *     · overlay 尺寸（原始像素画布 + CSS 缩到真实画面区 + scale 反向放大线宽）
 *     · FPS（视图自己算）、实时结果展示、onUnmounted 停流
 *   ⚠️ 统计节流是视图层的事：本页 `_recordStats()` 限流 1000ms（防分布虚高）。
 *
 * 四态（同一块位置，不跳版）：
 *   idle（未开启）→ requesting（请求权限中）→ live（实时中）→ error（出错）
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import AppTopBar from '../components/AppTopBar.vue'
import AuthDialog from '../components/AuthDialog.vue'
import { engineRegistry } from '../core/engines/registry'
import { setupEngines, resolveEngine } from '../core/engines/bootstrap'
import { EMOTION_COLOR, EMOTION_LABEL, EMOTION_KEYS, type FaceResult, type Box, type EmotionKey } from '../core/types'
import { confidenceLevel, formatPercent } from '../core/analysis/presentation'
import { containRect, overlayScale } from '../core/analysis/overlay'
import { useHistoryStore } from '../stores/history'
import { useAuthStore } from '../stores/auth'
import { newClientId, type HistoryRecord } from '../core/storage/types'

type CamState = 'idle' | 'requesting' | 'live' | 'error'

const state = ref<CamState>('idle')
const errorMsg = ref('')
const results = ref<FaceResult[]>([])
const loadRatio = ref(-1)
const loadLabel = ref('')

const stageEl = ref<HTMLDivElement | null>(null)
const videoEl = ref<HTMLVideoElement | null>(null)
const overlayEl = ref<HTMLCanvasElement | null>(null)

/** 循环调度（视图层）：setTimeout 自排 + busy 防堆积 */
const DETECT_INTERVAL = 120 // ms —— 增强检测约 50~150ms，留够余量
const STATS_INTERVAL = 1000 // ms —— 统计限流（防分布虚高）
let stream: MediaStream | null = null
let loopTimer: number | null = null
let running = false
let busy = false
let frames = 0
let framesThisWindow = 0
let fpsWindowStart = 0
let fpsNow = 0
let lastStatsAt = 0
let statsSamples = 0

/* ── 会话级历史聚合（ADR-014 会话边界，见 docs/notes-1x-media.md）────
   一次会话 = `start()` → `stop()` / `onUnmounted()`。
   `faces` 取**峰值**同时检出人脸数（不是最后一帧 —— 最后一帧恰为 0 会把会话抹掉）；
   `dominant` 取会话内采样帧出现次数最多的表情；`confidence` 取这些帧的均值。
   只有会话内至少检出过 1 张脸才写记录（空转不塞垃圾）。一条会话 = 一条记录。 */
const session = { peak: 0, counts: {} as Partial<Record<EmotionKey, number>>, confSum: 0, confCount: 0, recorded: false }

/** 复位会话聚合（每次 `start()` 开一场新会话时调用） */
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

/**
 * 会话结束：把这次的峰值人脸数 + 众数表情 + 平均置信度写成一条历史记录。
 * 幂等（`session.recorded` 防重复写）—— 用户点「停止」后离开页面不会写两条。
 * history.add 失败（本地库不可用）静默返回，不打断页面。
 */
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
    sourceKind: 'camera',
    dominant,
    confidence: session.confSum / session.confCount,
    /** `faces` = 这次会话里**同时**检出的人脸数峰值（匿名计数，同 ADR-004 口径）；绝不留帧/特征 */
    faces: session.peak,
    synced: false
  }
  await history.add(record)
  /*
   * 游客次数在**这里**扣，不在 `start()` 里 —— 与图片页口径一致：识别成功之后才扣。
   *
   * 这个位置是它天然成立的原因：函数开头就是
   * `if (session.recorded || session.confCount === 0) return`，
   * 也就是「本场至少检出过 1 张脸」才走得到这一行。
   * 用户开了摄像头但一直没人脸、或者点开马上就关，都不会扣掉那唯一一次机会。
   *
   * ⚠️ **放进 `start()` 就错了**：摄像头权限被拒 / 用户立刻关掉都会白扣，
   * 而这一扣不可逆（游客只有一次）。task-63 的「不许白扣」判据专门盯这条。
   */
  void auth.consumeGuestChance()
}

const history = useHistoryStore()
const auth = useAuthStore()

/* ── 游客门槛（task-63，与 ImageWorkspace.vue 同一套）─────────────────
 *
 * 判定逻辑不在这里：`core/api/guest.ts` 的纯函数 + `auth.checkGuestGate()`。
 * 本页只负责「**在正确的位置**调它」，两件事：
 *   ① 进门先查证：`start()` 里、**getUserMedia 之前**；
 *   ② 出门才盖章：`finalizeSession()` 里、真检出过人脸之后。
 * ①和②不矛盾 —— 查证与记账是两个时机。
 */
const authOpen = ref(false)
const guestReason = ref<string | undefined>(undefined)
/** 门槛拦下的提示（显示在页面上，不是弹层 —— 弹层只负责登录这件事） */
const guestBlocked = ref(false)

/** 开摄像头前的门槛。返回 true = 放行。已登录用户由 `checkGuestGate` 内部直通。 */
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

/** 装配引擎（幂等，整个应用一份）。只装配不加载 —— 加载在首次识别时触发。 */
onMounted(() => {
  setupEngines()
})

/** 离开页面必须停流：MediaPipe 读取的 srcObject 不在，循环也一并取消 */
onUnmounted(() => {
  stopStream()
  void finalizeSession()
})

const isLive = computed(() => state.value === 'live')

const fpsText = computed(() => `${fpsNow} fps`)

function cameraErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : ''
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '浏览器拒绝了摄像头权限，请检查地址栏右侧的摄像头权限设置。'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '没找到摄像头，请检查设备是否连接。'
    case 'NotReadableError':
    case 'TrackStartError':
      return '摄像头被其它程序占用了，请关闭其它占用摄像头的应用后重试。'
    case 'OverconstrainedError':
      return '请求的摄像头参数不受支持，请换一个摄像头重试。'
    default:
      return err instanceof Error ? err.message : String(err)
  }
}

async function start(): Promise<void> {
  if (state.value === 'requesting' || state.value === 'live') return

  /*
   * 门槛必须在 **getUserMedia 之前**。
   * 反过来的话，流程是「先弹摄像头权限 → 用户同意 → 再告诉他不能用」，
   * 用户会以为是自己摄像头坏了 —— 那是把人往错误的方向引导。
   * （与 `finalizeSession()` 里的消费时机不矛盾：**进门先查证，出门才盖章**。）
   */
  if (!(await guardGuest())) return

  state.value = 'requesting'
  errorMsg.value = ''
  try {
    const media = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    })
    stream = media
    const video = videoEl.value
    if (video) {
      video.srcObject = media
      await video.play().catch(() => {
        /* 自动播放被拒时静音再试，已在模板用 muted + playsinline */
      })
    }
    state.value = 'live'
    running = true
    frames = 0
    framesThisWindow = 0
    fpsWindowStart = performance.now()
    fpsNow = 0
    lastStatsAt = performance.now()
    statsSamples = 0
    resetSession() // 开一场新会话（ADR-014）
    loopTimer = window.setTimeout(tick, DETECT_INTERVAL)
  } catch (err) {
    state.value = 'error'
    errorMsg.value = cameraErrorMessage(err)
    stopStream()
  }
}

function stopStream(): void {
  running = false
  if (loopTimer !== null) {
    window.clearTimeout(loopTimer)
    loopTimer = null
  }
  busy = false
  if (stream) {
    for (const track of stream.getTracks()) track.stop()
    stream = null
  }
  const video = videoEl.value
  if (video) {
    video.srcObject = null
    video.removeAttribute('src')
  }
  const overlay = overlayEl.value
  if (overlay) {
    overlay.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height)
  }
}

function stop(): void {
  stopStream()
  void finalizeSession()
  state.value = 'idle'
  results.value = []
}

/** 循环体：先排下一帧，再做本帧（busy 防堆积，单帧失败不中断循环） */
function tick(): void {
  if (!running) return
  loopTimer = window.setTimeout(tick, DETECT_INTERVAL)
  void processFrame()
}

async function processFrame(): Promise<void> {
  const video = videoEl.value
  if (!video || video.readyState < 2) return
  if (busy) return // 上一帧还没算完，跳过本帧（防堆积）
  busy = true
  try {
    const engine = resolveEngine('camera')
    const loaded = await engineRegistry.ensure(engine.name, (r, label) => {
      loadRatio.value = r
      loadLabel.value = label
    })
    const found = await loaded.detect({ kind: 'camera', element: video }, { maxFaces: 5 })
    results.value = found
    accumulateSession(found)
    drawOverlay(video, found)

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
    /* 单帧失败不中断循环 —— 出框/分类偶发错误不影响下一帧 */
  } finally {
    busy = false
  }
}

/**
 * 统计限流：至多每 1000ms 记一次「统计样本」。
 * 这是视图层职责（1.x camera `addStats(results,1000)` 同款）——
 * 引擎只吐 FaceResult[]，节流不该进引擎。
 */
function updateOverlayDataset(now: number): void {
  if (now - lastStatsAt >= STATS_INTERVAL) {
    statsSamples++
    lastStatsAt = now
  }
  const overlay = overlayEl.value
  if (!overlay) return
  overlay.dataset.frames = String(frames)
  overlay.dataset.fps = String(fpsNow)
  overlay.dataset.faces = String(results.value.length)
  overlay.dataset.stats = String(statsSamples)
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

/** 画一个检测框 + 右上角标签（仅展示，不碰统计） */
function drawBox(
  ctx: CanvasRenderingContext2D,
  box: Box,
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

function retry(): void {
  void start()
}
</script>

<template>
  <main class="page">
    <AppTopBar />

    <header class="page__head">
      <h1>摄像头实时</h1>
      <p>画面只在浏览器里处理，不录、不传、不留帧。</p>
    </header>

    <!-- 单一表面：整块读作一个物件（方案 B，用户已选定）。
         左列舞台贴到板的边缘（无内边距），靠一条竖向分隔线分区。 -->
    <section class="surface" :class="{ 'surface--empty': !isLive }">
      <!-- 左：摄像头画面 -->
      <div class="col col--source">
        <div ref="stageEl" class="stage">
          <video ref="videoEl" class="stage__video" autoplay playsinline muted></video>
          <canvas ref="overlayEl" class="stage__overlay"></canvas>

          <!-- 非 live 态：状态覆盖层（同一块位置，不跳版） -->
          <div v-if="state !== 'live'" class="stage__status">
            <template v-if="state === 'idle'">
              <button class="start" type="button" @click="start">开启摄像头</button>
              <span class="status__meta">授权后实时识别你的表情</span>
              <!-- 游客用完免费次数：提示就贴在他刚点的那个按钮下面（不是弹层，
                   弹层只负责登录这件事；也别把提示挪到右列 —— 窄屏上会跑到屏幕外） -->
              <p v-if="guestBlocked" class="guest-note" role="status" data-guest="blocked">
                {{ guestReason }}
                <button class="guest-note__link" type="button" data-guest="login" @click="authOpen = true">
                  去登录
                </button>
              </p>
            </template>

            <template v-else-if="state === 'requesting'">
              <div class="status__spinner" aria-hidden="true"></div>
              <span class="status__meta">正在请求摄像头权限…</span>
              <span v-if="loadRatio >= 0 && loadRatio < 1" class="status__meta prompt">
                {{ loadLabel }}
              </span>
            </template>

            <template v-else>
              <span class="status__errtitle">摄像头没能启动</span>
              <span class="status__meta prompt">{{ errorMsg }}</span>
              <button class="start" type="button" @click="retry">重试</button>
            </template>
          </div>
        </div>
      </div>

      <!-- 右：实时状态 -->
      <div class="col col--result">
        <p v-if="isLive" class="flag">
          <span class="flag__dot" aria-hidden="true"></span>
          实时检测中 · {{ fpsText }}
        </p>
        <p v-else class="flag">
          <span class="flag__dot flag__dot--idle" aria-hidden="true"></span>
          摄像头未开启
        </p>

        <div v-if="loadRatio >= 0 && loadRatio < 1" class="loading">
          <div class="loading__track">
            <span class="loading__fill" :style="{ width: `${loadRatio * 100}%` }"></span>
          </div>
          <span class="loading__label">{{ loadLabel }}</span>
        </div>

        <div v-else-if="!isLive" class="idle">
          <span class="idle__hint">开启摄像头后，这里会实时显示识别结果</span>
        </div>

        <template v-else>
          <div class="livehead">
            <span class="livehead__count">{{ results.length }} 张脸</span>
            <span class="livehead__frames">{{ frames }} 帧</span>
          </div>

          <ul v-if="results.length" class="faces">
            <li v-for="(r, i) in results" :key="i" class="face">
              <span class="face__dot" :style="{ background: EMOTION_COLOR[r.dominant] }"></span>
              <span class="face__label">{{ EMOTION_LABEL[r.dominant] }}</span>
              <span class="face__badge" :class="`badge--${confidenceLevel(r.confidence).tier}`">
                {{ confidenceLevel(r.confidence).label }}
              </span>
              <span class="face__pct">{{ formatPercent(r.confidence) }}</span>
            </li>
          </ul>

          <div v-else class="idle">
            <span class="idle__hint">画面中没有检测到人脸</span>
          </div>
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
   纪律（ADR-007）：容器有边框时，子项分隔线只写**单向**，别两边都画 ——
   两条 alpha 边在交叉处会叠成一条更亮的线，那正是「面板之间那道突兀的缝」。 */

.surface {
  display: grid;
  /* 舞台偏左，比图片页（1.35fr）更宽：摄像头/视频的取景框需要呼吸感，
     实测 1.6fr/1fr 在 1440/768/375 都不溢出、不压小画面。 */
  grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
  background: var(--c-surface-1);
  border-radius: var(--r-lg);
  overflow: hidden;
  /* task-77（用户 2026-12-18：「窗口做大一点，随浏览器状态调整自己的比例」）：
     原 `flex: 0 0 auto`（覆盖 base.css `.page > section`）→ 板只按内容/320 地板走，
     1440×900 实测 320px、下方 244px 死区。现在吃掉页面剩余高度撑满成"大窗口"。
     scoped 选择器 `.surface[data-v-x]` 特异性 (0,2,0) 高于 base.css `.page > section`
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
   窄屏单列在文件末尾 media query 里把这套行为恢复。 */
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

/* 舞台：填满列 + 四周内缩 + 自圆角（task-77，用户 2026-12-18：画面贴边被板圆角
   裁角）。原来 stage 无 margin、贴到板边缘，被 `.surface` 的 --r-lg + overflow
   裁角。现在给 stage 自己 --s-5 内缩（与右列 --s-5 同一档）+ --r-md 圆角，
   四角一致、不再被板裁。
   ⚠️ overlay 对位：drawOverlay 用 `stageEl.getBoundingClientRect()` 的宽高喂
   `containRect`（CameraView.vue:338-345），画布按**真实画面区**定位（去 letterbox）。
   这要求 stage 的盒子 = video 的显示盒。所以 `.stage__video` 必须 `height:100%`
   铺满 stage（见下），不能再用旧的 `height:auto` —— 否则撑满后的 stage 比 video
   显示盒高，containRect 会以为画面区比实际大，框整体偏移。改完已由
   `_v2_win_cam.js` 用假摄像头流实测：overlay 框落在真实画面内。 */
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

/* 非 live 态状态覆盖层：铺满舞台，内容居中，四态同位置不跳版 */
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
  /* 显式给第 2 档文字色，不靠继承。
     2026-11-24：卡片填充从白 0.03 抬到 0.12 之后，原本继承来的第 3 档
     （0.52）在这块更亮的面上掉到 **4.15:1**（需 4.5），被纪律守卫抓出。
     教训：**卡片一变亮，卡上的弱文字就得跟着抬一档** —— 对比度是文字与
     它实际所在的那个面之间的关系，不是与页面底色的关系。 */
  color: var(--c-text-2);
}

.status__meta.prompt {
  max-width: 90%;
  font-size: var(--fs-xs);
  word-break: break-word;
}

/* 游客用完免费次数的提示（task-63）。
   ⚠️ 文字色用**第 2 档**而不是图片页那个 `.guest-note` 的第 3 档 ——
   这里坐在 `.stage__status` 的 `--c-surface` 上面，而上面 `.status__meta` 的
   注释已经记过这笔账：**卡片一变亮，卡上的弱文字就得跟着抬一档**
   （0.52 在这块面上只有 4.15:1，不达标）。同一个面，同一个结论。 */
.guest-note {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: center;
  gap: var(--s-1) var(--s-2);
  max-width: 90%;
  margin: var(--s-1) 0 0;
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

.livehead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-2);
  padding-bottom: var(--s-3);
  border-bottom: 1px solid var(--c-line);
}

.livehead__count {
  font-size: var(--fs-sm);
  font-weight: 600;
}

.livehead__frames {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

.faces {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.face {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  font-size: var(--fs-sm);
}

.face__dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
}

.face__label {
  font-weight: 600;
}

.face__badge {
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

.face__pct {
  margin-left: auto;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  font-family: var(--font-mono);
}

@media (max-width: 860px) {
  .surface {
    grid-template-columns: 1fr;
    /* task-77：单列下不撑满（同 ImageWorkspace 的理由：纵向堆叠时撑满会在内容
       矮于视口时突发大空洞、舞台被拉成超长条）。退回按内容高。
       stage 此时按内容（video 自然比例）走：flex-basis 在列不拉伸时失效，
       给 stage 显式 height:auto 让 video 的 height:100% 退回按源比例显示。 */
    flex: 0 0 auto;
  }

  .col--source {
    min-height: 0;
  }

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
    /* 窄屏保持 320 地板（这里原本就没有窄屏覆盖，320 对所有宽度生效）。
       只补回 margin-block:auto：单列时板不撑满（见上），空态内容靠它在剩余
       空间垂直居中。min-height 不动，仍是基类的 320 —— 塌到 0 会成一条细缝
       （实测改坏后 surfaceH=290 < 基线 320）。 */
    margin-block: auto;
  }
}
</style>
