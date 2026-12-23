/**
 * 千花 Millefiori 2.0 —— 认证（零依赖，只用 node:crypto）
 *
 * 为什么比 1.x 简单（刻意的，不是偷懒）：
 *   1.x 的学生端 `fes_user` 与管理台 `dsh_admin` 是**两个互不相干的系统** ——
 *   两套账号表、两套 cookie、两套校验、两套有效期。2.0 用户已经定了
 *   「一张 users 表 + role 字段」，那么再搞两个 cookie 就纯属自找麻烦：
 *   登录只有一个入口、一个 cookie `mf_session`、**判权只看 token 里的 role**。
 *
 * token 是自签的（HMAC-SHA256），不是随机串查表：
 *   - 无状态 → 重启服务不掉线；
 *   - 但每个请求仍会回查一次 users 表（在 `resolveUser` 里），
 *     否则「禁用账号」要等 token 过期才生效，那是个真实的安全洞。
 * 密钥持久化在库文件同目录的 `secret.key`（0600），**不写进 schema** ——
 * 表结构是 lead 定死的，密钥这种东西不该占一张表。
 */

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const COOKIE_NAME = 'mf_session'

/** 有效期按角色分：普通用户 7 天，管理员 8 小时（沿用 1.x 对管理台更短的有效期） */
export const TTL_MS = {
  user: 7 * 24 * 60 * 60 * 1000,
  admin: 8 * 60 * 60 * 1000,
}

/**
 * scrypt 输出长度 —— **32 是为了和 1.x 共享同一份 SQLite 库**（2026-12-18 定）。
 *
 * 1.x `server-app.js:67` 的 hashPassword 固定 32 字节。2.0 原来写 64，导致
 * 「2.0 注册/改密的用户拿去 1.x 登录」时，1.x 按它自己的 32 字节重算再比 hex，
 * 永远 401 —— 同一个库里同一行密码，两边算不出同一个 hash。改回 32 后双向互通。
 * verifyPassword 用 `expected.length` 当 keylen（见下），所以**存量 64 字节的
 * 老哈希在 2.0 里依然验得过**，无需迁移。
 * ⚠️ 以后 1.x 下线、不再共库时，可以改回 64（更强的 KDF 输出）—— 那是纯粹
 * 的余量问题，32 字节本身并不弱。
 */
const SCRYPT_KEYLEN = 32

/* ── 密码 ────────────────────────────────────────────────────── */

/** `salt:hash`（都是 hex）。**永不存明文**，也不存「可逆加密」——那是同一个错误换件衣服。 */
export function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = scryptSync(String(password), salt, SCRYPT_KEYLEN)
  return `${salt.toString('hex')}:${hash.toString('hex')}`
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false
  const idx = stored.indexOf(':')
  if (idx <= 0) return false
  const salt = Buffer.from(stored.slice(0, idx), 'hex')
  const expected = Buffer.from(stored.slice(idx + 1), 'hex')
  if (salt.length === 0 || expected.length === 0) return false
  const actual = scryptSync(String(password), salt, expected.length)
  // 长度不同时 timingSafeEqual 会抛 —— 必须先判长度
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/* ── 签名密钥 ────────────────────────────────────────────────── */

/**
 * 读/建密钥文件。放在库文件旁边，测试用临时库时自然也是临时密钥，互不干扰。
 * 权限 0600：同机其它用户读不到就等于多一层保护。
 */
export function loadSecret(dbPath) {
  const fromEnv = process.env.MF_SECRET
  if (fromEnv && fromEnv.length >= 16) return fromEnv
  const file = join(dirname(dbPath), 'secret.key')

  // 原子建密钥：不能用「existsSync 再 writeFileSync 覆盖」（check-then-act）。两个进程**同时**冷启
  // 同一全新目录时，会各自生成不同的 secret、后写的覆盖先写的 ⇒ A 签发的 cookie 到 B 校验失败（401）。
  // 用 `flag: 'wx'`（独占创建，已存在则抛 EEXIST）——谁先建谁用；后到的捕获 EEXIST 后**重新读回**
  // 别人写的那个，保证所有进程最终用同一把钥匙。
  // 【实测】本机 2 进程**同时**（Promise.all）冷启同一全新目录 ×10 轮：全部 B/stats=200、0 次 401。
  //   未复现是因为进程 A 的 secret.key 写入在小文件上极快、在 B 的 existsSync 检查前已完成，
  //   且 A 在 loadSecret 后还要跑 scryptSync（ensureDefaultAdmin 建号）才打印 READY，天然给 B 读回留了窗口。
  //   但竞态窗口在微秒级、local FS 下极窄 —— 正确性是「必须共享同一把钥匙」的不变量，
  //   用 wx 把它从「碰运气」变成「由文件系统保证」，同样适用 NFS/高负载。改后仍 0 次 401、行为不变。
  const secret = randomBytes(32).toString('hex')
  try {
    writeFileSync(file, secret, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return secret
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const s = readFileSync(file, 'utf8').trim()
      if (s.length >= 16) return s
    }
    throw err
  }
}

/* ── token ───────────────────────────────────────────────────── */

const b64url = (buf) => Buffer.from(buf).toString('base64url')

function sign(payloadB64, secret) {
  return createHmac('sha256', secret).update(payloadB64).digest('base64url')
}

/**
 * 签发。payload 只放 uid / role / exp —— **不放 username/email**：
 * 那些是可变的，塞进 token 会让 token 变成一份会过期的旧快照。
 */
export function issueToken({ uid, role }, secret, now = Date.now()) {
  const ttl = TTL_MS[role] ?? TTL_MS.user
  const payload = { uid, role, exp: now + ttl }
  const payloadB64 = b64url(JSON.stringify(payload))
  return { token: `${payloadB64}.${sign(payloadB64, secret)}`, exp: payload.exp, ttl }
}

/** 校验签名与过期时间。**先验签再解 JSON**，否则等于让外人喂我们解析任意结构。 */
export function verifyToken(token, secret, now = Date.now()) {
  if (typeof token !== 'string') return null
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const payloadB64 = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expected = sign(payloadB64, secret)
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!payload || typeof payload.uid !== 'number' || typeof payload.exp !== 'number') return null
  if (payload.exp <= now) return null
  return payload
}

/* ── cookie ──────────────────────────────────────────────────── */

/**
 * 只做 HttpOnly + SameSite=Lax + Path=/。
 * `Secure` 由环境决定：本机 http 调试时带上 Secure 浏览器会直接丢弃这个 cookie，
 * 所以不能在代码里写死，否则「本地跑不通、线上才对」这种坑会消耗掉一整个下午。
 */
export function buildSetCookie(token, maxAgeSec, { secure = false } = {}) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

export function clearCookie({ secure = false } = {}) {
  return buildSetCookie('', 0, { secure })
}

export function parseCookies(header) {
  /** @type {Record<string,string>} */
  const out = {}
  if (typeof header !== 'string' || header.length === 0) return out
  for (const chunk of header.split(';')) {
    const eq = chunk.indexOf('=')
    if (eq < 0) continue
    const k = chunk.slice(0, eq).trim()
    if (!k || Object.prototype.hasOwnProperty.call(out, k)) continue
    out[k] = decodeURIComponent(chunk.slice(eq + 1).trim())
  }
  return out
}
