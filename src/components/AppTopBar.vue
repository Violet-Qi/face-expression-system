<script setup lang="ts">
/**
 * 应用顶栏 —— 所有工作页共用
 *
 * 为什么抽出来：1.x 的教训是「同一个东西在四个文件里各写一遍，改一处漏三处」。
 * 1.x 的 `index.html` 里四个 tab 是手写的，加第五个要改四五处；
 * 这里只写一次，页面只管自己的正文。
 *
 * ## 导航从哪来
 * 页面清单写在本文件的 `WORK_PAGES`，但渲染前会**对着路由表过滤一遍** ——
 * 只显示 `router.getRoutes()` 里真的存在的路径。
 * 这样 stage 6 正在排队建的 `/camera`、`/video` 一落地就自动出现，
 * 在那之前也不会留下点进去 404 的死链接（死链接比少一个入口更糟）。
 *
 * 视觉纪律（ADR-007）：不做胶囊岛、不做整条白底玻璃 ——
 * 就是一个左品牌字 + 右侧导航，淡淡的，不跟内容抢。
 * 窄屏两段都在需要时自动换行（不收窄也不隐藏入口），因此任何宽度都不撑宽页面。
 */
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useTheme } from '../composables/useTheme'
import { useAuthStore } from '../stores/auth'
import { siteRoot } from '../core/engines/bootstrap'
import AuthDialog from './AuthDialog.vue'

withDefaults(
  defineProps<{
    /** 顶栏标题，默认「千花 Millefiori 2.0 beta」 */
    title?: string
  }>(),
  { title: '千花 Millefiori 2.0 beta' }
)

/** 工作页清单。加页面只改这里（`label` 是用户看到的字）。 */
const WORK_PAGES = [
  { path: '/image', label: '图片识别' },
  { path: '/camera', label: '摄像头实时' },
  { path: '/video', label: '视频文件' }
] as const

const router = useRouter()

/* 回到旧版页面（用户 m17216：保留 1.9 Next 兜底）。2.0 在子目录、1.x 在站点根，
   从 siteRoot() 上跳一级即旧版；file:// 打包时上面没有旧版 ⇒ 非 http(s) 不出入口，
   不留死链。与 CoverView 同一判据。 */
const legacyHref = computed(() => {
  const proto = globalThis.location?.protocol ?? ''
  if (proto !== 'http:' && proto !== 'https:') return null
  return new URL('../', siteRoot()).href
})

/** 只保留路由表里真实存在的路径 —— 没建好的页面不出入口，避免死链接 */
const pages = computed(() => {
  const known = new Set(router.getRoutes().map((r) => r.path))
  return WORK_PAGES.filter((p) => known.has(p.path))
})

// 主题初始化**已上移到 App.vue**（根组件）——因为它必须在封面页也生效，
// 而封面页没有顶栏。这里只管读状态和切换，不再负责初始化。
// 教训留档：原先初始化写在这里，导致「先落封面」的路径下 data-theme 永不写入。
const { choice, resolved, cycleTheme } = useTheme()

/** 按钮的提示文字：说清「现在是什么、点一下会变成什么」 */
const themeHint = computed(() => {
  const now = choice.value === 'system' ? `跟随系统（当前${resolved.value === 'light' ? '浅色' : '深色'}）` : resolved.value === 'light' ? '浅色' : '深色'
  return `外观：${now}`
})

/* ── 账号入口（task-61）──────────────────────────────────────────────
 *
 * 三种状态各说各的话，**不能混**：
 *   · 已登录       → 用户名 + 「退出」
 *   · 够不着服务器 → 「登录」但点了会看到「连不上服务器」（如实说，不假装）
 *   · 确认是游客   → 「登录」
 *
 * `checked && !ready` 才是「连不上」的判据 —— 首帧 `ready` 必为 false，
 * 只看它会闪一下误报（`history.ts:68-74` 同款理由）。
 *
 * 拉登录态放在**顶栏挂载时**：每个工作页都有顶栏，所以每个页面都会问一次
 * `whoami`。这是刻意的 —— 登录态的唯一真相在服务端的 HttpOnly cookie 里，
 * 缓存进 localStorage 等于把会话暴露给 XSS。返回的是 304 级别的轻请求。
 */
const auth = useAuthStore()
const authOpen = ref(false)

/** 够不着服务器（而非「确认是游客」）—— 用来把文案说准 */
const authUnreachable = computed(() => auth.checked && !auth.ready)

const accountHint = computed(() => {
  if (authUnreachable.value) return '登录（连不上服务器）'
  return auth.isLoggedIn ? `已登录：${auth.displayName}` : '登录'
})

onMounted(() => {
  void auth.refresh()
})

async function onLogout(): Promise<void> {
  await auth.logout()
}
</script>

<template>
  <header class="topbar">
    <button class="brand" type="button" @click="router.push('/')">{{ title }}</button>

    <nav class="topbar__nav" aria-label="功能页">
      <RouterLink v-for="p in pages" :key="p.path" class="pill" :to="p.path">
        {{ p.label }}
      </RouterLink>
      <!-- 历史统计：右侧独立入口（用户 m08707）。它不是「一个工作区」，
           是「回头看一眼」的地方，所以排在功能页之后、用稍轻的字色。 -->
      <RouterLink class="pill pill--quiet" to="/history">历史</RouterLink>
      <RouterLink class="pill pill--quiet" to="/about">关于</RouterLink>
      <!-- 回到旧版：出站链接不是路由，所以用 <a>；放在导航末尾、外观开关之前。
           窄屏溢出由 .topbar__nav 的 flex-wrap 兜（ADR-013），加完已实测 375=0。 -->
      <a v-if="legacyHref" class="pill pill--quiet" :href="legacyHref" data-legacy="topbar">旧版页面</a>
      <!-- 外观切换：浅色主题（用户 m08707「浅色主题可以搞」）。
           一个图标按钮，不做成文字胶囊 —— 它是个开关，不是导航。
           title 里说清现在是什么档、点了会怎样（学长说「少一点 hint」，
           所以解释放在 title 里，不占版面）。 -->
      <button
        class="icon"
        type="button"
        :title="themeHint"
        :aria-label="themeHint"
        @click="cycleTheme"
      >
        <!-- 图标画的是**当前**状态：浅色时是一个太阳（说明现在是亮的），
             深色时是一弯月亮。这样不点也知道自己在哪一档。 -->
        <svg v-if="resolved === 'light'" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <circle cx="8" cy="8" r="3.4" fill="currentColor" />
          <g stroke="currentColor" stroke-width="1.2" stroke-linecap="round">
            <path d="M8 1v1.8M8 13.2V15M1 8h1.8M13.2 8H15M3.1 3.1l1.3 1.3M11.6 11.6l1.3 1.3M11.6 4.4l1.3-1.3M3.1 12.9l1.3-1.3" />
          </g>
        </svg>
        <svg v-else viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <path
            d="M13.5 9.7A5.8 5.8 0 0 1 6.3 2.5a5.9 5.9 0 1 0 7.2 7.2Z"
            fill="currentColor"
          />
        </svg>
      </button>
      <!-- 页面自己的额外动作（如需）放这里，跟在导航后面 -->
      <slot />
      <!-- 账号入口：未登录「登录」，已登录「用户名 + 退出」。
           `flex: 0 0 auto` + 不换行的胶囊，靠 `.topbar__nav` 的 flex-wrap 兜住
           窄屏（ADR-013）—— 加这个入口后 320/375 的溢出已复测为 0。 -->
      <button
        v-if="!auth.isLoggedIn"
        class="pill pill--quiet"
        type="button"
        :title="accountHint"
        data-auth="open"
        @click="authOpen = true"
      >
        登录
      </button>
      <template v-else>
        <span class="account account--name" :title="accountHint" data-auth="name">
          {{ auth.displayName }}
        </span>
        <button class="pill pill--quiet" type="button" data-auth="logout" @click="onLogout">退出</button>
      </template>
    </nav>

    <AuthDialog v-model:open="authOpen" @done="authOpen = false" />
  </header>
</template>

<style scoped>
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2) var(--s-3);
  /* 窄屏必须允许换行。
     实测（375px）：品牌字 33 + 间距 + 导航的 min-content 308 = 353.3，
     而可用宽度只有 327 → 整页 min-content 被撑到 401.3，横向溢出 26px。
     导航的 min-content 之所以是 308（而不是 0），是因为胶囊是 `flex: 0 0 auto`
     且不换行，容器只能按内容报最小值 —— 光给它 `min-width:0` 不够，
     必须让两段能分行，导航才能拿到整行宽度、不再撑宽页面。
     换行后四个入口全部可见、无需横向滚动（比藏着半截更符合「少一点提示」）。 */
  flex-wrap: wrap;
  min-width: 0;
}

/* 品牌字：纯文字，不加底色和边框 */
.brand {
  flex: 0 0 auto;
  font-size: var(--fs-sm);
  font-weight: 650;
  letter-spacing: 0.04em;
  color: var(--c-text-2);
  transition: color var(--dur-fast) var(--ease-out);
}

.brand:hover {
  color: var(--c-text);
}

.topbar__nav {
  display: flex;
  align-items: center;
  /* ⚠️ 这里**永远**允许折行，不再用 `@media` 猜宽度。
     2026-11-24 的教训：我原先在 `@media (max-width: 360px)` 里才折行，门槛 360 是
     按「当时 4 个胶囊、导航 min-content = 308」实测出来的。engineer 的 `/video`
     一落地，导航变 5 个胶囊、min-content 涨到 **386** ⇒ 375 视口可用只有 327，
     放不下，整页 min-content 被撑到 434，**四个工作页全部横向溢出 59px**。
     硬编码阈值跟着内容走，内容一变就失效 —— 所以改成让 flex 自己判断：
     `flex-wrap: wrap` 只在真的放不下时才折行，宽屏自然仍是一行。 */
  flex-wrap: wrap;
  gap: var(--s-1);
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  /* 折行之后不需要横向滚动了。overflow 保持 visible ——
     只写 overflow-x 时另一轴会被算成 auto，激活态胶囊的描边会被裁掉一截
     （1.x 手机端折行那课）。 */
  overflow: visible;
}

.pill {
  flex: 0 0 auto;
  padding: 6px var(--s-3);
  font-size: var(--fs-xs);
  white-space: nowrap;
  color: var(--c-text-2);
  border: 1px solid transparent;
  border-radius: var(--r-pill);
  text-decoration: none;
  transition:
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out);
}

.pill:hover {
  color: var(--c-text);
  background: var(--c-surface-1);
}

/* 当前页：淡底 + 细描边，不用高饱和填色（ADR-007：状态色只做小面积） */
.pill.router-link-active {
  color: var(--c-text);
  border-color: var(--c-line-2);
  background: var(--c-surface-2);
}

/* 「关于」比功能页轻一档，它不是一个工作区。
   轻一档只能用第 3 档（0.52，约 5.2:1）—— 那是「可以写文字」的最低档；
   第 4 档（0.40，3.58:1）写文字不过 AA，别拿它来「更轻」。
   2026-11-24 我先用了第 4 档，被 engineer 与 auditor 各自独立报出 3.56:1。 */
.pill--quiet {
  color: var(--c-text-3);
}

/* 已登录的用户名：不是导航、不是开关，所以既不用胶囊描边也不用描边按钮，
   就是一串淡淡的字，提示文字里说清「已登录：xxx」。 */
.account--name {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 12ch;
  padding: 6px var(--s-2);
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  /* 长用户名截断而不是撑宽顶栏 —— 顶栏溢出是 ADR-013 那个坑 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 外观切换按钮：方的一小块，跟胶囊导航区分开（它是开关不是入口） */.icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  color: var(--c-text-3);
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  transition:
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out);
}

.icon:hover {
  color: var(--c-text);
  border-color: var(--c-line-2);
  background: var(--c-surface-1);
}
</style>
