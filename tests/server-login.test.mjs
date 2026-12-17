// tests/server-login.test.mjs —— 无桌面（服务器）环境的登录语义锁
//
// 锁三件事：
//   1. 设备码登录不依赖浏览器：authorize 返回带 user_code 的批准链接，callback 轮询拿到 key
//   2. 本机凭证路径覆盖 Linux(XDG) / macOS / Windows，且支持 ALYSIS_GATEWAY_KEY 环境变量
//   3. type:"api"（粘贴 key）账号的 { key } 字段能被 loader / fetch 正确使用
//
// 全部离线：globalThis.fetch 用桩替换，临时凭证目录建在 tmpdir 下。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AlysisAuthPlugin, _internal } from "../index.mjs"

const KEY = "slk_test_server_key_1234567890"

function stubFetch(handler) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return () => {
    globalThis.fetch = original
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function withEnv(pairs, fn) {
  const saved = {}
  for (const [k, v] of Object.entries(pairs)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test("设备码登录（无需浏览器）在 authorize 就给出带 code 的批准链接", async () => {
  const calls = []
  const restore = stubFetch(async (url, init) => {
    const u = String(url)
    calls.push(u)
    if (u.endsWith("/device-code")) {
      const body = JSON.parse(String(init.body))
      assert.match(body.client_name, /^magpie-alysis-code @ /)
      return jsonResponse({ device_code: "dc-1", user_code: "AB-12", interval: 0.005, expires_in: 900 })
    }
    if (u.endsWith("/device-token")) return jsonResponse({ status: "approved", key: KEY })
    if (u.endsWith("/account-status")) return jsonResponse({ display_name: "Server Tester" })
    throw new Error(`unexpected fetch ${u}`)
  })
  try {
    const plugin = await AlysisAuthPlugin({ client: {} })
    const method = plugin.auth.methods.find((m) => /无需浏览器/.test(m.label))
    assert.ok(method, "必须提供设备码（无需浏览器）登录方式")

    const flow = await method.authorize(undefined, {})
    assert.equal(flow.url, "https://alysiscode.com/activate?code=AB-12")
    assert.match(flow.instructions, /AB-12/)
    assert.equal(flow.opened, true, "服务器上不要让 magpie 尝试打开浏览器")
    assert.equal(typeof flow.callback, "function")

    const result = await flow.callback(undefined, {})
    assert.equal(result.type, "success")
    assert.equal(result.access, KEY)
    assert.equal(result.refresh, KEY)
    assert.equal(result.accountId, "Server Tester")
    assert.equal(typeof result.uid, "string")
    assert.ok(calls[0].endsWith("/device-code"))
  } finally {
    restore()
  }
})

test("设备码（无需浏览器）在 callback 收到取消信号时能结束", async () => {
  const restore = stubFetch(async (url) => {
    if (String(url).endsWith("/device-code")) {
      return jsonResponse({ device_code: "dc-2", user_code: "CD-34", interval: 0.005, expires_in: 900 })
    }
    return jsonResponse({ status: "pending" })
  })
  try {
    const plugin = await AlysisAuthPlugin({ client: {} })
    const method = plugin.auth.methods.find((m) => /无需浏览器/.test(m.label))
    const flow = await method.authorize(undefined, {})
    const ctl = new AbortController()
    ctl.abort()
    const result = await flow.callback(undefined, { signal: ctl.signal })
    assert.equal(result.type, "failed")
    assert.match(result.error, /取消/)
  } finally {
    restore()
  }
})

test("粘贴 key 方式存在，且 type 是 api", async () => {
  const plugin = await AlysisAuthPlugin({ client: {} })
  const method = plugin.auth.methods.find((m) => m.type === "api")
  assert.ok(method, "必须提供粘贴 slk_ key 的 api 登录方式")
  assert.match(method.placeholder, /^slk_/)
})

test("readLocalAlysisKey：支持 ALYSIS_GATEWAY_KEY 环境变量", () => {
  withEnv({ ALYSIS_GATEWAY_KEY: KEY }, () => {
    const found = _internal.readLocalAlysisKey()
    assert.deepEqual(found, { key: KEY, file: "env:ALYSIS_GATEWAY_KEY" })
  })
})

test("readLocalAlysisKey：读取 Linux XDG 路径下的 credentials.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "alysis-xdg-"))
  mkdirSync(join(dir, "alysis"), { recursive: true })
  writeFileSync(join(dir, "alysis", "credentials.json"), JSON.stringify({ profile_keys: { alysis: KEY } }))
  const env = { ALYSIS_GATEWAY_KEY: undefined, ALYSIS_CREDENTIALS_FILE: undefined, ALYSIS_CONFIG_DIR: undefined, XDG_CONFIG_HOME: dir }
  // os.homedir() 可能也碰巧有凭证：这里只看是否命中我们造的 XDG 文件
  const found = withEnv(env, () => _internal.readLocalAlysisKey())
  assert.equal(found?.key, KEY)
  assert.equal(found?.file, join(dir, "alysis", "credentials.json"))
})

test("readLocalAlysisKey：支持 ALYSIS_CREDENTIALS_FILE 显式路径", () => {
  const dir = mkdtempSync(join(tmpdir(), "alysis-file-"))
  const file = join(dir, "creds.json")
  writeFileSync(file, JSON.stringify({ profile_keys: { alysis: KEY } }))
  const env = { ALYSIS_GATEWAY_KEY: undefined, ALYSIS_CREDENTIALS_FILE: file, XDG_CONFIG_HOME: join(dir, "none") }
  const found = withEnv(env, () => _internal.readLocalAlysisKey())
  assert.deepEqual(found, { key: KEY, file })
})

test("type:api 账号（auth.key）能被 loader / fetch 使用", async () => {
  const seen = []
  const restore = stubFetch(async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers })
    return jsonResponse({ ok: true })
  })
  try {
    const plugin = await AlysisAuthPlugin({ client: {} })
    const auth = { type: "api", key: KEY }
    const out = await plugin.auth.loader(async () => auth, { id: "alysis" })
    assert.equal(out.apiKey, KEY)
    await out.fetch("https://example.test/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].headers.authorization, `Bearer ${KEY}`)
  } finally {
    restore()
  }
})

test("loader fetch：Anthropic cache_control 的 1h ttl 被降到默认 5 分钟再发上游", async () => {
  let forwarded = null
  const restore = stubFetch(async (url, init) => {
    forwarded = { url: String(url), body: JSON.parse(String(init.body)), headers: init.headers }
    return jsonResponse({ ok: true })
  })
  try {
    const plugin = await AlysisAuthPlugin({ client: {} })
    const out = await plugin.auth.loader(async () => ({ type: "oauth", access: KEY }), { id: "alysis" })
    const body = JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 8,
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "5m" } }] }],
    })
    await out.fetch("https://example.test/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(body.length) },
      body,
    })
    assert.equal(forwarded.body.system[0].cache_control.ttl, undefined)
    assert.equal(forwarded.body.messages[0].content[0].cache_control.ttl, "5m")
    assert.equal(forwarded.headers["content-length"], undefined, "旧 content-length 不能带上")
  } finally {
    restore()
  }
})

test("type:api 账号也会走上游 /models 目录（而不是直接退回静态表）", async () => {
  const restore = stubFetch(async () =>
    jsonResponse({ object: "list", data: [{ id: "deepseek-flash", name: "DeepSeek", context_length: 1000000, supports_vision: true }] }),
  )
  try {
    const plugin = await AlysisAuthPlugin({ client: {} })
    const models = await plugin.provider.models({}, { auth: { type: "api", key: KEY } })
    assert.ok(models["deepseek-flash"], "应返回上游目录里的模型")
    assert.equal(models["deepseek-flash"].api.url, _internal.BASE)
    // 上游只给了 deepseek-flash：静态表的其它模型不应被混进来
    assert.equal(models["gpt-6-luna"], undefined)
  } finally {
    restore()
  }
})
