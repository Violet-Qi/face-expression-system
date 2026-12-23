import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { FaceResult, SourceKind } from '../core/types'
import { EMOTION_LABEL } from '../core/types'
import { formatPercent } from '../core/analysis/presentation'

/**
 * 识别状态 store
 *
 * 学长提到的问题在这里解决：「第一页检测的结果，切页之后要不要保留？」
 * 2.0 的答案：**保留**。识别结果放在 Pinia（而不是组件里），
 * 所以从图片页切到设置页再回来，结果还在 —— 这正是"状态存储"该干的活。
 */
export const useRecognitionStore = defineStore('recognition', () => {
  /** 模型加载进度 0~1，-1 表示未开始 */
  const loadRatio = ref(-1)
  const loadLabel = ref('')
  const modelReady = ref(false)
  const modelError = ref<string | null>(null)

  /**
   * **单张识别**的失败原因（task-66）。
   *
   * ⚠️ 为什么不复用 `modelError`：那是「引擎/模型没就绪」的通道，界面标题写死
   * 「模型没能就绪」。一张 28 字节的坏图会让识别失败，但模型一点问题都没有 ——
   * 拿同一个字段展示，界面就会对用户说一句假话（"模型没能就绪"）。
   * 两个通道分开，各自说各自的事。
   */
  const detectError = ref<string | null>(null)

  /** 当前正在处理的源 */
  const busy = ref(false)
  const sourceKind = ref<SourceKind>('image')

  /** 最新一次识别结果 —— 跨页面保留 */
  const results = ref<FaceResult[]>([])
  const lastRunAt = ref(0)
  const lastCostMs = ref(0)

  /**
   * 历史计数与待上传数。
   *
   * ⚠️ 当前**没有读取方**（2026-11-24 lead 实测：全仓 grep 各只有「定义」与「export」两处命中）。
   * 留着是因为顶栏迟早要显示「待上传 N 条」这类状态。
   *
   * **接的时候必须只保留一个真值来源** —— 历史面板已经直接读 `stores/history.ts`，
   * 再把计数同步到这里就是第二个真相，迟早对不上（1.x `--group-color` 写了没人读、
   * 以及退避路径 `lastError` 全是同一类「字段是死的却看不出来」的坑）。
   * 真要接，就让它**单向**从 history store 派生（computed），不要各自维护一份 ref。
   */
  const historyCount = ref(0)
  const pendingUpload = ref(0)

  const faceCount = computed(() => results.value.length)

  const topFace = computed<FaceResult | null>(() => results.value[0] ?? null)

  const dominantLabel = computed(() =>
    topFace.value ? EMOTION_LABEL[topFace.value.dominant] : '—'
  )

  const dominantPercent = computed(() =>
    topFace.value ? formatPercent(topFace.value.confidence) : '0%'
  )

  function setLoading(ratio: number, label: string): void {
    loadRatio.value = ratio
    loadLabel.value = label
    if (ratio >= 1) modelReady.value = true
  }

  function setResults(next: FaceResult[], costMs: number): void {
    results.value = next
    lastCostMs.value = costMs
    lastRunAt.value = Date.now()
  }

  function clearResults(): void {
    results.value = []
    lastRunAt.value = 0
    lastCostMs.value = 0
    detectError.value = null
  }

  /**
   * 把 `busy` 强制复位 —— **无条件**，不看有没有在跑。
   *
   * 存在的理由（task-66）：face-api 对坏图抛的那个异常不是从 `await detect()`
   * 里 reject 出来的，于是 `runDetect` 的 `catch`/`finally` **都不会执行**，
   * `busy = false` 永远不生效 —— 按钮永久 disabled 显示「识别中…」。
   * 所以必须有一条**不依赖那个 await 链**的收尾路径：换图 / 清空 / 离开页面 /
   * 全局未捕获错误，任何一条都能把 UI 救回来。
   */
  function resetBusy(): void {
    busy.value = false
  }

  return {
    loadRatio,
    loadLabel,
    modelReady,
    modelError,
    detectError,
    busy,
    sourceKind,
    results,
    lastRunAt,
    lastCostMs,
    historyCount,
    pendingUpload,
    faceCount,
    topFace,
    dominantLabel,
    dominantPercent,
    setLoading,
    setResults,
    clearResults,
    resetBusy
  }
})
