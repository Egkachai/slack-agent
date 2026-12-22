import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getBoxAssets } from './assets.ts'
import type { Env } from './env.ts'
import type { Launch } from './sandbox.ts'

const HOME = '/home/user'
const AGENT_DIR = `${HOME}/.agent`
const RUNNER_PATH = `${AGENT_DIR}/run-turn.mjs`
const PROGRESS_PATH = `${AGENT_DIR}/progress.mjs`
const INBOX_PATH = `${AGENT_DIR}/inbox.mjs`
const INBOX_HOOK_PATH = `${AGENT_DIR}/inbox-hook.mjs`
const FILES_PATH = `${AGENT_DIR}/files.mjs`
const TOOLS_PATH = `${AGENT_DIR}/tools.mjs`
const MEMORY_PATH = `${AGENT_DIR}/memory.mjs`
const INSTRUCTIONS_PATH = `${HOME}/.claude/CLAUDE.md`
const GEMINI_INSTRUCTIONS_PATH = `${HOME}/.gemini/GEMINI.md`
const AGY_TOKEN_PATH = `${HOME}/.gemini/antigravity-cli/antigravity-oauth-token`

const WRITE_FILES_SCRIPT = `
const fs = require('node:fs')
const path = require('node:path')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  for (const [file, entry] of Object.entries(JSON.parse(input))) {
    if (entry === null) {
      fs.rmSync(file, { force: true })
      continue
    }
    const data = typeof entry === 'string' ? entry : entry.data
    const mode = typeof entry === 'string' ? undefined : entry.mode
    const dirMode = typeof entry === 'string' ? undefined : entry.dirMode
    const dir = path.dirname(file)
    fs.mkdirSync(dir, { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) })
    if (dirMode !== undefined) fs.chmodSync(dir, dirMode)
    fs.writeFileSync(file, data, ...(mode === undefined ? [] : [{ mode }]))
    if (mode !== undefined) fs.chmodSync(file, mode)
  }
})
`

export type DockerExec = (args: string[], opts?: { input?: string }) => Promise<{ stdout: string; stderr: string }>

export const dockerExec: DockerExec = (args, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile('docker', args, { encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(error)
      else resolve({ stdout, stderr })
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(opts?.input)
  })

export function dockerContainerName(channel: string, threadTs: string) {
  return `slack-agent-${createHash('sha256').update(`${channel}:${threadTs}`).digest('hex').slice(0, 16)}`
}

export function formatEnvFile(envs: Record<string, string>): string {
  let output = ''
  for (const [key, value] of Object.entries(envs)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${key}`)
    if (/[\n\r\0]/.test(value)) {
      throw new Error(`Environment variable ${key} contains a forbidden newline, carriage return, or NUL character.`)
    }
    output += `${key}=${value}\n`
  }
  return output
}

export async function launchDockerTurn(env: Env, launch: Launch, exec: DockerExec = dockerExec) {
  const name = dockerContainerName(launch.channel, launch.threadTs)
  let inspected: { stdout: string; stderr: string } | null = null
  try {
    inspected = await exec(['inspect', '--format', '{{.State.Running}}', name])
  } catch {
    // A missing container is created below.
  }
  if (!inspected) {
    const dns = (env.DOCKER_DNS || '1.1.1.1,8.8.8.8')
      .split(/[\s,]+/)
      .filter(Boolean)
      .flatMap((d) => ['--dns', d])
    await exec([
      'create',
      '--init',
      '--pull=never',
      '--name',
      name,
      '--network',
      env.DOCKER_NETWORK || 'slack-sandbox-net',
      ...dns,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--memory=2g',
      '--memory-swap=2g',
      '--cpus=2',
      '--pids-limit=256',
      '--label',
      'slack_agent=1',
      // The image says coolify.managed=true to survive cleanup; a sandbox must not inherit it.
      '--label',
      'coolify.managed=false',
      '--label',
      `slack_channel=${launch.channel}`,
      '--label',
      `slack_thread=${launch.threadTs}`,
      '--label',
      `slack_last_used=${Date.now()}`,
      env.SANDBOX_TEMPLATE || 'slack-agent-linux:claude2.1.346-agy1.6.2',
      'sleep',
      'infinity',
    ])
    await exec(['start', name])
  } else if (inspected.stdout.trim() !== 'true') {
    await exec(['start', name])
  }

  const assets = getBoxAssets()
  const promptPath = `${AGENT_DIR}/prompt-${launch.turnId}.txt`
  const manifestPath = `${AGENT_DIR}/files-${launch.turnId}.json`
  const files: Record<string, null | string | { data: string; mode?: number; dirMode?: number }> = {
    [RUNNER_PATH]: assets.RUNNER,
    [PROGRESS_PATH]: assets.PROGRESS,
    [INBOX_PATH]: assets.INBOX,
    [INBOX_HOOK_PATH]: assets.INBOX_HOOK,
    [FILES_PATH]: assets.FILES,
    [TOOLS_PATH]: assets.TOOLS,
    [MEMORY_PATH]: assets.MEMORY,
    [INSTRUCTIONS_PATH]: assets.AGENT_INSTRUCTIONS,
    [GEMINI_INSTRUCTIONS_PATH]: assets.GEMINI_INSTRUCTIONS,
    [promptPath]: launch.prompt,
    ...(launch.files.length ? { [manifestPath]: JSON.stringify(launch.files) } : {}),
  }
  if (launch.runner === 'agy') {
    const tokenPath = env.AGY_OAUTH_TOKEN_PATH?.trim()
    if (!tokenPath) throw new Error('AGY_OAUTH_TOKEN_PATH is required for agy turns.')
    let token: Buffer
    try {
      token = readFileSync(tokenPath)
    } catch (err) {
      throw new Error(`Could not read the agy OAuth token file: ${(err as Error).message}`)
    }
    if (!token.length) throw new Error('The agy OAuth token file is empty.')
    files[AGY_TOKEN_PATH] = { data: token.toString('utf8'), mode: 0o600, dirMode: 0o700 }
  } else {
    files[AGY_TOKEN_PATH] = null
  }

  try {
    await exec(['exec', '-i', name, 'node', '-e', WRITE_FILES_SCRIPT], { input: JSON.stringify(files) })
    if (launch.githubToken) {
      const script = [
        'git config --global user.name "Slack Agent"',
        'git config --global user.email "slack-agent@users.noreply.github.com"',
        `git config --global credential.https://github.com.helper '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'`,
      ].join('\n')
      await exec(['exec', '-i', name, 'sh', '-s'], { input: script })
    }

    const envs = {
      ...launch.channelEnvs,
      ...launch.claudeEnvs,
      ...(launch.githubToken ? { GH_TOKEN: launch.githubToken } : {}),
      HISTFILE: '/dev/null',
      TURN_ID: launch.turnId,
      SESSION_ID: launch.sessionId,
      PROMPT_FILE: promptPath,
      CALLBACK_URL: launch.callbackUrl,
      CALLBACK_TOKEN: launch.callbackToken,
      TRANSCRIPT_URL: launch.transcriptUrl,
      PROGRESS_URL: launch.progressUrl,
      MEMORY_URL: launch.memoryUrl,
      ...(launch.files.length ? { FILES_MANIFEST: manifestPath, FILE_URL: new URL('/sandbox/file', launch.origin).toString() } : {}),
      AGENT_API_URL: launch.origin,
      AGENT_TOOLS_TOKEN: launch.toolsToken,
      CLAUDE_MODEL: launch.model,
      AGENT_RUNNER: launch.runner ?? 'claude',
      TURN_DEADLINE: String(launch.deadline),
      SLACK_CHANNEL: launch.channel,
      SLACK_THREAD_TS: launch.threadTs,
    }
    const serializedEnv = formatEnvFile(envs)
    const runtimeDir = env.SANDBOX_RUNTIME_DIR || (env.UI_SOCKET_PATH ? dirname(env.UI_SOCKET_PATH) : join(tmpdir(), 'slack-agent-runtime'))
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
    chmodSync(runtimeDir, 0o700)
    const envPath = join(runtimeDir, `env-${launch.turnId}-${randomUUID()}.env`)
    let fd: number | undefined
    try {
      fd = openSync(envPath, 'wx', 0o600)
      writeFileSync(fd, serializedEnv, 'utf8')
      closeSync(fd)
      fd = undefined
      await exec(['exec', '-d', '--env-file', envPath, name, 'node', RUNNER_PATH])
    } finally {
      if (fd !== undefined) closeSync(fd)
      rmSync(envPath, { force: true })
    }
  } catch (err) {
    if (launch.runner === 'agy') await wipeDockerAgyToken(env, launch.channel, launch.threadTs, exec).catch(() => {})
    throw err
  }
}

export async function wipeDockerAgyToken(env: Env, channel: string, threadTs: string, exec: DockerExec = dockerExec) {
  const name = dockerContainerName(channel, threadTs)
  let inspected: { stdout: string; stderr: string }
  try {
    inspected = await exec(['inspect', '--format', '{{.State.Running}}', name])
  } catch {
    return
  }
  if (inspected.stdout.trim() === 'true') await exec(['exec', name, 'rm', '-f', AGY_TOKEN_PATH]).catch(() => {})
}

export async function pauseDockerSandbox(env: Env, channel: string, threadTs: string, exec: DockerExec = dockerExec) {
  const name = dockerContainerName(channel, threadTs)
  let inspected: { stdout: string; stderr: string }
  try {
    inspected = await exec(['inspect', '--format', '{{.State.Running}}', name])
  } catch {
    return
  }
  if (inspected.stdout.trim() === 'true') {
    await exec(['exec', name, 'rm', '-f', AGY_TOKEN_PATH]).catch(() => {})
    await exec(['stop', '-t', '10', name])
  }
}

export async function gcStoppedContainers(env: Env, maxAgeHours?: number, now = Date.now(), exec: DockerExec = dockerExec) {
  const hours = maxAgeHours ?? (Number(env.SANDBOX_STOPPED_GC_HOURS) || 72)
  const { stdout } = await exec([
    'ps',
    '-aq',
    '--filter',
    'label=slack_agent=1',
    '--filter',
    'status=exited',
    '--filter',
    'status=created',
    '--filter',
    'status=dead',
  ])
  const ids = stdout.split(/\s+/).filter(Boolean)
  if (!ids.length) return
  const cutoff = now - hours * 3_600_000
  const staleIds: string[] = []
  for (const id of ids) {
    try {
      const inspected = await exec(['inspect', '--format', '{{.Id}}\t{{.State.Status}}\t{{.State.FinishedAt}}\t{{.Created}}', id])
      const [, status, finishedAt, createdAt] = inspected.stdout.trim().split('\t')
      if (status === 'running') continue
      const finished = Date.parse(finishedAt ?? '')
      const created = Date.parse(createdAt ?? '')
      const timestamp = status === 'created' ? created : (finished > 0 ? finished : created)
      if (Number.isFinite(timestamp) && timestamp < cutoff) staleIds.push(id)
    } catch {
      // Container vanished between ps and inspect; skip safely.
    }
  }
  if (staleIds.length) await exec(['rm', ...staleIds])
}
