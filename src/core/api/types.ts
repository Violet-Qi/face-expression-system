/**
 * `/api/*` 的响应形状 —— 只放类型，不放逻辑。
 *
 * 来源：`docs/SERVER-API.md` §3.4.1（成功响应字段）与 §3.4.2（错误状态码）。
 * 那份文档的这两张表由 `server/test/contract.test.mjs` **直接解析**做双向比对，
 * 所以字段名以它为准，别在这里自行改名。
 */

/**
 * 统一失败形状：`{ok:false, error:"<slug>"}`（SERVER-API §3 开头）。
 *
 * ⚠️ **不是所有 `ok:false` 都长这样**：`POST /api/guest-use` 的「已用过」
 * 回的是 `{ok:false, reason:'used', used:true}`，**没有 `error` 键**。
 * 那个接口因此不走 `ok:false → 抛错` 的统一路径（见 `account.ts` 的
 * `consumeGuestTrial`），否则界面会把「你需要登录」显示成「出错了」。
 */
export interface ApiFailure {
  ok: false
  /** 失败 slug，如 `invalid credentials` / `username exists` */
  error: string
}

/** 联合类型：每个具体接口的成功形状见调用处的泛型参数 */
export type ApiResult = { ok: true } | ApiFailure
