<script setup lang="ts">
/**
 * 登录 / 注册对话框
 *
 * ── 为什么是对话框而不是独立页 ──
 * 门槛是在「用户想识别」的那一刻触发的（游客用完了那一次）。此刻把人**整个
 * 导航走**去看登录页，回来还要重新选图 —— 那是产品把人推走。弹层留在原地，
 * 登完继续识别。
 *
 * ── 契约上必须守的几点 ──
 * ① **登录失败不区分「用户不存在」与「密码错」**。服务端刻意让这两个返回完全
 *    一样的响应（否则接口就是账号枚举器）。所以这里只显示服务端给的那一句话，
 *    前端**不去猜**是哪个字段错 —— 猜就等于把服务端刚堵上的洞重新打开。
 * ② **注册是三态**（`RegisterOutcome`）：账号建好了但自动登录失败时，
 *    必须说「账号已创建，请直接登录」，**不能说「注册失败」** ——
 *    用户会再试一次然后撞 409，一个由我们制造的假故障。
 * ③ **连不上服务器要如实说**，不能显示成「用户名或密码不对」（那是在撒谎）。
 *
 * ── 可访问性 ──
 * `role="dialog"` + `aria-modal` + Esc 关闭 + 打开时聚焦第一个输入框 +
 * 错误用 `role="alert"` 播报。焦点陷阱只做「Tab 不跑出弹层」这一件事 ——
 * 完整 trap 要引库，而这里只有几个可聚焦元素。
 */
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { useAuthStore } from '../stores/auth'

const props = defineProps<{
  /** 是否显示。用 v-model 风格传，父组件控制 */
  open: boolean
  /** 初始页签：游客被拦下时想直接看「登录」 */
  initialTab?: 'login' | 'register'
  /** 被门槛拦下来的原因，用于顶部那句引导文案（如「体验次数已用完」） */
  reason?: string
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
  /** 登录成功（注册并自动登录成功也算） */
  (e: 'done'): void
}>()

const auth = useAuthStore()

const tab = ref<'login' | 'register'>('login')
const username = ref('')
const email = ref('')
const password = ref('')
/** 本地字段级错误（前端校验），与服务端错误分开显示 */
const fieldError = ref<string | null>(null)
/** 注册「账号建好了但没登录上」的提示 */
const notice = ref<string | null>(null)

const dialogEl = ref<HTMLElement | null>(null)
const firstInput = ref<HTMLInputElement | null>(null)

const busy = computed(() => auth.loading)
const title = computed(() => (tab.value === 'login' ? '登录' : '注册'))

/** 打开时复位表单、按需切页签、聚焦第一个字段 */
watch(
  () => props.open,
  async (open) => {
    if (!open) return
    tab.value = props.initialTab ?? 'login'
    fieldError.value = null
    notice.value = null
    auth.error = null
    password.value = ''
    await nextTick()
    firstInput.value?.focus()
  }
)

function close(): void {
  if (busy.value) return
  emit('update:open', false)
}

function switchTab(next: 'login' | 'register'): void {
  if (busy.value || tab.value === next) return
  tab.value = next
  fieldError.value = null
  notice.value = null
  auth.error = null
}

/* ── 字段级校验 ──
 * 只在**本地就能判**的时候给字段级错误（空值 / 长度 / 邮箱形状），
 * 其余一律交给服务端 —— 前端不该复制一遍服务端的校验规则，
 * 两份规则迟早不一致，而不一致时用户会看到「前端说行、后端说不行」。
 * 规则口径同 `docs/SERVER-API.md` §3.1。 */
function validate(): string | null {
  const name = username.value.trim()
  if (tab.value === 'login') {
    if (!name) return '请填用户名'
    if (!password.value) return '请填密码'
    return null
  }
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5-]{2,24}$/.test(name))
    return '用户名要 2–24 位，只能用字母、数字、下划线、连字符或汉字'
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) return '邮箱格式不对'
  if (password.value.length < 6 || password.value.length > 128) return '密码要 6–128 位'
  return null
}

async function submit(): Promise<void> {
  if (busy.value) return
  fieldError.value = validate()
  notice.value = null
  if (fieldError.value) return

  const name = username.value.trim()

  if (tab.value === 'login') {
    if (await auth.login({ username: name, password: password.value })) {
      emit('done')
      emit('update:open', false)
    }
    return
  }

  const outcome = await auth.register({ username: name, email: email.value.trim(), password: password.value })
  if (outcome.kind === 'ok') {
    emit('done')
    emit('update:open', false)
    return
  }
  if (outcome.kind === 'account-created-login-failed') {
    /* 账号**已经建好了**。切回登录页并把这句说清楚 ——
       绝不能说「注册失败」，否则用户重试会撞 409。 */
    notice.value = `账号已创建，但自动登录没成功（${outcome.message}）。请直接用这个用户名登录。`
    tab.value = 'login'
    password.value = ''
    await nextTick()
    firstInput.value?.focus()
  }
  /* kind==='failed' 时 auth.error 已有文案，模板会显示 */
}

/** Esc 关闭 + Tab 不跑出弹层 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation()
    close()
    return
  }
  if (e.key !== 'Tab') return
  const root = dialogEl.value
  if (!root) return
  const focusable = root.querySelectorAll<HTMLElement>(
    'input, button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
  )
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
  /* 没有全局监听要摘 —— keydown 挂在弹层元素上，随组件一起消失 */
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="auth" data-auth="mask" @keydown="onKeydown">
      <!-- 点击遮罩关闭。遮罩本身不进 tab 序（aria-hidden），键盘用户走 Esc -->
      <div class="auth__scrim" aria-hidden="true" @click="close" />
      <div
        ref="dialogEl"
        class="auth__box"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        data-auth="dialog"
      >
        <header class="auth__head">
          <h2 class="auth__title">{{ title }}</h2>
          <button class="auth__close" type="button" aria-label="关闭" :disabled="busy" @click="close">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          </button>
        </header>

        <!-- 门槛拦截的引导语（来自父组件，如「体验次数已用完」） -->
        <p v-if="reason" class="auth__reason" data-auth="reason">{{ reason }}</p>

        <div class="auth__tabs" role="tablist">
          <button
            class="auth__tab"
            type="button"
            role="tab"
            :aria-selected="tab === 'login'"
            :class="{ 'auth__tab--on': tab === 'login' }"
            data-auth="tab-login"
            @click="switchTab('login')"
          >
            登录
          </button>
          <button
            class="auth__tab"
            type="button"
            role="tab"
            :aria-selected="tab === 'register'"
            :class="{ 'auth__tab--on': tab === 'register' }"
            data-auth="tab-register"
            @click="switchTab('register')"
          >
            注册
          </button>
        </div>

        <form class="auth__form" @submit.prevent="submit">
          <label class="auth__field">
            <span class="auth__label">用户名</span>
            <input
              ref="firstInput"
              v-model="username"
              class="auth__input"
              type="text"
              name="username"
              autocomplete="username"
              :disabled="busy"
              data-auth="username"
            />
          </label>

          <label v-if="tab === 'register'" class="auth__field">
            <span class="auth__label">邮箱</span>
            <input
              v-model="email"
              class="auth__input"
              type="email"
              name="email"
              autocomplete="email"
              :disabled="busy"
              data-auth="email"
            />
          </label>

          <label class="auth__field">
            <span class="auth__label">密码</span>
            <input
              v-model="password"
              class="auth__input"
              type="password"
              name="password"
              :autocomplete="tab === 'login' ? 'current-password' : 'new-password'"
              :disabled="busy"
              data-auth="password"
            />
          </label>

          <!-- 三条消息分开显示：本地校验 / 服务端拒绝 / 「账号建好了但没登录上」。
               它们的含义不同，合并成一句会让用户不知道该做什么。 -->
          <p v-if="fieldError" class="auth__msg auth__msg--warn" role="alert" data-auth="field-error">
            {{ fieldError }}
          </p>
          <p v-else-if="auth.error" class="auth__msg auth__msg--warn" role="alert" data-auth="error">
            {{ auth.error }}
          </p>
          <p v-if="notice" class="auth__msg auth__msg--info" role="status" data-auth="notice">{{ notice }}</p>

          <button class="auth__submit" type="submit" :disabled="busy" data-auth="submit">
            {{ busy ? '请稍候…' : tab === 'login' ? '登录' : '注册并登录' }}
          </button>
        </form>

        <p class="auth__foot">
          <template v-if="tab === 'login'">
            还没有账号？<button class="auth__link" type="button" data-auth="to-register" @click="switchTab('register')">
              注册一个
            </button>
          </template>
          <template v-else>
            已经有账号了？<button class="auth__link" type="button" data-auth="to-login" @click="switchTab('login')">
              去登录
            </button>
          </template>
        </p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* ADR-007：弹层可以走玻璃（主内容区才不许）。半透明面 + 1px 线，不用不透明实底 */
.auth {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: var(--s-4);
}

.auth__scrim {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(3px);
}

.auth__box {
  position: relative;
  width: 100%;
  max-width: 340px;
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-5);
  background: var(--c-bg-elev);
  border: 1px solid var(--c-line-2);
  border-radius: var(--r-lg);
  /* 弹层要沉一点，用更重的背景 + 描边表达层级（卡片不带阴影是 ADR-007） */
  animation: auth-in var(--dur-base) var(--ease-out) both;
}

@keyframes auth-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.985);
  }
}

.auth__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
}

.auth__title {
  font-family: var(--font-display);
  font-size: var(--fs-lg);
  font-weight: 650;
}

.auth__close {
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

.auth__close:hover:not(:disabled) {
  color: var(--c-text);
  border-color: var(--c-line-2);
}

.auth__reason {
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
  color: var(--c-accent-text);
}

.auth__tabs {
  display: flex;
  gap: var(--s-1);
}

.auth__tab {
  flex: 1 1 auto;
  padding: 7px var(--s-3);
  font-size: var(--fs-xs);
  color: var(--c-text-2);
  border: 1px solid var(--c-line-1);
  border-radius: var(--r-pill);
  transition:
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out),
    background var(--dur-fast) var(--ease-out);
}

.auth__tab:hover {
  color: var(--c-text);
}

.auth__tab--on {
  color: var(--c-text);
  border-color: var(--c-line-3);
  background: var(--c-surface-2);
}

.auth__form {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}

.auth__field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.auth__label {
  font-size: var(--fs-xs);
  /* 文字最低 --c-text-3（0.52，约 5.2:1）。第 4 档 3.58:1 不过 AA，只给非文字用 */
  color: var(--c-text-3);
}

.auth__input {
  width: 100%;
  padding: 8px var(--s-3);
  font: inherit;
  font-size: var(--fs-sm);
  color: var(--c-text);
  background: var(--c-surface-1);
  border: 1px solid var(--c-line-2);
  border-radius: var(--r-sm);
  transition: border-color var(--dur-fast) var(--ease-out);
}

.auth__input:focus {
  outline: none;
  border-color: var(--c-accent-line);
}

.auth__input:focus-visible {
  outline: 2px solid var(--c-accent);
  outline-offset: 1px;
}

.auth__input:disabled {
  opacity: 0.6;
}

.auth__msg {
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}

.auth__msg--warn {
  color: var(--c-accent-text);
}

.auth__msg--info {
  color: var(--c-text-2);
}

.auth__submit {
  margin-top: var(--s-1);
  padding: 9px var(--s-4);
  font-size: var(--fs-sm);
  font-weight: 650;
  /* CTA 三件套：亮橙底 + 近黑字。不跟随主题 accent（浅色下 accent 会变深） */
  color: var(--c-cta-ink);
  background: linear-gradient(135deg, var(--c-cta-from), var(--c-cta-to));
  border-radius: var(--r-pill);
  transition: transform var(--dur-fast) var(--ease-spring);
}

.auth__submit:hover:not(:disabled) {
  transform: translateY(-1px);
}

.auth__submit:disabled {
  opacity: 0.6;
  transform: none;
  cursor: default;
}

.auth__foot {
  font-size: var(--fs-xs);
  color: var(--c-text-3);
  text-align: center;
}

.auth__link {
  font-size: inherit;
  color: var(--c-accent-text);
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
