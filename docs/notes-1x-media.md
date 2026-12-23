# 1.x camera / video 分离职责备忘（stage 6 建卡用）

> 来源：只读分析 1.x（`face-expression-system-exp\`）的 `js/camera.js`（248 行）、`js/video.js`（337 行）及支撑函数，2026-11-24 交付给 lead，lead 采纳作为 task-46 等 stage 6 卡的依据。
> 结论核心：**引擎只 `detect(source)→FaceResult[]`；节流/趋势时间轴/平滑/FPS/getUserMedia/seek/overlay 对齐全部是视图职责。**
> 对话会被压缩，此文件是持久交付物，等 video 页再读。

---

## 一、1.x 现状：各自管什么

### camera.js（cameraLoop 自调度 + 连续检测）
- **页面管**：`getUserMedia`（含错误翻译 `cameraErrorMessage`）、`srcObject` 赋值 + `play`、`ui.cameraLive` 状态、`consumeGuestChance`（游客机会，真的开起来才扣）、按钮态/显隐（走 renderView）、FPS 计算（`cameraFrames`/`cameraFpsAt` → `overlay.dataset.fps`）、`renderCameraInfo` 写 info-box HTML、`stopCamera` 收尾（停 tracks、清 srcObject、清 overlay、`reportSession('camera')`）。
- **引擎管**：真正的 `faceapi.detectAllFaces(video, options).withFaceExpressions()`、可选 `applyEnhanceExpressions`（选 ferplus 时）、结果绘制（`drawBox`/`mosaicFaceRect`）、标签平滑（`smoothExpressions`）、`addStats` + `summarizeResults`。
- **循环**：`cameraLoop()` 用 `setTimeout(cameraLoop, cameraIntervalNow())` 自排下一帧；`cameraBusy` 标志「上一帧没算完就跳过这一帧」防堆积。这是**页面**的循环逻辑，不是引擎的。
  - `cameraIntervalNow()`（`settings.js:66`）根据档位返回检测间隔。

### video.js（seek 逐帧，不播放）
- **页面管**：`acceptVideoFile`（file 校验 / object URL 生成+revoke / `loadedmetadata` 等待 / `readVideoDuration` Infinity 修法 / `videoReady`/`videoShown` 标志 / `videoMeta` / name+stats 文案 / renderView / updateButtonState）、`seekVideo`（异步 seek + 3000ms 兜底）、`estimateFrameCount`、`abortVideoAnalysis`（`videoAbortAt` 轮询）、`analyzeVideo` 循环体（seek→detect→draw→趋势/统计→进度条）、`clearVideoFile`、结束时 `reportSession('video')` + `renderTrend()` 强制重绘（否则用户看到「已记 N 点但图是空的」）。
- **引擎管**：`detectAllFaces(videoFile, options).withFaceExpressions()`、可选 `applyEnhanceExpressions`、`drawVideoFrameResults`（drawBox/mosaic）。

---

## 二、关键差异（建 2.0 卡要抓住的）

1. **统计限流口径不同（最重要）**
   - camera：`addStats(results, 1000)` —— 每秒最多一次，防分布虚高。
   - video：`addStats(results, 0, videoFile)` —— 每帧都计，**不节流**。
   - `minIntervalMs` 是 stats 层的事，**引擎不该碰**。引擎只管吐 `FaceResult[]`，节流/聚合留给视图（调用方传 interval）。

2. **视频时间轴特例**
   - `trendTimeOverride = t * 1000` —— 曲线横轴用**视频内时间**（毫秒），不是墙钟。
   - video 结束时 `renderTrend()` 必须**强制重绘**（平时重绘有 300ms 限流，前后不强制会导致图空）。

3. **平滑只碰「画面标签」，不碰统计**
   - video.js L303-308 注释写死：统计要真实分布，跨帧平滑会让相邻帧相关、分布偏掉。
   - camera.js 则连 info-box 行也平滑（`smoothExpressions('cam:'+i)`）。
   - **2.0 若把平滑放引擎层会污染统计；应放视图层、且只对「显示的标签」平滑。**

4. **object-fit:contain 留白对齐（camera+video 共用、最易翻车）**
   - `syncOverlayToVideo`（render.js L125-147）：拿 video 元素 rect 与 `videoWidth/videoHeight` 宽高比算「真实画面区」（去 letterbox），把 overlay 的 left/top/width/height 设成那片区域，返回 `dispW` 供 `scale = canvasWidth / dispW` 算线宽/字号放大。
   - **缩放方向**：overlay 自身的 width/height 是**原始像素**（= videoWidth/videoHeight），但 CSS 位置/尺寸用 dispW/dispH 对齐画面区 → 检测框坐标是原始像素、画布匹配原始像素，**但画布被 CSS 缩小到画面区，所以线宽要按 scale 放大**。
   - 2.0 用 MediaPipe/intrinsic 像素时逻辑同款，别按「视频元素整块」想。

5. **检测器 options**（`buildDetectOptions` models.js L74-81）
   - Tiny：`inputSize:INPUT_SIZE(416), scoreThreshold`；SSD：`minConfidence`。
   - 帧率仍是视图关注点（camera 30fps 下每帧多算 52 维 blendshape 是负担 —— lead 已定 enhanced 引擎关 blendshape）。

6. **游客机会**：camera 在「真的开起来才扣」（after play），video 在「开始分析时扣」。auth/视图层，不在引擎。

---

## 三、给 2.0 的分层建议

- **引擎（engine）**：只 `detect(source) → FaceResult[]`（源元素动态取，含 video；对 element 的 intrinsic 像素算框+分类）。不碰 DOM 绘制、不做统计节流、不做平滑、不做 FPS、不做 getUserMedia/seek。
- **视图（view）**：
  - camera：开/关流源、错误翻译、循环调度（interval 设置 + backlog 防堆积）、overlay 画布尺寸 + `syncOverlayToVideo` 对齐 + drawBox/mosaic、FPS 显示、info 区 DOM、结束 reportSession。
  - video：文件载入/object URL 生命周期、duration Infinity 修、seek 循环 + abort、进度条、趋势（带 timeOverride + 结束强制重绘）、结束 reportSession。
- **共享助手**（可抽一个 slot）：`syncOverlayToVideo`、`drawBox`、`mosaicFaceRect`、标签平滑（只对显示用）、`addStats`/`summarizeResults`（节流参数由视图传）。

**两条最重的**：
1. 节流 / 趋势时间轴是**视图职责**，引擎别掺和。
2. object-fit 对齐（原始像素画布 + CSS 缩到画面区 + scale 反向放大线宽）在 2.0 用 MediaPipe/intrinsic 像素时逻辑同款。
