import type { DatabaseSync } from 'node:sqlite'
import type { Env } from '../env.ts'
import { ThreadController, type LocalThreadNamespace, type ThreadHandle, type ThreadStorage } from '../thread-controller.ts'

const MAX_TIMEOUT_MS = 2_147_483_647

interface ThreadRecord {
  tail: Promise<void>
  timer?: NodeJS.Timeout
  alarmAt?: number
  controller: ThreadController
  handle: ThreadHandle
}

export function createLocalThreadStore(
  raw: DatabaseSync,
  getEnv: () => Env,
  opts?: { onError?: (err: unknown) => void },
): LocalThreadNamespace & { bootAlarms(): Promise<void>; close(): Promise<void> } {
  const records = new Map<string, ThreadRecord>()
  const activeAlarms = new Set<Promise<void>>()
  let closed = false

  const withThreadLock = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const record = getRecord(key)
    const result = record.tail.then(task, task)
    record.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  const storageFor = (key: string): ThreadStorage => ({
    async get<T>(name: string): Promise<T | undefined> {
      const table = name === 'live' ? 'thread_live_logs' : 'thread_states'
      const row = raw.prepare(`SELECT data FROM ${table} WHERE thread_key = ?`).get(key) as { data: string } | undefined
      return row ? (JSON.parse(row.data) as T) : undefined
    },

    async put<T>(name: string, value: T): Promise<void> {
      const table = name === 'live' ? 'thread_live_logs' : 'thread_states'
      raw.prepare(
        `INSERT INTO ${table} (thread_key, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(thread_key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      ).run(key, JSON.stringify(value), Date.now())
    },

    async setAlarm(at: number): Promise<void> {
      raw.prepare('UPDATE thread_states SET alarm_at = ? WHERE thread_key = ?').run(at, key)
      schedule(key, at)
    },
  })

  const getRecord = (key: string): ThreadRecord => {
    const existing = records.get(key)
    if (existing) return existing
    const storage = storageFor(key)
    const controller = new ThreadController(storage, getEnv())
    const record = {
      tail: Promise.resolve(),
      controller,
    } as ThreadRecord
    const forward = <Args extends unknown[], Result>(method: (...args: Args) => Promise<Result>) =>
      (...args: Args): Promise<Result> =>
        withThreadLock(key, () => method(...args))
    record.handle = {
      accept: forward(controller.accept.bind(controller)),
      acceptRoutineRun: forward(controller.acceptRoutineRun.bind(controller)),
      modelCommand: forward(controller.modelCommand.bind(controller)),
      abortStart: forward(controller.abortStart.bind(controller)),
      finish: forward(controller.finish.bind(controller)),
      statusOf: forward(controller.statusOf.bind(controller)),
      setStatus: forward(controller.setStatus.bind(controller)),
      requestStop: forward(controller.requestStop.bind(controller)),
      progress: forward(controller.progress.bind(controller)),
      searchView: forward(controller.searchView.bind(controller)),
      authorView: forward(controller.authorView.bind(controller)),
      appendLive: forward(controller.appendLive.bind(controller)),
      liveView: forward(controller.liveView.bind(controller)),
      noteOnce: forward(controller.noteOnce.bind(controller)),
    }
    records.set(key, record)
    return record
  }

  const schedule = (key: string, at: number) => {
    if (closed) return
    const record = getRecord(key)
    if (record.timer) clearTimeout(record.timer)
    record.alarmAt = at
    const delay = Math.max(0, at - Date.now())
    record.timer = setTimeout(
      () => {
        record.timer = undefined
        if (closed || record.alarmAt !== at) return
        if (Date.now() < at) {
          schedule(key, at)
          return
        }
        const run = withThreadLock(key, async () => {
          if (closed || record.alarmAt !== at) return
          record.alarmAt = undefined
          raw.prepare('UPDATE thread_states SET alarm_at = NULL WHERE thread_key = ?').run(key)
          try {
            await record.controller.alarm()
          } catch (err) {
            if (!closed && record.alarmAt === undefined) {
              const retryAt = Date.now() + 60_000
              raw.prepare('UPDATE thread_states SET alarm_at = ? WHERE thread_key = ?').run(retryAt, key)
              schedule(key, retryAt)
            }
            throw err
          }
        })
          .catch((err) => {
            if (opts?.onError) opts.onError(err)
            else console.error(`local thread alarm failed for ${key}:`, err)
          })
          .finally(() => activeAlarms.delete(run))
        activeAlarms.add(run)
      },
      Math.min(delay, MAX_TIMEOUT_MS),
    )
    record.timer.unref()
  }

  return {
    get(channel: string, threadTs: string) {
      return getRecord(`${channel}:${threadTs}`).handle
    },

    async bootAlarms() {
      const rows = raw.prepare('SELECT thread_key, alarm_at FROM thread_states WHERE alarm_at IS NOT NULL').all() as {
        thread_key: string
        alarm_at: number
      }[]
      for (const row of rows) schedule(row.thread_key, Number(row.alarm_at))
    },

    async close() {
      closed = true
      for (const record of records.values()) {
        if (record.timer) clearTimeout(record.timer)
        record.timer = undefined
        record.alarmAt = undefined
      }
      await Promise.allSettled([...activeAlarms])
      records.clear()
    },
  }
}
