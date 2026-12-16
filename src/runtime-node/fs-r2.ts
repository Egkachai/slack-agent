import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'

export function createFsR2(rootDir: string): Pick<R2Bucket, 'head' | 'put' | 'get'> {
  const root = resolve(rootDir)
  mkdirSync(root, { recursive: true, mode: 0o700 })

  const targetFor = (key: string) => {
    if (!key || key.includes('\0') || key.includes('..')) throw new Error('invalid R2 key')
    const target = resolve(root, key)
    if (!target.startsWith(root + sep)) throw new Error('R2 key escapes its root')
    return target
  }

  return {
    async head(key: string) {
      const target = targetFor(key)
      try {
        return { key, size: statSync(target).size } as R2Object
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    },

    async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob) {
      const target = targetFor(key)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      const bytes = await bytesOf(value)
      const tmp = `${dirname(target)}/.tmp-${randomUUID()}`
      try {
        writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' })
        renameSync(tmp, target)
      } finally {
        rmSync(tmp, { force: true })
      }
      return { key, size: bytes.byteLength } as R2Object
    },

    async get(key: string) {
      const target = targetFor(key)
      try {
        const bytes = readFileSync(target)
        const body = new Response(new Uint8Array(bytes)).body!
        return {
          key,
          size: bytes.byteLength,
          body,
          arrayBuffer: async () => new Uint8Array(bytes).buffer,
        } as unknown as R2ObjectBody
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    },
  } as Pick<R2Bucket, 'head' | 'put' | 'get'>
}

async function bytesOf(value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob): Promise<Uint8Array> {
  if (value === null) return new Uint8Array()
  if (typeof value === 'string') return new TextEncoder().encode(value)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer())
  return new Uint8Array(await new Response(value).arrayBuffer())
}
