import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createUiLoginToken, revokeUserUiSessions, UI_SESSION_COOKIE } from '../src/access.ts'
import { createNodeRuntime, validateNodeBootConfig } from '../src/runtime-node/server.ts'

const UI_HOST = 'agent.example.com:8443'
const SESSION_SECRET = 'a'.repeat(64)
const SIGNING_SECRET = 'test-slack-signing-secret'
const USER = 'UOWNER'

function config(dataDir?: string): Record<string, string | undefined> {
  return {
    DATA_DIR: dataDir,
    SANDBOX_CALLBACK_ORIGIN: 'http://127.0.0.1:8521',
    WORKER_URL: 'https://worker.example.com',
    UI_AUTH_MODE: 'tailscale',
    UI_HOST,
    UI_SESSION_SECRET: SESSION_SECRET,
    ALLOWED_SLACK_USERS: USER,
    SLACK_SIGNING_SECRET: SIGNING_SECRET,
    SLACK_BOT_TOKEN: 'test-bot-token',
    CALLBACK_SECRET: 'test-callback-secret',
  }
}

function bootConfig() {
  return { ...config(), SANDBOX_CALLBACK_ORIGIN: 'https://callback.example.com' }
}

test('Node boot validation rejects invalid origins and incomplete Tailscale auth', () => {
  assert.doesNotThrow(() => validateNodeBootConfig(bootConfig()))
  for (const value of [undefined, '', 'not-a-url', 'https://callback.example.com/path', UI_HOST]) {
    assert.throws(() => validateNodeBootConfig({ ...bootConfig(), SANDBOX_CALLBACK_ORIGIN: value }), /SANDBOX_CALLBACK_ORIGIN/)
  }
  for (const value of [undefined, '', 'http://worker.example.com', 'not-a-url', `https://${UI_HOST}`]) {
    assert.throws(() => validateNodeBootConfig({ ...bootConfig(), WORKER_URL: value }), /WORKER_URL/)
  }
  assert.throws(() => validateNodeBootConfig({ ...bootConfig(), UI_HOST: undefined }), /UI_HOST/)
  assert.throws(() => validateNodeBootConfig({ ...bootConfig(), UI_HOST: 'localhost' }), /UI_HOST/)
  for (const value of [undefined, '', 'abc', 'a'.repeat(63), 'z'.repeat(64)]) {
    assert.throws(() => validateNodeBootConfig({ ...bootConfig(), UI_SESSION_SECRET: value }), /UI_SESSION_SECRET/)
  }
})

interface TestResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

function call(opts: {
  socketPath?: string
  port?: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
}): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...(opts.socketPath ? { socketPath: opts.socketPath } : { host: '127.0.0.1', port: opts.port }),
        path: opts.path,
        method: opts.method || 'GET',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }))
      },
    )
    req.on('error', reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

function uiCall(socketPath: string, path: string, cookie?: string, host = UI_HOST) {
  return call({ socketPath, path, headers: { host, ...(cookie ? { cookie } : {}) } })
}

function slackHeaders(body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', SIGNING_SECRET).update(`v0:${timestamp}:${body}`).digest('hex')
  return {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature': `v0=${signature}`,
  }
}

test('Node runtime isolates listeners, preserves Slack bodies, and drains background work on close', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-runtime-'))
  const sockDir = join(dir, 'sock-dir')
  mkdirSync(sockDir, { mode: 0o755 })
  chmodSync(sockDir, 0o755)
  let runtime: Awaited<ReturnType<typeof createNodeRuntime>> | null = await createNodeRuntime(config(dir), {
    allowLoopback: true,
    uiSocketPath: join(sockDir, 'ui.sock'),
    sandboxListen: { host: '127.0.0.1', port: 0 },
    webhookListen: { host: '127.0.0.1', port: 0 },
    enableCron: false,
  })
  const originalFetch = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = originalFetch
    if (runtime) await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const active = runtime!
  const socket = active.addresses.uiSocketPath
  assert.equal(statSync(dirname(socket)).mode & 0o777, 0o700)
  assert.equal(statSync(socket).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'slack-agent.sqlite')).mode & 0o777, 0o600)

  const root = await uiCall(socket, '/')
  assert.equal(root.status, 403)
  assert.equal(root.headers.location, undefined)
  assert.equal((await uiCall(socket, '/ui/')).status, 403)
  assert.equal((await uiCall(socket, '/ui/', undefined, 'wrong.example.com')).status, 421)
  assert.equal(
    (await call({ socketPath: socket, path: '/ui/', headers: { host: 'localhost', 'x-forwarded-host': UI_HOST, 'x-forwarded-proto': 'https' } })).status,
    403,
  )
  assert.equal(
    (await call({ socketPath: socket, path: '/ui/', headers: { host: 'localhost', 'x-forwarded-host': 'wrong.example.com', 'x-forwarded-proto': 'https' } })).status,
    421,
  )
  assert.equal(
    (await call({ socketPath: socket, path: '/ui/', headers: { host: 'localhost', 'x-forwarded-host': UI_HOST, 'x-forwarded-proto': 'http' } })).status,
    421,
  )

  const login = await createUiLoginToken(active.env, USER)
  assert.ok(login)
  const redeemed = await uiCall(socket, `/ui/auth?t=${login.token}`)
  assert.equal(redeemed.status, 302)
  assert.equal(redeemed.headers.location, '/ui/')
  const setCookie = redeemed.headers['set-cookie']?.[0]
  assert.ok(setCookie)
  assert.match(setCookie, new RegExp(`^${UI_SESSION_COOKIE}=[^;]+`))
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /Secure/)
  assert.match(setCookie, /SameSite=Lax/)
  const cookie = setCookie.split(';')[0]
  const me = await uiCall(socket, '/ui/api/me', cookie)
  assert.equal(me.status, 200)
  assert.equal(JSON.parse(me.body.toString()).email, `slack:${USER}`)
  assert.equal(await revokeUserUiSessions(active.env, USER), 1)
  assert.equal((await uiCall(socket, '/ui/api/me', cookie)).status, 403)

  const webhook = active.addresses.webhookPort
  assert.equal((await call({ port: webhook, path: '/' })).status, 200)
  assert.equal((await call({ port: webhook, path: '/ui/' })).status, 404)
  assert.equal((await call({ port: webhook, path: '/sandbox/callback', method: 'POST', body: '{}' })).status, 404)
  const challenge = JSON.stringify({ type: 'url_verification', challenge: 'raw body © challenge' })
  const verified = await call({ port: webhook, path: '/slack/events', method: 'POST', headers: slackHeaders(challenge), body: challenge })
  assert.equal(verified.status, 200)
  assert.deepEqual(JSON.parse(verified.body.toString()), { challenge: 'raw body © challenge' })

  const sandbox = active.addresses.sandboxPort
  const oversized = await call({
    port: webhook,
    path: '/slack/events',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(11 * 1024 * 1024) },
    body: '{}',
  })
  assert.equal(oversized.status, 413)
  const chunkedOversized = await call({
    port: webhook,
    path: '/slack/events',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: Buffer.alloc(10 * 1024 * 1024 + 64, 'a'),
  })
  assert.equal(chunkedOversized.status, 413)
  assert.equal((await call({ port: sandbox, path: '/ui/' })).status, 404)
  assert.equal((await call({ port: sandbox, path: '/ui/' })).status, 404)
  assert.equal((await call({ port: sandbox, path: '/slack/events', method: 'POST', body: '{}' })).status, 404)
  const callback = await call({
    port: sandbox,
    path: '/sandbox/callback',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(callback.status, 400)
  assert.match(callback.body.toString(), /missing turnId/)

  let releaseFetch!: () => void
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve
  })
  let markFetchStarted!: () => void
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve
  })
  globalThis.fetch = (async () => {
    markFetchStarted()
    await fetchGate
    return Response.json({ ok: true })
  }) as typeof fetch
  const homeEvent = JSON.stringify({
    type: 'event_callback',
    event: { type: 'app_home_opened', tab: 'home', user: USER, channel: 'DOWNER', ts: '1761800000.000001' },
  })
  assert.equal((await call({ port: webhook, path: '/slack/events', method: 'POST', headers: slackHeaders(homeEvent), body: homeEvent })).status, 200)
  await fetchStarted
  let closed = false
  const closing = active.close().then(() => {
    closed = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(closed, false, 'close waits for waitUntil work')
  releaseFetch()
  await closing
  assert.equal(closed, true)
  runtime = null
  globalThis.fetch = originalFetch
})

test('local thread alarms survive a runtime restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-alarm-'))
  let runtime: Awaited<ReturnType<typeof createNodeRuntime>> | null = null
  const listen = {
    allowLoopback: true,
    uiSocketPath: join(dir, 'ui.sock'),
    sandboxListen: { host: '127.0.0.1', port: 0 },
    webhookListen: { host: '127.0.0.1', port: 0 },
    enableCron: false,
  }
  t.after(async () => {
    if (runtime) await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  })

  runtime = await createNodeRuntime(config(dir), listen)
  const channel = 'CALARM'
  const threadTs = '1761800000.123456'
  const accepted = await runtime.env.LOCAL_THREADS!.get(channel, threadTs).accept(
    channel,
    threadTs,
    'https://worker.example.com',
    { ts: threadTs, user: USER, text: 'hello' },
    true,
  )
  assert.equal(accepted.action, 'start')
  const alarm = await runtime.env.DB.prepare('SELECT alarm_at FROM thread_states WHERE thread_key = ?').bind(`${channel}:${threadTs}`).first<{ alarm_at: number | null }>()
  assert.ok(alarm?.alarm_at)
  await runtime.close()
  runtime = null

  runtime = await createNodeRuntime(config(dir), listen)
  const restored = await runtime.env.DB.prepare('SELECT alarm_at FROM thread_states WHERE thread_key = ?').bind(`${channel}:${threadTs}`).first<{ alarm_at: number | null }>()
  assert.equal(restored?.alarm_at, alarm?.alarm_at)
})
