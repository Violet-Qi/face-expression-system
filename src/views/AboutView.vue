<script setup lang="ts">
/**
 * 关于 2.0 beta —— 极简。按 ADR-005 第 5 条：少提示，不做大段说明卡。
 *
 * ── 为什么换成共用容器（task-50 对齐）──────────────────────
 * 之前是唯一没用 `src/styles/base.css` 里 `.page` / `.page__head` 的页面：
 * `.about` 自己写了 max-width:620px + padding + min-height:100dvh，
 * 还自造了 `.topbar` + `.brand`「← 返回到封面」的返回按钮。
 * 工作页（图片/历史）都用 `<main class="page">` + `<header class="page__head">`
 * + `<AppTopBar />`，这一页对不齐等于「多一套布局」。
 * 现在并进来：页面只管标题 + 正文，顶栏/页边距/宽度全走共用容器。
 */
import AppTopBar from '../components/AppTopBar.vue'

const stack = [
  { k: '前端', v: 'Vue 3 · Vite · TypeScript' },
  { k: '状态', v: 'Pinia' },
  { k: '引擎', v: 'MediaPipe + FERPlus（图片：异构双引擎级联）' },
  { k: '载体', v: 'Web（手机与桌面打包仍在路上）' },
  { k: '数据', v: '离线优先，联网回传后本地清除' }
]
</script>

<template>
  <main class="page">
    <AppTopBar />

    <header class="page__head">
      <h1>2.0 beta 是什么</h1>
      <p>
        一次从底层的重写：识别引擎与界面彻底解耦，同一份核心跑在网页、手机和桌面上。
      </p>
    </header>

    <dl class="stack">
      <div v-for="row in stack" :key="row.k" class="stack__row">
        <dt>{{ row.k }}</dt>
        <dd>{{ row.v }}</dd>
      </div>
    </dl>
  </main>
</template>

<style scoped>
/* ── 标题 ─────────────────────────────────────────────── */
/* 并入共用容器后，标题由 base.css 的 `.page__head h1` 统一给出
    `--fs-page`（32px），不再需要原来 `.title` 的 `--fs-2xl`（34px）。
    原 34px 与 32px 只差 2px，是「两档并存」的残留；现在标题走页面题档。
    这里不写任何 h1 覆盖，免得分叉。 */

/* ── 技术栈：单方向描边（ADR-007 纪律 3）──────────────────
   原来：.stack 有 border-top，每一行 .stack__row 又有 border-bottom。
   这样尾行下沿会悬一条线，下面就是页面空白，读起来像「没算完」；
   而且每行之间靠的是「上一行的 bottom」这一条，跟行重叠处会重复感。
   改法：只保留 .stack 的 border-top（整组顶线），每行只画 border-bottom，
   并去掉最后一行的 border-bottom —— 顶线一条、行间各一条、尾行收口，
   每一条方向线都只有一次来源，交界处不叠亮。 */
.stack {
  display: flex;
  flex-direction: column;
  margin: 0;
  border-top: 1px solid var(--c-line);
}

.stack__row {
  display: grid;
  grid-template-columns: 64px 1fr;
  gap: var(--s-4);
  padding: var(--s-4) 0;
  border-bottom: 1px solid var(--c-line);
}

/* 最后一行不画 bottom —— 尾行下沿与页底之间不应悬一条线 */
.stack__row:last-child {
  border-bottom: none;
}

.stack__row dt {
  font-size: var(--fs-xs);
  /* 用 text-2 而不是 text-3：12px 小字在深底上 text-3（α.42）只有 3.81:1，
     不到 WCAG AA 的 4.5:1。标签虽小，也是要读的字。 */
  color: var(--c-text-2);
  padding-top: 3px;
}

.stack__row dd {
  margin: 0;
  font-size: var(--fs-sm);
  line-height: 1.7;
}
</style>
