import { chmodSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

export function openSqliteD1(dbPath: string, migrationsDir = fileURLToPath(new URL('../../migrations', import.meta.url).toString())) {
  if (dbPath !== ':memory:') {
    const dir = dirname(dbPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  const raw = new DatabaseSync(dbPath)
  raw.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  raw.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
  if (dbPath !== ':memory:') chmodSync(dbPath, 0o600)

  const applied = raw.prepare('SELECT 1 AS applied FROM _migrations WHERE name = ?')
  const record = raw.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)')
  for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort()) {
    raw.exec('BEGIN IMMEDIATE')
    try {
      if (!applied.get(name)) {
        raw.exec(readFileSync(`${migrationsDir}/${name}`, 'utf8'))
        record.run(name, Date.now())
      }
      raw.exec('COMMIT')
    } catch (err) {
      raw.exec('ROLLBACK')
      throw err
    }
  }

  const statement = (sql: string, params: unknown[]) => {
    const stmt = raw.prepare(sql)
    const args = params.map((param): SQLInputValue => {
      if (param === undefined || param === null) return null
      if (typeof param === 'boolean') return param ? 1 : 0
      return param as SQLInputValue
    })
    return {
      async run() {
        const result = stmt.run(...args)
        return { success: true as const, meta: { changes: Number(result.changes) } }
      },
      async all<T>() {
        const rows = stmt.all(...args)
        return { success: true as const, results: rows.map((row) => ({ ...row }) as T) }
      },
      async first<T>(colName?: string) {
        const row = stmt.get(...args) as Record<string, unknown> | undefined
        if (!row) return null
        if (colName !== undefined) return (row[colName] ?? null) as T | null
        return { ...row } as T
      },
    }
  }

  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return statement(sql, params)
        },
        ...statement(sql, []),
      }
    },
  } as unknown as D1Database

  return {
    db,
    raw,
    close() {
      raw.close()
    },
  }
}

export type SqliteD1 = ReturnType<typeof openSqliteD1>
