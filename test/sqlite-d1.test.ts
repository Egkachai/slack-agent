import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openSqliteD1 } from '../src/runtime-node/sqlite-d1.ts'

test('SQLite D1 applies all migrations once and implements bound statements', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-sqlite-'))
  const path = join(dir, 'nested', 'runtime.sqlite')
  let sqlite = openSqliteD1(path)
  t.after(() => {
    sqlite.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const migrations = readdirSync(join(process.cwd(), 'migrations')).filter((name) => name.endsWith('.sql')).sort()
  assert.deepEqual(migrations, [
    '0001_transcripts.sql',
    '0002_channels.sql',
    '0003_routines.sql',
    '0004_pr_follows.sql',
    '0005_ui_auth.sql',
    '0006_local_runtime.sql',
  ])
  const applied = sqlite.raw.prepare('SELECT name FROM _migrations ORDER BY name').all().map((row) => (row as { name: string }).name)
  assert.deepEqual(applied, migrations)
  for (const table of ['thread_states', 'thread_live_logs', 'turn_jobs', 'daily_counters']) {
    assert.ok(sqlite.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table)
  }
  assert.equal((sqlite.raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal')
  assert.equal((sqlite.raw.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 5000)
  assert.equal((sqlite.raw.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1)

  const inserted = await sqlite.db
    .prepare('INSERT INTO daily_counters (day, key, count) VALUES (?, ?, ?)')
    .bind('2026-01-01', 'turns', 1)
    .run()
  assert.deepEqual(inserted, { success: true, meta: { changes: 1 } })
  const conflict = await sqlite.db
    .prepare(
      `INSERT INTO daily_counters (day, key, count) VALUES (?, ?, ?)
       ON CONFLICT(day, key) DO UPDATE SET count = daily_counters.count + excluded.count`,
    )
    .bind('2026-01-01', 'turns', 2)
    .run()
  assert.equal(conflict.meta.changes, 1)

  const all = await sqlite.db.prepare('SELECT day, key, count FROM daily_counters WHERE day = ?').bind('2026-01-01').all<{ day: string; key: string; count: number }>()
  assert.deepEqual(all, { success: true, results: [{ day: '2026-01-01', key: 'turns', count: 3 }] })
  assert.deepEqual(await sqlite.db.prepare('SELECT day, key, count FROM daily_counters WHERE day = ?').bind('2026-01-01').first(), {
    day: '2026-01-01',
    key: 'turns',
    count: 3,
  })
  assert.equal(await sqlite.db.prepare('SELECT count FROM daily_counters WHERE day = ?').bind('2026-01-01').first<number>('count'), 3)
  assert.equal(await sqlite.db.prepare('SELECT count FROM daily_counters WHERE day = ?').bind('missing').first(), null)

  await sqlite.db.prepare('INSERT INTO turn_jobs (id, payload, run_after, created_at, updated_at, last_error) VALUES (?, ?, ?, ?, ?, ?)').bind(
    'job-1',
    '{}',
    0,
    0,
    0,
    undefined,
  ).run()
  assert.equal(await sqlite.db.prepare('SELECT last_error FROM turn_jobs WHERE id = ?').bind('job-1').first('last_error'), null)

  const appliedAt = sqlite.raw.prepare('SELECT applied_at FROM _migrations WHERE name = ?').get('0006_local_runtime.sql') as { applied_at: number }
  sqlite.close()
  sqlite = openSqliteD1(path)
  assert.deepEqual(sqlite.raw.prepare('SELECT applied_at FROM _migrations WHERE name = ?').get('0006_local_runtime.sql'), appliedAt)
})
