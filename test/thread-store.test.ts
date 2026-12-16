import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Env } from '../src/env.ts'
import { openSqliteD1 } from '../src/runtime-node/sqlite-d1.ts'
import { createLocalThreadStore } from '../src/runtime-node/thread-store.ts'

test('local thread store serializes per thread without blocking other threads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-ts-'))
  const sqlite = openSqliteD1(join(dir, 'db.sqlite'))
  const env = { RUNTIME: 'node', DB: sqlite.db, MAX_TURN_MINUTES: '45', IDLE_PAUSE_MINUTES: '5' } as unknown as Env
  const store = createLocalThreadStore(sqlite.raw, () => env)
  t.after(async () => {
    await store.close()
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const h1 = store.get('C1', '1761800000.000001')
  const h2 = store.get('C2', '1761800000.000002')

  const r1 = h1.accept('C1', '1761800000.000001', 'http://127.0.0.1:8521', { ts: '1.1', user: 'U1', text: 'first' }, true)
  const r1b = h1.accept('C1', '1761800000.000001', 'http://127.0.0.1:8521', { ts: '1.2', user: 'U1', text: 'second' }, true)
  const r2 = h2.accept('C2', '1761800000.000002', 'http://127.0.0.1:8521', { ts: '2.1', user: 'U1', text: 'other' }, true)

  const [a, b, c] = await Promise.all([r1, r1b, r2])
  assert.equal(a.action, 'start')
  assert.equal(b.action, 'midturn')
  assert.equal(c.action, 'start')
})

test('local thread store clamps alarms >24.8 days without firing early and recovers on error', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-alarm-clamp-'))
  const sqlite = openSqliteD1(join(dir, 'db.sqlite'))

  const errors: unknown[] = []
  const env = {
    RUNTIME: 'node',
    DB: sqlite.db,
    SLACK_BOT_TOKEN: 'test-token',
    TURNS: { send: async () => {} },
    MAX_TURN_MINUTES: '1',
    IDLE_PAUSE_MINUTES: '1',
  } as unknown as Env
  const store = createLocalThreadStore(sqlite.raw, () => env, { onError: (e) => errors.push(e) })
  t.after(async () => {
    await store.close()
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Seed a parked thread whose alarm is 30 days in the future (> MAX_TIMEOUT_MS ~24.85d).
  const now = Date.now()
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000
  const dueAt = now + thirtyDaysMs
  sqlite.raw
    .prepare('INSERT INTO thread_states (thread_key, data, alarm_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(
      'C3:1761800000.000003',
      JSON.stringify({
        channel: 'C3',
        threadTs: '1761800000.000003',
        origin: 'http://127.0.0.1:8521',
        pending: [],
        lastActivityAt: now,
        parked: true,
      }),
      dueAt,
      now,
    )

  await store.bootAlarms()
  // Advance past the 24.8-day clamp (remaining ~5.15 days < MAX_TIMEOUT_MS).
  t.mock.timers.tick(2_147_483_647)
  for (let i = 0; i < 10; i++) await Promise.resolve()
  const stillArmed = sqlite.raw.prepare('SELECT alarm_at FROM thread_states WHERE thread_key = ?').get('C3:1761800000.000003') as { alarm_at: number | null }
  assert.equal(stillArmed.alarm_at, dueAt, 'alarm must stay armed after the 24.8-day clamp tick')

  // Advance the remaining ~5.15 days -> alarm fires now and clears alarm_at cleanly.
  t.mock.timers.tick(thirtyDaysMs - 2_147_483_647 + 100)
  for (let i = 0; i < 10; i++) await Promise.resolve()
  const cleared = sqlite.raw.prepare('SELECT alarm_at FROM thread_states WHERE thread_key = ?').get('C3:1761800000.000003') as { alarm_at: number | null }
  assert.equal(cleared.alarm_at, null)
  assert.equal(errors.length, 0)

  // Seed corrupt JSON so alarm() throws and verify alarm_at is re-armed (+60_000) rather than dropped.
  const errDue = Date.now() + 100
  sqlite.raw
    .prepare('INSERT INTO thread_states (thread_key, data, alarm_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('C4:1761800000.000004', '{not-json', errDue, Date.now())
  await store.bootAlarms()
  t.mock.timers.tick(200)
  for (let i = 0; i < 10; i++) await Promise.resolve()
  const rearmed = sqlite.raw.prepare('SELECT alarm_at FROM thread_states WHERE thread_key = ?').get('C4:1761800000.000004') as { alarm_at: number | null }
  assert.ok(rearmed.alarm_at && rearmed.alarm_at > Date.now())
  assert.equal(errors.length, 1)
})
