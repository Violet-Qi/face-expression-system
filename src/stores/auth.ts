/**
 * 账号 store —— 登录态在应用里的唯一入口
 *
 * ── 唯一真值来源 ──
 * 登录态**只存在服务端的 HttpOnly cookie 里**，JS 读不到它。
 * 所以这里的 `user` 不是一个"本地状态"，而是「上一次问服务端得到的答案」的缓存。
 * 这个区别很重要：它意味着任何时刻都可能过期（cookie 到期、账号被停用），
 * 所以 `refresh()` 是可重复调用的，而**不存 localStorage** 是刻意的 ——
 * 把 token 抄进 localStorage 会让 XSS 直接偷走会话，HttpOnly 的意义就没了。
 *
 * ── `checked` 与 `ready` 为什么分开 ──
 * 同 `history.ts:68-74`：首帧 `ready` 必然是 false（还在异步问 whoami），
 * 只看 `ready` 会在正常环境下闪一下「未登录/连不上」。界面判据是
 * `checked && !ready`。这一条在项目里栽过一次，不重复栽。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import * as api from '../core/api/account'
import { ApiError, messageOf } from '../core/api/account'
import type { AccountUser } from '../core/api/account'
import { browserDeps, checkGuest } from '../core/api/guest'
import type { GuestDecision } from '../core/api/guest'

/**
 * 注册的结果 —— **三态，不是二态**。
 *
 * 为什么必须分开第三种：`register()` 是**两次请求**（服务端注册接口不下发 cookie，
 * 所以建完账号要再 login 一次，见下面 `register()` 的注释）。如果 login 那一步
 * 因为网络抖动失败，账号**其实已经建好了**。这时若界面说「注册失败」，
 * 用户会再试一次，然后撞上 `409 username exists` —— 一个由我们制造的假故障。
 */
export type RegisterOutcome =
  | { kind: 'ok'; user: AccountUser }
  /** 账号已建好，但自动登录没成功。界面该说「账号已创建，请直接登录」 */
  | { kind: 'account-created-login-failed'; user: AccountUser; message: string }
  /** 真的没建成（校验失败 / 重名 / 连不上） */
  | { kind: 'failed'; message: string }

export const useAuthStore = defineStore('auth', () => {
  /** 当前登录用户；null = 游客（**合法状态**，不是错误） */
  const user = ref<AccountUser | null>(null)
  /** 有请求在飞 */
  const loading = ref(false)
  /** 最近一次失败给用户看的文案 */
  const error = ref<string | null>(null)
  /** 登录态是否**可用**（true 也包括「确认过是游客」） */
  const ready = ref(false)
  /** 是否已经**尝试过**问 whoami（无论成败）。界面判据 `checked && !ready` */
  const checked = ref(false)

  /** 登录态是否 OK。用一句话说清「连不上服务器」与「确认是游客」的区别 */
  const isLoggedIn = computed(() => user.value !== null)
  const isAdmin = computed(() => user.value?.role === 'admin')
  const displayName = computed(() => user.value?.username ?? '')

  /** 并发 refresh 共享同一个 promise，避免重复往返 */
  let refreshing: Promise<void> | null = null
  /** 共享的门槛判定（识别前会调；同一时刻只问服务端一次） */
  let guestGate: Promise<GuestDecision> | null = null

  /**
   * 问服务端「我是谁」。**不抛异常** —— 组件不需要写 try/catch。
   *
   * 三种结果分得很清：
   *   · 问到用户     → user 有值、ready=true
   *   · 确认是游客   → user=null、ready=true（**正常**，不是失败）
   *   · 够不着服务端 → user=null、ready=false、error 说「连不上服务器」
   * 第三种**不能**被当成「游客」—— 那会让界面显示「登录」而实际上
   * 用户可能本来就登录着，只是网络断了。如实显示「连不上」才是对的。
   */
  async function refresh(): Promise<void> {
    if (refreshing) return refreshing
    refreshing = (async () => {
      loading.value = true
      try {
        const me = await api.whoami()
        user.value = me
        ready.value = true
        error.value = null
      } catch (err) {
        // 够不着服务端：**不清空** user（可能只是断网，不是登出），但标记为不可用
        ready.value = false
        error.value = messageOf(err)
      } finally {
        checked.value = true
        loading.value = false
        refreshing = null
      }
    })()
    return refreshing
  }

  /** 登录。失败时把文案放进 `error`，并把异常抛给调用方决定怎么展示 */
  async function login(input: { username: string; password: string }): Promise<boolean> {
    loading.value = true
    error.value = null
    try {
      user.value = await api.login(input)
      ready.value = true
      checked.value = true
      return true
    } catch (err) {
      error.value = messageOf(err)
      return false
    } finally {
      loading.value = false
    }
  }

  /**
   * 注册 —— **两步**：先建账号，再自动登录。
   *
   * ⚠️ 为什么是两步：服务端 `POST /api/user/register` **不下发 cookie**
   * （`server/app.mjs:256` 走裸 `sendJSON`，只有 `loginResponse()` 会 `Set-Cookie`）。
   * 这是服务端**刻意的契约**（task-58/59 验过、已冻结），不是缺陷 ——
   * 「注册建账号」它做到了，「建完顺便给个会话」是产品便利，放客户端更灵活
   * （将来 App 端可能想注册后先让用户看一眼协议再登录）。所以**不动后端**。
   *
   * 代价（写下来免得以后忘）：两次往返；第二步失败会留下
   * 「账号已建好但没登录」的中间态 —— 由 `RegisterOutcome` 的第三态如实表达。
   */
  async function register(input: {
    username: string
    email: string
    password: string
  }): Promise<RegisterOutcome> {
    loading.value = true
    error.value = null
    let created: AccountUser
    try {
      created = await api.register(input)
    } catch (err) {
      const message = messageOf(err)
      error.value = message
      loading.value = false
      return { kind: 'failed', message }
    }

    // 账号已经建好了 —— 从这里往下**任何**失败都不能说「注册失败」
    try {
      user.value = await api.login({ username: input.username, password: input.password })
      ready.value = true
      checked.value = true
      return { kind: 'ok', user: created }
    } catch (err) {
      const message = messageOf(err)
      error.value = message
      return { kind: 'account-created-login-failed', user: created, message }
    } finally {
      loading.value = false
    }
  }

  /** 登出。服务端清 cookie；本地只清缓存（**没有凭证要清**） */
  async function logout(): Promise<void> {
    loading.value = true
    error.value = null
    try {
      await api.logout()
      user.value = null
      ready.value = true
    } catch (err) {
      error.value = messageOf(err)
    } finally {
      checked.value = true
      loading.value = false
    }
  }

  /**
   * 识别前的游客门槛。
   *
   * **已登录用户直接放行** —— 门槛只针对游客。这一条必须在最前面：
   * 否则登录用户也会被 `guest_trials` 拦住，那就荒谬了。
   *
   * 判定逻辑本身在 `core/api/guest.ts`（纯函数、可单测），这里只负责
   * 「注入真实依赖 + 共享并发调用」。
   */
  async function checkGuestGate(): Promise<GuestDecision> {
    if (isLoggedIn.value) return { allowed: true, localUsed: 0 }
    if (guestGate) return guestGate
    guestGate = (async () => {
      try {
        return await checkGuest(browserDeps(api.guestUsed))
      } finally {
        guestGate = null
      }
    })()
    return guestGate
  }

  /** 识别成功后消费一次机会（先本机记账，再报服务端） */
  async function consumeGuestChance(): Promise<boolean> {
    if (isLoggedIn.value) return true
    const { consumeGuest } = await import('../core/api/guest')
    return consumeGuest(browserDeps(api.guestUsed), api.consumeGuestTrial)
  }

  return {
    user,
    loading,
    error,
    ready,
    checked,
    isLoggedIn,
    isAdmin,
    displayName,
    refresh,
    login,
    register,
    logout,
    checkGuestGate,
    consumeGuestChance
  }
})

/** 供组件判断「是不是够不着服务器」（决定显示「登录」还是「连不上服务器」） */
export function isOfflineError(err: unknown): boolean {
  return err instanceof ApiError && err.isOffline
}
