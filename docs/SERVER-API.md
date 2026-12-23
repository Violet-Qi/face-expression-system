# 千花 2.0 · 后端 API 契约

> 适用版本 **2.0 beta** · 代码在 `server/` · 零 npm 依赖（只用 `node:http` / `node:sqlite` / `node:crypto`）

这份文档是**前后端之间唯一的契约**。目前 `src/` 下还没有 transport 实现（grep 过，没有 `/api/` 也没有 `fetch`），
所以接口形状目前只由本文与 `server/app.mjs` 定义 —— 前端开始写同步时请以本文为准。

---

## 1. 跑起来

```bash
node server/index.mjs                  # 默认 http://127.0.0.1:8400，库在 server/data/app.db
node server/index.mjs 8401             # 位置参数 = 端口
node server/index.mjs --db /tmp/t.db   # 换库（测试必须用临时库）
node server/index.mjs --port 0         # 0 = 系统分配，横幅 READY 行里打印真实端口
```

端口优先级：位置参数 → `--port` → `MF_PORT` → **8400**。
（1.x 线上后端占 8000、dev server 占 8300，所以默认挑 8400。）

启动时会打印一行 `READY http://127.0.0.1:<port>` —— 测试脚本靠它判断就绪，**别改这个格式**。

其他环境变量：

| 变量 | 作用 |
|---|---|
| `MF_DB` | 默认库路径（`--db` 优先） |
| `MF_SECRET` | 覆盖签名密钥（≥16 字符）。不设则用库旁 `secret.key`（0600，首次自动生成） |
| `MF_SECURE_COOKIES=1` | 给 cookie 加 `Secure`。**本机 http 调试不要开**，浏览器会直接丢弃 cookie |

首次启动若库里没有 `role='admin'` 的账号，会自动创建 **`admin` / `admin123`** 并在横幅里提示改密码。
账号存在 **库里**，不是 json 文件。

`node:sqlite` 是 Node 的实验特性。本机 Node v24.21.0 实测**不再打印** ExperimentalWarning（探针 `_headless_exp/_v2_warn_probe.mjs`）；
若在别的机器上看到那条警告，它只是提示、不是错误。刻意没有加 `--no-warnings`。

---

## 2. 认证模型

**一个 cookie：`mf_session`。** 1.x 的学生端 `fes_user` 与管理台 `dsh_admin` 是两套互不相干的账号系统；
2.0 已定「一张 `users` 表 + `role` 字段」，所以只保留一个登录入口、一个 cookie，**判权只看 token 里的 role**。

- 密码：`scryptSync` 加盐，存 `salt:hash`（hex），永不存明文。
- token：`base64url(JSON).base64url(HMAC-SHA256)`，payload 只有 `{uid, role, exp}`。
  自签无状态 → 重启不掉线。但**每个请求仍会回查一次 users 表**：账号被禁用后立刻掉线，不必等 token 过期。
- Cookie 属性：`HttpOnly; SameSite=Lax; Path=/`（`Secure` 由环境决定，见上表）。
- **TTL 按角色分：普通用户 7 天，管理员 8 小时。**

登录失败时，「用户不存在」与「密码错」返回**完全相同**的响应 —— 否则这个接口就是个账号枚举器。

---

## 3. 接口

所有响应都是 JSON，且一律带 `Cache-Control: no-store`。
失败形状统一为 `{ok:false, error:"<slug>"}`。

### 3.1 公开

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | → `{ok:true, version:"2.0 beta", time:<ms>}` |
| POST | `/api/report` | 幂等上报（核心接口，见 3.3） |
| GET | `/api/guest-used?gid=` | → `{ok:true, used:boolean}` |
| POST | `/api/guest-use` | 游客试用门槛，body `{gid}` |
| POST | `/api/user/register` | body `{username, email, password}` |
| POST | `/api/user/login` | body `{username, password}` → 下发 cookie |
| POST | `/api/user/logout` | 清 cookie |
| GET | `/api/whoami` | → `{ok:true, user:{id,username,role}\|null}` |

`user/register` 校验：用户名 2–24 位（字母/数字/下划线/连字符/汉字）、邮箱格式、密码 6–128 位。
**注册出来的角色恒为 `user`** —— 不能自封管理员。重名/重邮箱 → `409`。

### 3.2 管理台（必须 `role === 'admin'`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/me` | 当前管理员 |
| GET | `/api/admin/stats?days=` | 全站聚合 |
| GET | `/api/admin/users` | 账号列表（含 `guest` 一行伪账号） |
| POST | `/api/admin/users` | 建账号，body `{username,email,password,role?}` |
| DELETE | `/api/admin/users` | body `{id}` |
| POST | `/api/admin/users/status` | body `{id, status:'active'\|'disabled'}` |
| GET | `/api/admin/users/detail?id=<id\|guest>&days=` | 单账号聚合 |
| POST | `/api/admin/password` | body `{current, next}` |
| GET | `/api/admin/sessions?page=&size=&kind=` | 会话明细（分页） |
| DELETE | `/api/admin/sessions` | 清空全部会话统计 |
| GET | `/api/admin/export.csv` | 导出 CSV（UTF-8 BOM） |
| POST | `/api/admin/users/password` | 重置任一用户密码，body `{id, password}` |

- 无 cookie → **401**；有 cookie 但 `role !== 'admin'` → **403**。
- 不能删自己、不能禁自己（把最后一个管理员弄没了，这库就再没人能进管理台）。
- **删账号不删它的 sessions**：统计数据不该因为删账号而凭空变小。
  `sessions.user_id` 上也刻意没有外键，正是为了这个。删完该用户的会话归属变成一个不再对应任何账号的整数。
- `days` 夹取 **1..365**，默认 7。

### 3.3 `POST /api/report` —— 幂等上报

```jsonc
{
  "clientId": "uuid-v4",        // 必填，客户端生成，服务端按它去重
  "kind": "image",              // image | video | camera | batch，其他值 slug 化后截断，空则 "unknown"
  "faces": 2,
  "top": "happy",               // 只接受七类之一，否则存 NULL
  "topVal": 0.93,
  "costMs": 412,
  "durMs": 1800,
  "client": "device-name",
  "expr": { "neutral":0.02, "happy":0.93, "sad":0.01, "angry":0.01,
            "fearful":0.01, "disgusted":0.01, "surprised":0.01 }
}
```

响应：

```jsonc
{ "ok": true, "duplicate": false, "id": 12 }   // 首次：真的插入了
{ "ok": true, "duplicate": true,  "id": null } // 重复：幂等成功
```

**重复上报是幂等成功，不是拒收。** 客户端据此把这条从 outbox 删掉。
若写成 `ok:false` / 4xx，客户端会永远重试、本地库永远不收敛。

实现要点（改代码前务必读）：

- 判据是 **`changes`**，不是 `lastInsertRowid`。
  `INSERT OR IGNORE` 被唯一索引挡住时 `changes === 0`，但 `lastInsertRowid` **会回上一个值**而不是 0 —— 实测确认。
- 唯一防线是 `sessions.client_id` 上的**部分唯一索引**。
  ⚠️ SQLite 的 `ALTER TABLE ADD COLUMN` **加不了 UNIQUE**（实测报 `Cannot add a UNIQUE column`），
  所以只能建独立索引：`CREATE UNIQUE INDEX ... ON sessions(client_id) WHERE client_id IS NOT NULL`。
- `changes === 0` 时**绝不写 `expr_items`**，否则表情分布会被重复计数。
- 登录态带上 cookie 才写 `user_id`，否则为 NULL（游客）。

---

## 3.4 契约速查（**机器可读，改动必须同步**）

下面两张表由 `server/test/contract.test.mjs` **直接解析**，用来双向比对「文档 ↔ 实现」。
格式是有约束的（表头固定、字段用反引号包起来），**改格式会让契约测试失败** —— 这是故意的，
因为一份没人校对的文档迟早会和实现分家，而分家时前端是最后一个知道的。

### 3.4.1 成功响应字段

| 接口 | 成功响应字段 |
|---|---|
| `GET /api/health` | `ok` `version` `time` |
| `GET /api/whoami` | `ok` `user` |
| `GET /api/admin/stats` | `ok` `days` `since` `totals` `byKind` `byExpr` `byDay` |
| `GET /api/admin/users/detail` | `ok` `user` `days` `totals` `byKind` `byDay` `byExpr` |
| `POST /api/report` | `ok` `duplicate` `id` |
| `GET /api/admin/sessions` | `ok` `total` `rows` |
| `POST /api/admin/users/password` | `ok` `id` |

### 3.4.2 错误状态码

| 状态码 | 含义 | 典型触发 |
|---|---|---|
| `400` | 请求不合法 | 缺 `clientId`、非法 JSON、密码太短 |
| `401` | 未登录或凭证无效 | 无 cookie 打管理台、密码错、伪造 token |
| `403` | 已登录但权限不足 | `role='user'` 打管理台 |
| `404` | 路径或方法不存在 | 未知路径；本服务不做静态托管 |
| `409` | 资源冲突 | 用户名或邮箱已存在 |
| `413` | 请求体超过 128KB | body 过大 |

---

## 3.5 管理台会话明细 / 导出（隐私红线）

`GET /api/admin/sessions` 与 `GET /api/admin/export.csv` 返回**行级**数据（管理台明细表 / export.csv）。
这是管理台存在的意义，不能没有。但即使是行级，也**绝不返回**单条 session 的这三个键：

- `top_val`   （置信度）
- `cost_ms`   （耗时）
- `client`    （设备名）

明细表的「置信度」「耗时」两列因此显示「—」。约束同样落在查询层
（`server/lib/stats.mjs` 的 `listSessions` / `exportSessionRowsAll`），不是路由层。

`GET /api/admin/export.csv` 的响应体**必须带 UTF-8 BOM**（`EF BB BF`），否则 Excel 打开中文乱码。
响应头：`Content-Type: text/csv; charset=utf-8`，`Content-Disposition: attachment`。

`GET /api/admin/sessions` 分页参数：`page`（默认 1）、`size`（默认 20，上限 100）、`kind`（可选，按 `kind` 过滤）。
响应：`{ok, total, rows:[{id, username, at, kind, faces, top, expr}]}`。

`DELETE /api/admin/sessions` 清空全部会话统计（连同 `expr_items` 级联清除），响应 `{ok, deleted}`。

`POST /api/admin/users/password` 重置任一**其它**用户密码（不能动自己；自己改走 `/api/admin/password`）。
body `{id, password}`，要求 password 6–128 位，响应 `{ok, id}`。

---

## 4. 隐私约束（接口层，不是存储层）

聚合接口（`stats` / `users/detail`）**只返回聚合计数**，不含 sessions 的单条明细。下述三个键不出现在任何聚合响应：

- `top_val`
- `cost_ms`
- `client`

`client` 可以存库，但不对管理台输出。任何接口都不返回图片、人脸特征、姓名、坐标 —— 2.0 根本不存这些。

约束落在**查询层**（`server/lib/stats.mjs`）而不是路由层，理由是：路由层是拼 JSON 的地方，
由它过滤迟早会忘；**查询层拿不到的东西才真的漏不出去**。

对应测试会**递归搜 key 名**来证明这一点（不是全文搜字符串 —— 全文搜会被值里的同名字符串骗过），
并且先断言「库里确实存着 `top_val=0.88` / `cost_ms=654` / `client=SECRET-DEVICE-NAME`」，
否则「接口不含某字段」在空响应上恒真、等于没测。

---

## 5. 数据库

五张表：`users` / `sessions` / `expr_items` / `guest_trials` / `device_settings`。

- 建表建索引一律 `IF NOT EXISTS`，可反复启动。
- 加列走 `PRAGMA table_info` 判断 + `ALTER TABLE ADD COLUMN`。
  ⚠️ 光靠 `CREATE TABLE IF NOT EXISTS` 补不上新列 —— 表已存在时它整句跳过，
  所以必须显式逐列检查（`server/lib/db.mjs` 的 `COLUMNS` 数组）。
- `migrate()` 返回 `{created, addedColumns, addedIndexes}`，供启动横幅和测试断言。

`guest_trials` 的语义是**「只能一次」**，不是 1.x 的「记录最后一次尝试」。
1.x 的 `ON CONFLICT(gid) DO UPDATE SET at=excluded.at` 会每次都放行 —— 照抄会违背用户决定。
这里用 `INSERT OR IGNORE` + `changes === 1` 判定是否首次。

---

## 6. 测试

```bash
node server/test/api.test.mjs
```

纯 Node（`node:assert` + 全局 `fetch`），零框架依赖。自己 spawn 真实服务、用 `os.tmpdir()` 下的临时库，
**不碰 `server/data/app.db`**。输出 `PASS n / FAIL n`，任一 FAIL → 退出码 1。

覆盖 11 个用例：health / 幂等 / 重复上报不重复计表情 / **并发幂等（同一 clientId 同时 5 个）** /
游客门槛 / 注册登录登出全链路 / 越权 403 / 隐私递归搜 key / 老库迁移 / 错误路径（404·400·413）/ 脏值清洗。

子进程输出走**文件描述符**而不是管道：受限模式下 Node 的 `stdio:'pipe'` 可能因命名管道被拒而 EPERM。

### 变异测试（证明断言不是空的）

`_headless_exp/_v2_mutation.mjs` 会把 `server/` 拷到临时目录、施加一处「故意做错」的改动，再看**预期用例是否变红**。
当前 9 个变异体全部被杀死：

| 变异 | 预期变红的用例 |
|---|---|
| 重复上报的 HTTP 响应改成 `ok:false` | 01 幂等 |
| 重复上报时仍回写 `expr_items` | 01 |
| 删掉 `client_id` 部分唯一索引 | 02 并发幂等 |
| 越权回 401 而不是 403 | 05 越权 |
| `stats` 里混进 `top_val` | 06 隐私 |
| 游客门槛改成每次放行 | 03 游客门槛 |
| 迁移不补列 | 07 迁移 |
| 密码校验形同虚设 | 04 注册 |
| 超大 body 时直接掐连接（413 发不出去） | 09 错误路径 |

> 踩过的坑 ①：第一版把「重复上报」的变异打在 `lib/report.mjs` 的 `return {ok:false,...}` 上，结果**变异存活**。
> 原因不是断言弱，而是 `app.mjs` 只看 `r.duplicate`、**从不读 `r.ok`** —— 那次变异根本没改变行为。
> 要验的是 HTTP 层的契约，所以变异必须打在响应体上。
>
> 踩过的坑 ②：`readBody` 超限时若直接 `req.destroy()`，socket 被提前掐掉，**413 根本写不回去**，
> 客户端看到的是 `ECONNRESET` —— 在客户端眼里「体太大」和「服务挂了」长得一模一样。
> 正解是继续把剩余字节**收下并丢掉**（只计数不缓冲），让 413 正常写回；
> 再加一道 8 倍上限的硬闸门兜住恶意客户端。`09` 用例就是这条的回归测试，`M9` 变异体证明它真的会红。

---

## 7. 已知的小事（不影响行为，未改）

- `insertReport()` 的返回值里带 `ok:true`，但**没有任何调用方读它**（`app.mjs` 只读 `duplicate` / `id`）。
  留着是为了让返回形状自解释；哪天要清理可以从这里下手。
- `createApp()` 返回 `{server, currentUser}`，其中 `currentUser` 目前无人使用，是留给测试/后续路由的出口。
