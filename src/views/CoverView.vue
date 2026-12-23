<script setup lang="ts">
/**
 * 2.0 全新封面
 *
 * 与 1.x 的差异（用户要求「视觉观感完全不同」）：
 *   · 1.x：浅色 + 蓝紫多彩光斑 + 45% 白玻璃卡 + 六瓣花 logo
 *   · 2.0：深色 + 橙金/青蓝双极 + 大圆角玻璃 + 字标式 logo
 *
 * 视觉纪律见 docs/ARCHITECTURE.md ADR-007：
 *   · 层级靠「亮度阶梯 + 一条半透明细线」，不靠阴影
 *   · 少提示（学长反馈）—— 一句话说清，别写文案
 */
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { siteRoot } from '../core/engines/bootstrap'
import ChangelogDialog from '../components/ChangelogDialog.vue'

const router = useRouter()

/** 三条特性，只留一句 —— 说明性文字越少越好（学长反馈「少一点 hint」） */
const features = [
  { icon: '◐', label: '异构双引擎' },
  { icon: '◈', label: '离线可用' },
  { icon: '◇', label: '多端一体' }
]

/* ── 回到旧版页面（2026-12-18 用户 m17216：「保留 1.9 Next 兜底」）──────
 * 2.0 部署在站点子目录（/millefiori/），1.x 挂在站点根 —— 从 siteRoot()
 * 再上跳一级就是旧版。但**file:// 打包（APK/EXE 壳）时站点根就是本地目录，
 * 上面没有旧版可回**，给个死链比不给更糟 ⇒ 只在 http(s) 下出现。 */
const legacyHref = computed(() => {
  const proto = globalThis.location?.protocol ?? ''
  if (proto !== 'http:' && proto !== 'https:') return null
  return new URL('../', siteRoot()).href
})

const changelogOpen = ref(false)

function enter(): void {
  router.push('/image')
}
</script>

<template>
  <main class="cover">
    <section class="hero">
      <!-- 字标：不用图片，纯排版 + 渐变描边，任意缩放都清晰。
           2026-11-26 用户 m10539 拍板改名：中文 千花（原「千颜万花」），
           英文 MILLEFIORI（millefiori 字面即「千花」）→ 只改这两个字符串，
           字号/渐变/结构一律不动。只改 2.0，线上 1.9 Next 与 github-repo 一字不动。 -->
      <h1 class="wordmark">
        <span class="wordmark__cn">千花</span>
        <!-- 2026-12-18 用户定「以 2.0 beta 发版」。BETA 跟在 2.0 之后、用**普通空格**
             与前面隔开：`MILLEFIORI · 2.0` 内部仍是不可断的 &nbsp;（保证品牌行不被拆散），
             而 BETA 可以在窄屏单独折到第二行 —— 这行字距 0.42em，若不留意 375 会横向溢出。 -->
        <span class="wordmark__en"
          >MILLEFIORI&nbsp;·&nbsp;2.0 <span class="wordmark__beta">beta</span></span
        >
      </h1>

      <!-- 一句话。不加箭头、不加破折号、不加副标题 —— 「少提示」 -->
      <p class="tagline">一双眼判断情绪，一双眼度量力度。</p>

      <button class="cta" type="button" @click="enter">
        <span>开始体验</span>
        <span class="cta__arrow" aria-hidden="true">→</span>
      </button>
    </section>

    <ul class="feature-row">
      <li v-for="f in features" :key="f.label" class="feature">
        <span class="feature__icon" aria-hidden="true">{{ f.icon }}</span>
        <span class="feature__label">{{ f.label }}</span>
      </li>
    </ul>

    <!-- 页脚角落：更新公告 +（有旧版时）回到旧版。都做成弱色文字链接，
         不抢 CTA 的视线；窄屏贴底边，与居中的 hero 内容天然不重叠。 -->
    <footer class="cover__foot">
      <button class="foot-link" type="button" data-changelog="open" @click="changelogOpen = true">
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
          <path
            d="M3.5 2h6L13 5.5V13a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"
            fill="none"
            stroke="currentColor"
            stroke-width="1.2"
          />
          <path d="M9 2v4h4M5.5 9h5M5.5 11.2h3.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
        </svg>
        <span>更新公告</span>
      </button>
      <a v-if="legacyHref" class="foot-link" :href="legacyHref" data-legacy="cover">← 回到旧版页面</a>
    </footer>

    <ChangelogDialog v-model:open="changelogOpen" />
  </main>
</template>

<style scoped>
.cover {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--s-8);
  min-height: 100vh;
  min-height: 100dvh;
  /* 原：padding: var(--s-7) var(--s-5) var(--s-6)（左右 24px）。
     改：左右页边距对齐工作页的 --pad-page（桌面 48px）。
     理由：封面是全屏居中的 hero，左右留白应与工作页容器一致，
     否则 1440 下封面左右 24px、工作页左右 48px，「进页就变小气」。
     上下仍用 --s-7 / --s-6（垂直方向是 100dvh 居中，不靠 padding 撑）。
     窄屏 --pad-page 会自动收到 24/16px（base.css @media），无需再写断点。 */
  padding: var(--s-7) var(--pad-page) var(--s-6);
}

/* ── 主区 ─────────────────────────────────────────────── */
.hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-5);
  text-align: center;
  /* 原：max-width: 720px。保留不改 —— 封面是「一句话」的 hero，
     720px 是阅读行长（tagline 单行最宽约 460px，远未撑满），
     限制的是行宽不是布局，跟工作页 --w-page:1800px（原 1180px，2026-12-18 放宽）是两回事。
     若改成 1800px，短文案会被横向拉得很散，反而失去 hero 的聚拢感。 */
  max-width: 720px;
}

.wordmark {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-3);
  animation: rise var(--dur-slower) var(--ease-out) both;
}

.wordmark__cn {
  /* 字标走 display 栈：CJK 优先，取系统中文粗胚（雅黑/PingFang/Noto CJK），
     比通用 sans 栈（以拉丁字形打头）在 800 字重下更匀。 */
  font-family: var(--font-display);
  /* 字号 clamp(46px, 11vw, 92px) 不动 —— 用户 m10539 改名「千花」时已明确
     「字数没变（仍 2 个汉字），只是字变了，所以尺寸不用动」。 */
  font-size: clamp(46px, 11vw, 92px);
  font-weight: 800;
  letter-spacing: 0.06em;
  line-height: 1.05;
  background: linear-gradient(120deg, var(--c-accent) 0%, var(--c-accent-2) 42%, var(--c-cool) 100%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  -webkit-text-fill-color: transparent;
}

.wordmark__en {
  font-size: var(--fs-xs);
  font-weight: 600;
  letter-spacing: 0.42em;
  color: var(--c-text-3);
  text-transform: uppercase;
  padding-left: 0.42em; /* 抵消末字符的字距，让整体视觉居中 */
}

.wordmark__beta {
  /* beta 是「还在打磨」的状态标记，不是品牌的一部分 ⇒ 比版本号再小半档、
     再淡一点，收成一个尾缀而不是第三个词。
     色用 --c-text-3（与整行同档）：想「更淡」只剩 --c-text-4（0.40，3.58:1），
     那个对比度写文字不过 WCAG AA，纪律里它只能给非文字用 —— 所以这里靠**字号**
     而不是靠降色档来表达层级。 */
  font-size: 0.82em;
  font-weight: 550;
  letter-spacing: 0.3em;
}

.tagline {
  font-size: clamp(15px, 2.4vw, 18px);
  line-height: 1.7;
  color: var(--c-text-2);
  animation: rise var(--dur-slower) var(--ease-out) 90ms both;
}

/* ── 主按钮：澎湃 OS 的胶囊 + 内高光 ───────────────────── */
.cta {
  display: inline-flex;
  align-items: center;
  gap: var(--s-3);
  margin-top: var(--s-3);
  padding: var(--s-4) var(--s-7);
  font-size: var(--fs-lg);
  font-weight: 650;
  /* 亮橙底 + 近黑字。用的是 CTA 专用三件套，**不跟随**主题的 accent ——
     浅色主题里 accent 会改深，跟随的话这里就成「深橙底 + 深字」了。 */
  color: var(--c-cta-ink);
  background: linear-gradient(135deg, var(--c-cta-from), var(--c-cta-to));
  border-radius: var(--r-pill);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.45),
    0 10px 32px rgba(255, 122, 26, 0.28);
  transition:
    transform var(--dur-fast) var(--ease-spring),
    box-shadow var(--dur-fast) var(--ease-out);
  animation: rise var(--dur-slower) var(--ease-out) 180ms both;
}

.cta:hover {
  transform: translateY(-2px);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.5),
    0 16px 42px rgba(255, 122, 26, 0.36);
}

.cta:active {
  transform: translateY(0) scale(0.985);
}

.cta__arrow {
  transition: transform var(--dur-fast) var(--ease-out);
}

.cta:hover .cta__arrow {
  transform: translateX(4px);
}

/* ── 特性行 ───────────────────────────────────────────── */
/* ADR-007：卡片 = 半透明面 + 一条 1px 半透明线；不用阴影表达层级 */
.feature-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--s-3);
  margin: 0;
  padding: 0;
  list-style: none;
  animation: rise var(--dur-slower) var(--ease-out) 260ms both;
}

.feature {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  /* 对齐顶栏胶囊（AppTopBar .pill：padding: 6px var(--s-3)）：
     垂直 6px 与导航胶囊一致，水平 --s-4（比导航的 --s-3 宽一档）——
     因为功能胶囊带一个图标，左右要多一点才不挤。圆角同为 --r-pill。
     原来是 padding: var(--s-3) var(--s-5)（12/24px，比导航胶囊肥大一圈），
     改成与顶栏同尺度后，「封面特性」与「顶栏导航」读起来是同一套胶囊语言。 */
  padding: 6px var(--s-4);
  background: var(--c-surface-1);
  border: 1px solid var(--c-line-1);
  border-radius: var(--r-pill);
}

.feature__icon {
  /* 原 15px，随字号档收一档到 14px —— 与 --fs-xs（12px）标签同量级 */
  font-size: 14px;
  color: var(--c-accent-2);
  line-height: 1;
}

.feature__label {
  /* 原 --fs-sm（13px）。改 --fs-xs（12px）与顶栏胶囊同字号档，
     短标签（4 字）在屏幕上依然清楚；「系统感」靠一致的胶囊尺度而非加大字。 */
  font-size: var(--fs-xs);
  font-weight: 550;
  color: var(--c-text-2);
  letter-spacing: 0.01em;
}

@keyframes rise {
  from {
    opacity: 0;
    transform: translateY(16px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

/* ── 页脚角落链接 ─────────────────────────────────────────── */
/* 绝对定位贴底：hero 与特性行是 100dvh 垂直居中的流内容，页脚进流会把它们
   推离中心（用户看的是「居中那口气」），所以挂角。左右用 --pad-page 与整页对齐。 */
.cover__foot {
  position: absolute;
  left: var(--pad-page);
  right: var(--pad-page);
  bottom: var(--s-5);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2) var(--s-4);
}

.foot-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  text-decoration: none;
  border-radius: var(--r-sm);
  transition: color var(--dur-fast) var(--ease-out);
}

.foot-link:hover {
  color: var(--c-text-2);
}

/* 窄屏收紧 */
@media (max-width: 560px) {
  .cover {
    gap: var(--s-7);
    padding-top: var(--s-8);
  }

  .feature-row {
    width: 100%;
  }

  .feature {
    flex: 1 1 calc(50% - var(--s-3));
    min-width: 0;
  }

  .cta {
    width: 100%;
    justify-content: center;
  }
}
</style>
