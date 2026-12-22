import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getBoxAssets } from '../src/assets.ts'
import type { Env } from '../src/env.ts'
import {
  dockerContainerName,
  formatEnvFile,
  gcStoppedContainers,
  launchDockerTurn,
  pauseDockerSandbox,
  type DockerExec,
} from '../src/sandbox-docker.ts'
import type { Launch } from '../src/sandbox.ts'

interface Call {
  args: string[]
  opts?: { input?: string }
}

const ok = (stdout = '') => ({ stdout, stderr: '' })
const isDetachedRun = (args: string[]) => args[0] === 'exec' && args[1] === '-d'

function tempRuntime(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-docker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function dockerEnv(runtimeDir: string): Env {
  return {
    SANDBOX_PROVIDER: 'docker',
    SANDBOX_RUNTIME_DIR: runtimeDir,
    SANDBOX_TEMPLATE: 'slack-agent-test:latest',
  } as unknown as Env
}

function launch(overrides: Partial<Launch> = {}): Launch {
  return {
    channel: 'C123',
    threadTs: '1700000000.000100',
    turnId: 'turn-1',
    sessionId: 'session-1',
    prompt: 'private prompt text',
    callbackUrl: 'https://sandbox.example.com/sandbox/callback',
    callbackToken: 'callback-token-value',
    transcriptUrl: 'https://sandbox.example.com/sandbox/transcript',
    progressUrl: 'https://sandbox.example.com/sandbox/progress',
    memoryUrl: 'https://sandbox.example.com/sandbox/memory',
    origin: 'https://sandbox.example.com',
    toolsToken: 'agent-tools-token-value',
    files: [],
    model: 'claude-test-model',
    runner: 'claude',
    claudeEnvs: { CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth-token-value' },
    channelEnvs: { CHANNEL_SECRET: 'channel-secret-value' },
    githubToken: 'github-token-value',
    deadline: 1_800_000_000_000,
    ...overrides,
  }
}

test('docker create applies the hardened runtime flags and labels', async (t) => {
  const dir = tempRuntime(t)
  const launchData = launch()
  const calls: Call[] = []
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'inspect') throw new Error('No such container')
    return ok()
  }

  await launchDockerTurn(dockerEnv(dir), launchData, exec)

  const create = calls.find((call) => call.args[0] === 'create')!.args
  assert.ok(create.includes('--init'))
  assert.ok(create.includes('--pull=never'))
  assert.ok(create.includes('--cap-drop=ALL'))
  assert.ok(create.includes('--security-opt=no-new-privileges:true'))
  assert.ok(create.includes('--memory=2g'))
  assert.ok(create.includes('--memory-swap=2g'))
  assert.ok(create.includes('--cpus=2'))
  assert.ok(create.includes('--pids-limit=256'))
  assert.ok(create.some((arg, i) => arg === '--label' && /^slack_last_used=\d+$/.test(create[i + 1] ?? '')))
  for (const [flag, value] of [
    ['--name', dockerContainerName(launchData.channel, launchData.threadTs)],
    ['--network', 'slack-sandbox-net'],
    ['--dns', '1.1.1.1'],
    ['--dns', '8.8.8.8'],
    ['--label', 'slack_agent=1'],
    // Coolify's nightly cleanup removes stopped containers labelled coolify.managed=true.
    ['--label', 'coolify.managed=false'],
    ['--label', `slack_channel=${launchData.channel}`],
    ['--label', `slack_thread=${launchData.threadTs}`],
  ]) {
    assert.ok(create.some((arg, i) => arg === flag && create[i + 1] === value), `${flag} ${value}`)
  }
  assert.ok(calls.some((call) => call.args[0] === 'start'))
})

test('launch keeps secrets out of argv and writes a private, precedence-safe env file that is removed', async (t) => {
  const dir = tempRuntime(t)
  const launchData = launch({
    channelEnvs: {
      CHANNEL_SECRET: 'channel-secret-value',
      AGENT_TOOLS_TOKEN: 'channel-tools-token-must-lose',
      CLAUDE_CODE_OAUTH_TOKEN: 'channel-claude-token-must-lose',
      CALLBACK_TOKEN: 'channel-callback-token-must-lose',
    },
  })
  const calls: Call[] = []
  let envPath = ''
  let envContent = ''
  let envMode = 0
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'inspect') throw new Error('No such container')
    if (isDetachedRun(args)) {
      envPath = args[args.indexOf('--env-file') + 1]
      envContent = readFileSync(envPath, 'utf8')
      envMode = statSync(envPath).mode & 0o777
    }
    return ok()
  }

  await launchDockerTurn(dockerEnv(dir), launchData, exec)

  const secrets = [
    launchData.callbackToken,
    launchData.claudeEnvs.CLAUDE_CODE_OAUTH_TOKEN,
    launchData.toolsToken,
    launchData.githubToken!,
    ...Object.values(launchData.channelEnvs),
    launchData.prompt,
  ]
  for (const call of calls) {
    for (const secret of secrets) assert.equal(call.args.join('\n').includes(secret), false, `secret leaked in ${call.args[0]} argv`)
  }
  const injection = calls.find((call) => call.args[0] === 'exec' && call.args.includes('-e'))!
  const injectionPayload = JSON.parse(injection.opts!.input!) as Record<string, unknown>
  assert.equal(injectionPayload['/home/user/.gemini/antigravity-cli/antigravity-oauth-token'], null)
  assert.ok(injection.opts?.input?.includes(launchData.prompt))
  assert.match(calls.find((call) => call.args.at(-1) === '-s')!.opts!.input!, /credential\.https:\/\/github\.com\.helper/)

  assert.equal(envMode, 0o600)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.match(envContent, /CHANNEL_SECRET=channel-secret-value\n/)
  assert.match(envContent, /AGENT_TOOLS_TOKEN=agent-tools-token-value\n/)
  assert.match(envContent, /CLAUDE_CODE_OAUTH_TOKEN=claude-oauth-token-value\n/)
  assert.match(envContent, /CALLBACK_TOKEN=callback-token-value\n/)
  assert.match(envContent, /GH_TOKEN=github-token-value\n/)
  assert.doesNotMatch(envContent, /must-lose/)
  assert.ok(envContent.indexOf('CHANNEL_SECRET=channel-secret-value') < envContent.indexOf('AGENT_TOOLS_TOKEN=agent-tools-token-value'))
  assert.equal(existsSync(envPath), false)
  assert.deepEqual(readdirSync(dir), [])
})

test('agy injects instructions and the host OAuth token through stdin with private modes only', async (t) => {
  const dir = tempRuntime(t)
  const tokenPath = join(dir, 'host-agy-oauth-token')
  const token = 'placeholder-agy-oauth-token'
  writeFileSync(tokenPath, token)
  const env = { ...dockerEnv(dir), AGY_OAUTH_TOKEN_PATH: tokenPath }
  const calls: Call[] = []
  let envContent = ''
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'inspect') return ok('true\n')
    if (isDetachedRun(args)) envContent = readFileSync(args[args.indexOf('--env-file') + 1], 'utf8')
    return ok()
  }

  await launchDockerTurn(env, launch({ runner: 'agy', model: 'gemini-test-model', claudeEnvs: {} }), exec)

  const injection = calls.find((call) => call.args[0] === 'exec' && call.args.includes('-e'))!
  const payload = JSON.parse(injection.opts!.input!) as Record<string, string | { data: string; mode: number; dirMode: number }>
  assert.equal(payload['/home/user/.gemini/GEMINI.md'], getBoxAssets().GEMINI_INSTRUCTIONS)
  assert.deepEqual(payload['/home/user/.gemini/antigravity-cli/antigravity-oauth-token'], {
    data: token,
    mode: 0o600,
    dirMode: 0o700,
  })
  for (const call of calls) assert.equal(call.args.join('\n').includes(token), false, 'agy token leaked into argv')
  assert.equal(envContent.includes(token), false, 'agy token leaked into --env-file')
  assert.match(envContent, /AGENT_RUNNER=agy\n/)
  assert.doesNotMatch(envContent, /CLAUDE_CODE_OAUTH_TOKEN/)
})

test('agy detached launch failure wipes the injected OAuth token before rethrowing', async (t) => {
  const dir = tempRuntime(t)
  const tokenPath = join(dir, 'host-agy-oauth-token')
  writeFileSync(tokenPath, 'placeholder-agy-oauth-token')
  const calls: Call[] = []
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'inspect') return ok('true\n')
    if (isDetachedRun(args)) throw new Error('detached agy exec failed')
    return ok()
  }

  await assert.rejects(
    () => launchDockerTurn({ ...dockerEnv(dir), AGY_OAUTH_TOKEN_PATH: tokenPath }, launch({ runner: 'agy', claudeEnvs: {} }), exec),
    /detached agy exec failed/,
  )
  const name = dockerContainerName('C123', '1700000000.000100')
  const detachedIndex = calls.findIndex((call) => isDetachedRun(call.args))
  const wipeIndex = calls.findIndex((call) => call.args[0] === 'exec' && call.args.includes('rm'))
  assert.ok(detachedIndex >= 0 && wipeIndex > detachedIndex)
  assert.deepEqual(calls[wipeIndex].args, [
    'exec',
    name,
    'rm',
    '-f',
    '/home/user/.gemini/antigravity-cli/antigravity-oauth-token',
  ])
})

test('agy post-injection formatEnvFile failure still wipes the injected OAuth token', async (t) => {
  const dir = tempRuntime(t)
  const tokenPath = join(dir, 'host-agy-oauth-token')
  writeFileSync(tokenPath, 'placeholder-agy-oauth-token')
  const calls: Call[] = []
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    return ok(args[0] === 'inspect' ? 'true\n' : '')
  }

  await assert.rejects(
    () =>
      launchDockerTurn(
        { ...dockerEnv(dir), AGY_OAUTH_TOKEN_PATH: tokenPath },
        launch({ runner: 'agy', claudeEnvs: {}, channelEnvs: { BAD_SECRET: 'line\nbreak' } }),
        exec,
      ),
    /forbidden newline, carriage return, or NUL/,
  )

  const name = dockerContainerName('C123', '1700000000.000100')
  const injectIndex = calls.findIndex((call) => call.args[0] === 'exec' && call.args.includes('-e'))
  const wipeIndex = calls.findIndex((call) => call.args[0] === 'exec' && call.args.includes('rm'))
  assert.ok(injectIndex >= 0 && wipeIndex > injectIndex)
  assert.deepEqual(calls[wipeIndex].args, [
    'exec',
    name,
    'rm',
    '-f',
    '/home/user/.gemini/antigravity-cli/antigravity-oauth-token',
  ])
  assert.deepEqual(readdirSync(dir), ['host-agy-oauth-token'])
})

test('agy WRITE_FILES_SCRIPT failure still wipes any partial OAuth token', async (t) => {
  const dir = tempRuntime(t)
  const tokenPath = join(dir, 'host-agy-oauth-token')
  writeFileSync(tokenPath, 'placeholder-agy-oauth-token')
  const calls: Call[] = []
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'inspect') return ok('true\n')
    if (args[0] === 'exec' && args.includes('-e')) throw new Error('write files failed')
    return ok()
  }

  await assert.rejects(
    () => launchDockerTurn({ ...dockerEnv(dir), AGY_OAUTH_TOKEN_PATH: tokenPath }, launch({ runner: 'agy', claudeEnvs: {} }), exec),
    /write files failed/,
  )

  const name = dockerContainerName('C123', '1700000000.000100')
  const injectIndex = calls.findIndex((call) => call.args[0] === 'exec' && call.args.includes('-e'))
  const wipeIndex = calls.findIndex((call) => call.args[0] === 'exec' && call.args.includes('rm'))
  assert.ok(injectIndex >= 0 && wipeIndex > injectIndex)
  assert.deepEqual(calls[wipeIndex].args, [
    'exec',
    name,
    'rm',
    '-f',
    '/home/user/.gemini/antigravity-cli/antigravity-oauth-token',
  ])
})

test('launch removes the env file when the detached docker exec fails', async (t) => {
  const dir = tempRuntime(t)
  let envPath = ''
  const exec: DockerExec = async (args) => {
    if (args[0] === 'inspect') return ok('true\n')
    if (isDetachedRun(args)) {
      envPath = args[args.indexOf('--env-file') + 1]
      assert.equal(existsSync(envPath), true)
      throw new Error('detached exec failed')
    }
    return ok()
  }

  await assert.rejects(() => launchDockerTurn(dockerEnv(dir), launch(), exec), /detached exec failed/)
  assert.equal(existsSync(envPath), false)
  assert.deepEqual(readdirSync(dir), [])
})

test('formatEnvFile validates names and rejects line breaks and NUL bytes', async (t) => {
  assert.equal(formatEnvFile({ GOOD_NAME: 'value', _OTHER: 'with spaces' }), 'GOOD_NAME=value\n_OTHER=with spaces\n')
  for (const key of ['1BAD', 'BAD-NAME', 'BAD=NAME', '']) {
    assert.throws(() => formatEnvFile({ [key]: 'value' }), /Invalid environment variable name/)
  }
  for (const value of ['line\nbreak', 'carriage\rreturn', 'nul\0byte']) {
    assert.throws(() => formatEnvFile({ GOOD: value }), /forbidden newline, carriage return, or NUL/)

    const dir = tempRuntime(t)
    const calls: Call[] = []
    const exec: DockerExec = async (args, opts) => {
      calls.push({ args, opts })
      return ok(args[0] === 'inspect' ? 'true\n' : '')
    }
    await assert.rejects(
      () => launchDockerTurn(dockerEnv(dir), launch({ channelEnvs: { CHANNEL_SECRET: value } }), exec),
      /forbidden newline, carriage return, or NUL/,
    )
    assert.equal(calls.some((call) => isDetachedRun(call.args)), false)
    assert.deepEqual(readdirSync(dir), [])
  }
})

test('a stopped container is resumed without being recreated', async (t) => {
  const dir = tempRuntime(t)
  const calls: Call[] = []
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    return ok(args[0] === 'inspect' ? 'false\n' : '')
  }

  await launchDockerTurn(dockerEnv(dir), launch({ githubToken: null }), exec)

  assert.ok(calls.some((call) => call.args[0] === 'start'))
  assert.equal(calls.some((call) => call.args[0] === 'create'), false)
})

test('pause wipes the agy token before stopping a running container with a ten-second grace period', async () => {
  const calls: Call[] = []
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'exec') throw new Error('token already absent')
    return ok(args[0] === 'inspect' ? 'true\n' : '')
  }

  await pauseDockerSandbox({} as Env, 'C123', '1700000000.000100', exec)

  const name = dockerContainerName('C123', '1700000000.000100')
  assert.deepEqual(calls[1].args, ['exec', name, 'rm', '-f', '/home/user/.gemini/antigravity-cli/antigravity-oauth-token'])
  assert.deepEqual(calls[2].args, ['stop', '-t', '10', name])
})

test('garbage collection removes only stale non-running agent containers and skips vanished ones', async () => {
  const now = Date.parse('2026-12-16T12:00:00.000Z')
  const calls: Call[] = []
  const exec: DockerExec = async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'ps') return ok('old-container\nfresh-container\nold-created\nvanished\ninvalid-date\n')
    if (args[0] === 'inspect') {
      const id = args.at(-1)
      if (id === 'old-container') return ok(`old-container\texited\t${new Date(now - 73 * 3_600_000).toISOString()}\t${new Date(now - 80 * 3_600_000).toISOString()}`)
      if (id === 'fresh-container') return ok(`fresh-container\texited\t${new Date(now - 71 * 3_600_000).toISOString()}\t${new Date(now - 80 * 3_600_000).toISOString()}`)
      if (id === 'old-created') return ok(`old-created\tcreated\t0001-01-01T00:00:00Z\t${new Date(now - 74 * 3_600_000).toISOString()}`)
      if (id === 'vanished') throw new Error('No such object')
      if (id === 'invalid-date') return ok('invalid-date\texited\tnot-a-date\tnot-a-date')
    }
    return ok()
  }

  await gcStoppedContainers({} as Env, 72, now, exec)

  assert.deepEqual(calls[0].args, [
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
  assert.deepEqual(calls.at(-1)!.args, ['rm', 'old-container', 'old-created'])
})

test('the Linux image is marked so a Coolify cleanup on the same host keeps it', () => {
  const dockerfile = readFileSync('template/Dockerfile.linux', 'utf8')
  assert.match(dockerfile, /^LABEL coolify\.managed="true"$/m)
})
