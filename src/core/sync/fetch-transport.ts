/**
 * 同步传输层 —— fetch 实现（Web）
 *
 * 把 outbox 条目逐条 `POST /api/report`。核心契约：
 *   - 响应 `ok:true`（无论是 `duplicate:false` 首次还是 `duplicate:true` 幂等重放）
 *     → 都算 **accepted**，引擎据此从本地 outbox 删除。duplicate:true 不是拒收。
 *   - 4xx（400/409/413/422）→ 服务端**明确拒收** → 进 rejected（带服务端 error slug 作 reason）。
 *   - 网络层失败、非 4xx 的 HTTP 错误（5xx 等）→ **throw**，让引擎走指数退避重试，
 *     绝不塞进 rejected —— 那会把可重试的数据丢掉。
 *
 * base 可配置（ADR-016）：默认由 `siteRoot()` 运行时推导（支持子目录部署，见 `core/api/base.ts`）、
 * `VITE_API_BASE` 覆盖。全程相对路径，不写死绝对 path。
 */
import type { SyncTransport, PushResult } from './sync-engine'
import type { OutboxItem } from '../storage/types'
import { API_BASE } from '../api/base'

/** 服务端明确拒收的状态码。其它（尤其 5xx）按可重试处理。 */
const REJECT_STATUS = new Set([400, 409, 413, 422])

export interface FetchTransportOptions {
  /** API 根路径，默认推导自 `siteRoot()`（`http://host/millefiori/api` 等）。
   *  含 `/api/report` 就是 `{base}/report`。显式传 `base` 能覆盖推导。 */
  base?: string
  /** 单条重试次数 —— 网络失败时单条最多尝试的遍数。默认 1（失败即抛给引擎退避） */
  retries?: number
  /** 每遍之间的间隔（ms），默认 200 */
  retryDelayMs?: number
}

export function createFetchTransport(options: FetchTransportOptions = {}): SyncTransport {
  const base = (options.base ?? API_BASE).replace(/\/+$/, '')
  const retries = options.retries ?? 1
  const retryDelayMs = options.retryDelayMs ?? 200

  const url = `${base}/report`

  /**
   * 尝试推送单条。返回 'accepted' | 'rejected'。
   * 网络失败（fetch reject）或非 4xx 状态 → 抛错（调用方按可重试处理）。
   */
  async function pushOne(item: OutboxItem): Promise<'accepted' | { reason: string }> {
    const payload = item.payload as Record<string, unknown>
    const body: Record<string, unknown> = {
      clientId: item.clientId,
      // 上报的 kind 取自 sourceKind（image/video/camera）；cascade 服务端会 slug 化保留
      kind: payload.sourceKind,
    }
    // faces 只在有值时才带（老记录没 faces，不写这个 key）
    if (typeof payload.faces === 'number') body.faces = payload.faces
    if (typeof payload.dominant === 'string') body.top = payload.dominant
    if (typeof payload.confidence === 'number') body.topVal = payload.confidence

    let lastErr: unknown = null
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })

        if (!res.ok) {
          if (REJECT_STATUS.has(res.status)) {
            // 明确拒收：带上服务端 error slug
            let slug = `http ${res.status}`
            try {
              const j = (await res.json()) as { error?: string }
              if (j && typeof j.error === 'string') slug = j.error
            } catch {
              /* 非 JSON 的 4xx，用状态码兜底 */
            }
            return { reason: slug }
          }
          // 5xx 等 → 可重试
          throw new Error(`同步服务端错误：${res.status} ${res.statusText}`)
        }

        const j = (await res.json()) as { ok?: boolean; error?: string }
        if (j && j.ok === true) return 'accepted'
        // ok 不为 true 的 2xx（按理不该出现）→ 拒收，避免无限重试
        return { reason: (j && j.error) || `unexpected ok:false (${res.status})` }
      } catch (err) {
        lastErr = err
        if (attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, retryDelayMs))
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }

  return {
    async push(items: OutboxItem[]): Promise<PushResult> {
      const accepted: string[] = []
      const rejected: Array<{ clientId: string; reason: string }> = []
      for (const item of items) {
        const r = await pushOne(item)
        if (r === 'accepted') accepted.push(item.clientId)
        else rejected.push({ clientId: item.clientId, reason: r.reason })
      }
      return { accepted, rejected }
    },
  }
}
