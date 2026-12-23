/**
 * 游客试用门槛 —— 纯逻辑，零 DOM，可单测
 *
 * ── 用户决定 ──
 * 游客**只能体验 1 次**，之后必须登录。服务端 `guest_trials` 的语义就是
 * 「只能一次」（不是 1.x 的「记录最后一次尝试」），本模块是它的前端一半。
 *
 * ── 为什么做成「注入依赖的纯函数」而不是一个 store ──
 * 识别入口有三个（图片 / 摄像头 / 视频）。这一轮只接了图片页，所以门槛逻辑
 * 必须**与页面解耦** —— 否则下一步挂到另外两页就得把逻辑再抄一遍，
 * 而抄一遍的东西迟早会两处不一致（1.x 的老毛病）。
 * 这里只依赖两个注入进来的能力（`storage` / `probe`），Vue 和 DOM 都不认识。
 *
 * ── ⚠️ 最重要的一条：离线时不能把人锁死 ──
 * ADR-004「离线优先」+ ADR-016「识别不许依赖 `/api`」：识别是**本机能力**，
 * 不能因为够不着服务器就不可用。所以：
 *   · 够不着服务端时**只信本机计数**（本机计数为 0 就放行）；
 *   · 服务端说 used 才拦，本机计数 ≥1 才拦。
 * 反过来做（网络失败就当「已用过」）会让断网用户彻底用不了产品 ——
 * 那不是防刷，那是把自己的功能关掉。防刷的强度由**服务端**保证：
 * 真有人伪造 gid 绕过，服务端那边 `guest_trials` 也只是一条记录，
 * 而账号体系才是真正的门。前端这一层只为「普通用户的正常路径」设一个温柔的坎。
 */

/** 本机标识与用量的存储 key。沿用既有命名风格（`qywh.` 前缀，见 `useTheme.ts` 的 `qywh.theme`） */
export const GID_KEY = 'qywh.gid'
export const GUEST_USED_KEY = 'qywh.guestUsed'

/**
 * 本机存储能力的最小接口。
 *
 * 刻意**只声明 `localStorage` 已经满足的形状**（`getItem` / `setItem`），
 * 不另造一套 `get`/`set` —— 之前这里写了两套并行接口，`vue-tsc` 立刻
 * 报「少了 getItem/setItem」，等于同一件事有两个名字。一个就够。
 *
 * ⚠️ **本文件曾经把这个 interface 写了两遍**（内容逐字相同），而编译是绿的 ——
 * TypeScript 的 **interface 同名会「声明合并」**，不报错。之所以单独记一笔：
 * 将来想加一个方法时，很容易只加到其中一处，而合并出来的类型是两处的**并集**，
 * `vue-tsc` **不会告诉你漏了一处**。
 *
 * 通用教训：**「同一样东西写了两遍」编译器管不了**。编译器只回答「能不能用」，
 * 不回答「是不是写了两次」。这类检查只能靠外部手段（静态扫描 / 人工 grep），
 * 跟 `--group-color` 那类「写进去没人读」的坑同族 —— **错的东西能跑，所以没人发现**。
 */
export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 够不着服务端时的判据 —— 由调用方注入，便于测试与复用 */
export interface GuestDeps {
  /** 读写本机存储。读不到/写不了都要**静默降级**，不能因此让识别不可用 */
  storage: KeyValueStore
  /** 问服务端「这个 gid 用过没有」。**必须抛错**表示够不着，不要返回 false 假装成功 */
  probeUsed(gid: string): Promise<boolean>
}

/** 门槛判定结果。`allowed:false` 时 `reason` 说明该引导用户做什么 */
export interface GuestDecision {
  allowed: boolean
  /** 本机计数（放行时是「用掉之后」的值，拦下时是拦截时的值） */
  localUsed: number
  /** 拦下的原因：`'local'` = 本机已用过；`'server'` = 服务端说用过 */
  reason?: 'local' | 'server'
  /** 够不着服务端 —— 界面**不必**提示，但上报/日志里要看得到「这次只信了本机」 */
  degraded?: boolean
}

/**
 * 生成一个稳定的本机 gid。
 *
 * 优先 `crypto.randomUUID()`（与 `newClientId()` 同款兜底思路）；
 * 拿不到就退回「时间戳 + 随机」—— 隐私上它只是个**随机标识**，
 * 不含设备指纹、不含 IP、不含任何可反查用户的东西。
 */
export function newGid(): string {
  const c = globalThis.crypto as Crypto | undefined
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** 读本机已用次数；读不到或读坏了都当 0（**不抛错**，坏数据不该让识别不可用） */
export function readLocalUsed(storage: KeyValueStore): number {
  try {
    const raw = storage.getItem(GUEST_USED_KEY)
    const n = raw === null ? 0 : Number.parseInt(raw, 10)
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

/** 写本机已用次数。写不进去（隐私模式）就静默放弃 —— 服务端那份才是权威 */
export function bumpLocalUsed(storage: KeyValueStore, next: number): void {
  try {
    storage.setItem(GUEST_USED_KEY, String(next))
  } catch {
    /* 存不下就只在服务端记账，功能不退化 */
  }
}

/** 取本机 gid；没有就生成一个并存下来。存储不可用时返回一个**临时 gid**（本次会话有效） */
export function ensureGid(storage: KeyValueStore): string {
  try {
    const existing = storage.getItem(GID_KEY)
    if (existing && existing.length >= 8) return existing
    const fresh = newGid()
    storage.setItem(GID_KEY, fresh)
    return fresh
  } catch {
    return newGid()
  }
}

/** 把 `localStorage` 适配成依赖接口（组件侧用这个，core 层不认识 DOM） */
export function browserDeps(probeUsed: (gid: string) => Promise<boolean>): GuestDeps {
  return {
    storage: {
      getItem(key: string) {
        try {
          return localStorage.getItem(key)
        } catch {
          return null
        }
      },
      setItem(key: string, value: string) {
        try {
          localStorage.setItem(key, value)
        } catch {
          /* 隐私模式：静默降级 */
        }
      }
    },
    probeUsed
  }
}

/**
 * 识别**之前**判定是否放行。
 *
 * 顺序（本机优先，再问服务端）：
 *   1. 本机计数 ≥1 → 直接拦（连网都不用问，省一次往返）
 *   2. 本机计数 0 → 问服务端；服务端说 used → 拦
 *   3. 够不着服务端 → **放行**（`degraded:true`），这是离线优先的核心
 *
 * 注意它**只是判定**，不消费机会 —— 消费在识别成功之后（`consume`），
 * 否则识别失败也会把唯一的一次机会扣掉。
 */
export async function checkGuest(deps: GuestDeps): Promise<GuestDecision> {
  const localUsed = readLocalUsed(deps.storage)

  if (localUsed >= 1) {
    return { allowed: false, localUsed, reason: 'local' }
  }

  const gid = ensureGid(deps.storage)
  try {
    const used = await deps.probeUsed(gid)
    if (used) return { allowed: false, localUsed, reason: 'server' }
    return { allowed: true, localUsed }
  } catch {
    /*
     * 够不着服务端 —— **放行**，只信本机计数（此时为 0）。
     * 这是刻意选的失败方向：断网时把用户挡在门外，等于产品自己不可用。
     * 见文件头「离线时不能把人锁死」。
     */
    return { allowed: true, localUsed, degraded: true }
  }
}

/**
 * 识别**成功之后**消费一次机会。
 *
 * 先记账（本机 +1）再上报服务端：万一服务端够不着，本机那份仍然生效，
 * 下次进来就会被本机计数拦住 —— 也就是说**离线也只给一次**，不会出现
 * 「断网连刷十次」的洞。
 *
 * 返回是否「服务端也记上了」（`false` = 只有本机记上，界面不必提示，
 * 但它是 `degraded` 的证据）。
 */
export async function consumeGuest(
  deps: GuestDeps,
  notifyServer: (gid: string) => Promise<boolean>
): Promise<boolean> {
  const next = readLocalUsed(deps.storage) + 1
  bumpLocalUsed(deps.storage, next)
  try {
    return await notifyServer(ensureGid(deps.storage))
  } catch {
    return false
  }
}
