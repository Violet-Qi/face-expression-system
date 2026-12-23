/**
 * 千花 Millefiori 2.0 —— API 服务启动入口
 *
 * 用法：
 *   node server/index.mjs                 # 默认 8400 端口，库在 server/data/app.db
 *   node server/index.mjs 8401            # 位置参数 = 端口（任务卡规定 argv[2] 优先）
 *   node server/index.mjs --db /tmp/t.db  # 换库（测试必须用临时库）
 *   node server/index.mjs --port 0        # 0 = 让系统分配空闲端口，横幅里会打印真实端口
 *
 * 为什么默认 8400：1.x 的线上后端占着 8000、dev server 占着 8300。
 * 挑一个没人用的端口，比事后去查「为什么本机起不来」便宜得多。
 *
 * 只提供 `/api/*`。静态文件归 Nginx（线上 Nginx 供静态、`/api/` 反代到这里）。
 */

import { fileURLToPath } from 'node:url'
import { openDb, migrate, closeDb } from './lib/db.mjs'
import { hashPassword, loadSecret } from './lib/auth.mjs'
import { createApp, VERSION } from './app.mjs'

/* ── 参数 ────────────────────────────────────────────────────── */

/** 宽容地解析 `--k v` 与 `--k=v` 两种写法。 */
function readFlag(argv, name, fallback = null) {
  const eq = `--${name}=`
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === `--${name}`) return argv[i + 1] ?? fallback
    if (a.startsWith(eq)) return a.slice(eq.length)
  }
  return fallback
}

function resolveConfig(argv) {
  const positional = argv[2] && !argv[2].startsWith('-') ? argv[2] : null
  const positionalPort = positional && /^\d+$/.test(positional) ? Number(positional) : null

  // 端口优先级：位置参数 → --port → MF_PORT → 8400（任务卡：argv[2] 优先）
  const rawPort = positionalPort ?? readFlag(argv, 'port') ?? process.env.MF_PORT ?? 8400
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${rawPort}`)
  }

  const dbPath =
    readFlag(argv, 'db', process.env.MF_DB || null) || fileURLToPath(new URL('./data/app.db', import.meta.url))

  // Secure 由环境决定：本机 http 调试带上它浏览器会丢 cookie（见 auth.mjs 注释）。
  const secureCookies = process.env.MF_SECURE_COOKIES === '1' || argv.includes('--secure-cookies')

  return { port, dbPath, secureCookies }
}

/* ── 启动 ────────────────────────────────────────────────────── */

/**
 * 确保库里有一个能进管理台的管理员。
 *
 * ── 为什么不能只 `INSERT OR IGNORE 'admin'`（2026-12-18 共享库改造）──────
 * 共享 1.x 库时，users 表里可能**已经有一个叫 admin 的普通用户**（1.x 的人自己注册的，
 * role 补列后默认 'user'）。那时 `INSERT OR IGNORE 'admin'` 会被 UNIQUE 静默吞掉 ⇒
 * 2.0 管理台**一个管理员都没有**，谁也都登不进去。这是个真实的产品事故，不是理论。
 *
 * 规则（用户定的口径）：
 *   · username='admin' 不存在 → 建 admin（老行为）。
 *   · username='admin' 存在且 role='admin' → 什么都不做，也不谎报「已创建」。
 *   · username='admin' 存在但 role≠'admin' → **不抢名**（那是别人的账号），
 *     改建 `mf-admin` 作为管理员；横幅如实打印到底建了哪个。
 *
 * 并发：SELECT 只用来**选名字**，真正的原子性仍由 `INSERT OR IGNORE` + username 唯一约束保证。
 * 两个进程同时冷启时：都 SELECT 到同一结论 → 选同一个名字 → INSERT OR IGNORE，一个 changes=1
 * （才返回给横幅）、一个 changes=0（不返回）。不抢名、不崩、横幅不骗人（沿用上一轮的实测结论）。
 *
 * @returns {{username:string, password:string}|null} 这次真的新建了才返回凭据给横幅，否则 null
 */
function ensureDefaultAdmin(db) {
  const DEFAULT_PASS = 'admin123'
  const existing = db.prepare("SELECT role FROM users WHERE username = 'admin'").get()
  let username = 'admin'
  if (existing) {
    if (String(existing.role) === 'admin') return null // 已有管理员占着 admin 名，什么都不做
    username = 'mf-admin' // admin 被普通用户占着 → 不抢名，另建管理员
  }
  const info = db
    .prepare(
      'INSERT OR IGNORE INTO users (username, email, pass_hash, role, created_at, last_login_at, status) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    )
    .run(username, '', hashPassword(DEFAULT_PASS), 'admin', Date.now(), 'active')
  return info.changes > 0 ? { username, password: DEFAULT_PASS } : null
}

function banner({ port, dbPath, migration, createdAdmin, secureCookies }) {
  const lines = [
    '',
    '  千花 Millefiori 2.0 beta · API 服务',
    `  版本 ${VERSION}   监听 http://127.0.0.1:${port}`,
    `  数据库 ${dbPath}`,
  ]
  if (migration.created.length) lines.push(`  新建表 ${migration.created.join(', ')}`)
  if (migration.addedColumns.length) lines.push(`  补列 ${migration.addedColumns.join(', ')}`)
  if (migration.addedIndexes) lines.push(`  新建索引 ${migration.addedIndexes} 条`)
  if (secureCookies) lines.push('  Cookie 带 Secure（需 HTTPS）')
  lines.push('')
  lines.push('  ℹ 关于 node:sqlite：部分 Node 24 早期构建会打印')
  lines.push('    `ExperimentalWarning: SQLite is an experimental feature`。本机 Node v24.21.0')
  lines.push('    实测**不再打印**（探针见 _headless_exp/_v2_warn_probe.mjs）。若在别的机器上出现，')
  lines.push('    它只是提示、不是错误；但也没有加 --no-warnings —— 把警告一律吞掉，')
  lines.push('    会让将来真正的弃用警告一起消失。')
  if (createdAdmin) {
    lines.push('')
    lines.push(`  ⚠ 已创建默认管理员 ${createdAdmin.username} / ${createdAdmin.password}`)
    lines.push('    请立刻登录管理台改掉密码（POST /api/admin/password）。')
  }
  lines.push('')
  // 这一行是给测试脚本用的就绪信号，别改格式。
  lines.push(`READY http://127.0.0.1:${port}`)
  lines.push('')
  return lines.join('\n')
}

function main() {
  let config
  try {
    config = resolveConfig(process.argv)
  } catch (err) {
    process.stderr.write(`参数错误：${err.message}\n`)
    process.exit(1)
  }

  const db = openDb(config.dbPath)
  const migration = migrate(db)
  const secret = loadSecret(config.dbPath)
  const createdAdmin = ensureDefaultAdmin(db)

  const { server } = createApp({ db, secret, secureCookies: config.secureCookies })

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      process.stderr.write(`端口 ${config.port} 已被占用。换一个：node server/index.mjs 8401\n`)
      closeDb(db)
      process.exit(1)
    }
    throw err
  })

  server.listen(config.port, '127.0.0.1', () => {
    const actual = server.address().port
    process.stdout.write(banner({ ...config, port: actual, migration, createdAdmin }))
  })

  let closing = false
  const shutdown = (sig) => {
    if (closing) return
    closing = true
    process.stdout.write(`\n收到 ${sig}，正在关闭…\n`)
    server.close(() => {
      closeDb(db)
      process.exit(0)
    })
    // 有长连接挂着时 server.close 会一直等 —— 给 3 秒兜底
    setTimeout(() => {
      closeDb(db)
      process.exit(0)
    }, 3000).unref()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main()
