import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { pathToFileURL } from 'node:url'
import { isValidSessionSecret } from '../access.ts'
import { fetchApp, runScheduled, type AppExecutionContext, type ListenerKind } from '../app.ts'
import { maxConcurrentAgyTurns, type Env } from '../env.ts'
import { gcStoppedContainers } from '../sandbox-docker.ts'
import { canonicalUiOrigin, uiOrigin, validateSandboxCallbackOrigin, workerOrigin } from '../ui.ts'
import { AgySlotPool } from './agy-slots.ts'
import { createFsR2 } from './fs-r2.ts'
import { TurnJobQueue } from './queue.ts'
import { openSqliteD1 } from './sqlite-d1.ts'
import { createLocalThreadStore } from './thread-store.ts'

export interface ValidateBootOpts {
  allowLoopback?: boolean
}

export function validateNodeBootConfig(rawEnv: Record<string, string | undefined>, opts?: ValidateBootOpts) {
  const canonicalUi = canonicalUiOrigin(rawEnv)
  const sandboxOrigin = validateSandboxCallbackOrigin(rawEnv.SANDBOX_CALLBACK_ORIGIN, canonicalUi, opts)
  if (!sandboxOrigin) throw new Error('SANDBOX_CALLBACK_ORIGIN must be a valid callback origin and must not be the UI origin.')
  const publicWorkerOrigin = workerOrigin(rawEnv)
  if (!publicWorkerOrigin) throw new Error('WORKER_URL must be a valid HTTPS origin and must not be the UI origin.')
  if (rawEnv.UI_AUTH_MODE === 'tailscale') {
    if (!canonicalUi) throw new Error('UI_HOST must be a valid Tailscale UI host.')
    if (!isValidSessionSecret(rawEnv.UI_SESSION_SECRET)) throw new Error('UI_SESSION_SECRET must contain at least 64 hexadecimal characters.')
  }
  return { sandboxOrigin, workerOrigin: publicWorkerOrigin, uiOrigin: uiOrigin(rawEnv) ?? canonicalUi }
}

export async function pruneExpiredUiAuth(db: D1Database, now: number) {
  await db.prepare('DELETE FROM ui_login_tokens WHERE expires_at <= ?').bind(now).run()
  await db.prepare('DELETE FROM ui_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)').bind(now, now - 86_400_000).run()
  await db.prepare("DELETE FROM turn_jobs WHERE status = 'failed' AND updated_at <= ?").bind(now - 7 * 86_400_000).run()
}

interface NodeRuntimeOpts extends ValidateBootOpts {
  uiSocketPath?: string
  sandboxListen?: { host: string; port: number }
  webhookListen?: { host: string; port: number }
  enableCron?: boolean
  onListenError?: (err: unknown, listener: Exclude<ListenerKind, 'all'>) => void
}

export async function createNodeRuntime(rawEnv: Record<string, string | undefined>, opts?: NodeRuntimeOpts) {
  const validated = validateNodeBootConfig(rawEnv, opts)
  const dataDir = resolve(rawEnv.DATA_DIR || join(process.cwd(), '.slack-agent-data'))
  const sqlite = openSqliteD1(join(dataDir, 'slack-agent.sqlite'))
  const transcripts = createFsR2(join(dataDir, 'transcripts'))
  const queue = new TurnJobQueue(sqlite.raw)
  const agySlots = new AgySlotPool(maxConcurrentAgyTurns(rawEnv))
  const waitUntilSet = new Set<Promise<unknown>>()
  const servers: Server[] = []
  let env!: Env
  const threads = createLocalThreadStore(sqlite.raw, () => env, {
    onError: (err) => console.error('local thread alarm failed:', err),
  })
  const uiSocketPath = opts?.uiSocketPath || rawEnv.UI_SOCKET_PATH || '/run/user/1000/slack-agent/ui.sock'
  let uiSocketCreated = false
  let cronTimer: NodeJS.Timeout | undefined
  let cleanupTimer: NodeJS.Timeout | undefined
  let closePromise: Promise<void> | undefined

  const ctx: AppExecutionContext = {
    waitUntil(promise: Promise<unknown>) {
      const tracked = promise
        .catch((err) => console.error('background task failed:', err))
        .finally(() => waitUntilSet.delete(tracked))
      waitUntilSet.add(tracked)
    },
  }

  env = {
    ...rawEnv,
    RUNTIME: 'node',
    DATA_DIR: dataDir,
    DB: sqlite.db,
    TRANSCRIPTS: transcripts,
    TURNS: queue,
    LOCAL_THREADS: threads,
    AGY_SLOTS: agySlots,
    MAX_TURN_MINUTES: rawEnv.MAX_TURN_MINUTES || '45',
    IDLE_PAUSE_MINUTES: rawEnv.IDLE_PAUSE_MINUTES || '5',
  } as unknown as Env

  const closeServers = async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((done) => {
            if (!server.listening) return done()
            server.close(() => done())
            server.closeIdleConnections()
          }),
      ),
    )
  }

  const close = () => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      if (cronTimer) clearInterval(cronTimer)
      if (cleanupTimer) clearInterval(cleanupTimer)
      agySlots.close()
      await threads.close()
      await queue.stop()
      await closeServers()
      await Promise.allSettled([...waitUntilSet])
      if (uiSocketCreated) rmSync(uiSocketPath, { force: true })
      sqlite.close()
    })()
    return closePromise
  }

  const MAX_DEFAULT_BODY_BYTES = 10 * 1024 * 1024
  const MAX_SANDBOX_BODY_BYTES = 55 * 1024 * 1024

  const handler = (listener: Exclude<ListenerKind, 'all'>, origin: string | null) => async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (listener === 'ui') {
        if (!origin) {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('The web UI is not configured.\n')
          return
        }
        const expectedHost = new URL(origin).host
        const rawForwardedHost = req.headers['x-forwarded-host']
        const forwardedHost = typeof rawForwardedHost === 'string' ? rawForwardedHost.split(',')[0].trim() : ''
        const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'].trim() : ''
        const hostMatches =
          req.headers.host === expectedHost ||
          (req.headers.host === 'localhost' && forwardedHost === expectedHost && forwardedProto === 'https')
        if (!hostMatches) {
          res.writeHead(421, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('misdirected request\n')
          return
        }
      }
      const schemeOrigin = listener === 'ui' ? `https://${new URL(origin!).host}` : origin!
      const maxBodyBytes = listener === 'sandbox' ? MAX_SANDBOX_BODY_BYTES : MAX_DEFAULT_BODY_BYTES
      const request = await toWebRequest(req, `${schemeOrigin}${req.url || '/'}`, maxBodyBytes)
      const response = await fetchApp(request, env, ctx, { listener })
      await writeWebResponse(req, res, response)
    } catch (err) {
      if (err instanceof RequestTooLargeError) {
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
          res.end('payload too large\n', () => req.destroy())
        } else {
          req.destroy()
        }
        return
      }
      console.error(`${listener} request failed:`, err)
      if (res.headersSent) res.destroy(err instanceof Error ? err : undefined)
      else {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('internal error\n')
      }
    }
  }

  try {
    prepareUiSocket(uiSocketPath)
    const uiServer = createServer(handler('ui', validated.uiOrigin))
    const sandboxServer = createServer(handler('sandbox', validated.sandboxOrigin))
    const webhookServer = createServer(handler('webhook', validated.workerOrigin))
    servers.push(uiServer, sandboxServer, webhookServer)

    await listen(uiServer, 'ui', uiSocketPath, opts)
    uiSocketCreated = true
    chmodSync(uiSocketPath, 0o600)
    const sandboxListen = opts?.sandboxListen ?? { host: '172.30.0.1', port: 8521 }
    await listen(sandboxServer, 'sandbox', sandboxListen, opts)
    const webhookListen = opts?.webhookListen ?? { host: '172.21.0.1', port: 8522 }
    await listen(webhookServer, 'webhook', webhookListen, opts)

    queue.start(() => env, { concurrency: Math.max(4, maxConcurrentAgyTurns(rawEnv) + 2) })
    await threads.bootAlarms()

    if (opts?.enableCron !== false) {
      cronTimer = setInterval(() => ctx.waitUntil(runScheduled(env)), 60_000)
      cronTimer.unref()
    }
    cleanupTimer = setInterval(() => {
      ctx.waitUntil(pruneExpiredUiAuth(sqlite.db, Date.now()))
      if ((env.SANDBOX_PROVIDER ?? '').toLowerCase() === 'docker') ctx.waitUntil(gcStoppedContainers(env))
    }, 60 * 60_000)
    cleanupTimer.unref()

    return {
      env,
      close,
      addresses: {
        uiSocketPath,
        sandboxPort: portOf(sandboxServer),
        webhookPort: portOf(webhookServer),
      },
    }
  } catch (err) {
    await close()
    throw err
  }
}

class RequestTooLargeError extends Error {}

async function toWebRequest(req: IncomingMessage, url: string, maxBodyBytes: number): Promise<Request> {
  const headers = new Headers()
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1])
  const method = req.method || 'GET'
  if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers })
  const declared = headers.get('content-length')
  if (declared !== null) {
    const n = Number(declared)
    if (Number.isFinite(n) && n > maxBodyBytes) throw new RequestTooLargeError('content-length exceeds limit')
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBodyBytes) throw new RequestTooLargeError('request body exceeds limit')
    chunks.push(buf)
  }
  const body = new Uint8Array(Buffer.concat(chunks, total))
  return new Request(url, { method, headers, body })
}

async function writeWebResponse(req: IncomingMessage, res: ServerResponse, response: Response) {
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() !== 'set-cookie') res.setHeader(name, value)
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length) res.setHeader('set-cookie', cookies)
  res.statusCode = response.status
  if (req.method === 'HEAD' || response.status === 204 || response.status === 304 || !response.body) {
    if (response.body) await response.body.cancel()
    res.end()
    return
  }
  await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), res)
}

function prepareUiSocket(path: string) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  try {
    if (!lstatSync(path).isSocket()) throw new Error(`UI socket path exists and is not a socket: ${path}`)
    rmSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

async function listen(server: Server, kind: Exclude<ListenerKind, 'all'>, target: string | { host: string; port: number }, opts?: NodeRuntimeOpts) {
  await new Promise<void>((resolve, reject) => {
    server.on('error', (err) => {
      opts?.onListenError?.(err, kind)
      if (!server.listening) reject(err)
    })
    if (typeof target === 'string') server.listen(target, resolve)
    else server.listen(target.port, target.host, resolve)
  })
}

function portOf(server: Server): number {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('TCP listener has no port')
  return address.port
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const runtime = await createNodeRuntime(process.env)
    let shuttingDown = false
    const shutdown = async (exitCode: number) => {
      if (shuttingDown) return
      shuttingDown = true
      await runtime.close()
      process.exitCode = exitCode
    }
    process.once('SIGINT', () => void shutdown(130))
    process.once('SIGTERM', () => void shutdown(143))
  } catch (err) {
    console.error('could not start the Node runtime:', err)
    process.exitCode = 1
  }
}
