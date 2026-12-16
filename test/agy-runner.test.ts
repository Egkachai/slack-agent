import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const RUNNER = join(root, 'box', 'run-turn.mjs')
const progress = await import(pathToFileURL(join(root, 'box', 'progress.mjs')).href)
const { transcriptEntries } = await import(pathToFileURL(join(root, 'ui', 'transcript.js')).href)
const fixture = readFileSync(join(root, 'test', 'fixtures', 'agy-stream-sample.jsonl'), 'utf8')
const toolFixture = readFileSync(join(root, 'test', 'fixtures', 'agy-tool-sample.jsonl'), 'utf8')

test('progress and saved transcripts read the agy stream sample', () => {
  const tracker = progress.createProgress()
  const live: Array<Record<string, unknown>> = []
  for (const line of fixture.trim().split('\n')) {
    const event = JSON.parse(line)
    progress.onStreamEvent(tracker, event)
    progress.queueLive(live, progress.liveEntries(event, tracker))
  }
  assert.equal(tracker.activity, 'Writing…')
  assert.equal(tracker.steps, 0)
  assert.deepEqual(live, [{ kind: 'text', text: 'OK\n' }])
  assert.deepEqual(transcriptEntries(fixture), [{ kind: 'text', text: 'OK\n' }])
})

test('progress and saved transcripts handle real agy tool-call output without swallowing tool results', () => {
  const tracker = progress.createProgress()
  const live: Array<Record<string, unknown>> = []
  for (const line of toolFixture.trim().split('\n')) {
    const event = JSON.parse(line)
    progress.onStreamEvent(tracker, event)
    progress.queueLive(live, progress.liveEntries(event, tracker))
  }
  assert.equal(tracker.steps, 1)
  assert.equal(tracker.activity, 'Writing…')
  assert.deepEqual(live, [
    { kind: 'tool', name: 'run_command', text: '{\n  "CommandLine": "echo AGY_TOOL_OK"\n}' },
    { kind: 'result', text: 'Command exited with code 0.\n\nCommand output:\nAGY_TOOL_OK\r\n' },
    { kind: 'text', text: 'DONE\n' },
  ])
  assert.deepEqual(transcriptEntries(toolFixture), live)
})

test('queueLive coalesces streamed deltas and liveEntries dedups repeated ACTIVE tool updates', () => {
  const tracker = progress.createProgress()
  const queue: Array<Record<string, unknown>> = []
  const events = [
    { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'A' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'B' } },
    { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' } } } },
    { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' } } } },
  ]
  for (const ev of events) {
    progress.onStreamEvent(tracker, ev)
    progress.queueLive(queue, progress.liveEntries(ev, tracker))
  }
  assert.equal(tracker.steps, 1)
  assert.deepEqual(queue, [
    { kind: 'text', text: 'AB' },
    { kind: 'tool', name: 'run_command', text: '{\n  "CommandLine": "ls"\n}' },
  ])
})

test('agy deltas coalesce per step and tool calls are counted once', () => {
  const rows = [
    { event: 'prompt', text: 'check the build', timestamp: 't1' },
    { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hello' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: ' world' } },
    { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'thinking', thinking_delta: 'Why' } },
    { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'thinking', thinking_delta: ' now' } },
    { event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'tool_call', tool_call: { name: 'run_command', args: { command: 'npm test' } } } },
    { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'tool_call', tool_call: { name: 'run_command', args: { command: 'npm test' } } } },
    { event: 'step_update', step_update: { step_index: 4, state: 'DONE', step_type: 'tool_result', tool_result: { output: 'all green' } } },
    { event: 'result', result: { status: 'SUCCESS', response: 'Hello world' } },
  ]
  assert.deepEqual(transcriptEntries(rows.map((row) => JSON.stringify(row)).join('\n')), [
    { kind: 'prompt', text: 'check the build', at: 't1' },
    { kind: 'text', text: 'Hello world' },
    { kind: 'thinking', text: 'Why now' },
    { kind: 'tool', name: 'run_command', text: '{\n  "command": "npm test"\n}' },
    { kind: 'result', text: 'all green' },
  ])

  const tracker = progress.createProgress()
  for (const row of rows) progress.onStreamEvent(tracker, row)
  assert.equal(tracker.steps, 1)
  assert.equal(tracker.activity, 'Running `npm test`')
  assert.deepEqual(progress.liveEntries(rows[5]), [{ kind: 'tool', name: 'run_command', text: '{\n  "command": "npm test"\n}' }])
  assert.deepEqual(progress.liveEntries(rows[6]), [])
  assert.deepEqual(progress.liveEntries(rows[7]), [{ kind: 'result', text: 'all green' }])
})

test('agy result rows supply missing response text and surface failures', () => {
  assert.deepEqual(transcriptEntries('{"event":"result","result":{"status":"SUCCESS","response":"only in result"}}'), [{ kind: 'text', text: 'only in result' }])
  const failure = { event: 'result', result: { status: 'ERROR', response: 'could not finish' } }
  assert.deepEqual(transcriptEntries(JSON.stringify(failure)), [{ kind: 'error', text: 'could not finish' }])
  assert.deepEqual(progress.liveEntries(failure), [{ kind: 'error', text: 'could not finish' }])
})

interface WorkerWorld {
  origin: string
  callbacks: Array<Record<string, unknown>>
  uploads: string[]
  ticks: Array<Record<string, unknown>>
}

async function fakeWorker(t: TestContext, stopWhenSeen = false): Promise<WorkerWorld> {
  const world: WorkerWorld = { origin: '', callbacks: [], uploads: [], ticks: [] }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      if (req.url === '/sandbox/transcript') {
        world.uploads.push(gunzipSync(body).toString('utf8'))
        res.end('{"ok":true}')
        return
      }
      if (req.url === '/sandbox/progress') {
        world.ticks.push(JSON.parse(body.toString('utf8')))
        const shown = world.ticks.findIndex((tick) => tick.steps === 1)
        res.end(JSON.stringify({ ok: true, stop: stopWhenSeen && shown !== -1 && world.ticks.length - 1 > shown }))
        return
      }
      world.callbacks.push(JSON.parse(body.toString('utf8')))
      res.end('{"ok":true}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no test server port')
  world.origin = `http://127.0.0.1:${address.port}`
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return world
}

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-runner-'))
  const home = join(dir, 'home')
  const bin = join(dir, 'bin')
  mkdirSync(home, { recursive: true })
  mkdirSync(bin)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, home, bin }
}

function fakeAgy(bin: string) {
  writeFileSync(
    join(bin, 'agy'),
    `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const promptArg = args[args.length - 1]
const prompt = promptArg.startsWith('-p=') ? promptArg.slice(3) : ''
const marker = 'Read and follow the complete instructions in '
const largePrompt = prompt.startsWith(marker) ? readFileSync(prompt.slice(marker.length), 'utf8') : null
writeFileSync(join(process.env.CAPTURE_DIR, process.env.TURN_ID + '.json'), JSON.stringify({ args, prompt, largePrompt, callbackToken: process.env.CALLBACK_TOKEN ?? null }))
if (process.env.FAKE_AGY_MODE === 'stop') {
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool_call', tool_name: 'run_command', input: { command: 'sleep 30' } } }))
  process.on('SIGTERM', () => process.exit(0))
  setInterval(() => {}, 1000)
} else if (process.env.FAKE_AGY_MODE === 'bad-resume') {
  console.error('unknown conversation id')
  process.exitCode = 1
} else if (process.env.FAKE_AGY_MODE === 'fail') {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conversation-example' }))
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-example', status: 'ERROR', response: 'expected agy failure' } }))
  process.exitCode = 1
} else {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conversation-example' }))
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: process.env.FAKE_AGY_REPLY || 'agy reply' } }))
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-example', status: 'SUCCESS', response: process.env.FAKE_AGY_REPLY || 'agy reply' } }))
}
`,
  )
  chmodSync(join(bin, 'agy'), 0o755)
}

function fakeClaude(bin: string) {
  writeFileSync(
    join(bin, 'claude'),
    `#!${process.execPath}
console.log(JSON.stringify({ type: 'result', is_error: false, result: process.env.FAKE_CLAUDE_REPLY || 'claude reply', total_cost_usd: 0 }))
`,
  )
  chmodSync(join(bin, 'claude'), 0o755)
}

interface RunOptions {
  dir: string
  home: string
  bin: string
  turnId: string
  prompt: string
  runner?: 'agy' | 'claude'
  world: WorkerWorld
  transcript?: boolean
  progress?: boolean
  agyMode?: 'fail' | 'stop'
  agyReply?: string
  claudeReply?: string
}

async function runTurn(opts: RunOptions) {
  const promptPath = join(opts.dir, `prompt-${opts.turnId}.txt`)
  writeFileSync(promptPath, opts.prompt)
  const child = spawn(process.execPath, [RUNNER], {
    env: {
      PATH: `${opts.bin}:${process.env.PATH}`,
      HOME: opts.home,
      CAPTURE_DIR: opts.dir,
      TURN_ID: opts.turnId,
      SESSION_ID: 'session-example',
      PROMPT_FILE: promptPath,
      CALLBACK_URL: `${opts.world.origin}/sandbox/callback`,
      CALLBACK_TOKEN: 'test-token',
      TURN_DEADLINE: String(Date.now() + 120_000),
      TURN_LOCK_FILE: join(opts.dir, `lock-${opts.turnId}`),
      CLAUDE_MODEL: 'model-example',
      AGENT_RUNNER: opts.runner ?? 'agy',
      ...(opts.transcript ? { TRANSCRIPT_URL: `${opts.world.origin}/sandbox/transcript` } : {}),
      ...(opts.progress ? { PROGRESS_URL: `${opts.world.origin}/sandbox/progress`, PROGRESS_TICK_MS: '100' } : {}),
      ...(opts.agyMode ? { FAKE_AGY_MODE: opts.agyMode } : {}),
      ...(opts.agyReply ? { FAKE_AGY_REPLY: opts.agyReply } : {}),
      ...(opts.claudeReply ? { FAKE_CLAUDE_REPLY: opts.claudeReply } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`runner timed out: ${stderr}`))
    }, 10_000)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`runner exited ${code}: ${stderr}`))
    })
  })
}

function oauthPath(home: string) {
  return join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
}

test('agy keeps flags before the prompt, resumes, handles a large prompt, uploads JSONL and wipes OAuth', async (t) => {
  const { dir, home, bin } = sandbox(t)
  fakeAgy(bin)
  const world = await fakeWorker(t)
  mkdirSync(dirname(oauthPath(home)), { recursive: true })
  writeFileSync(oauthPath(home), 'placeholder')

  const large = 'x'.repeat(70 * 1024)
  await runTurn({ dir, home, bin, turnId: 'turn-1', prompt: large, world, transcript: true })
  const first = JSON.parse(readFileSync(join(dir, 'turn-1.json'), 'utf8'))
  const promptIndex = first.args.findIndex((arg: string) => arg.startsWith('-p='))
  assert.equal(promptIndex, first.args.length - 1)
  assert.deepEqual(first.args.slice(0, 8), [
    '--model', 'model-example',
    '--output-format', 'stream-json',
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--print-timeout', first.args[7],
  ])
  assert.match(first.args[7], /^\d+s$/)
  assert.equal(first.args.includes('--resume'), false)
  assert.equal(first.largePrompt, large)
  assert.equal(existsSync(join(home, 'work', '.turn-prompt.md')), false)
  assert.equal(existsSync(oauthPath(home)), false)
  assert.equal(first.callbackToken, null, 'the reply token is stripped from agy')

  await runTurn({ dir, home, bin, turnId: 'turn-2', prompt: 'follow up', world, transcript: true })
  const second = JSON.parse(readFileSync(join(dir, 'turn-2.json'), 'utf8'))
  const resume = second.args.indexOf('--resume')
  assert.equal(second.args[resume + 1], 'conversation-example')
  assert.ok(resume >= 0 && resume < second.args.findIndex((arg: string) => arg.startsWith('-p=')))
  assert.equal(second.prompt, 'follow up')
  assert.equal(world.uploads.length, 2)
  const saved = world.uploads[1]
  assert.equal(saved.trim().split('\n').filter((line: string) => JSON.parse(line).event === 'prompt').length, 2)
  assert.ok(saved.includes('"event":"init"'))
  assert.ok(saved.includes('"event":"result"'))
  assert.deepEqual(world.callbacks.map((body) => body.ok), [true, true])
})

test('a successful Claude turn hands agy at most 2 KB of context', async (t) => {
  const { dir, home, bin } = sandbox(t)
  fakeClaude(bin)
  fakeAgy(bin)
  const world = await fakeWorker(t)
  await runTurn({ dir, home, bin, turnId: 'turn-1', prompt: 'first question', runner: 'claude', claudeReply: 'c'.repeat(4000), world })
  const claudeSummary = readFileSync(join(home, '.agent', 'handoff-summary.txt'))
  assert.ok(claudeSummary.length <= 2048)

  await runTurn({ dir, home, bin, turnId: 'turn-2', prompt: 'next question', runner: 'agy', agyReply: 'a'.repeat(4000), world })
  const second = JSON.parse(readFileSync(join(dir, 'turn-2.json'), 'utf8'))
  assert.ok(second.prompt.startsWith('[Previous thread context from claude]\nLast prompt:\n'))
  assert.ok(second.prompt.includes('Last reply:\n'))
  assert.ok(second.prompt.endsWith('\n\nnext question'))
  const agySummary = readFileSync(join(home, '.agent', 'handoff-summary.txt'))
  assert.ok(agySummary.length <= 2048)
  assert.ok(agySummary.toString('utf8').includes('Last reply:\n'))
  assert.equal(readFileSync(join(home, '.agent', 'last-runner.txt'), 'utf8'), 'agy')
})

test('agy wipes OAuth in finally after a failed result', async (t) => {
  const { dir, home, bin } = sandbox(t)
  fakeAgy(bin)
  const world = await fakeWorker(t)
  mkdirSync(dirname(oauthPath(home)), { recursive: true })
  writeFileSync(oauthPath(home), 'placeholder')
  await runTurn({ dir, home, bin, turnId: 'turn-1', prompt: 'fail', agyMode: 'fail', world })
  assert.equal(world.callbacks[0].ok, false)
  assert.equal(world.callbacks[0].error, 'expected agy failure')
  assert.equal(existsSync(oauthPath(home)), false)
})

test('Stop terminates agy, reports stopped and still wipes OAuth in finally', async (t) => {
  const { dir, home, bin } = sandbox(t)
  fakeAgy(bin)
  const world = await fakeWorker(t, true)
  mkdirSync(dirname(oauthPath(home)), { recursive: true })
  writeFileSync(oauthPath(home), 'placeholder')
  await runTurn({ dir, home, bin, turnId: 'turn-1', prompt: 'stop this', agyMode: 'stop', world, progress: true })
  assert.deepEqual(world.callbacks[0], { turnId: 'turn-1', ok: false, stopped: true, error: 'stopped' })
  assert.ok(world.ticks.some((tick) => tick.steps === 1 && tick.activity === 'Running `sleep 30`'))
  assert.equal(existsSync(oauthPath(home)), false)
})

test('handoff keeps user prompt when memory notes are appended, and combined transcript preserves both runners', async (t) => {
  const { dir, home, bin } = sandbox(t)
  fakeClaude(bin)
  fakeAgy(bin)
  // Custom memory + transcript server
  const uploads: string[] = []
  const callbacks: Array<Record<string, unknown>> = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      if (req.url === '/sandbox/memory') {
        res.end(JSON.stringify({ ok: true, files: [{ path: 'MEMORY.md', content: 'x'.repeat(1500) }] }))
        return
      }
      if (req.url === '/sandbox/transcript') {
        uploads.push(gunzipSync(Buffer.concat(chunks)).toString('utf8'))
        res.end('{"ok":true}')
        return
      }
      callbacks.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.end('{"ok":true}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  // Make fakeClaude write its session jsonl so appendNewClaudeTranscript captures it.
  mkdirSync(join(home, '.claude', 'projects', 'p'), { recursive: true })
  writeFileSync(
    join(bin, 'claude'),
    `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const { join } = require('node:path')
appendFileSync(join(process.env.HOME, '.claude', 'projects', 'p', process.env.SESSION_ID + '.jsonl'), JSON.stringify({ type: 'user', message: { content: 'REAL_USER_PROMPT' } }) + '\\n')
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'claude-turn-reply', total_cost_usd: 0 }))
`,
  )
  chmodSync(join(bin, 'claude'), 0o755)
  const runWithMemory = (turnId: string, runner: 'claude' | 'agy', promptText: string) =>
    new Promise<void>((resolve, reject) => {
      const pFile = join(dir, `p-${turnId}.txt`)
      writeFileSync(pFile, promptText)
      const c = spawn(process.execPath, [RUNNER], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          CAPTURE_DIR: dir,
          TURN_ID: turnId,
          SESSION_ID: 'sess-combo',
          PROMPT_FILE: pFile,
          CALLBACK_URL: `http://127.0.0.1:${port}/sandbox/callback`,
          TRANSCRIPT_URL: `http://127.0.0.1:${port}/sandbox/transcript`,
          MEMORY_URL: `http://127.0.0.1:${port}/sandbox/memory`,
          CALLBACK_TOKEN: 'tok',
          TURN_DEADLINE: String(Date.now() + 60_000),
          TURN_LOCK_FILE: join(dir, `lock-${turnId}`),
          CLAUDE_MODEL: 'model-example',
          AGENT_RUNNER: runner,
        },
        stdio: 'ignore',
      })
      c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))))
    })

  await runWithMemory('t0', 'agy', 'UNIQUE_USER_QUESTION_999')
  const agyHandoff = readFileSync(join(home, '.agent', 'handoff-summary.txt'), 'utf8')
  assert.ok(agyHandoff.includes('UNIQUE_USER_QUESTION_999'))
  assert.equal(agyHandoff.includes('MEMORY.md'), false)

  await runWithMemory('t1', 'claude', 'CLAUDE_TURN_PROMPT')
  const handoff = readFileSync(join(home, '.agent', 'handoff-summary.txt'), 'utf8')
  assert.ok(handoff.includes('CLAUDE_TURN_PROMPT'))
  assert.equal(handoff.includes('MEMORY.md'), false)

  await runWithMemory('t2', 'agy', 'second turn')
  assert.equal(uploads.length, 3)
  assert.ok(uploads[2].includes('REAL_USER_PROMPT'))
  assert.ok(uploads[2].includes('"event":"init"'))
})

test('bad --resume id is cleared on conversation error and absent CLAUDE_MODEL omits --model', async (t) => {
  const { dir, home, bin } = sandbox(t)
  fakeAgy(bin)
  const world = await fakeWorker(t)
  mkdirSync(join(home, '.agent'), { recursive: true })
  const sessionFile = join(home, '.agent', 'agy-session.id')
  writeFileSync(sessionFile, 'stale-conv-id')
  const promptPath = join(dir, 'prompt-bad-resume.txt')
  writeFileSync(promptPath, 'hello')
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        CAPTURE_DIR: dir,
        TURN_ID: 'turn-bad-resume',
        SESSION_ID: 'sess-bad-resume',
        PROMPT_FILE: promptPath,
        CALLBACK_URL: `${world.origin}/sandbox/callback`,
        CALLBACK_TOKEN: 'tok',
        TURN_DEADLINE: String(Date.now() + 60_000),
        TURN_LOCK_FILE: join(dir, 'lock-bad-resume'),
        AGENT_RUNNER: 'agy',
        FAKE_AGY_MODE: 'bad-resume',
      },
      stdio: 'ignore',
    })
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))))
  })
  assert.equal(existsSync(sessionFile), false)
  const captured = JSON.parse(readFileSync(join(dir, 'turn-bad-resume.json'), 'utf8'))
  assert.equal(captured.args.includes('--model'), false)
  assert.equal(captured.args.includes('undefined'), false)
  assert.equal(captured.args[captured.args.indexOf('--resume') + 1], 'stale-conv-id')
})
