/**
 * 账号 / 游客门槛的 HTTP 客户端 —— 纯 TS，零 DOM，零依赖
 *
 * ── 为什么单独一层 ──
 * 组件不该认识 `fetch`、状态码、错误 slug。这一层的职责只有一件：
 * 把「HTTP 世界」翻译成「要么拿到数据、要么抛一个能识别的错」。
 *
 * ── 三条纪律（都有来路）──
 *
 * ① **路径一律相对**（`/api/...`）。生产是前后端同源部署，绝对 URL 会把
 *    部署地址写死进产物；APK/EXE 壳里更是必须相对。
 *
 * ② **绝不把任何凭证写进 localStorage**。会话是一个 `HttpOnly` 的
 *    `mf_session` cookie —— JS **读不到它**，这正是它安全的理由。
 *    客户端想知道「我是谁」，唯一合法的办法是问 `GET /api/whoami`。
 *    一旦把 token 抄进 localStorage，XSS 就能把它整个偷走，
 *    这个设计也就白做了。
 *
 * ③ **后端不可用时抛错，绝不返回伪成功**。区分两种失败：
 *    · `kind: 'offline'` —— 够不着服务端（网络错 / 非 JSON 响应）
 *    · `kind: 'http'`    —— 服务端明确回了失败（带状态码与 slug）
 *    调用方据此决定「如实说连不上」还是「显示服务端给的原因」。
 *    返回伪成功是这里最坏的错：界面会显示「已登录」而其实什么都没发生。
 */
import type { ApiResult } from './types'
import { apiUrl } from './base'

/** 当前登录用户。`role` 在服务端只有 `user` / `admin`，但别把未知值当异常吞掉 */
export interface AccountUser {
  id: number
  username: string
  role: string
}

/** 失败的两种性质。调用方**必须**区别对待，所以不用一个笼统的 Error */
export type ApiErrorKind = 'offline' | 'http' | 'malformed'

/**
 * 统一的 API 错误。
 *
 * `kind === 'offline'` 是「够不着服务端」——界面该说「连不上服务器」；
 * `kind === 'http'` 是「服务端明确拒绝」——界面该把 `slug` 翻成人话。
 * 这两件事对用户的意义完全不同，合成一个 message 就没法区分了。
 */
export class ApiError extends Error {
  readonly kind: ApiErrorKind
  /** 仅 `kind==='http'` 时有值 */
  readonly status: number
  /** 服务端给的 slug（`invalid credentials` / `username exists` …），仅 http 时有值 */
  readonly slug: string

  constructor(kind: ApiErrorKind, message: string, status = 0, slug = '') {
    super(message)
    this.name = 'ApiError'
    this.kind = kind
    this.status = status
    this.slug = slug
  }

  /** 够不着服务端（离线 / 后端没起 / 拿到非 JSON） */
  get isOffline(): boolean {
    return this.kind === 'offline'
  }
}

/**
 * 把 slug 翻成给用户看的中文。
 *
 * 刻意**不**在客户端区分「用户不存在」与「密码错」—— 服务端就是故意让这两个
 * 返回完全一样的响应，否则这个接口会变成一个账号枚举器（拿它挨个试就能问出
 * 「这个用户名存不存在」）。前端若去猜，等于把服务端刚堵上的洞重新打开。
 */
export function messageOf(err: unknown): string {
  if (!(err instanceof ApiError)) return '出了点问题，请稍后再试'
  if (err.kind === 'offline') return '连不上服务器，请检查网络后重试'
  if (err.kind === 'malformed') return '服务器返回了意外的内容'
  switch (err.slug) {
    case 'invalid credentials':
      return '用户名或密码不对'
    case 'username exists':
      return '这个用户名已经被用了'
    case 'email exists':
      return '这个邮箱已经被用了'
    case 'invalid username':
      return '用户名要 2–24 位，只能用字母、数字、下划线、连字符或汉字'
    case 'invalid email':
      return '邮箱格式不对'
    case 'invalid password':
      return '密码要 6–128 位'
    case 'account disabled':
      return '这个账号已被停用'
    default:
      return err.status >= 500 ? '服务器出错了，请稍后再试' : '请求被拒绝了'
  }
}

/**
 * 发一个请求并解出 `{ok:true}` 的数据体。
 *
 * 所有函数都走这里，所以「网络错 → offline」「非 JSON → offline」
 * 「`{ok:false}` → http + slug」这三条翻译只写一遍。
 *
 * `credentials: 'same-origin'`：cookie 是 HttpOnly 的会话票，必须随请求走；
 * 同源部署下这就够了，跨源要另配 CORS（当前后端没有 CORS 头，见汇报）。
 */
async function request<T extends { ok: true }>(
  path: string,
  init?: { method?: string; body?: unknown }
): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method: init?.method ?? 'GET',
      credentials: 'same-origin',
      headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body)
    })
  } catch (err) {
    // fetch 只在**网络层**失败时 reject（DNS/拒连/CORS 预检被拒/离线）。
    // HTTP 4xx/5xx 不会 reject —— 那些走下面的 res.ok 分支。
    throw new ApiError('offline', err instanceof Error ? err.message : '网络请求失败')
  }

  let data: ApiResult
  try {
    data = (await res.json()) as ApiResult
  } catch {
    /*
     * 拿不到 JSON：后端没起时 Vite dev 会回它自己的 HTML（或被 404），
     * 反向代理配错时也会。这**不是**服务端的业务失败，是「够不着」，
     * 所以报 offline —— 界面会说「连不上服务器」，那是实话。
     */
    throw new ApiError('offline', `服务端没有返回 JSON（HTTP ${res.status}）`, res.status)
  }

  if (data && data.ok === true) return data as T

  // 到这儿说明服务端明确说了「不行」，或者回了个没有 ok 字段的怪东西
  const slug = data && data.ok === false ? data.error : ''
  if (!slug && !res.ok) throw new ApiError('http', `HTTP ${res.status}`, res.status, '')
  if (!slug) throw new ApiError('malformed', '响应缺少 ok 字段', res.status)
  throw new ApiError('http', slug, res.status, slug)
}

/** 当前登录用户；未登录返回 `null`（**不是错误** —— 游客是合法状态） */
export async function whoami(): Promise<AccountUser | null> {
  const data = await request<{ ok: true; user: AccountUser | null }>(apiUrl('/whoami'))
  return data.user ?? null
}

/** 注册。成功后服务端**不下发 cookie**（只有 login 会），所以调用方需再 login 一次 */
export async function register(input: {
  username: string
  email: string
  password: string
}): Promise<AccountUser> {
  const data = await request<{ ok: true; user: AccountUser }>(apiUrl('/user/register'), {
    method: 'POST',
    body: input
  })
  return data.user
}

/** 登录 —— 服务端在这里种下 `mf_session` cookie */
export async function login(input: { username: string; password: string }): Promise<AccountUser> {
  const data = await request<{ ok: true; user: AccountUser }>(apiUrl('/user/login'), {
    method: 'POST',
    body: input
  })
  return data.user
}

/** 登出。服务端清 cookie；这里**不缓存任何东西**，所以没有本地要清的状态 */
export async function logout(): Promise<void> {
  await request<{ ok: true }>(apiUrl('/user/logout'), { method: 'POST', body: {} })
}

/** 服务端是否认为这个游客已经用掉过试用机会 */
export async function guestUsed(gid: string): Promise<boolean> {
  const data = await request<{ ok: true; used: boolean }>(
    apiUrl(`/guest-used?gid=${encodeURIComponent(gid)}`)
  )
  return data.used === true
}

/**
 * 消费一次游客试用机会。
 *
 * ⚠️ 返回 `false` **不是错误** —— 服务端明确回 `200 {ok:false, reason:'used'}`
 * 表示「你已经用过了」。这是**产品语义**（服务端 doc 原话：「第二次不是错误，
 * 是『你已用过』」），所以这里把它翻译成布尔值而不是抛错：
 * 一抛错界面就会弹「出错了」，而用户只是需要登录而已。
 *
 * 注意这个分支的形状与其它接口不同：它**没有 `error` 键**，
 * 所以不能走 `request()` 的统一 `{ok:false, error}` 处理，单独写。
 */
export async function consumeGuestTrial(gid: string): Promise<boolean> {
  let res: Response
  try {
    res = await fetch(apiUrl('/guest-use'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gid })
    })
  } catch (err) {
    throw new ApiError('offline', err instanceof Error ? err.message : '网络请求失败')
  }

  let data: { ok?: boolean; reason?: string; used?: boolean }
  try {
    data = (await res.json()) as { ok?: boolean; reason?: string; used?: boolean }
  } catch {
    throw new ApiError('offline', `服务端没有返回 JSON（HTTP ${res.status}）`, res.status)
  }

  if (!res.ok) {
    throw new ApiError('http', `HTTP ${res.status}`, res.status, '')
  }
  // 首次：{ok:true, used:true} → 放行。已用过：{ok:false, reason:'used', used:true} → 拦住。
  // 两者都带 used:true，判据用 ok 即可，reason 只作为兜底证据。
  if (data.ok === true) return true
  if (data.reason === 'used') return false
  throw new ApiError('malformed', '游客门槛返回了意外的形状', res.status)
}
