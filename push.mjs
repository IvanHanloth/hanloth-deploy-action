#!/usr/bin/env node
// 发布客户端：把构建产物推到托管平台。零依赖，GitHub Actions 和本机都能直接运行。
//
// GitHub Actions：uses: IvanHanloth/hanloth-deploy-action@v1，参数通过 INPUT_* 环境变量传入。
// 本机：node push.mjs --server https://deploy.example.cn --site my-site --token hpd_xxx --dir dist
//
// 流程：计算每个文件的 SHA-256 → 问平台缺哪些 → 只上传缺的（br 压缩）→ 提交清单，原子切换。

import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import zlib from "node:zlib"
import { promisify } from "node:util"

const brotli = promisify(zlib.brotliCompress)

// 本客户端实现的发布协议版本，必须和平台 /api/health 返回的 deploy_protocol 一致
const PROTOCOL = 1

function readOptions() {
  const args = process.argv.slice(2)
  const flag = (name) => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : undefined
  }
  const input = (name) => process.env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`]?.trim() || undefined
  const get = (name, def) => flag(name) ?? input(name) ?? def
  const opts = {
    server: get("server"),
    site: get("site"),
    token: get("token") ?? process.env.PLATFORM_TOKEN,
    dir: get("dir", "dist"),
    exclude: (get("exclude", "") ?? "").split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean),
    message: get("message") ?? process.env.GITHUB_EVENT_HEAD_COMMIT_MESSAGE ?? "",
    commit: get("commit") ?? process.env.GITHUB_SHA ?? "",
    concurrency: Number(get("concurrency", "6")),
  }
  for (const k of ["server", "site", "token"]) {
    if (!opts[k]) fail(`缺少参数 ${k}`)
  }
  opts.server = opts.server.replace(/\/+$/, "")
  return opts
}

function fail(msg) {
  console.error(`::error::${msg}`)
  process.exit(1)
}

// 和平台一致的通配符：** 任意层级，* 一层内任意字符
function globToRegExp(glob) {
  const g = glob.startsWith("/") ? glob : `/${glob}`
  let re = "^"
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === "*") {
      if (g[i + 1] === "*") {
        re += ".*"
        i++
      } else re += "[^/]*"
    } else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(re + "$")
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return walk(p)
    return e.isFile() ? [p] : []
  })
}

async function call(opts, method, action, body, headers = {}) {
  const url = `${opts.server}/api/deploy/${encodeURIComponent(opts.site)}/${action}`
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        body,
        headers: { authorization: `Bearer ${opts.token}`, ...headers },
        signal: AbortSignal.timeout(10 * 60 * 1000),
      })
      const text = await res.text()
      if (res.ok) {
        if (!text) return {}
        try {
          return JSON.parse(text)
        } catch {
          // 平台只返回 JSON；返回网页说明被中间的 WAF / 反向代理拦截了（宝塔 WAF 会用 200 返回拦截页）
          const err = new Error(`服务器返回的不是平台的响应，可能被宝塔 WAF 或反向代理拦截：${text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)}`)
          err.fatal = true
          throw err
        }
      }
      const err = new Error(`${res.status} ${(() => { try { return JSON.parse(text).error } catch { return text } })()}`)
      err.fatal = res.status < 500 && res.status !== 408 && res.status !== 429
      throw err
    } catch (e) {
      if (e.fatal || attempt >= 4) throw e
      const wait = 1000 * 2 ** attempt
      console.log(`  请求失败（${e.message}），${wait / 1000} 秒后重试`)
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}

// 发布前确认平台在线、没被 WAF 拦截、协议版本兼容。老版本平台没有 deploy_protocol 字段，按协议 1 处理。
async function checkPlatform(opts) {
  let res, text
  try {
    res = await fetch(`${opts.server}/api/health`, { signal: AbortSignal.timeout(30000) })
    text = await res.text()
  } catch (e) {
    fail(`连不上平台 ${opts.server}：${e.message}`)
  }
  let info
  try {
    info = JSON.parse(text)
  } catch {
    fail(`${opts.server}/api/health 返回的不是平台的响应（HTTP ${res.status}），地址是否正确？是否被 WAF 或反向代理拦截？`)
  }
  const p = info.deploy_protocol ?? 1
  if (p !== PROTOCOL) {
    fail(p > PROTOCOL
      ? `平台（${info.version}）使用发布协议 ${p}，这个 Action 只支持 ${PROTOCOL}，请升级 Action 版本`
      : `平台（${info.version}）使用发布协议 ${p}，这个 Action 需要 ${PROTOCOL}，请升级平台`)
  }
  console.log(`平台 ${info.version ?? "未知版本"}，发布协议 ${p}`)
}

async function main() {
  const opts = readOptions()
  await checkPlatform(opts)
  const t0 = Date.now()
  if (!fs.existsSync(opts.dir) || !fs.statSync(opts.dir).isDirectory()) fail(`目录不存在: ${opts.dir}`)
  const excludes = opts.exclude.map(globToRegExp)

  const files = {}
  const byHash = new Map()
  let total = 0
  for (const f of walk(opts.dir)) {
    const rel = "/" + path.relative(opts.dir, f).split(path.sep).join("/")
    if (excludes.some((re) => re.test(rel))) continue
    const buf = fs.readFileSync(f)
    const hash = crypto.createHash("sha256").update(buf).digest("hex")
    files[rel] = { h: hash, s: buf.length }
    byHash.set(hash, f)
    total += buf.length
  }
  const count = Object.keys(files).length
  if (count === 0) fail("没有可发布的文件")
  console.log(`共 ${count} 个文件，${(total / 1048576).toFixed(2)} MB`)

  const { missing } = await call(opts, "POST", "plan", JSON.stringify({ files }), { "content-type": "application/json" })
  console.log(`需要上传 ${missing.length} 个文件`)

  let sent = 0
  let done = 0
  const queue = [...missing]
  await Promise.all(
    Array.from({ length: Math.max(1, opts.concurrency) }, async () => {
      for (let hash; (hash = queue.pop()); ) {
        const raw = fs.readFileSync(byHash.get(hash))
        const quality = raw.length > 5e6 ? 5 : 9
        const z = await brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
        const useBr = z.length < raw.length * 0.9
        await call(opts, "PUT", `blob/${hash}`, useBr ? z : raw, useBr ? { "content-encoding": "br" } : {})
        sent += useBr ? z.length : raw.length
        done++
        if (done % 50 === 0 || done === missing.length) console.log(`  已上传 ${done}/${missing.length}`)
      }
    }),
  )

  const res = await call(
    opts,
    "POST",
    "commit",
    JSON.stringify({ files, commit: opts.commit, message: opts.message.split("\n")[0].slice(0, 500), uploaded: missing.length }),
    { "content-type": "application/json" },
  )
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  console.log(`发布完成：版本 ${res.release}，变化 ${res.changed.length} 个文件，实际传输 ${(sent / 1048576).toFixed(2)} MB，用时 ${secs} 秒`)

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `release=${res.release}\nchanged=${res.changed.length}\n`)
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### 已发布到 ${opts.site}\n\n| 版本 | 文件 | 上传 | 变化 | 传输 | 用时 |\n|---|---|---|---|---|---|\n| \`${res.release}\` | ${count} | ${missing.length} | ${res.changed.length} | ${(sent / 1048576).toFixed(2)} MB | ${secs} s |\n`,
    )
  }
}

main().catch((e) => fail(`发布失败: ${e.message}`))
