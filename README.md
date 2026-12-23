# 千花 · Millefiori 2.0 beta

> 千颜万万花系列的第二代 —— **全新界面、全新架构**的人脸表情识别系统。
> 图片、摄像头、视频三种输入；图片识别走「异构双引擎」（判定表情 + 度量强度），
> 全部识别在浏览器本地完成 —— **照片不出本机**。

![版本](https://img.shields.io/badge/version-2.0%20beta-blue)
![分支](https://img.shields.io/badge/branch-2.0-orange)
![隐私](https://img.shields.io/badge/隐私-照片不出本机-success)

> **关于这个分支**：`2.0` 是一条**独立历史的代码线**（与 1.x 的 `main` 没有共同祖先），
> 1.x 的 24 个版本仍在 `main` 与各个 `v1.x` tag 上。
> 线上两套并行：旧版在站点根，2.0 在子目录 `/millefiori/`。
> 1.x 的教训（输入尺寸 416、后端零依赖、隐私红线…）全部继承，见下方「约束」。

---

## 这是什么

在浏览器里识别人脸表情，**不做任何服务端推理**。

```
三种输入源    图片 · 摄像头实时 · 视频文件逐帧
图片识别      异构双引擎：face-api 判定七类表情 + MediaPipe 52 维表情强度
摄像头 / 视频  精度优先：MediaPipe 出框 + FERPlus 增强表情模型（不走 face-api）
隐私边界      模型与计算全在浏览器，图片 / 视频 / 特征不上传、不落盘
离线优先      没网也能识别；结果先落本地，联网后自动补传，传完即清本地
```

- **界面**：深色基底、大圆角、克制的层次与动效（参考澎湃 OS 3 的设计语言；不用 1.x 的浅色玻璃拟态）
- **账号与后台**：保留后台管理台（`/admin.html`，一张 `users` 表 + `role`）
- **多端目标**：同一套 Web 代码 → 浏览器 / Capacitor（APK）/ Electron（EXE）；模型打包进应用

---

## 快速开始

### 1. 克隆（注意是 `2.0` 分支）

```bash
git clone -b 2.0 <仓库地址>
cd face-expression-system
```

### 2. 补上模型文件 ⚠️

**模型文件没有整体纳入版本控制**（仓库只保留 mediapipe 三件套与 `face_landmarker.task`）。

> **已随仓库提供**：`public/lib/mediapipe/`（约 15 MB）与 `public/models/face_landmarker.task`（约 3.6 MB）。
> 其余文件请按下表下载到 `public/` 下对应目录：

| 文件 | 放到 | 大小 | 来源 |
|---|---|---|---|
| `tiny_face_detector_model-weights_manifest.json` + `.bin` | `public/models/` | 0.19 MB | [face-api.js models](https://github.com/justadudewhohacks/face-api.js/tree/master/weights) |
| `face_landmark_68_model-weights_manifest.json` + `.bin` | `public/models/` | 0.36 MB | 同上 |
| `face_expression_model-weights_manifest.json` + `.bin` | `public/models/` | 0.33 MB | 同上 |
| `emotion-ferplus-12-int8.onnx` | `public/models/` | 18.4 MB | [ONNX Model Zoo](https://github.com/onnx/models) |
| `ort.min.js` + `ort-wasm-simd.wasm` | `public/lib/onnxruntime/` | 10.6 MB | [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) |

区分两组用途：**图片识别**用 face-api 三个模型（最小 0.9 MB）+ mediapipe；**摄像头 / 视频**用 FERPlus（18.4 MB）及其 onnxruntime 运行时。

### 3. 装依赖并构建

```bash
npm install
npm run build        # vue-tsc --noEmit && vite build → dist/
npm run dev          # 开发服务器（默认 8300，/api 代理到 8400）
```

### 4. 起后端（可选，只用本地识别可以跳过）

```bash
node server/index.mjs          # 默认 8400，库在 server/data/app.db
```

> **需要 Node ≥ 22.5**（用到内置的 `node:sqlite`；后端零 npm 依赖）。

### 5. 本地预演（像线上一样分工）

```bash
node tools/serve-dist.mjs      # 8500 端口供 dist/，并把 /api 反代到 8400
```

首次启动若库里没有管理员账号，会自动创建 **`admin` / `admin123`** —— **上线前务必改掉**。

---

## 项目结构

```
src/
├── core/               纯 TS 核心层（零 DOM 依赖）
│   ├── engines/        face-api / mediapipe / enhanced（FERPlus）/ cascade / registry
│   ├── storage/        LocalStore 接口 + IndexedDB 实现
│   ├── sync/           outbox / SyncEngine（指数退避、幂等 clientId）
│   ├── analysis/       统计 / CSV / 展示 / 叠加层坐标
│   └── api/            后端接口封装（运行时推导子目录基址）
├── views/              Cover / Image / Camera / Video / History / About
├── components/         AppTopBar / AuthDialog / ChangelogDialog / HistoryPanel
├── stores/             Pinia（recognition / history / auth）
├── styles/             tokens.css（设计令牌）/ base.css
├── router/             hash 路由（file:// 下也能跑）
└── data/               更新公告
public/
├── lib/                face-api.js / mediapipe / onnxruntime
├── models/             识别模型（见上表）
├── admin.html          管理台（静态文件，不走打包）
└── sw.js               scope 守卫（**不是 PWA**；防 1.x 根 SW 在断网时兜底出 1.x 首页）
server/
├── index.mjs           后端入口（node:http + node:sqlite，零依赖）
├── app.mjs             路由与接口
├── lib/                auth / db / stats / report / emotions
└── test/               6 套后端测试（api / contract / concurrency / compat / …）
tools/serve-dist.mjs    本地生产形态预演
docs/                   架构决策（ARCHITECTURE.md）、后端契约（SERVER-API.md）、缺陷台账（BUGS.md）
```

---

## 约束（改之前先看）

- **`TinyFaceDetectorOptions.inputSize` 必须 416**。改 512 会让模型返回 0 张人脸（1.x 最隐蔽的坑）。
- face-api 必须显式 `tf.setBackend('webgl')`，失败再回退 `cpu`，否则报 `backend 'wasm' has not yet been initialized`。
- **隐私边界**：只上报匿名计数；128 维人脸特征只在内存、不落盘；只给编号不给姓名；图片 / 视频 / 特征永不上传。
- **离线同步**：出队采用幂等键 `clientId`，失败指数退避；**同步成功后必须删除本地已上传条目**（本地库应收敛，不单调增长）。
- **`public/sw.js` 不能删** —— 它不是 PWA，是防止 1.x 根 SW 越权兜底的 scope 守卫。
- 2.0 **不做 PWA**（无 manifest、无离线缓存），离线识别靠本地模型与 IndexedDB。

---

## 文档

| 文档 | 说明 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 16 条架构决策（ADR）：载体、框架、引擎、后端、视觉、路由、打包硬约束 |
| [docs/SERVER-API.md](docs/SERVER-API.md) | 后端 API 契约：接口、认证、错误码、隐私约束、测试方式 |
| [docs/BUGS.md](docs/BUGS.md) | 缺陷台账（已复现、未修） |

---

## 与 1.x 的关系

1.x（`main` 分支，v1.0 → v1.9 Next）是原生 JS 的单页应用；2.0 是 Vue 3 + TypeScript 的彻底重构：
框架、样式、路由、引擎调度、存储、同步层全部重写。两套页面共享同一套后端账号体系与统计口径，
1.x 的经验与红线（输入尺寸、隐私、零依赖后端、导出 CSV 带 BOM）在 2.0 里逐条继承。

---

## 许可证与第三方

本项目代码供学习与参考。

- [face-api.js](https://github.com/justadudewhohacks/face-api.js) —— MIT
- [TensorFlow.js](https://www.tensorflow.org/js) —— Apache-2.0
- [MediaPipe Tasks](https://developers.google.com/mediapipe) —— Apache-2.0
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) —— MIT
- [Vue 3](https://vuejs.org/) / [Vite](https://vitejs.dev/) / [Pinia](https://pinia.vuejs.org/) —— MIT

---

**千花 · Millefiori** —— 一千张脸，一万种表情。
