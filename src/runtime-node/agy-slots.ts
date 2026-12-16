import type { AgySlotPoolLike } from '../env.ts'

interface Waiter {
  turnId: string
  deadlineMs: number
  resolve: (acquired: boolean) => void
  abort: AbortController
  onQueuedDone?: Promise<void>
  timeout?: NodeJS.Timeout
  settled: boolean
}

export class AgySlotPool implements AgySlotPoolLike {
  private maxConcurrent: number
  private active = new Map<string, NodeJS.Timeout>()
  private waiters: Waiter[] = []
  private closed = false

  constructor(maxConcurrent = 1) {
    this.maxConcurrent = Number.isFinite(maxConcurrent) ? Math.max(1, Math.floor(maxConcurrent)) : 1
  }

  isClosed(): boolean {
    return this.closed
  }

  acquire(
    turnId: string,
    { timeoutMs, deadlineMs, onQueued }: { timeoutMs: number; deadlineMs: number; onQueued?: (position: number, signal: AbortSignal) => void | Promise<void> },
  ): Promise<boolean> {
    if (this.active.has(turnId)) return Promise.resolve(true)
    if (this.closed) return Promise.resolve(false)
    if (this.active.size < this.maxConcurrent && this.waiters.length === 0) {
      this.grant(turnId, deadlineMs)
      return Promise.resolve(true)
    }

    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = { turnId, deadlineMs, resolve, abort: new AbortController(), settled: false }
      this.waiters.push(waiter)
      waiter.timeout = setTimeout(() => this.expire(waiter), Math.max(0, timeoutMs))
      if (onQueued) {
        try {
          const maybe = onQueued(this.waiters.length, waiter.abort.signal)
          if (maybe && typeof (maybe as PromiseLike<void>).then === 'function') {
            waiter.onQueuedDone = Promise.resolve(maybe).catch(() => {})
          }
        } catch {}
      }
    })
  }

  release(turnId: string): void {
    const timer = this.active.get(turnId)
    if (timer) clearTimeout(timer)
    this.active.delete(turnId)
    if (this.closed) return

    while (this.active.size < this.maxConcurrent && this.waiters.length) {
      const waiter = this.waiters.shift()!
      if (waiter.settled) continue
      this.grant(waiter.turnId, waiter.deadlineMs)
      this.settle(waiter, true)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const timer of this.active.values()) clearTimeout(timer)
    this.active.clear()
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) {
      if (waiter.settled) continue
      this.settle(waiter, false)
    }
  }

  private grant(turnId: string, deadlineMs: number): void {
    const timer = setTimeout(() => this.release(turnId), Math.max(1000, deadlineMs - Date.now()))
    timer.unref()
    this.active.set(turnId, timer)
  }

  private expire(waiter: Waiter): void {
    if (waiter.settled) return
    const index = this.waiters.indexOf(waiter)
    if (index !== -1) this.waiters.splice(index, 1)
    this.settle(waiter, false)
  }

  private settle(waiter: Waiter, acquired: boolean): void {
    waiter.settled = true
    if (waiter.timeout) clearTimeout(waiter.timeout)
    waiter.abort.abort()
    if (waiter.onQueuedDone) void waiter.onQueuedDone.finally(() => waiter.resolve(acquired))
    else waiter.resolve(acquired)
  }
}
