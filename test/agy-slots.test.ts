import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Env } from '../src/env.ts'
import { AgySlotPool } from '../src/runtime-node/agy-slots.ts'
import { TurnJobQueue } from '../src/runtime-node/queue.ts'
import { openSqliteD1, type SqliteD1 } from '../src/runtime-node/sqlite-d1.ts'
import { ThreadController, type ThreadStorage } from '../src/thread-controller.ts'
import { runTurnJob, type TurnJob } from '../src/turn.ts'

const acquireOpts = () => ({ timeoutMs: 2_000, deadlineMs: Date.now() + 30_000 })

test('AgySlotPool grants in FIFO order, reports queue positions, and hands off on release', async (t) => {
  const pool = new AgySlotPool(1)
  t.after(() => pool.close())
  assert.equal(await pool.acquire('turn-a', acquireOpts()), true)
  assert.equal(await pool.acquire('turn-a', acquireOpts()), true)

  const positions: number[] = []
  const second = pool.acquire('turn-b', { ...acquireOpts(), onQueued: (position) => void positions.push(position) })
  const third = pool.acquire('turn-c', { ...acquireOpts(), onQueued: (position) => void positions.push(position) })
  assert.deepEqual(positions, [1, 2])

  let thirdSettled = false
  void third.then(() => {
    thirdSettled = true
  })
  pool.release('turn-a')
  assert.equal(await second, true)
  await Promise.resolve()
  assert.equal(thirdSettled, false)

  pool.release('turn-b')
  assert.equal(await third, true)
  pool.release('turn-c')
})

test('AgySlotPool timeout returns false and removes the waiter without blocking later turns', async (t) => {
  const pool = new AgySlotPool(1)
  t.after(() => pool.close())
  await pool.acquire('turn-a', acquireOpts())
  const timedOut = pool.acquire('turn-b', { ...acquireOpts(), timeoutMs: 20 })
  const next = pool.acquire('turn-c', acquireOpts())

  assert.equal(await timedOut, false)
  pool.release('turn-a')
  assert.equal(await next, true)
  pool.release('turn-c')
})

test('AgySlotPool backstop releases an abandoned slot to the next waiter', async (t) => {
  const pool = new AgySlotPool(1)
  t.after(() => pool.close())
  await pool.acquire('turn-a', { timeoutMs: 2_000, deadlineMs: Date.now() - 1 })
  const started = Date.now()
  assert.equal(await pool.acquire('turn-b', { timeoutMs: 2_000, deadlineMs: Date.now() + 30_000 }), true)
  assert.ok(Date.now() - started >= 900)
  pool.release('turn-b')
})

test('AgySlotPool close resolves all waiting callers and refuses new acquisitions', async () => {
  const pool = new AgySlotPool(1)
  await pool.acquire('turn-a', acquireOpts())
  const waiting = [pool.acquire('turn-b', acquireOpts()), pool.acquire('turn-c', acquireOpts())]
  pool.close()
  assert.deepEqual(await Promise.all(waiting), [false, false])
  assert.equal(await pool.acquire('turn-d', acquireOpts()), false)
})

function sampleJob(channel: string, turnId: string, model: 'neon' | 'sonnet' = 'neon'): TurnJob {
  return {
    channel,
    threadTs: '1761800000.000100',
    origin: 'https://worker.example.com',
    turn: {
      turnId,
      startedAt: Date.now(),
      model,
      firstTurn: false,
      messages: [{ ts: '1761800000.000100', user: 'UTEST', text: 'hello' }],
    },
  }
}

function turnEnv(sqlite: SqliteD1, tokenPath: string, slots: Env['AGY_SLOTS']): Env {
  return {
    RUNTIME: 'node',
    DB: sqlite.db,
    AGY_SLOTS: slots,
    AGY_OAUTH_TOKEN_PATH: tokenPath,
    AGY_QUEUE_WAIT_TIMEOUT_MS: '5000',
    MAX_DAILY_TURNS: '0',
    LOCAL_THREADS: {
      get() {
        return {
          statusOf: async () => '1761800000.000200',
          finish: async () => ({ accepted: false }),
        }
      },
    },
    SLACK_BOT_TOKEN: 'test-bot-token',
    CALLBACK_SECRET: 'test-callback-secret',
    SANDBOX_PROVIDER: 'docker',
    SANDBOX_CALLBACK_ORIGIN: 'https://sandbox.example.com',
    MEMORY_BACKEND: 'local-git',
    MAX_TURN_MINUTES: '45',
    IDLE_PAUSE_MINUTES: '5',
  } as unknown as Env
}

function slackResponse(body: unknown): Response {
  return Response.json({ ok: true, ts: '1761800000.000300', ...((body ?? {}) as Record<string, unknown>) })
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition was not met before timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('TurnJobQueue runs an independent claude job while an agy job waits for a slot', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-agy-queue-'))
  const tokenPath = join(dir, 'agy-oauth-token')
  writeFileSync(tokenPath, 'placeholder-agy-oauth-token')
  const sqlite = openSqliteD1(join(dir, 'db.sqlite'))
  const slots = new AgySlotPool(1)
  const queue = new TurnJobQueue(sqlite.raw)
  const env = turnEnv(sqlite, tokenPath, slots)
  const posts: Array<{ channel?: string; text?: string }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    if (url.endsWith('/chat.postMessage')) posts.push(JSON.parse(String(init?.body)))
    return slackResponse({})
  }) as typeof fetch
  t.after(async () => {
    slots.close()
    await queue.stop()
    sqlite.close()
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  })

  await queue.send(sampleJob('CAGYWAIT', 'turn-agy'))
  await queue.send(sampleJob('CCLAUDERUN', 'turn-claude', 'sonnet'))
  queue.start(() => env, { pollMs: 10 })

  await waitFor(() => posts.some((post) => post.channel === 'CCLAUDERUN' && post.text?.includes('I could not start')))
  const agyRow = sqlite.raw.prepare('SELECT status FROM turn_jobs WHERE payload LIKE ?').get('%turn-agy%') as { status: string } | undefined
  assert.equal(agyRow?.status, 'running')
})

test('runTurnJob atomically increments daily_counters after acquiring a slot and fails closed at the agy cap', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-agy-cap-'))
  const tokenPath = join(dir, 'agy-oauth-token')
  writeFileSync(tokenPath, 'placeholder-agy-oauth-token')
  const sqlite = openSqliteD1(join(dir, 'db.sqlite'))
  t.after(() => {
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  let acquisitions = 0
  const released: string[] = []
  const slots = {
    async acquire() {
      acquisitions++
      return true
    },
    release(turnId: string) {
      released.push(turnId)
    },
  }
  const env = { ...turnEnv(sqlite, tokenPath, slots), MAX_DAILY_TURNS: '1' }
  const posts: Array<{ text?: string }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/chat.postMessage')) posts.push(JSON.parse(String(init?.body)))
    return slackResponse({})
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  let launched = 0
  await Promise.all([
    runTurnJob(env, sampleJob('CCAPONE', 'turn-cap-1'), 1, 1, async () => {
      launched++
    }),
    runTurnJob(env, sampleJob('CCAPTWO', 'turn-cap-2'), 1, 1, async () => {
      launched++
    }),
  ])

  const day = new Date().toISOString().slice(0, 10)
  const counter = sqlite.raw.prepare('SELECT count FROM daily_counters WHERE day = ? AND key = ?').get(day, 'agy_turns') as { count: number }
  assert.equal(acquisitions, 2)
  assert.equal(launched, 1)
  assert.equal(counter.count, 1)
  assert.equal(released.length, 1)
  assert.ok(posts.some((post) => post.text?.includes('Daily agy turn limit (1) reached for today.')))
})

test('runTurnJob does not burn daily_counters on slot wait timeout or launchTurn failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-agy-rollback-'))
  const tokenPath = join(dir, 'agy-oauth-token')
  writeFileSync(tokenPath, 'placeholder-agy-oauth-token')
  const sqlite = openSqliteD1(join(dir, 'db.sqlite'))
  t.after(() => {
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const posts: Array<{ text?: string }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/chat.postMessage')) posts.push(JSON.parse(String(init?.body)))
    return slackResponse({})
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const timeoutSlots = {
    async acquire() {
      return false
    },
    release() {},
  }
  const timeoutEnv = { ...turnEnv(sqlite, tokenPath, timeoutSlots), MAX_DAILY_TURNS: '1' }
  await runTurnJob(timeoutEnv, sampleJob('CTIMEOUT', 'turn-timeout'), 1, 1, async () => {})

  const day = new Date().toISOString().slice(0, 10)
  let counter = sqlite.raw.prepare('SELECT count FROM daily_counters WHERE day = ? AND key = ?').get(day, 'agy_turns') as
    | { count: number }
    | undefined
  assert.equal(counter?.count ?? 0, 0)
  assert.ok(posts.some((post) => post.text?.includes('Timed out waiting for an agy worker slot.')))

  const released: string[] = []
  const failLaunchSlots = {
    async acquire() {
      return true
    },
    release(turnId: string) {
      released.push(turnId)
    },
  }
  const failLaunchEnv = { ...turnEnv(sqlite, tokenPath, failLaunchSlots), MAX_DAILY_TURNS: '1' }
  await runTurnJob(failLaunchEnv, sampleJob('CFAIL', 'turn-launch-fail'), 1, 1, async () => {
    throw new Error('docker launch failed')
  })

  counter = sqlite.raw.prepare('SELECT count FROM daily_counters WHERE day = ? AND key = ?').get(day, 'agy_turns') as { count: number }
  assert.equal(counter.count, 0)
  assert.deepEqual(released, ['turn-launch-fail'])
  assert.ok(posts.some((post) => post.text?.includes('docker launch failed')))
})

test('AgySlotPool aborts onQueued signal and waits for in-flight onQueued settlement on release and close', async () => {
  const pool = new AgySlotPool(1)
  await pool.acquire('turn-a', acquireOpts())

  let releaseHookGate!: () => void
  const hookGate = new Promise<void>((resolve) => {
    releaseHookGate = resolve
  })
  let hookAborted = false
  let hookFinished = false
  let queuedResolved = false

  const waiting = pool.acquire('turn-b', {
    ...acquireOpts(),
    onQueued: async (_position, signal) => {
      signal.addEventListener('abort', () => {
        hookAborted = true
      })
      await hookGate
      hookFinished = true
    },
  })
  void waiting.then(() => {
    queuedResolved = true
  })

  pool.release('turn-a')
  assert.equal(hookAborted, true)
  await Promise.resolve()
  assert.equal(queuedResolved, false)

  releaseHookGate()
  assert.equal(await waiting, true)
  assert.equal(hookFinished, true)
  pool.release('turn-b')

  let closeGate!: () => void
  const closingHookGate = new Promise<void>((resolve) => {
    closeGate = resolve
  })
  let closeAborted = false
  let closeResolved = false

  await pool.acquire('turn-c', acquireOpts())
  const closingWait = pool.acquire('turn-d', {
    ...acquireOpts(),
    onQueued: async (_position, signal) => {
      signal.addEventListener('abort', () => {
        closeAborted = true
      })
      await closingHookGate
    },
  })
  void closingWait.then(() => {
    closeResolved = true
  })

  pool.close()
  assert.equal(closeAborted, true)
  await Promise.resolve()
  assert.equal(closeResolved, false)
  closeGate()
  assert.equal(await closingWait, false)
})

test('ThreadController finish and stale alarm wipe agy token and release slot before starting next turn', async (t) => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => slackResponse({})) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  function memStorage(): { storage: ThreadStorage; store: Map<string, unknown> } {
    const store = new Map<string, unknown>()
    return {
      store,
      storage: {
        async get<T>(key: string) {
          return store.get(key) as T | undefined
        },
        async put<T>(key: string, value: T) {
          store.set(key, structuredClone(value))
        },
        async setAlarm() {},
      },
    }
  }

  const events: string[] = []
  const env = {
    SLACK_BOT_TOKEN: 'test-bot-token',
    MAX_TURN_MINUTES: '45',
    IDLE_PAUSE_MINUTES: '5',
    TURNS: {
      async send(job: TurnJob) {
        events.push(`enqueue:${job.turn.turnId}`)
      },
    },
    AGY_SLOTS: {
      async acquire() {
        return true
      },
      release(turnId: string) {
        events.push(`release:${turnId}`)
      },
    },
  } as unknown as Env

  const { storage, store } = memStorage()
  const controller = new ThreadController(storage, env, {
    wipeAgyToken: async () => {
      events.push('wipe')
    },
  })

  await controller.accept('CTEST', '1761800000.000100', 'https://worker.example.com', { ts: '1761800000.000100', user: 'UTEST', text: 'first' }, true)
  await controller.accept('CTEST', '1761800000.000100', 'https://worker.example.com', { ts: '1761800000.000200', user: 'UTEST', text: 'second', hasFiles: true }, true)
  events.length = 0

  const firstTurnId = (store.get('thread') as { running: { turnId: string } }).running.turnId
  const finishRes = await controller.finish(firstTurnId, { answered: true, taken: [] })
  assert.equal(finishRes.accepted, true)
  assert.equal(finishRes.accepted && Boolean(finishRes.next), true)
  assert.deepEqual(events.slice(0, 2), ['wipe', `release:${firstTurnId}`])
  assert.match(events[2], /^enqueue:/)

  events.length = 0
  await controller.accept('CTEST', '1761800000.000100', 'https://worker.example.com', { ts: '1761800000.000300', user: 'UTEST', text: 'third', hasFiles: true }, true)
  const state = store.get('thread') as { running: { turnId: string; startedAt: number } }
  const secondTurnId = state.running.turnId
  state.running.startedAt = Date.now() - 60 * 60_000
  store.set('thread', state)

  await controller.alarm()
  assert.deepEqual(events.slice(0, 2), ['wipe', `release:${secondTurnId}`])
  assert.match(events[2], /^enqueue:/)
})

test('runTurnJob rethrows without failing in Slack when AGY_SLOTS closes during shutdown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-agy-shutdown-'))
  const tokenPath = join(dir, 'agy-oauth-token')
  writeFileSync(tokenPath, 'placeholder-agy-oauth-token')
  const sqlite = openSqliteD1(join(dir, 'db.sqlite'))
  t.after(() => {
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const posts: Array<{ text?: string }> = []
  let finished = false
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/chat.postMessage')) posts.push(JSON.parse(String(init?.body)))
    return slackResponse({})
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const slots = new AgySlotPool(1)
  await slots.acquire('blocking-turn', acquireOpts())
  const env: Env = {
    ...turnEnv(sqlite, tokenPath, slots),
    LOCAL_THREADS: {
      get() {
        return {
          statusOf: async () => '1761800000.000200',
          finish: async () => {
            finished = true
            return { accepted: false }
          },
        }
      },
    } as unknown as Env['LOCAL_THREADS'],
  }

  const jobPromise = runTurnJob(env, sampleJob('CSHUTDOWN', 'turn-shutdown'), 1, 1, async () => {})
  await new Promise((resolve) => setTimeout(resolve, 10))
  slots.close()

  await assert.rejects(jobPromise, /agy slot pool closed during shutdown/)
  assert.equal(finished, false)
  assert.equal(posts.length, 0)
})
