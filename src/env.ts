import { accessSync, constants } from 'node:fs'
import type { ThreadState } from './thread-state.ts'
import type { LocalThreadNamespace } from './thread-controller.ts'
import type { TurnJob } from './turn.ts'

export type AgySlotPoolLike = {
  acquire(
    turnId: string,
    opts: { timeoutMs: number; deadlineMs: number; onQueued?: (position: number, signal: AbortSignal) => void | Promise<void> },
  ): Promise<boolean>
  release(turnId: string): void
  isClosed?(): boolean
}

/**
 * Everything the Worker reads from Cloudflare. Secrets are set with `wrangler secret put`
 * (`npm run setup` does it for you); vars live in wrangler.jsonc.
 */
export interface Env {
  THREADS: DurableObjectNamespace<ThreadState>
  TURNS: Queue<TurnJob>
  /** Routines, channel settings and the transcript index. Tables: migrations/. */
  DB: D1Database
  /** Every turn's Claude transcript, kept forever (src/transcripts.ts). */
  TRANSCRIPTS: R2Bucket

  RUNTIME?: 'cloudflare' | 'node'
  DATA_DIR?: string
  LOCAL_THREADS?: LocalThreadNamespace
  SANDBOX_CALLBACK_ORIGIN?: string
  UI_AUTH_MODE?: 'cloudflare' | 'tailscale'
  UI_SOCKET_PATH?: string
  UI_SESSION_SECRET?: string
  ALLOWED_TAILSCALE_USERS?: string
  ALLOWED_SLACK_USERS?: string
  MEMORY_BACKEND?: 'github' | 'local-git'
  MEMORY_GIT_PATH?: string
  MIN_ROUTINE_INTERVAL_MINUTES?: string
  MAX_ROUTINES_PER_CHANNEL?: string
  MAX_ROUTINES_TOTAL?: string
  DOCKER_NETWORK?: string
  DOCKER_DNS?: string
  SANDBOX_RUNTIME_DIR?: string
  SANDBOX_STOPPED_GC_HOURS?: string
  AGY_OAUTH_TOKEN_PATH?: string
  MAX_CONCURRENT_AGY_TURNS?: string
  AGY_QUEUE_WAIT_TIMEOUT_MS?: string
  MAX_DAILY_TURNS?: string
  AGY_SLOTS?: AgySlotPoolLike

  // Slack app (Basic Information and OAuth & Permissions pages)
  SLACK_SIGNING_SECRET: string
  SLACK_BOT_TOKEN: string

  // Sandbox provider
  SANDBOX_PROVIDER: string
  SANDBOX_API_KEY: string
  SANDBOX_TEMPLATE: string

  // Claude: set ONE of these. See the README on which to pick.
  CLAUDE_CODE_OAUTH_TOKEN?: string
  ANTHROPIC_API_KEY?: string

  // Signs the token a sandbox uses to post its reply back. Any long random string.
  CALLBACK_SECRET: string

  // Encrypts per-channel secrets in D1 (src/channels.ts). 64 hex characters, made once by
  // `npm run setup`. Changing it makes every stored channel secret unreadable.
  CHANNEL_SECRETS_KEY?: string

  // GitHub App: required for GitHub-backed memory and sandbox GitHub access, optional for local-git
  // memory without GitHub access. A turn refuses a missing required setup (src/github.ts).
  GITHUB_APP_ID: string
  GITHUB_APP_PRIVATE_KEY: string
  GITHUB_INSTALLATION_ID?: string
  /**
   * Checks GitHub's webhook deliveries (src/pr-follow.ts rule 2): the same string is the App's
   * Webhook secret. Unset, the webhook refuses everything and no PR is ever followed.
   */
  GITHUB_WEBHOOK_SECRET?: string
  /** The memory repo, `owner/name` (a var in wrangler.jsonc). One folder per channel: src/memory.ts. */
  MEMORY_REPO: string

  /**
   * The web UI's Cloudflare Access application (src/access.ts): the Zero Trust team domain and the
   * application's AUD tag. Vars in wrangler.jsonc. Either empty, the UI refuses every request.
   */
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  /**
   * The web UI's own hostname, a custom domain on this Worker (for example agent.example.com). Access
   * cannot cover only /ui on workers.dev, so the UI lives here and Slack stays on workers.dev
   * (rule 5 in src/ui.ts). Empty, the UI is not set up.
   */
  UI_HOST?: string
  /**
   * The Worker's workers.dev address, `https://<name>.<subdomain>.workers.dev`, written by `npm run
   * setup` from the deploy output. A routine made on the web UI reports back here (rule 6 in
   * src/ui.ts). Empty, the UI cannot make routines.
   */
  WORKER_URL?: string

  MAX_TURN_MINUTES: string
  IDLE_PAUSE_MINUTES: string
}

export function agyAuth(env: Pick<Env, 'SANDBOX_PROVIDER' | 'AGY_OAUTH_TOKEN_PATH'>): { tokenPath: string } | { missing: string } {
  if ((env.SANDBOX_PROVIDER ?? '').toLowerCase() !== 'docker') return { missing: 'agy turns require SANDBOX_PROVIDER=docker.' }
  const tokenPath = env.AGY_OAUTH_TOKEN_PATH?.trim()
  if (!tokenPath) return { missing: 'Set AGY_OAUTH_TOKEN_PATH to a readable agy OAuth token file.' }
  try {
    accessSync(tokenPath, constants.R_OK)
  } catch {
    return { missing: `The agy OAuth token file is not readable: ${tokenPath}` }
  }
  return { tokenPath }
}

export function maxConcurrentAgyTurns(env: { MAX_CONCURRENT_AGY_TURNS?: string }): number {
  return positiveInteger(env.MAX_CONCURRENT_AGY_TURNS, 1)
}

export function agyQueueWaitTimeoutMs(env: { AGY_QUEUE_WAIT_TIMEOUT_MS?: string }): number {
  return positiveInteger(env.AGY_QUEUE_WAIT_TIMEOUT_MS, 600_000)
}

export function maxDailyTurns(env: { RUNTIME?: string; MAX_DAILY_TURNS?: string }): number {
  const value = env.MAX_DAILY_TURNS?.trim()
  const parsed = Number(value)
  if (value && Number.isInteger(parsed) && parsed >= 0) return parsed
  return env.RUNTIME === 'node' ? 100 : 0
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const trimmed = value?.trim()
  const parsed = Number(trimmed)
  return trimmed && Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

export function maxTurnMs(env: Env) {
  return minutes(env.MAX_TURN_MINUTES, 45)
}

export function idlePauseMs(env: Env) {
  return minutes(env.IDLE_PAUSE_MINUTES, 5)
}

function minutes(value: string | undefined, fallback: number) {
  const n = Number(value)
  return (Number.isFinite(n) && n > 0 ? n : fallback) * 60_000
}

/** The Claude credential to hand the sandbox, or a sentence saying what is missing. */
export function claudeAuth(env: Env): { envs: Record<string, string> } | { missing: string } {
  if (env.ANTHROPIC_API_KEY) return { envs: { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY } }
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { envs: { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN } }
  return { missing: 'Set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY with `npx wrangler secret put`.' }
}
