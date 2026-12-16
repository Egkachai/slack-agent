import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blobSha } from '../src/memory.ts'
import { pullMemory, pushMemory } from '../src/memory-store.ts'

async function localRepo(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'slack-agent-memory-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'memory.git')
  return { path, env: { MEMORY_BACKEND: 'local-git', MEMORY_GIT_PATH: path } as never }
}

function git(repo: string, args: string[], input?: string): string {
  return execFileSync('git', ['--git-dir', repo, ...args], { encoding: 'utf8', input }).trim()
}

const who = (channel: string, turnId: string) => ({ channel, threadTs: '1700000000.000100', turnId })

test('local-git auto-initializes a bare main repository and pulls empty memory', async (t) => {
  const { path, env } = await localRepo(t)
  assert.deepEqual(await pullMemory(env, 'CHANNELA'), [])
  assert.equal(git(path, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(git(path, ['cat-file', '-p', 'refs/heads/main:README.md']), '# Slack Agent memory')
  assert.match(git(path, ['rev-parse', 'refs/heads/main']), /^[0-9a-f]{40}$/)
})

test('local-git pushes and pulls nested notes while preserving unrelated directories and the root README', async (t) => {
  const { path, env } = await localRepo(t)
  const first = await pushMemory(env, who('CHANNELA', 'turn-a'), {
    base: {},
    changes: [
      { path: 'MEMORY.md', content: '- [Deploy](topic/deploy.md)\n' },
      { path: 'topic/deploy.md', content: 'npm run ship\n' },
      { path: 'topic/archive/old.md', content: 'old note\n' },
    ],
  })
  assert.match(first!, /^[0-9a-f]{40}$/)
  assert.deepEqual((await pullMemory(env, 'CHANNELA')).map((file) => file.path), ['MEMORY.md', 'topic/archive/old.md', 'topic/deploy.md'])
  assert.equal((await pullMemory(env, 'CHANNELA')).find((file) => file.path === 'topic/deploy.md')?.sha, await blobSha('npm run ship\n'))

  await pushMemory(env, who('CHANNELB', 'turn-b'), { base: {}, changes: [{ path: 'MEMORY.md', content: 'private to B\n' }] })
  await pushMemory(env, who('CHANNELA', 'turn-c'), { base: {}, changes: [{ path: 'topic/new/note.md', content: 'new note\n' }] })
  assert.equal((await pullMemory(env, 'CHANNELB'))[0].content, 'private to B\n')
  assert.equal((await pullMemory(env, 'CHANNELA')).find((file) => file.path === 'topic/deploy.md')?.content, 'npm run ship\n')
  assert.equal((await pullMemory(env, 'CHANNELA')).find((file) => file.path === 'topic/new/note.md')?.content, 'new note\n')
  assert.equal(git(path, ['cat-file', '-p', 'refs/heads/main:README.md']), '# Slack Agent memory')
})

test('local-git keeps identical paths in different channels isolated', async (t) => {
  const { env } = await localRepo(t)
  await pushMemory(env, who('CHANNELA', 'turn-a'), { base: {}, changes: [{ path: 'nested/note.md', content: 'channel A\n' }] })
  await pushMemory(env, who('CHANNELB', 'turn-b'), { base: {}, changes: [{ path: 'nested/note.md', content: 'channel B\n' }] })
  assert.deepEqual((await pullMemory(env, 'CHANNELA')).map((file) => [file.path, file.content]), [['nested/note.md', 'channel A\n']])
  assert.deepEqual((await pullMemory(env, 'CHANNELB')).map((file) => [file.path, file.content]), [['nested/note.md', 'channel B\n']])
})

test('concurrent local-git pushes retry the ref CAS and merge both writers', async (t) => {
  const { env } = await localRepo(t)
  await pushMemory(env, who('CHANNELA', 'seed'), { base: {}, changes: [{ path: 'MEMORY.md', content: '- base\n' }] })
  const pulled = await pullMemory(env, 'CHANNELA')
  const base = Object.fromEntries(pulled.map((file) => [file.path, file.sha]))
  const [one, two] = await Promise.all([
    pushMemory(env, who('CHANNELA', 'turn-one'), {
      base,
      changes: [
        { path: 'MEMORY.md', content: '- base\n- one\n' },
        { path: 'one/nested.md', content: 'one\n' },
      ],
    }),
    pushMemory(env, who('CHANNELA', 'turn-two'), {
      base,
      changes: [
        { path: 'MEMORY.md', content: '- base\n- two\n' },
        { path: 'two/nested.md', content: 'two\n' },
      ],
    }),
  ])
  assert.ok(one)
  assert.ok(two)
  const files = await pullMemory(env, 'CHANNELA')
  const index = files.find((file) => file.path === 'MEMORY.md')!.content
  assert.ok(index.includes('- base\n'))
  assert.ok(index.includes('- one\n'))
  assert.ok(index.includes('- two\n'))
  assert.equal(files.find((file) => file.path === 'one/nested.md')?.content, 'one\n')
  assert.equal(files.find((file) => file.path === 'two/nested.md')?.content, 'two\n')
})
