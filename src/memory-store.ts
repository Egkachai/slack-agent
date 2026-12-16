import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Env } from './env.ts'
import { githubHeaders, MEMORY_PERMISSIONS, mintInstallationToken, parseRepo } from './github.ts'
import { channelDir, commitMessage, isMemoryPath, MAX_FILES, planMerge, type PushBody, unionLines } from './memory.ts'

/**
 * The memory repo, read and written through GitHub's API or a local bare repository (the rules are
 * in src/memory.ts). Every call is for ONE channel's folder, and the channel comes from the caller's
 * verified token. The GitHub backend uses a token minted for the memory repo only.
 */

export interface MemoryFile {
  path: string
  sha: string
  content: string
}

/** How many times a push re-reads the branch when another thread pushed first. */
const PUSH_ATTEMPTS = 3

interface Repo {
  api: string
  headers: Record<string, string>
  fetch: typeof fetch
}

interface LocalTreeEntry {
  mode: string
  type: string
  sha: string
  name: string
}

const localRepoInitialisers = new Map<string, Promise<void>>()
const LOCAL_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'Slack Agent',
  GIT_AUTHOR_EMAIL: 'slack-agent@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Slack Agent',
  GIT_COMMITTER_EMAIL: 'slack-agent@users.noreply.github.com',
}

function execGit(args: string[], input?: string, extraEnv: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...extraEnv } },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`))
        else resolve(stdout)
      },
    )
    child.stdin!.end(input)
  })
}

function git(repo: string, args: string[], input?: string, extraEnv?: Record<string, string>): Promise<string> {
  return execGit(['--git-dir', repo, ...args], input, extraEnv)
}

async function localCommit(repo: string): Promise<string | null> {
  try {
    return (await git(repo, ['rev-parse', '--verify', 'refs/heads/main^{commit}'])).trim()
  } catch {
    return null
  }
}

async function initialiseLocalRepo(repo: string) {
  await fs.mkdir(dirname(repo), { recursive: true })
  await execGit(['init', '--bare', repo])
  await git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  if (await localCommit(repo)) return
  const blob = (await git(repo, ['hash-object', '-w', '--stdin'], '# Slack Agent memory\n')).trim()
  const tree = (await git(repo, ['mktree'], `100644 blob ${blob}\tREADME.md\n`)).trim()
  const commit = (await git(repo, ['commit-tree', tree, '-F', '-'], 'Initial memory repository\n', LOCAL_COMMIT_ENV)).trim()
  await git(repo, ['update-ref', 'refs/heads/main', commit])
}

async function ensureLocalRepo(env: Env): Promise<string> {
  const repo = env.MEMORY_GIT_PATH || join(env.DATA_DIR || '.', 'memory.git')
  if (await localCommit(repo)) return repo
  const existing = localRepoInitialisers.get(repo)
  if (existing) {
    await existing
    return repo
  }
  const initialising = (async () => {
    if (!(await localCommit(repo))) await initialiseLocalRepo(repo)
  })()
  localRepoInitialisers.set(repo, initialising)
  try {
    await initialising
  } finally {
    if (localRepoInitialisers.get(repo) === initialising) localRepoInitialisers.delete(repo)
  }
  return repo
}

async function localHead(repo: string): Promise<{ commit: string; tree: string }> {
  const commit = await localCommit(repo)
  if (!commit) throw new Error('the local memory repository has no main commit')
  const tree = (await git(repo, ['rev-parse', 'refs/heads/main^{tree}'])).trim()
  return { commit, tree }
}

async function localTreeEntries(repo: string, tree: string, recursive = false, dir?: string): Promise<LocalTreeEntry[]> {
  const output = await git(repo, ['ls-tree', '-z', ...(recursive ? ['-r', '--full-tree'] : []), tree, ...(dir ? ['--', dir] : [])])
  if (!output) return []
  return output.split('\0').filter(Boolean).map((record) => {
    const tab = record.indexOf('\t')
    const [mode, type, sha] = record.slice(0, tab).split(' ')
    return { mode, type, sha, name: record.slice(tab + 1) }
  })
}

async function localFolder(repo: string, dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  for (const entry of await localTreeEntries(repo, 'refs/heads/main', true, dir)) {
    const prefix = `${dir}/`
    if (entry.type === 'blob' && entry.name.startsWith(prefix)) {
      const path = entry.name.slice(prefix.length)
      if (isMemoryPath(path)) files[path] = entry.sha
    }
  }
  return files
}

async function localBlobText(repo: string, sha: string): Promise<string> {
  return git(repo, ['cat-file', '-p', sha])
}

function treeOrder(a: LocalTreeEntry, b: LocalTreeEntry): number {
  const left = `${a.name}${a.type === 'tree' ? '/' : ''}`
  const right = `${b.name}${b.type === 'tree' ? '/' : ''}`
  return left < right ? -1 : left > right ? 1 : 0
}

async function localWriteTree(repo: string, baseTree: string | null, operations: Map<string, string | null>): Promise<string | null> {
  const entries = new Map<string, LocalTreeEntry>()
  if (baseTree) for (const entry of await localTreeEntries(repo, baseTree)) entries.set(entry.name, entry)
  const nested = new Map<string, Map<string, string | null>>()
  for (const [path, sha] of operations) {
    const slash = path.indexOf('/')
    if (slash < 0) {
      if (sha === null) entries.delete(path)
      else entries.set(path, { mode: '100644', type: 'blob', sha, name: path })
      continue
    }
    const name = path.slice(0, slash)
    const child = nested.get(name) ?? new Map<string, string | null>()
    child.set(path.slice(slash + 1), sha)
    nested.set(name, child)
  }
  for (const [name, childOperations] of nested) {
    const existing = entries.get(name)
    const sha = await localWriteTree(repo, existing?.type === 'tree' ? existing.sha : null, childOperations)
    if (sha) entries.set(name, { mode: '040000', type: 'tree', sha, name })
    else entries.delete(name)
  }
  if (!entries.size) return null
  const input = [...entries.values()].sort(treeOrder).map((entry) => `${entry.mode} ${entry.type} ${entry.sha}\t${entry.name}\0`).join('')
  return (await git(repo, ['mktree', '-z'], input)).trim()
}

async function pullLocalMemory(env: Env, channel: string): Promise<MemoryFile[]> {
  const repo = await ensureLocalRepo(env)
  const dir = channelDir(channel)
  const shas = Object.entries(await localFolder(repo, dir)).slice(0, MAX_FILES)
  return Promise.all(shas.map(async ([path, sha]) => ({ path, sha, content: await localBlobText(repo, sha) })))
}

async function pushLocalMemory(env: Env, who: { channel: string; threadTs: string; turnId: string }, push: PushBody): Promise<string | null> {
  const repo = await ensureLocalRepo(env)
  const dir = channelDir(who.channel)
  for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
    const { commit, tree } = await localHead(repo)
    const remote = await localFolder(repo, dir)
    const steps = await planMerge(remote, push, who.turnId)
    if (!steps.length) return null

    const operations = new Map<string, string | null>()
    for (const step of steps) {
      const path = `${dir}/${step.path}`
      if (step.kind === 'delete') {
        operations.set(path, null)
        continue
      }
      const content = step.kind === 'union' ? unionLines(remote[step.path] ? await localBlobText(repo, remote[step.path]) : '', step.content) : step.content
      const sha = (await git(repo, ['hash-object', '-w', '--stdin'], content)).trim()
      operations.set(path, sha)
    }
    const newTree = await localWriteTree(repo, tree, operations)
    if (!newTree) throw new Error('the local memory tree cannot be empty')
    const created = (await git(
      repo,
      ['commit-tree', newTree, '-p', commit, '-F', '-'],
      commitMessage(dir, who.threadTs, steps),
      LOCAL_COMMIT_ENV,
    )).trim()
    try {
      await git(repo, ['update-ref', 'refs/heads/main', created, commit])
      return created
    } catch (err) {
      if (attempt >= PUSH_ATTEMPTS) throw err
      const latest = await localCommit(repo)
      if (!latest || latest === commit) throw err
    }
  }
  return null
}

async function openRepo(env: Env, fetchImpl: typeof fetch): Promise<Repo> {
  const repo = parseRepo(env.MEMORY_REPO)
  if (!repo) throw new Error('MEMORY_REPO is not set to owner/name')
  const token = await mintInstallationToken(env, fetchImpl, { permissions: { ...MEMORY_PERMISSIONS }, repositories: [repo.name] })
  return { api: `https://api.github.com/repos/${repo.owner}/${repo.name}`, headers: githubHeaders(token), fetch: fetchImpl }
}

async function gh<T>(repo: Repo, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await repo.fetch(`${repo.api}${path}`, {
    method: init.method ?? 'GET',
    headers: { ...repo.headers, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  })
  if (!res.ok) throw new GitHubError(res.status, `github ${init.method ?? 'GET'} ${path.split('?')[0]}: ${res.status} ${(await res.text()).slice(0, 300)}`)
  return (await res.json()) as T
}

class GitHubError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** The default branch's head commit and root tree. An empty repo has neither; setup says to add a README. */
async function head(repo: Repo) {
  const { default_branch: branch } = await gh<{ default_branch: string }>(repo, '')
  let commit: string
  try {
    commit = (await gh<{ object: { sha: string } }>(repo, `/git/ref/heads/${encodeURIComponent(branch)}`)).object.sha
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 404 || err.status === 409)) {
      throw new Error('the memory repo has no commits yet. Add a README to it on GitHub, then try again.')
    }
    throw err
  }
  const tree = (await gh<{ tree: { sha: string } }>(repo, `/git/commits/${commit}`)).tree.sha
  return { branch, commit, tree }
}

/** The channel's folder as path -> sha, paths relative to the folder. Empty when the folder is new. */
async function folder(repo: Repo, rootTree: string, dir: string): Promise<Record<string, string>> {
  const root = await gh<{ tree: Array<{ path: string; type: string; sha: string }> }>(repo, `/git/trees/${rootTree}`)
  const entry = root.tree.find((e) => e.path === dir && e.type === 'tree')
  if (!entry) return {}
  const sub = await gh<{ tree: Array<{ path: string; type: string; sha: string }>; truncated?: boolean }>(
    repo,
    `/git/trees/${entry.sha}?recursive=1`,
  )
  if (sub.truncated) throw new Error(`the memory folder ${dir} is too big for GitHub to list`)
  const files: Record<string, string> = {}
  for (const e of sub.tree) if (e.type === 'blob' && isMemoryPath(e.path)) files[e.path] = e.sha
  return files
}

async function blobText(repo: Repo, sha: string) {
  const blob = await gh<{ content: string; encoding: string }>(repo, `/git/blobs/${sha}`)
  const bytes = Uint8Array.from(atob(blob.content.replace(/\s+/g, '')), (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

/** Every note in the channel's folder, with its sha. */
export async function pullMemory(env: Env, channel: string, fetchImpl: typeof fetch = fetch): Promise<MemoryFile[]> {
  if (env.MEMORY_BACKEND === 'local-git') return pullLocalMemory(env, channel)
  const repo = await openRepo(env, fetchImpl)
  const dir = channelDir(channel)
  const { tree } = await head(repo)
  const shas = Object.entries(await folder(repo, tree, dir)).slice(0, MAX_FILES)
  return Promise.all(shas.map(async ([path, sha]) => ({ path, sha, content: await blobText(repo, sha) })))
}

/**
 * Commits the sandbox's changes to the channel's folder. Merges against the folder as it is NOW
 * (src/memory.ts planMerge) and moves the branch without force, so a thread that pushed in between
 * is never overwritten: the push re-reads and merges again. Returns the commit, or null when
 * there was nothing to change.
 */
export async function pushMemory(
  env: Env,
  who: { channel: string; threadTs: string; turnId: string },
  push: PushBody,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (env.MEMORY_BACKEND === 'local-git') return pushLocalMemory(env, who, push)
  const repo = await openRepo(env, fetchImpl)
  const dir = channelDir(who.channel)
  for (let attempt = 1; ; attempt++) {
    const { branch, commit, tree } = await head(repo)
    const remote = await folder(repo, tree, dir)
    const steps = await planMerge(remote, push, who.turnId)
    if (!steps.length) return null

    const entries = await Promise.all(
      steps.map(async (s) => {
        const path = `${dir}/${s.path}`
        if (s.kind === 'delete') return { path, mode: '100644', type: 'blob', sha: null }
        const content = s.kind === 'union' ? unionLines(await blobText(repo, remote[s.path]), s.content) : s.content
        return { path, mode: '100644', type: 'blob', content }
      }),
    )
    const newTree = await gh<{ sha: string }>(repo, '/git/trees', { method: 'POST', body: { base_tree: tree, tree: entries } })
    const created = await gh<{ sha: string }>(repo, '/git/commits', {
      method: 'POST',
      body: { message: commitMessage(dir, who.threadTs, steps), tree: newTree.sha, parents: [commit] },
    })
    try {
      await gh(repo, `/git/refs/heads/${encodeURIComponent(branch)}`, { method: 'PATCH', body: { sha: created.sha, force: false } })
      return created.sha
    } catch (err) {
      // 422: the branch moved (another thread pushed). Merge again against the new head.
      if (!(err instanceof GitHubError && err.status === 422) || attempt >= PUSH_ATTEMPTS) throw err
    }
  }
}
