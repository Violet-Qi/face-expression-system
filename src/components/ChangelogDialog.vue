<script setup lang="ts">
/**
 * 更新公告弹窗（封面右下角入口，2026-12-18 用户 m17234）
 *
 * 交互对齐 1.x 的 `#changelogBtn` 习惯：**从不主动弹**，点了才看；
 * Esc / 点遮罩 / 关闭按钮都收；关闭后焦点归还给打开它的按钮
 * （1.x 没做归还，Tab 键用户会被丢回页面开头 —— 这里补上）。
 *
 * 视觉按 ADR-007 的 modal 档：浮层允许玻璃与多段阴影（卡片不许），
 * 面仍是半透明 + 1px 半透明线；标题 14~16px semibold，正文 --fs-sm/--fs-xs。
 * 结构照抄 AuthDialog（Teleport + scrim + role=dialog + Tab 圈），
 * 两个弹层因此读起来是同一个东西做的。
 */
import { nextTick, onUnmounted, ref, watch } from 'vue'
import { CHANGELOG } from '../data/changelog'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ (e: 'update:open', value: boolean): void }>()

const dialogEl = ref<HTMLElement | null>(null)
const closeBtn = ref<HTMLElement | null>(null)
/** 打开弹窗时处于焦点的元素 —— 关闭后把焦点还给它 */
let opener: HTMLElement | null = null

watch(
  () => props.open,
  async (open) => {
    if (!open) return
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    await nextTick()
    /* 焦点进弹窗：落在关闭按钮上（只有一个动作的弹窗，聚焦正文没意义，
       正文用 aria-labelledby 关联给读屏器念）。 */
    closeBtn.value?.focus()
  }
)

function close(): void {
  emit('update:open', false)
  /* 归还焦点要等弹窗从 DOM 摘掉之后 —— 否则焦点还在被移除的元素上，浏览器会丢。 */
  nextTick(() => opener?.focus())
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation()
    close()
    return
  }
  if (e.key !== 'Tab') return
  const root = dialogEl.value
  if (!root) return
  const focusable = root.querySelectorAll<HTMLElement>('button, [href], [tabindex]:not([tabindex="-1"])')
  if (focusable.length === 0) return
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault()
    first.focus()
  } else if (e.shiftKey && document.activeElement === first) {
    e.preventDefault()
    last.focus()
  }
}

onUnmounted(() => {
  /* keydown 挂在弹层根上，随组件消失，没有全局监听要摘 */
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="cl" data-changelog="mask" @keydown="onKeydown">
      <div class="cl__scrim" aria-hidden="true" @click="close" />
      <div
        ref="dialogEl"
        class="cl__box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="changelog-title"
        data-changelog="dialog"
      >
        <header class="cl__head">
          <h2 id="changelog-title" class="cl__title">更新公告</h2>
          <button ref="closeBtn" class="cl__close" type="button" aria-label="关闭" data-changelog="close" @click="close">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          </button>
        </header>

        <div class="cl__body" tabindex="0">
          <section v-for="entry in CHANGELOG" :key="entry.version" class="cl__entry">
            <div class="cl__meta">
              <span class="cl__version">{{ entry.version }}</span>
              <span class="cl__date">{{ entry.date }}</span>
            </div>
            <p class="cl__headline">{{ entry.headline }}</p>
            <ul class="cl__list">
              <li v-for="it in entry.items" :key="it.title" class="cl__item">
                <span class="cl__item-title">{{ it.title }}</span>
                <span class="cl__item-body">{{ it.body }}</span>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* modal 档（ADR-007 纪律 4 允许浮层有阴影）：暗遮罩 + 玻璃面 + 一道半透明线。
   z-index 与 AuthDialog 同档（60）—— 两者不会同时打开，同档即可，不新造一档。 */
.cl {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: var(--s-4);
}

.cl__scrim {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(3px);
}

.cl__box {
  position: relative;
  width: 100%;
  max-width: 520px;
  max-height: min(76vh, 640px);
  display: flex;
  flex-direction: column;
  padding: var(--s-5);
  background: var(--c-bg-elev);
  border: 1px solid var(--c-line-2);
  border-radius: var(--r-lg);
  /* 多段半透明阴影 = modal 专属（卡片才禁阴影）；全部低 alpha，深色下不糊脏边 */
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.35),
    0 8px 24px rgba(0, 0, 0, 0.35),
    0 24px 64px rgba(0, 0, 0, 0.3);
  animation: cl-in var(--dur-base) var(--ease-out) both;
}

@keyframes cl-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.985);
  }
}

.cl__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
}

.cl__title {
  font-family: var(--font-display);
  /* ADR-007 密度基准：弹窗标题 14~16px semibold，别更大 */
  font-size: var(--fs-lg);
  font-weight: 650;
}

.cl__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  color: var(--c-text-3);
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  transition:
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out);
}

.cl__close:hover {
  color: var(--c-text);
  border-color: var(--c-line-2);
}

/* 正文滚动：键盘可达（tabindex=0），滚不动的鼠标用户在触屏上也能甩 */
.cl__body {
  margin-top: var(--s-3);
  overflow-y: auto;
  outline: none;
}

.cl__body:focus-visible {
  outline: 2px solid var(--c-accent);
  outline-offset: 2px;
}

.cl__entry + .cl__entry {
  margin-top: var(--s-5);
  padding-top: var(--s-4);
  border-top: 1px solid var(--c-line-1);
}

.cl__meta {
  display: flex;
  align-items: baseline;
  gap: var(--s-3);
}

.cl__version {
  font-size: var(--fs-sm);
  font-weight: 650;
  color: var(--c-accent-text);
  letter-spacing: 0.02em;
}

.cl__date {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
}

.cl__headline {
  margin-top: 4px;
  font-family: var(--font-display);
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--c-text);
}

.cl__list {
  list-style: none;
  margin: var(--s-3) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}

.cl__item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cl__item-title {
  font-size: var(--fs-xs);
  font-weight: 650;
  color: var(--c-text-2);
}

.cl__item-body {
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
  color: var(--c-text-3);
}
</style>
