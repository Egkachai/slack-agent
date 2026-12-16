import { signCallbackToken } from './callback-token.ts'
import { channelSecretsForTurn } from './channel-store.ts'
import { dbChanges, dbRun } from './db.ts'
import { agyAuth, agyQueueWaitTimeoutMs, claudeAuth, maxDailyTurns, maxTurnMs, type Env } from './env.ts'
import { manifestFor } from './files.ts'
import { githubMissing, mintTurnToken } from './github.ts'
import { buildPrompt, sessionIdFor } from './prompt.ts'
import { modelSpec } from './models.ts'
import { launchTurn } from './sandbox.ts'
import { deleteMessage, postInThread, postMessage, react, threadHistory, updateMessage } from './slack.ts'
import { followUrl, statusBlocks, statusLine } from './status.ts'
import { threadStub } from './thread-stub.ts'
import { sandboxOrigin, uiOrigin } from './ui.ts'
import type { ThreadData, Turn } from './thread.ts'

export interface TurnJob {
  channel: string
  threadTs: string
  origin: string
  turn: Turn
}

export const WORKING_EMOJI = 'eyes'
export const DONE_EMOJI = 'white_check_mark'
export const FAILED_EMOJI = 'x'
export const QUEUED_EMOJI = 'hourglass_flowing_sand'
export const STOPPED_EMOJI = 'octagonal_sign'
/** A follow-up handed to the running turn (src/thread.ts rule 7), in place of the hourglass. */
export const MIDTURN_EMOJI = 'incoming_envelope'

/** How long the reply token outlives the turn limit, for a slow last upload. */
const TOKEN_GRACE_MS = 10 * 60_000

export async function enqueueTurn(env: Env, data: ThreadData, turn: Turn) {
  await env.TURNS.send({ channel: data.channel, threadTs: data.threadTs, origin: data.origin, turn })
}

/**
 * Starts one turn: gathers the prompt, mints the short-lived tokens, launches Claude in the sandbox.
 * Throws to let the queue retry. On the last attempt it tells the thread and frees it instead.
 */
export async function runTurnJob(env: Env, job: TurnJob, attempt: number, maxAttempts: number, launch = launchTurn) {
  const { channel, threadTs, turn } = job
  const lastTs = turn.messages.at(-1)!.ts
  const spec = modelSpec(turn.model)
  let acquiredAgySlot = false
  let countedAgyDay: string | null = null
  try {
    await react(env, channel, lastTs, WORKING_EMOJI)
    // Messages that waited for this turn wore an hourglass, or an envelope if the last turn was
    // handed them but did not answer them (rule 7); they are being read now.
    await Promise.all(
      turn.messages.flatMap((m) => [react(env, channel, m.ts, null, QUEUED_EMOJI), react(env, channel, m.ts, null, MIDTURN_EMOJI)]),
    )
    await postStatus(env, job)

    let claudeEnvs: Record<string, string> = {}
    if (spec.runner === 'agy') {
      const auth = agyAuth(env)
      if ('missing' in auth) throw new Fatal(auth.missing)
    } else {
      const auth = claudeAuth(env)
      if ('missing' in auth) throw new Fatal(auth.missing)
      claudeEnvs = auth.envs
    }

    // The GitHub App is required: memory lives in a repo only the App reaches.
    const githubGaps = githubMissing(env)
    if (githubGaps.length) throw new Fatal(githubGaps.join(' '))

    let githubToken: string | null = null
    let githubNote = ''
    if (env.MEMORY_BACKEND !== 'local-git' || (env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY)) {
      try {
        // Every repo but the memory repo, which the sandbox only reaches through the memory door.
        githubToken = await mintTurnToken(env)
        if (!githubToken) githubNote = '\n(The GitHub App is installed on the memory repo only, so this turn has no repos to work in.)'
      } catch (err) {
        // A broken GitHub setup costs the turn its GitHub access, not its answer.
        console.error('github token mint failed:', err)
        githubNote = `\n(GitHub access failed for this turn: ${(err as Error).message})`
      }
    }

    // This channel's secrets, by the job's own channel: no other channel's ever reach this sandbox.
    // A database error is retried like any other; a missing key only costs the turn its secrets.
    const secrets = await channelSecretsForTurn(env, channel)

    const history = turn.firstTurn ? await threadHistory(env, channel, threadTs, turn.messages[0].ts) : { messages: [], leftOut: 0 }
    const prompt =
      buildPrompt({
        messages: turn.messages,
        history: history.messages,
        historyLeftOut: history.leftOut,
        githubEnabled: Boolean(githubToken),
      }) +
      githubNote +
      (secrets.note ? `\n${secrets.note}` : '')

    // The time limit counts from when the thread started the turn, not from this launch, so a
    // launch delayed by queue retries cannot outlive the thread's lost-turn alarm.
    const deadline = turn.startedAt + maxTurnMs(env)
    const claims = { channel, threadTs, turnId: turn.turnId, lastTs, exp: deadline + TOKEN_GRACE_MS }
    const callbackToken = await signCallbackToken(env.CALLBACK_SECRET, claims)
    // Claude's own token, for the doors it calls (box/tools.mjs). A different key from the reply
    // token, so it cannot deliver an answer or stop the turn (src/callback-token.ts).
    const toolsToken = await signCallbackToken(env.CALLBACK_SECRET, claims, 'tools')
    // A grant per file the turn's messages carried; the runner swaps them for the bytes.
    const files = await manifestFor(env.CALLBACK_SECRET, { channel, threadTs, exp: claims.exp, messages: turn.messages })
    const origin = sandboxOrigin(env, job.origin)
    if (!origin) throw new Fatal('SANDBOX_CALLBACK_ORIGIN is invalid or points at the UI host.')

    if (spec.runner === 'agy' && env.AGY_SLOTS) {
      acquiredAgySlot = await env.AGY_SLOTS.acquire(turn.turnId, {
        timeoutMs: agyQueueWaitTimeoutMs(env),
        deadlineMs: deadline + TOKEN_GRACE_MS,
        onQueued: async (position, signal) => {
          if (signal.aborted) return
          const statusTs = await threadStub(env, channel, threadTs).statusOf(turn.turnId)
          if (!statusTs || signal.aborted) return
          await updateMessage(env, {
            channel,
            ts: statusTs,
            text: 'Waiting…',
            blocks: statusBlocks({
              line: `⏳ Waiting for agy worker slot (position #${position})…`,
              followUrl: followUrl(uiOrigin(env), channel, threadTs),
              turnId: turn.turnId,
            }),
          }).catch(() => {})
        },
      })
      if (!acquiredAgySlot) {
        if (env.AGY_SLOTS?.isClosed?.()) throw new ShutdownAbort('agy slot pool closed during shutdown')
        throw new Fatal('Timed out waiting for an agy worker slot. Try again shortly.')
      }
    }

    const cap = maxDailyTurns(env)
    if (spec.runner === 'agy' && cap > 0 && env.DB) {
      const day = new Date().toISOString().slice(0, 10)
      await dbRun(env, 'INSERT OR IGNORE INTO daily_counters (day, key, count) VALUES (?, ?, 0)', day, 'agy_turns')
      const incremented = await dbChanges(
        env,
        'UPDATE daily_counters SET count = count + 1 WHERE day = ? AND key = ? AND count < ?',
        day,
        'agy_turns',
        cap,
      )
      if (incremented !== 1) throw new Fatal(`Daily agy turn limit (${cap}) reached for today. Switch to \`!model sonnet\` or try again tomorrow.`)
      countedAgyDay = day
    }

    await launch(env, {
      channel,
      threadTs,
      turnId: turn.turnId,
      sessionId: await sessionIdFor(channel, threadTs),
      prompt,
      callbackUrl: new URL('/sandbox/callback', origin).toString(),
      callbackToken,
      transcriptUrl: new URL('/sandbox/transcript', origin).toString(),
      progressUrl: new URL('/sandbox/progress', origin).toString(),
      memoryUrl: new URL('/sandbox/memory', origin).toString(),
      origin,
      toolsToken,
      files,
      // A job queued before models existed has no model; modelSpec falls back to the default.
      model: spec.id,
      runner: spec.runner,
      claudeEnvs,
      channelEnvs: secrets.envs,
      githubToken,
      deadline,
    })
  } catch (err) {
    if (countedAgyDay && env.DB) {
      await dbRun(
        env,
        'UPDATE daily_counters SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END WHERE day = ? AND key = ?',
        countedAgyDay,
        'agy_turns',
      ).catch(() => {})
      countedAgyDay = null
    }
    if (acquiredAgySlot) {
      env.AGY_SLOTS?.release(turn.turnId)
      acquiredAgySlot = false
    }
    if (err instanceof ShutdownAbort) throw err
    // A wrong key or a missing secret fails the same way on every retry; say so at once.
    const fatal = err instanceof Fatal || (err as Error)?.name === 'AuthenticationError'
    if (!fatal && attempt < maxAttempts) throw err
    console.error(`turn ${turn.turnId} could not start:`, err)
    await postInThread(env, channel, threadTs, `:x: I could not start: ${(err as Error).message}`).catch(() => {})
    await react(env, channel, lastTs, FAILED_EMOJI, WORKING_EMOJI)
    // Free the thread, and start the next turn if messages arrived meanwhile.
    const done = await threadStub(env, channel, threadTs).finish(turn.turnId)
    if (done.accepted && done.statusTs) await deleteMessage(env, channel, done.statusTs)
  }
}

/**
 * Posts the turn's live status message with its Stop button (src/status.ts), once per turn: a
 * retried job finds the one it already posted. A status message is a nicety, so a failure here
 * costs the turn its status line, never its answer.
 */
async function postStatus(env: Env, job: TurnJob) {
  const { channel, threadTs, turn } = job
  const thread = threadStub(env, channel, threadTs)
  try {
    if (await thread.statusOf(turn.turnId)) return
    const ts = await postMessage(env, {
      channel,
      thread_ts: threadTs,
      text: 'Working…',
      blocks: statusBlocks({
        line: statusLine({ elapsedMs: Date.now() - turn.startedAt }),
        followUrl: followUrl(uiOrigin(env), channel, threadTs),
        turnId: turn.turnId,
      }),
    })
    // The turn may have ended while the post was in flight; then nobody else will delete it.
    if (!(await thread.setStatus(turn.turnId, ts))) await deleteMessage(env, channel, ts)
  } catch (err) {
    console.warn(`turn ${turn.turnId}: could not post the status message:`, (err as Error).message)
  }
}

/** A failure a retry cannot fix, such as a missing secret. */
class Fatal extends Error {}

/** Graceful process shutdown interrupted slot acquisition; keep the queued job retryable without failing in Slack. */
class ShutdownAbort extends Error {}
