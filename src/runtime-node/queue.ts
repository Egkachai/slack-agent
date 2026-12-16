import type { DatabaseSync } from 'node:sqlite'
import type { Env } from '../env.ts'
import { runTurnJob, type TurnJob } from '../turn.ts'

interface ClaimedJob {
  id: string
  payload: string
  attempts: number
}

export class TurnJobQueue implements Queue<TurnJob> {
  private raw: DatabaseSync
  private started = false
  private stopping = false
  private timer?: NodeJS.Timeout
  private activeWorkers = new Set<Promise<void>>()
  private getEnv?: () => Env
  private maxAttempts = 4
  private pollMs = 1000
  private concurrency = 4

  constructor(raw: DatabaseSync) {
    this.raw = raw
  }

  async send(body: TurnJob): Promise<QueueSendResponse> {
    const now = Date.now()
    this.raw.prepare(
      `INSERT INTO turn_jobs (id, payload, status, attempts, run_after, created_at, updated_at)
       VALUES (?, ?, 'pending', 0, ?, ?, ?)`,
    ).run(crypto.randomUUID(), JSON.stringify(body), now, now, now)
    this.poke()
    return { metadata: { metrics: await this.metrics() } }
  }

  async sendBatch(messages: Iterable<MessageSendRequest<TurnJob>>): Promise<QueueSendBatchResponse> {
    for (const message of messages) await this.send(message.body)
    return { metadata: { metrics: await this.metrics() } }
  }

  async metrics(): Promise<QueueMetrics> {
    const row = this.raw.prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(payload)), 0) AS bytes, MIN(created_at) AS oldest
       FROM turn_jobs WHERE status IN ('pending', 'running')`,
    ).get() as { count: number; bytes: number; oldest: number | null }
    return {
      backlogCount: Number(row.count),
      backlogBytes: Number(row.bytes),
      ...(row.oldest === null ? {} : { oldestMessageTimestamp: new Date(Number(row.oldest)) }),
    }
  }

  start(getEnv: () => Env, opts?: { maxAttempts?: number; pollMs?: number; concurrency?: number }) {
    if (this.started) return
    this.getEnv = getEnv
    this.maxAttempts = opts?.maxAttempts ?? 4
    this.pollMs = opts?.pollMs ?? 1000
    this.concurrency = Math.max(1, Math.floor(opts?.concurrency ?? 4) || 1)
    this.stopping = false
    this.started = true
    this.raw.prepare("UPDATE turn_jobs SET status = 'pending', updated_at = ? WHERE status = 'running'").run(Date.now())
    this.poke()
  }

  async stop() {
    this.stopping = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    await Promise.allSettled([...this.activeWorkers])
  }

  private poke() {
    if (!this.started || this.stopping) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    try {
      this.pump()
    } catch (err) {
      console.error('local turn queue failed:', err)
    }
    if (!this.stopping && this.activeWorkers.size < this.concurrency) this.schedule(this.pollMs)
  }

  private schedule(delay: number) {
    if (!this.started || this.stopping) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.poke()
    }, delay)
    this.timer.unref()
  }

  private pump() {
    while (!this.stopping && this.activeWorkers.size < this.concurrency) {
      const job = this.claim()
      if (!job) return
      const worker = this.runJob(job)
        .catch((err) => console.error('local turn worker failed:', err))
        .finally(() => {
          this.activeWorkers.delete(worker)
          this.poke()
        })
      this.activeWorkers.add(worker)
    }
  }

  private async runJob(job: ClaimedJob) {
    try {
      await runTurnJob(this.getEnv!(), JSON.parse(job.payload) as TurnJob, job.attempts, this.maxAttempts)
      this.raw.prepare('DELETE FROM turn_jobs WHERE id = ?').run(job.id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (job.attempts >= this.maxAttempts) {
        this.raw.prepare("UPDATE turn_jobs SET status = 'failed', updated_at = ?, last_error = ? WHERE id = ?").run(Date.now(), message, job.id)
      } else {
        this.raw.prepare("UPDATE turn_jobs SET status = 'pending', run_after = ?, updated_at = ?, last_error = ? WHERE id = ?").run(
          Date.now() + 5000 * job.attempts,
          Date.now(),
          message,
          job.id,
        )
      }
    }
  }

  private claim(): ClaimedJob | null {
    this.raw.exec('BEGIN IMMEDIATE')
    try {
      const row = this.raw.prepare(
        `SELECT id, payload, attempts FROM turn_jobs
         WHERE status = 'pending' AND run_after <= ?
         ORDER BY run_after, created_at LIMIT 1`,
      ).get(Date.now()) as ClaimedJob | undefined
      if (!row) {
        this.raw.exec('COMMIT')
        return null
      }
      const attempts = Number(row.attempts) + 1
      this.raw.prepare("UPDATE turn_jobs SET status = 'running', attempts = ?, updated_at = ? WHERE id = ?").run(attempts, Date.now(), row.id)
      this.raw.exec('COMMIT')
      return { ...row, attempts }
    } catch (err) {
      this.raw.exec('ROLLBACK')
      throw err
    }
  }
}
