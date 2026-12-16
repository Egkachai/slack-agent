import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Env } from '../src/env.ts'
import { TurnJobQueue } from '../src/runtime-node/queue.ts'
import { openSqliteD1 } from '../src/runtime-node/sqlite-d1.ts'
import type { TurnJob } from '../src/turn.ts'

function sampleJob(turnId = 'turn-1'): TurnJob {
  return {
    channel: 'CQUEUE',
    threadTs: '1761800000.000100',
    origin: 'http://127.0.0.1:8521',
    turn: {
      turnId,
      startedAt: Date.now(),
      model: 'sonnet',
      firstTurn: true,
      messages: [{ ts: '1761800000.000100', user: 'UOWNER', text: 'hello' }],
    },
  }
}

test('TurnJobQueue recovers running jobs on startup, enforces retry backoff, and marks failed at maxAttempts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-queue-'))
  const sqlite = openSqliteD1(join(dir, 'db.sqlite'))
  const queue = new TurnJobQueue(sqlite.raw)
  t.after(async () => {
    await queue.stop()
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Seed a stale "running" job with 1 attempt already used (maxAttempts=2 will mark failed on next error).
  const now = Date.now()
  sqlite.raw
    .prepare(
      `INSERT INTO turn_jobs (id, payload, status, attempts, run_after, created_at, updated_at)
       VALUES (?, ?, 'running', 1, ?, ?, ?)`,
    )
    .run('stale-1', JSON.stringify(sampleJob('turn-stale')), now, now, now)

  // Broken LOCAL_THREADS causes runTurnJob's failure-cleanup path (threadStub) to throw so the queue hits its retry/failure catch.
  const failingEnv = {
    RUNTIME: 'node',
    DB: sqlite.db,
    LOCAL_THREADS: {
      get() {
        throw new Error('simulated thread store failure')
      },
    },
    SLACK_BOT_TOKEN: 'test-token',
    CALLBACK_SECRET: 'test-secret',
    SANDBOX_CALLBACK_ORIGIN: 'http://127.0.0.1:8521',
    MEMORY_BACKEND: 'local-git',
    MAX_TURN_MINUTES: '45',
    IDLE_PAUSE_MINUTES: '5',
  } as unknown as Env

  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new Error('simulated transient Slack outage')
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  // Also send a fresh job that should be claimed (attempt 1) and enter 5s * 1 backoff.
  await queue.send(sampleJob('turn-fresh'))
  queue.start(() => failingEnv, { maxAttempts: 2, pollMs: 50 })

  // Poll briefly until both jobs have been processed once.
  for (let i = 0; i < 40; i++) {
    const stale = sqlite.raw.prepare('SELECT status, attempts, last_error FROM turn_jobs WHERE id = ?').get('stale-1') as
      | { status: string; attempts: number; last_error: string | null }
      | undefined
    const freshRows = sqlite.raw
      .prepare("SELECT status, attempts, run_after, created_at FROM turn_jobs WHERE id != 'stale-1'")
      .all() as Array<{ status: string; attempts: number; run_after: number; created_at: number }>
    if (stale?.status === 'failed' && freshRows[0]?.attempts === 1) {
      assert.equal(stale.attempts, 2)
      assert.match(stale.last_error ?? '', /simulated/)
      assert.equal(freshRows[0].status, 'pending')
      assert.ok(freshRows[0].run_after >= freshRows[0].created_at + 4500)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail('TurnJobQueue did not process recovered and fresh jobs within timeout')
})
