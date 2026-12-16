// Runs ONE Claude or agy turn inside the sandbox, then posts the answer to the Worker.
//
// The Worker writes this file into the sandbox on every turn and starts it in the background
// (src/sandbox.ts). It runs with no Worker waiting on it, so it must ALWAYS report back, even when
// Claude crashes or runs out of time; otherwise the thread stays busy until its alarm gives up.
//
// After Claude stops it reads the thread's transcript (still holding the turn lock), frees the lock,
// then posts the answer and uploads the transcript copy to the Worker's /sandbox/transcript door
// (stored in R2) side by side. The upload never delays the answer or eats into the time report()
// has to deliver it before the thread's lost-turn alarm, and a failed backup never fails the turn.
//
// While Claude runs, a ticker tells the Worker's /sandbox/progress door what Claude is doing (for
// the live status message in Slack) every few seconds, and the answer says whether someone pressed
// Stop. On a stop it ends Claude and reports `stopped`, which is what frees the thread.
//
// Memory (memory.mjs): before Claude starts, the runner pulls the channel's notes from the Worker's
// /sandbox/memory door and points Claude Code's auto memory at them. Under the lock, after Claude
// stops, it reads what changed; the push runs beside the answer, like the transcript upload, and a
// failed push is kept for the next turn's push.
//
// The same answers hand over follow-ups sent in the thread while Claude works. The runner drops
// them in the turn's inbox, and a Claude Code hook gives them to Claude at its next tool step
// (inbox.mjs). The answer reports which ones Claude read, so the Worker knows they are covered.
//
// Env (set by the Worker for this turn only):
//   TURN_ID, SESSION_ID, PROMPT_FILE, CALLBACK_URL, CALLBACK_TOKEN, TRANSCRIPT_URL, PROGRESS_URL,
//   TURN_DEADLINE, MEMORY_URL (where the channel's memory is pulled and pushed),
//   AGENT_INBOX (optional; where follow-ups wait, default a per-turn folder in /tmp)
//   FILES_MANIFEST, FILE_URL (when the turn's messages carried files; see files.mjs)
//   AGENT_API_URL, AGENT_TOOLS_TOKEN (Claude's own token for tools.mjs; passed through to Claude)
//   CLAUDE_MODEL (the model id for --model), AGENT_RUNNER (agy or claude)
//   CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY, and GH_TOKEN when GitHub is on.

import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { DOWNLOAD_ACTIVITY, downloadAll, downloadDeadline, filesNote } from './files.mjs'
import { deliver, hookSettings, READ_ACTIVITY, takenTs } from './inbox.mjs'
import { changesSince, memoryNote, pull, push, readLocal, writeMemorySettings } from './memory.mjs'
import { createProgress, LIVE_BATCH, liveEntries, onStreamEvent, queueLive, requeueLive, shouldSendStatus, TICK_MS } from './progress.mjs'

const env = process.env
const AGENT_RUNNER = env.AGENT_RUNNER === 'agy' ? 'agy' : 'claude'
// TURN_LOCK_FILE and PROGRESS_TICK_MS exist for the runner's tests only.
const LOCK = env.TURN_LOCK_FILE || '/tmp/agent-turn.lock'
// One folder per turn, so a follow-up handed to an older turn can never be read by this one.
const INBOX = env.AGENT_INBOX || `/tmp/agent-inbox-${String(env.TURN_ID).replace(/[^\w-]/g, '')}`
const INBOX_HOOK = join(dirname(fileURLToPath(import.meta.url)), 'inbox-hook.mjs')
// The channel's memory folder and its last-sync record (memory.mjs). MEMORY_DIR, MEMORY_BASE_FILE
// and CLAUDE_SETTINGS_FILE exist for the runner's tests only.
const MEMORY_DIR = env.MEMORY_DIR || join(homedir(), '.agent', 'memory')
const MEMORY_BASE = env.MEMORY_BASE_FILE || join(homedir(), '.agent', 'memory-base.json')
const CLAUDE_SETTINGS = env.CLAUDE_SETTINGS_FILE || join(homedir(), '.claude', 'settings.json')
const AGENT_STATE_DIR = join(homedir(), '.agent')
const LAST_RUNNER_FILE = join(AGENT_STATE_DIR, 'last-runner.txt')
const HANDOFF_SUMMARY_FILE = join(AGENT_STATE_DIR, 'handoff-summary.txt')
const AGY_SESSION_FILE = join(AGENT_STATE_DIR, 'agy-session.id')
const AGY_OAUTH_TOKEN = join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')

// The Worker only starts one turn per thread at a time, but a queue retry can start the same one
// twice. A second runner must not touch the session: two `--resume` runs on one transcript break it.
const lock = takeLock()
if (lock.held) {
  if (lock.held === env.TURN_ID) {
    // The same turn, started twice by a queue retry. The first runner will report.
    console.error('this turn is already running; exiting')
    process.exit(0)
  }
  // An older turn still runs (its thread gave up on it). Say so, so this turn does not vanish.
  await report({ ok: false, error: 'my previous run is still going in this thread. Try again in a few minutes.' })
  process.exit(0)
}
const lockFd = lock.fd

/**
 * The lock holds the runner's pid and turn id. A lock left by a crashed runner is taken over; a
 * live one is reported as `held` with its turn id.
 */
function takeLock() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(LOCK, 'wx')
      writeSync(fd, `${process.pid} ${env.TURN_ID}`)
      return { fd }
    } catch {
      const [pid, turnId] = readFileSync(LOCK, 'utf8').trim().split(' ')
      if (Number(pid) && isAlive(Number(pid))) return { held: turnId || 'unknown' }
      rmSync(LOCK, { force: true })
    }
  }
  return { held: 'unknown' }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

let result = { ok: false, error: 'the run ended without a result' }
let snapshot = null
// The base of the pull (null when there was none, or it failed: then nothing is pushed).
let memoryBase = null
let memorySnapshot = null
try {
  result = await runAgent()
} catch (err) {
  result = { ok: false, error: String(err?.message ?? err) }
} finally {
  // Which follow-ups Claude read. The Worker counts them as answered only if this turn answered.
  const taken = takenTs(INBOX)
  if (taken.length) result = { ...result, taken }
  rmSync(INBOX, { recursive: true, force: true })
  // Still holding the lock, so no next turn is writing to the transcript while it is read. Only
  // the read happens here: the upload runs after the lock is freed, so the next turn is not refused.
  snapshot = snapshotTranscript()
  memorySnapshot = snapshotMemory()
  closeSync(lockFd)
  rmSync(LOCK, { force: true })
  rmSync(env.PROMPT_FILE, { force: true })
}
// The answer goes first and never waits on the backup: report() needs all of the thread's
// lost-turn margin (src/thread.ts LOST_TURN_MARGIN_MS) for its retries.
await Promise.all([report(result), uploadTranscript(snapshot), pushMemory(memorySnapshot)])

async function runAgent() {
  const originalPrompt = readFileSync(env.PROMPT_FILE, 'utf8')
  prependHandoff()
  const outcome = AGENT_RUNNER === 'agy' ? await runAgy() : await runClaude()
  if (outcome.ok) saveHandoff(originalPrompt, outcome.text ?? '')
  return outcome
}

function prependHandoff() {
  let previous = null
  try {
    previous = readFileSync(LAST_RUNNER_FILE, 'utf8').trim()
  } catch {
    return
  }
  if (!previous || previous === AGENT_RUNNER || !existsSync(HANDOFF_SUMMARY_FILE)) return
  const summary = readFileSync(HANDOFF_SUMMARY_FILE, 'utf8')
  const prompt = readFileSync(env.PROMPT_FILE, 'utf8')
  writeFileSync(env.PROMPT_FILE, `[Previous thread context from ${previous}]\n${summary}\n\n${prompt}`)
}

function saveHandoff(prompt, reply) {
  const replySnippet = utf8Tail(String(reply), 1024)
  const prefix = 'Last prompt:\n'
  const separator = '\n\nLast reply:\n'
  const promptBytes = Math.max(0, 2048 - Buffer.byteLength(prefix + separator + replySnippet, 'utf8'))
  const summary = `${prefix}${utf8Tail(prompt, promptBytes)}${separator}${replySnippet}`
  mkdirSync(AGENT_STATE_DIR, { recursive: true })
  writeFileSync(LAST_RUNNER_FILE, AGENT_RUNNER)
  writeFileSync(HANDOFF_SUMMARY_FILE, summary)
}

function utf8Tail(text, maxBytes) {
  if (maxBytes <= 0) return ''
  let out = String(text).slice(-maxBytes)
  while (out && Buffer.byteLength(out, 'utf8') > maxBytes) out = out.slice(1)
  return out
}

async function runClaude() {
  // First turn creates the session, every later turn resumes it. The transcript file on disk is
  // the ground truth, so a paused-and-resumed sandbox picks up exactly where it left off.
  const sessionFlag = sessionExists(env.SESSION_ID) ? '--resume' : '--session-id'
  const workDir = join(homedir(), 'work')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(INBOX, { recursive: true })

  // The live status. `version` counts changes, so a tick knows whether it has news to send.
  // It starts before the downloads, so Stop and the status work while files come in too.
  const progress = createProgress()
  progress.activity = env.FILES_MANIFEST && env.FILE_URL ? DOWNLOAD_ACTIVITY : progress.activity
  let version = 1
  let sentVersion = 0
  let lastSentAt = 0
  let ticking = false
  let stopped = false
  let child = null
  const downloads = new AbortController()
  // Follow-ups written to the inbox so far, and how many Claude has read.
  const written = new Set()
  let readCount = 0
  // The live transcript page (src/live.ts): entries wait here and ride the next report.
  const live = []
  try {
    queueLive(live, [{ kind: 'prompt', text: readFileSync(env.PROMPT_FILE, 'utf8').slice(0, 4000) }])
  } catch {
    // No prompt file is reported by the claude run itself.
  }
  const ticker = env.PROGRESS_URL ? setInterval(tick, Number(env.PROGRESS_TICK_MS) || TICK_MS) : null

  async function tick() {
    if (ticking || stopped) return
    ticking = true
    const read = takenTs(INBOX).length
    if (read > readCount) {
      readCount = read
      progress.activity = READ_ACTIVITY
      version++
    }
    const now = Date.now()
    const at = version
    const send = shouldSendStatus({ changed: at !== sentVersion, lastSentAt, now })
    const events = live.splice(0, LIVE_BATCH)
    try {
      const res = await fetch(env.PROGRESS_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.CALLBACK_TOKEN}` },
        // Only what Claude is doing. The Worker reads the thread and the clock from its own records.
        body: JSON.stringify({
          turnId: env.TURN_ID,
          ...(send ? { activity: progress.activity, steps: progress.steps } : {}),
          ...(events.length ? { events } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) requeueLive(live, events)
      if (res.ok) {
        if (send) {
          sentVersion = at
          lastSentAt = now
        }
        const answer = await res.json().catch(() => ({}))
        if (answer?.stop) stop()
        else if (answer?.messages?.length) deliver(INBOX, answer.messages, written)
      }
    } catch {
      // A missed tick costs one status edit; the next tick tries again, live entries included.
      requeueLive(live, events)
    } finally {
      ticking = false
    }
  }

  // Someone pressed Stop. End the downloads, or Claude the same way the time limit does.
  function stop() {
    if (stopped) return
    stopped = true
    downloads.abort()
    if (!child) return
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), 10_000).unref()
  }

  // The deadline comes from the thread, which started counting when it accepted the message.
  const deadline = Number(env.TURN_DEADLINE) || Date.now() + 45 * 60_000
  await loadMemory()
  await fetchFiles(workDir, { deadline: downloadDeadline(deadline, Date.now()), signal: downloads.signal })
  if (stopped) {
    if (ticker) clearInterval(ticker)
    return { ok: false, stopped: true, error: 'stopped' }
  }
  if (progress.activity === DOWNLOAD_ACTIVITY) {
    progress.activity = createProgress().activity
    version++
  }

  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    // The sandbox IS the permission boundary: nothing on it matters beyond this thread.
    '--dangerously-skip-permissions',
    sessionFlag, env.SESSION_ID,
    // The thread's `!model` pick, mapped to an id by the Worker (src/models.ts).
    ...(env.CLAUDE_MODEL ? ['--model', env.CLAUDE_MODEL] : []),
    // After every tool call, hand Claude any follow-up waiting in the inbox (inbox-hook.mjs).
    '--settings', JSON.stringify(hookSettings(`"${process.execPath}" "${INBOX_HOOK}"`)),
  ]

  return await new Promise((resolve) => {
    // Claude and every command it runs get the env WITHOUT the reply token, so Claude does not
    // post its own "answer" by mistake. Not a wall: Claude has this user's uid and sudo, so it could
    // read the token from this process (src/callback-token.ts says what still holds then).
    const { CALLBACK_TOKEN: _t, CALLBACK_URL: _u, TRANSCRIPT_URL: _x, PROGRESS_URL: _p, FILES_MANIFEST: _m, FILE_URL: _f, MEMORY_URL: _y, ...childEnv } = env
    child = spawn('claude', args, {
      cwd: join(homedir(), 'work'),
      env: { ...childEnv, AGENT_INBOX: INBOX },
      stdio: [openSync(env.PROMPT_FILE, 'r'), 'pipe', 'pipe'],
    })

    let final = null
    let buffer = ''
    let stderrTail = ''

    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let i
      while ((i = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, i).trim()
        buffer = buffer.slice(i + 1)
        if (!line) continue
        try {
          const event = JSON.parse(line)
          if (event.type === 'result') final = event
          if (onStreamEvent(progress, event)) version++
          queueLive(live, liveEntries(event))
        } catch {
          // not JSON; ignore
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000)
    })

    const limit = Math.max(60_000, deadline - Date.now())
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref()
    }, limit)

    child.on('close', (code) => {
      clearTimeout(timer)
      if (ticker) clearInterval(ticker)
      appendNewClaudeTranscript(env.SESSION_ID)
      if (timedOut) {
        return resolve({ ok: false, error: 'the turn hit its time limit. Ask me to continue.' })
      }
      // An answer that was already finished when Stop landed is still worth delivering.
      if (final && !final.is_error) {
        return resolve({ ok: true, text: final.result ?? '', costUsd: final.total_cost_usd })
      }
      if (stopped) return resolve({ ok: false, stopped: true, error: 'stopped' })
      const detail = final?.result || stderrTail.trim() || `claude exited with code ${code}`
      resolve({ ok: false, error: detail.slice(0, 1500) })
    })
  })
}

async function runAgy() {
  const workDir = join(homedir(), 'work')
  const largePromptPath = join(workDir, '.turn-prompt.md')
  let ticker = null
  try {
    mkdirSync(workDir, { recursive: true })
    mkdirSync(AGENT_STATE_DIR, { recursive: true })
    mkdirSync(INBOX, { recursive: true })

    const progress = createProgress()
    progress.activity = env.FILES_MANIFEST && env.FILE_URL ? DOWNLOAD_ACTIVITY : progress.activity
    let version = 1
    let sentVersion = 0
    let lastSentAt = 0
    let ticking = false
    let stopped = false
    let child = null
    const downloads = new AbortController()
    const written = new Set()
    let readCount = 0
    const live = []
    try {
      queueLive(live, [{ kind: 'prompt', text: readFileSync(env.PROMPT_FILE, 'utf8').slice(0, 4000) }])
    } catch {
      // No prompt file is reported by the agy run itself.
    }
    ticker = env.PROGRESS_URL ? setInterval(tick, Number(env.PROGRESS_TICK_MS) || TICK_MS) : null

    async function tick() {
      if (ticking || stopped) return
      ticking = true
      const read = takenTs(INBOX).length
      if (read > readCount) {
        readCount = read
        progress.activity = READ_ACTIVITY
        version++
      }
      const now = Date.now()
      const at = version
      const send = shouldSendStatus({ changed: at !== sentVersion, lastSentAt, now })
      const events = live.splice(0, LIVE_BATCH)
      try {
        const res = await fetch(env.PROGRESS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${env.CALLBACK_TOKEN}` },
          body: JSON.stringify({
            turnId: env.TURN_ID,
            ...(send ? { activity: progress.activity, steps: progress.steps } : {}),
            ...(events.length ? { events } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) requeueLive(live, events)
        if (res.ok) {
          if (send) {
            sentVersion = at
            lastSentAt = now
          }
          const answer = await res.json().catch(() => ({}))
          if (answer?.stop) stop()
          else if (answer?.messages?.length) deliver(INBOX, answer.messages, written)
        }
      } catch {
        requeueLive(live, events)
      } finally {
        ticking = false
      }
    }

    function stop() {
      if (stopped) return
      stopped = true
      downloads.abort()
      if (!child) return
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref()
    }

    const deadline = Number(env.TURN_DEADLINE) || Date.now() + 45 * 60_000
    await loadMemory()
    await fetchFiles(workDir, { deadline: downloadDeadline(deadline, Date.now()), signal: downloads.signal })
    if (stopped) {
      if (ticker) clearInterval(ticker)
      return { ok: false, stopped: true, error: 'stopped' }
    }
    if (progress.activity === DOWNLOAD_ACTIVITY) {
      progress.activity = createProgress().activity
      version++
    }

    const originalPromptText = readFileSync(env.PROMPT_FILE, 'utf8')
    const transcript = combinedTranscriptPath(env.SESSION_ID)
    appendFileSync(transcript, `${JSON.stringify({ event: 'prompt', text: originalPromptText, timestamp: new Date().toISOString() })}\n`)
    let promptArg = originalPromptText
    if (Buffer.byteLength(originalPromptText, 'utf8') > 64 * 1024) {
      writeFileSync(largePromptPath, originalPromptText)
      promptArg = `Read and follow the complete instructions in ${largePromptPath}`
    }
    let savedConvId = ''
    try {
      savedConvId = readFileSync(AGY_SESSION_FILE, 'utf8').trim()
    } catch {
      // The first agy turn has no conversation to resume.
    }
    const limit = Math.max(60_000, deadline - Date.now())
    const timeoutSec = Math.max(60, Math.ceil(limit / 1000))
    const args = [
      ...(env.CLAUDE_MODEL ? ['--model', env.CLAUDE_MODEL] : []),
      '--output-format', 'stream-json',
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
      '--print-timeout', `${timeoutSec}s`,
      ...(savedConvId ? ['--resume', savedConvId] : []),
      `-p=${promptArg}`,
    ]

    return await new Promise((resolve) => {
      const { CALLBACK_TOKEN: _t, CALLBACK_URL: _u, TRANSCRIPT_URL: _x, PROGRESS_URL: _p, FILES_MANIFEST: _m, FILE_URL: _f, MEMORY_URL: _y, ...childEnv } = env
      child = spawn('agy', args, {
        cwd: workDir,
        env: { ...childEnv, AGENT_INBOX: INBOX },
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let final = null
      let buffer = ''
      let stderrTail = ''
      const consume = (line) => {
        if (!line.trim()) return
        appendFileSync(transcript, `${line}\n`)
        try {
          const event = JSON.parse(line)
          if (event.event === 'init' || event.event === 'result') {
            const conversationId = event.conversation_id ?? event.result?.conversation_id
            if (conversationId) writeFileSync(AGY_SESSION_FILE, String(conversationId))
          }
          if (event.event === 'result') final = event
          if (onStreamEvent(progress, event)) version++
          queueLive(live, liveEntries(event, progress))
        } catch {
          // Raw stdout is retained in the transcript even when it is not JSON.
        }
      }

      child.stdout.on('data', (chunk) => {
        buffer += chunk
        let i
        while ((i = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, i)
          buffer = buffer.slice(i + 1)
          consume(line)
        }
      })
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-2000)
      })

      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 10_000).unref()
      }, limit)

      child.on('close', (code) => {
        clearTimeout(timer)
        if (ticker) clearInterval(ticker)
        if (buffer.trim()) consume(buffer)
        if (timedOut) {
          return resolve({ ok: false, error: 'the turn hit its time limit. Ask me to continue.' })
        }
        if (final?.result?.status === 'SUCCESS') {
          return resolve({ ok: true, text: final.result.response ?? '' })
        }
        if (stopped) return resolve({ ok: false, stopped: true, error: 'stopped' })
        const detail = final?.result?.response || final?.result?.error || stderrTail.trim() || `agy exited with code ${code}`
        if (savedConvId && /(conversation|session|resume).*(not found|invalid|missing|expired)|unknown conversation/i.test(String(detail))) {
          rmSync(AGY_SESSION_FILE, { force: true })
        }
        resolve({ ok: false, error: String(detail).slice(0, 1500) })
      })
    })
  } finally {
    if (ticker) clearInterval(ticker)
    rmSync(largePromptPath, { force: true })
    rmSync(AGY_OAUTH_TOKEN, { force: true })
  }
}

/**
 * Downloads the files the turn's messages carried (files.mjs), then adds where they are (or why one
 * is missing) to the end of the prompt. The manifest goes as soon as it is read: its grants are for
 * the runner, not for Claude.
 */
async function fetchFiles(workDir, { deadline, signal }) {
  if (!env.FILES_MANIFEST || !env.FILE_URL) return
  let manifest = []
  try {
    manifest = JSON.parse(readFileSync(env.FILES_MANIFEST, 'utf8'))
  } catch (err) {
    console.error('could not read the files manifest:', err?.message ?? err)
  } finally {
    rmSync(env.FILES_MANIFEST, { force: true })
  }
  const results = await downloadAll({ manifest, url: env.FILE_URL, workDir, deadline, signal })
  const note = filesNote(results)
  if (note) appendFileSync(env.PROMPT_FILE, `\n${note}\n`)
}

/**
 * Pulls the channel's notes and turns auto memory on for them. If the pull fails, auto memory is
 * turned off for the turn and the prompt says so: notes written now could not be loaded later.
 */
async function loadMemory() {
  if (!env.MEMORY_URL) return
  const pulled = await pull({ url: env.MEMORY_URL, token: env.CALLBACK_TOKEN, turnId: env.TURN_ID, dir: MEMORY_DIR, baseFile: MEMORY_BASE })
  if (pulled.ok) memoryBase = pulled.base
  else console.error('memory pull failed:', pulled.error)
  try {
    writeMemorySettings(CLAUDE_SETTINGS, pulled.ok ? MEMORY_DIR : null)
  } catch (err) {
    console.error('could not write the memory settings:', err?.message ?? err)
  }
  const note = memoryNote(pulled)
  if (note) appendFileSync(env.PROMPT_FILE, `\n${note}\n`)
  if (AGENT_RUNNER === 'agy' && pulled.ok) {
    appendFileSync(env.PROMPT_FILE, '\nYour channel memory notes are at ~/.agent/memory/ (MEMORY.md). Read and update them directly.\n')
  }
}

/** What Claude changed in its notes, read under the lock. Null when there is nothing to push. */
function snapshotMemory() {
  if (!memoryBase) return null
  try {
    const local = readLocal(MEMORY_DIR)
    const changes = changesSince(memoryBase, local)
    return changes.length ? { local, changes } : null
  } catch (err) {
    console.error('could not read the memory folder:', err?.message ?? err)
    return null
  }
}

/** Pushes the changes. A failure is logged and kept: the next turn's push sends them again. */
async function pushMemory(snap) {
  if (!snap) return
  try {
    await push({ url: env.MEMORY_URL, token: env.CALLBACK_TOKEN, turnId: env.TURN_ID, base: memoryBase, baseFile: MEMORY_BASE, ...snap })
  } catch (err) {
    console.error('memory push failed:', err?.message ?? err)
  }
}

function sessionExists(id) {
  return transcriptPath(id) !== null
}

/** Claude Code keeps a session at ~/.claude/projects/<folder>/<sessionId>.jsonl. */
function transcriptPath(id) {
  const projects = join(homedir(), '.claude', 'projects')
  if (!existsSync(projects)) return null
  for (const dir of readdirSync(projects)) {
    const path = join(projects, dir, `${id}.jsonl`)
    if (existsSync(path)) return path
  }
  return null
}

function combinedTranscriptPath(id) {
  return join(AGENT_STATE_DIR, `agy-transcript-${id}.jsonl`)
}

function appendNewClaudeTranscript(id) {
  const claudeFile = transcriptPath(id)
  if (!claudeFile) return
  const offsetFile = join(AGENT_STATE_DIR, `claude-offset-${id}.txt`)
  let offset = 0
  try {
    offset = Number(readFileSync(offsetFile, 'utf8').trim()) || 0
  } catch {
    offset = 0
  }
  const bytes = readFileSync(claudeFile)
  if (bytes.byteLength <= offset) return
  mkdirSync(AGENT_STATE_DIR, { recursive: true })
  appendFileSync(combinedTranscriptPath(id), bytes.subarray(offset))
  writeFileSync(offsetFile, String(bytes.byteLength))
}

/** The whole transcript, gzipped, or null when there is none (or no door to send it to). */
function snapshotTranscript() {
  try {
    if (!env.TRANSCRIPT_URL) return null
    const combined = combinedTranscriptPath(env.SESSION_ID)
    if (existsSync(combined)) return gzipSync(readFileSync(combined))
    const path = transcriptPath(env.SESSION_ID)
    return path ? gzipSync(readFileSync(path)) : null
  } catch (err) {
    console.error('transcript backup failed:', err?.message ?? err)
    return null
  }
}

/**
 * Uploads the snapshot. The Worker picks the R2 key from the token, so this sends only the bytes.
 * A few quick tries, then it gives up: the answer matters more than the backup.
 */
async function uploadTranscript(body) {
  if (!body) return
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(env.TRANSCRIPT_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/gzip',
            authorization: `Bearer ${env.CALLBACK_TOKEN}`,
            'x-turn-id': env.TURN_ID,
          },
          body,
          signal: AbortSignal.timeout(60_000),
        })
        if (res.ok) return
        console.error(`transcript upload refused: ${res.status} ${await res.text()}`)
        if (res.status < 500) return
      } catch (err) {
        console.error(`transcript upload attempt ${attempt} failed:`, err?.message ?? err)
      }
      await new Promise((r) => setTimeout(r, 2_000 * attempt))
    }
  } catch (err) {
    console.error('transcript backup failed:', err?.message ?? err)
  }
}

async function report(result) {
  const body = JSON.stringify({ turnId: env.TURN_ID, ...result })
  // Retry for about 5 minutes: a Worker deploy or a blip must not lose a finished answer.
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const res = await fetch(env.CALLBACK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.CALLBACK_TOKEN}` },
        body,
      })
      if (res.ok) return
      // 4xx means the token was refused; retrying cannot fix that.
      if (res.status < 500) {
        console.error(`callback refused: ${res.status} ${await res.text()}`)
        return
      }
    } catch (err) {
      console.error(`callback attempt ${attempt} failed:`, err?.message ?? err)
    }
    await new Promise((r) => setTimeout(r, Math.min(60_000, 2_000 * 2 ** attempt)))
  }
  console.error('gave up delivering the answer')
}
