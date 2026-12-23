/**
 * 主题（深色 / 浅色）
 *
 * 用户 m08707：「logo 不变**浅色主题可以搞**」，并在选择窗口里选了
 * **「顶栏按钮 + 默认跟随系统」两者都要**。
 *
 * 三条设计决定：
 *  1. **默认跟随系统**（`prefers-color-scheme`），但用户一旦手动点过按钮，
 *     就记进 `localStorage`，此后**不再跟随系统** —— 手动选择优先于系统偏好，
 *     这是所有主流产品的行为。想回到跟随，得再点一次（按钮在三态间循环：
 *     跟随 → 深 → 浅 → 跟随）。
 *  2. 切换方式是在 `<html>` 上加/去 `data-theme="light"`。
 *     `tokens.css` 里深色写在 `:root`（默认），浅色写在 `:root[data-theme='light']`
 *     —— 所以**深色不需要写任何属性**，去掉属性就是深色。
 *  3. 变量是**模块级单例**（不是每个组件一份）。1.x 的老毛病是同一份状态在几个
 *     文件里各维护一遍，改一处漏三处；主题这种东西尤其不能有两个真相。
 */
import { ref, readonly } from 'vue'

export type ThemeChoice = 'system' | 'dark' | 'light'

const STORAGE_KEY = 'qywh.theme'

/** 用户的选择（system = 跟随系统） */
const choice = ref<ThemeChoice>('system')
/** 当前**实际生效**的主题（把 system 解析之后的结果） */
const resolved = ref<'dark' | 'light'>('dark')

let initialized = false

function systemPrefersLight(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches === true
}

/** 把 choice 落到 DOM 与 resolved 上 */
function apply(): void {
  const next: 'dark' | 'light' = choice.value === 'system' ? (systemPrefersLight() ? 'light' : 'dark') : choice.value
  resolved.value = next
  const root = document.documentElement
  // 深色是默认态（tokens.css 的 :root），所以**只在浅色时加属性**
  if (next === 'light') root.setAttribute('data-theme', 'light')
  else root.removeAttribute('data-theme')
}

/** 读本地存的选择（读不到 / 读坏了都退回 system，不抛错） */
function load(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === 'dark' || raw === 'light' || raw === 'system') choice.value = raw
  } catch {
    /* 隐私模式 / 存储被禁：静默用默认值，不因为读不到偏好就白屏 */
  }
}

/**
 * 初始化：读偏好 + 挂系统变化监听。**幂等** —— App 挂载时调，调几次都一样。
 * 只在 system 档时响应系统变化；用户手动选过之后系统变深变浅都不动它。
 */
export function initTheme(): void {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  load()
  apply()
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
    if (choice.value === 'system') apply()
  })
}

/** 手动设定。传 'system' 表示回到跟随系统（并清掉本地记录）。 */
export function setTheme(next: ThemeChoice): void {
  choice.value = next
  try {
    if (next === 'system') localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, next)
  } catch {
    /* 存不了就只在本次会话生效，功能不退化 */
  }
  apply()
}

/**
 * 三态循环：跟随系统 → 浅色 → 深色 → 跟随系统。
 *
 * ⚠️ 起点是**实际生效的那一档**，不是 choice —— 否则「跟随系统且系统是浅色」时
 * 点一下会先跳到浅色（看起来像没反应）。这是从「跟随」切出去时唯一自然的语义。
 */
export function cycleTheme(): void {
  const current: ThemeChoice = choice.value === 'system' ? resolved.value : choice.value
  if (current === 'light') setTheme('dark')
  else setTheme('light')
}

/** 供组件读取。`choice` 与 `resolved` 都暴露 —— 按钮要显示当前档位。 */
export function useTheme() {
  return {
    choice: readonly(choice),
    resolved: readonly(resolved),
    setTheme,
    cycleTheme
  }
}
