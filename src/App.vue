<script setup lang="ts">
/**
 * 2.0 根组件
 * 只负责：全局底色 + 路由出口 + 过渡。
 * 具体页面在 views/ 下，各自独立。
 */
import { initTheme } from './composables/useTheme'
import { useHistoryStore } from './stores/history'
import { storeToRefs } from 'pinia'

/**
 * 主题在**根组件**初始化，不能在 AppTopBar 里初始化。
 *
 * 2026-11-24 实测踩到：initTheme() 原先只写在 AppTopBar.vue 的 setup 里，
 * 而封面页（/）**没有顶栏** —— 于是「打开应用先落在封面」这条最常见的路径下，
 * 主题一次都没初始化过，`data-theme` 永远不写，封面在浅色系统上照样是深色。
 * 量到的数字：同一次浅色 context 里 `cover-light` 的 ambBg = rgb(13,11,42)（深色底）
 * 而 `image-light` = rgb(244,238,251)（浅色底）—— 两页不一致。
 * 根组件是唯一一定会挂载的地方，主题属于全局状态，就该在这里初始化。
 */
initTheme()

/**
 * 「待上传 N 条」的公开落点（ADR-016 第 5 点）。
 *
 * 怎么做、为什么在根组件：
 *  - 同步是无 UI 的后台任务，页面切走也不该影响它的显示，所以挂在根组件（永远挂载）。
 *  - `pendingCount` 由同步引擎的 `onPendingChange` 回写（见 main.ts）；历史 store 里也
 *    在 `add()` 时同步更新。跟显示位置解耦。
 *  - 离线 / 后端不可用时 `pendingCount` 会 > 0，这是**如实**显示还有多少条没传上去，
 *    不是错误。所以这里**静默**，不弹窗不报警。
 *  - 0 条就不再显示（没东西可上传时不要占一块地）。
 */
const historyStore = useHistoryStore()
const { pendingCount } = storeToRefs(historyStore)
</script>

<template>
  <div class="app-shell">
    <!-- 背景：唯一的装饰层，挂在最底层，不参与交互 -->
    <div class="app-ambient" aria-hidden="true">
      <span class="ambient-blob ambient-blob--warm"></span>
      <span class="ambient-blob ambient-blob--cool"></span>
      <span class="ambient-blob ambient-blob--third"></span>
      <span class="ambient-grain"></span>
    </div>

    <RouterView v-slot="{ Component }">
      <Transition name="page" mode="out-in">
        <component :is="Component" />
      </Transition>
    </RouterView>

    <!-- 待上传落点：只在有积压时显示；0 条隐藏；后端不可用时静默（不弹错） -->
    <span v-if="pendingCount > 0" class="sync-badge" aria-live="polite">
      待上传 {{ pendingCount }} 条
    </span>
  </div>
</template>

<style scoped>
.app-shell {
  position: relative;
  min-height: 100%;
  isolation: isolate;
  /* 让路由页面作为 flex 子项吃满视口高，修复空态底部死区：
     ImageWorkspace 的 .workspace 用 flex:1 填满 app-shell 剩余高度，
     空态内容即垂直居中，不顶在上半屏、下方空一大片。 */
  display: flex;
  flex-direction: column;
}

/* ── 待上传徽章 ──────────────────────────────────────────────
   右下角小徽章，只在有积压时出现。低调：半透明面 + 小字，
   不遮住任何交互。用 position:fixed 挂在视口（与滚动无关），
   任何页面都能看到。 */
.sync-badge {
  position: fixed;
  right: var(--s-4);
  bottom: var(--s-4);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-pill);
  background: var(--c-surface-2);
  border: 1px solid var(--c-line-2);
  color: var(--c-text-2);
  font-size: var(--fs-xs);
  z-index: var(--z-sticky);
  pointer-events: none;
}

/* ── 背景层 ───────────────────────────────────────────────
   1.x 的教训：渐变必须挂在最外层，别挂在有 max-width 的 body 上，
   否则会出现「中间有色、两边发白」。这里用 fixed 全屏容器，天然规避。

   ── 2026-11-24 按用户提供的 HyperOS 3.0 录屏重做 ──────────────
   用户原话：「那个背景的颜色是在那一层像高斯模糊的东西下面不断地像水一样
   变化流动，很有感觉」。
   我把录屏解码成 rawvideo 逐帧采了真实像素（`_headless_exp\_hyperos_flow.js`），
   证据如下（不是观感描述）：
     · 同一像素隔 2 秒取色：浅色 (80,620) #fddfed 粉 → #c2c2ff 长春花蓝
       → #fdd6e7 粉，单通道跳变 59 ⇒ **确实在漂，不是静态渐变**
     · 横向每 32px 的最大通道跳变只有 6~8（满量程 255）⇒ 极平滑、无色带
     · 深色左上有一团全屏最亮的青 #6bc2f9（亮度 179），右下退成 #120e23
   所以这里用**三团不同色相、不同周期、不同路径的光斑**，各自慢慢游，
   叠加成一块永远在变、又永远读不出「图案」的底色。

   ⚠️ 性能红线（1.x 三层切事故的教训）：
   光斑必须是**大→小的一次性模糊**，且 `will-change` **不加**（实测那 62 个
   毛玻璃元素把冷启动拖到 183ms）。三团 + blur 就够了，不要堆第四团。 */
.app-ambient {
  position: fixed;
  inset: 0;
  z-index: -1;
  overflow: hidden;
  background: var(--amb-base);
}

/* 光斑：一团大而软的径向渐变，靠 blur 抹掉自身边缘。
   blur 半径从 110px 提到 140px —— 录屏实测背景色变化率极低（32px 只跳 6~8），
   110px 在 1440 宽的屏上仍能看出光斑的轮廓，140px 才是「一抹色」而不是「一个圆」。 */
.ambient-blob {
  position: absolute;
  border-radius: 50%;
  filter: blur(140px);
  opacity: 0.9;
}

/* 第一团：青/长春花蓝。**全屏最亮的那团**，压在左上。 */
.ambient-blob--warm {
  width: 64vw;
  height: 64vw;
  top: -22vw;
  left: -16vw;
  background: radial-gradient(circle, var(--amb-1), transparent 68%);
  animation: ambient-drift-a 19s linear infinite;
}

/* 第二团：紫/粉。压右下，与第一团对角 —— 让整屏有方向上的对流。 */
.ambient-blob--cool {
  width: 58vw;
  height: 58vw;
  right: -18vw;
  bottom: -20vw;
  background: radial-gradient(circle, var(--amb-2), transparent 68%);
  animation: ambient-drift-b 23s linear infinite;
}

/* 第三团：第三色相。放左下、周期与路径都跟前两团错开，
   这样三者在任意时刻的相对位置都不重复 ⇒ 看着像"水在流"而不是"钟摆在晃"。
   它最淡（0.3 那一档由 --amb-3 承担），只负责把两团之间的过渡揉匀。 */
.ambient-blob--third {
  width: 46vw;
  height: 46vw;
  left: 6vw;
  bottom: -14vw;
  background: radial-gradient(circle, var(--amb-3), transparent 66%);
  animation: ambient-drift-c 29s linear infinite;
}

/* 极细噪点：消除大面积渐变的色带（录屏里也没有色带，说明它做过处理） */
.ambient-grain {
  position: absolute;
  inset: 0;
  opacity: 0.035;
  background-image: radial-gradient(rgba(255, 255, 255, 0.9) 0.5px, transparent 0.5px);
  background-size: 3px 3px;
}

/* 三团的路径互不相同：位移方向、缩放、甚至路径形状都不一样。
   只用 transform（合成层），不碰 layout ⇒ 不引发重排。

   ⚠️ 2026-11-24 第二版：第一版「只从 A 点漂到 B 点」**动得太慢**。
   我按录屏的同一套方法量了自己：同一像素隔 8 秒取色，最大通道差只有
   **4~8**，而录屏实测是 **31（深）/ 59（浅）** —— 差一个数量级，肉眼基本是静图。
   两个原因：① 往返式（alternate）在 ease-in-out 下前 1/4 程位移很小；
   ② 34~47s 的周期太长。
   改法：**多路点漫游**（0/33/66/100% 各一个不同方向的落点，不走直线），
   周期压到 19/23/29s，位移放大到 20vw 上下。三者周期两两互质，
   会合点极稀疏 ⇒ 读不出周期，才像「水」。
   缩小动作幅度靠 `prefers-reduced-motion` 统一兜底（base.css 已全局处理）。 */
@keyframes ambient-drift-a {
  0% {
    transform: translate3d(0, 0, 0) scale(1);
  }
  33% {
    transform: translate3d(14vw, 9vw, 0) scale(1.2);
  }
  66% {
    transform: translate3d(6vw, 18vw, 0) scale(0.92);
  }
  100% {
    transform: translate3d(-6vw, 4vw, 0) scale(1.12);
  }
}

@keyframes ambient-drift-b {
  0% {
    transform: translate3d(0, 0, 0) scale(1.16);
  }
  33% {
    transform: translate3d(-13vw, -8vw, 0) scale(0.9);
  }
  66% {
    transform: translate3d(-4vw, -17vw, 0) scale(1.24);
  }
  100% {
    transform: translate3d(8vw, -3vw, 0) scale(1);
  }
}

@keyframes ambient-drift-c {
  0% {
    transform: translate3d(-6vw, 3vw, 0) scale(1.08);
  }
  33% {
    transform: translate3d(11vw, -7vw, 0) scale(0.88);
  }
  66% {
    transform: translate3d(-9vw, -11vw, 0) scale(1.2);
  }
  100% {
    transform: translate3d(5vw, 8vw, 0) scale(1.02);
  }
}

/* 页面切换过渡：短、克制，不做花哨位移 */
.page-enter-active,
.page-leave-active {
  transition:
    opacity var(--dur-base) var(--ease-out),
    transform var(--dur-base) var(--ease-out);
}

.page-enter-from,
.page-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
</style>
