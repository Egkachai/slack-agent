import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFsR2 } from '../src/runtime-node/fs-r2.ts'

test('fs-r2 rejects path traversal, empty keys, and NUL bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-r2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bucket = createFsR2(dir)

  for (const bad of ['', '../escape.txt', 'a/../b.txt', 'a\0b.txt', '/etc/passwd']) {
    await assert.rejects(() => bucket.head(bad), /invalid|escape/)
    await assert.rejects(() => bucket.put(bad, 'x'), /invalid|escape/)
    await assert.rejects(() => bucket.get(bad), /invalid|escape/)
  }
})

test('fs-r2 writes atomically with 0700 dirs and 0600 files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-r2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'transcripts')
  const bucket = createFsR2(root)

  const key = 'C123/1761800000.000100/turn-1.jsonl.gz'
  assert.equal(await bucket.head(key), null)
  assert.equal(await bucket.get(key), null)

  await bucket.put(key, 'first-payload')
  await bucket.put(key, new TextEncoder().encode('second-payload'))

  const head = await bucket.head(key)
  assert.deepEqual(head, { key, size: 14 })
  const obj = await bucket.get(key)
  assert.ok(obj)
  assert.equal(await new Response(obj.body).text(), 'second-payload')

  assert.equal(statSync(root).mode & 0o777, 0o700)
  assert.equal(statSync(join(root, 'C123', '1761800000.000100')).mode & 0o777, 0o700)
  assert.equal(statSync(join(root, key)).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(join(root, 'C123', '1761800000.000100')), ['turn-1.jsonl.gz'])
})
