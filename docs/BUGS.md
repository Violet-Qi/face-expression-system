# 千花 2.0 · 缺陷台账（BUGS）

> 只记**已复现、已定性、但还没修**的缺陷。修完就把条目改成 ✅ 并补一行修复提交/补丁包说明，不要删。
> 每条四段：现象 → 复现 → 根因（带文件:行号）→ 改法。
> 记录日期：2026-12-18（线上 beta 走查，入口 `/millefiori/`）

---

## BUG-001 · 摄像头页 / 视频页的帧率永远显示 `0 fps`

| 项 | 内容 |
|---|---|
| 状态 | 🔴 待改（未修） |
| 发现 | 2026-12-18 线上走查（lead 亲手点 + 无头复现） |
| 位置 | `src/views/CameraView.vue:53`、`src/views/VideoView.vue:66` |
| 严重度 | 中（只影响一处只读展示，不影响识别） |

**现象**
摄像头开着、检测在跑，旁边「实时检测中 · X fps」里的 X 永远是 0；视频页「播放分析中 · X fps」同样恒 0。
同一行的帧数（`frames`）**会正常涨**（实测摄像头 33 → 181 帧），只有 fps 不动。

**复现**
1. 打开 `/camera`，允许摄像头，等两三秒 —— 帧数在涨，fps 一直 0。
2. 打开 `/video`，选一个视频播放 —— 同样。

**根因**
`fpsNow` 是**普通 `let`**，不是响应式数据：

```ts
// CameraView.vue:53（VideoView.vue:66 同构）
let fpsNow = 0
...
const fpsText = computed(() => `${fpsNow} fps`)   // CameraView.vue:170 / VideoView.vue:178
```

`computed` 只追踪**响应式依赖**。`fpsNow` 是普通变量，computed 里没有任何响应式依赖 ⇒ 第一次取值（此刻 fpsNow=0）后就把结果 `"0 fps"` 缓存在 `_value` 里，之后 `fpsNow = …`（CameraView.vue:291 / VideoView.vue:403）赋值**不会**让它失效。
帧数之所以会涨，是因为 `frames++` 之后同一拍里 `results.value = …` 触发了整个组件重渲染，模板顺带又读了一次 `fpsText` —— 但 computed 认为依赖没变，返回的还是缓存。

**改法**
`fpsNow` 改 `ref(0)`（注意模板里用 `fpsText` 不受影响，computed 读 `fpsNow.value`）；`impl` 里那些赋值改成 `fpsNow.value = …`；重置处（CameraView.vue:222 / VideoView.vue:341）同样。或者更省事：让 `fpsText` 依赖一个已有的 `ref`（比如 `frames`），但改成 `ref` 更直白、不制造假的依赖。

**回归判据**
`/camera` 跑起来后 `fpsText` 必须 > 0 且随窗口变化（不是恒定值）；`/video` 播放中同样。别只看 `frames` 有没有涨 —— 那格本来就会涨，会掩盖 bug。

---

## BUG-002 · 图片页切走再切回来，左右两栏自相矛盾

| 项 | 内容 |
|---|---|
| 状态 | 🔴 待改（未修） |
| 发现 | 2026-12-18 线上走查 |
| 位置 | `src/views/ImageWorkspace.vue:108`（`queue`）与 `src/stores/recognition.ts`（`store.results`） |
| 严重度 | 中（会让人以为"上次的结果还算数"） |

**现象**
在 `/image` 识别出一张图（比如「高兴 · 确定 · 99.7%」+ 强度五项），切到别的页（比如 `/about`）再切回来：

- 左栏回到空态「选择图片」（上传队列没了）
- 右栏**还挂着上次的结果**「高兴 99.7%」+ 强度五项

左「还没选图」、右「上一张的答案」并排出现。截图留档：`_headless_exp/_live20_back_state.png`。

**根因**
两个数据的生命周期对不上：

- `queue` 是组件内 `ref<QueueItem[]>([])`（ImageWorkspace.vue:108），路由切走 → 组件卸载 → `onUnmounted` 里 `URL.revokeObjectURL` + `queue.value = []`（同一处逻辑见 :141-142 / :370-371）⇒ 队列清空。
- 右栏读的是 Pinia 的 `store.results`，store 是**跨路由常驻**的 ⇒ 结果还在。

这是当初为了「结果跨页面保留」（学长说的"状态存储"）刻意做的 store 常驻，但没把「左栏的图」一起保留，于是两边脱节。

**改法（二选一，需要先定）**
- A. 把「当前上传队列 + 当前项 + 结果」整体挪进 Pinia（或一个 keep-alive 的会话对象），切回来**恢复上一张** —— 最符合"识别结果跨页保留"的直觉。
- B. 组件卸载时顺手 `store.clearResults()`（:370-371 已经有这个调用，缺的是在 `onUnmounted` 里也调）—— 切走就等于"放弃这张"，两边一起清空。

倾向 A（用户能接受"回来还看得到上次的图"），但 A 要处理 objectURL 的回收时机（切回要有 URL 可用）。无论是 A/B，都要保证**两边状态一致**。

**回归判据**
识别完 → 切到 `/about` → 切回 `/image`：要么左右都在（图 + 结果），要么左右都空。**不许一边有一边没有。**

---

## 附：本轮走查**已通过**、不记为缺陷的项

- 封面 → 图片页、图片识别「高兴 · 确定 · 99.7%」+ 面部强度五项（眉头紧绷 15 / 嘴角上扬 17 / 眼周收紧 7 / 张口程度 0 / 面部活跃度 9）
- 登录弹窗开/关、历史空态、有 1 条记录时趋势 SVG 正常、CSV 导出
- 主题切换（深色 ↔ 浅色）
- 375 / 412 / 768 三视口 × 全部路由：横向溢出 0、JS 异常 0
- 线上模型/运行时资产 HEAD 全 200（ort、ferplus、face-api、mediapipe 都在）
- 视频页首播要等增强模型加载（约 19s，一次性），播完给结论——属预期，不记缺陷

## 附：顺手扫到的同型隐患（未复现，先记着）

下面这些也是「组件里用普通 `let`」，目前**没**被模板直接用，所以没暴露；以后谁把它们绑进 `computed`/模板就会变成 BUG-001 二号：

- `ImageWorkspace.vue`：`detectEpoch`(:404)、`inFlight`(:433)、`batchAbort`(:542)、`detBoxObserver`(:666)、`mosaicScratch`(:679)
- `VideoView.vue`：`rafHandle`、`running`、`busy`、`frames`、`framesThisWindow`、`fpsWindowStart`、`lastSampleAt`
- `HistoryPanel.vue`：`observer`(:60)、`_charW`(:314)

改 BUG-001 时顺手看一眼 `frames` —— 如果将来有人把「帧数」也做成 computed，同一个坑会再来一次。
