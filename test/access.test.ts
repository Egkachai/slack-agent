// The web UI's sign-in check (src/access.ts): a Cloudflare Access JWT, checked by the Worker too.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  accessConfig,
  accessIdentity,
  checkClaims,
  createUiLoginToken,
  isValidSessionSecret,
  normaliseTeamDomain,
  redeemUiLoginToken,
  revokeUserUiSessions,
  signUiSessionCookie,
  UI_SESSION_COOKIE,
  verifyAccessJwt,
  verifyUiSessionCookie,
  type AccessJwk,
} from '../src/access.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const ISSUER = 'https://myteam.cloudflareaccess.com'
const AUD = 'a'.repeat(64)
const CONFIG = { issuer: ISSUER, aud: AUD }
const NOW = 1_800_000_000

function b64url(bytes: Uint8Array | string) {
  const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
  let s = ''
  for (const b of raw) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function keyPair(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as AccessJwk
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid } }
}

async function sign(privateKey: CryptoKey, claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1' }) {
  const head = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(head)))
  return `${head}.${b64url(sig)}`
}

const good = { iss: ISSUER, aud: [AUD], exp: NOW + 600, nbf: NOW - 10, email: 'me@example.com' }

test('the team domain can be written three ways, and nothing else is accepted', () => {
  assert.equal(normaliseTeamDomain('myteam'), ISSUER)
  assert.equal(normaliseTeamDomain('myteam.cloudflareaccess.com'), ISSUER)
  assert.equal(normaliseTeamDomain('https://MyTeam.cloudflareaccess.com/'), ISSUER)
  assert.equal(normaliseTeamDomain('evil.example.com'), null)
  assert.equal(normaliseTeamDomain('myteam.cloudflareaccess.com/path'), null)
  assert.equal(normaliseTeamDomain(''), null)
})

test('rule 1: with the team domain or the AUD unset, the UI is closed to everyone', async () => {
  assert.equal(accessConfig({}), null)
  assert.equal(accessConfig({ ACCESS_TEAM_DOMAIN: 'myteam', ACCESS_AUD: '' }), null)
  assert.equal(accessConfig({ ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: AUD }), null)
  assert.deepEqual(accessConfig({ ACCESS_TEAM_DOMAIN: 'myteam', ACCESS_AUD: AUD }), CONFIG)
  const result = await accessIdentity(new Request('https://w.example/ui/', { headers: { 'cf-access-jwt-assertion': 'x.y.z' } }), {})
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.status, 503)
})

test('rule 2: a JWT signed by the team, for this app, in its window, lets the person in', async () => {
  const { privateKey, jwk } = await keyPair('k1')
  const token = await sign(privateKey, good)
  const result = await verifyAccessJwt(token, CONFIG, async () => [jwk], NOW)
  assert.deepEqual(result, { ok: true, identity: { email: 'me@example.com' } })
  // A string aud is fine too.
  assert.equal((await verifyAccessJwt(await sign(privateKey, { ...good, aud: AUD }), CONFIG, async () => [jwk], NOW)).ok, true)
})

test('rule 2: a forged, foreign, stale or malformed JWT is refused', async () => {
  const { privateKey, jwk } = await keyPair('k1')
  const other = await keyPair('k1')
  const keys = async () => [jwk]
  const refused = async (token: string | null) => {
    const r = await verifyAccessJwt(token, CONFIG, keys, NOW)
    assert.equal(r.ok, false)
    return r.ok ? '' : r.error
  }
  assert.match(await refused(null), /no Access token/)
  assert.match(await refused('abc'), /malformed/)
  assert.match(await refused(await sign(other.privateKey, good)), /signature/)
  assert.match(await refused(await sign(privateKey, { ...good, iss: 'https://other.cloudflareaccess.com' })), /another team/)
  assert.match(await refused(await sign(privateKey, { ...good, aud: ['b'.repeat(64)] })), /another application/)
  assert.match(await refused(await sign(privateKey, { ...good, exp: NOW - 120 })), /expired/)
  assert.match(await refused(await sign(privateKey, { ...good, nbf: NOW + 600 })), /not valid yet/)
  assert.match(await refused(await sign(privateKey, good, { alg: 'HS256', kid: 'k1' })), /RS256/)
  assert.match(await refused(await sign(privateKey, good, { alg: 'none', kid: 'k1' })), /RS256/)
  assert.match(await refused(await sign(privateKey, good, { alg: 'RS256', kid: 'k9' })), /unknown key/)
  // The body swapped under a valid signature.
  const token = await sign(privateKey, good)
  const [h, , s] = token.split('.')
  assert.match(await refused(`${h}.${b64url(JSON.stringify({ ...good, email: 'boss@example.com' }))}.${s}`), /signature/)
})

test('a key the cache does not have is fetched once more, for a rotation', async () => {
  const { privateKey, jwk } = await keyPair('k2')
  const calls: boolean[] = []
  const keys = async (refresh: boolean) => {
    calls.push(refresh)
    return refresh ? [jwk] : []
  }
  const r = await verifyAccessJwt(await sign(privateKey, good, { alg: 'RS256', kid: 'k2' }), CONFIG, keys, NOW)
  assert.equal(r.ok, true)
  assert.deepEqual(calls, [false, true])
})

test('the claim checks allow a minute of clock skew and no more', () => {
  assert.equal(checkClaims({ ...good, exp: NOW - 30 }, CONFIG, NOW), null)
  assert.match(checkClaims({ ...good, exp: NOW - 61 }, CONFIG, NOW) ?? '', /expired/)
  assert.match(checkClaims({ ...good, exp: undefined }, CONFIG, NOW) ?? '', /expired/)
})


function fakeD1() {
  const sqlite = new DatabaseSync(':memory:')
  for (const file of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) sqlite.exec(readFileSync(join(root, 'migrations', file), 'utf8'))
  const DB = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const stmt = sqlite.prepare(sql)
          const args = params as never[]
          return {
            run: async () => ({ meta: { changes: Number(stmt.run(...args).changes) } }),
            all: async () => ({ results: stmt.all(...args).map((row) => ({ ...row })) }),
            first: async () => {
              const row = stmt.get(...args)
              return row ? { ...row } : null
            },
          }
        },
      }
    },
  }
  return { sqlite, DB: DB as unknown as D1Database }
}

const SESSION_SECRET = 'a'.repeat(64)
const UI_ORIGIN = 'https://agent.example.com:8443'
const tailscaleEnv = (DB: D1Database) => ({
  DB,
  RUNTIME: 'node',
  UI_AUTH_MODE: 'tailscale',
  UI_HOST: 'agent.example.com:8443',
  UI_SESSION_SECRET: SESSION_SECRET,
  ALLOWED_SLACK_USERS: 'UALLOWED',
})

async function sessionCookie(jti: string, sub = 'slack:UALLOWED', aud = UI_ORIGIN) {
  return signUiSessionCookie(SESSION_SECRET, { jti, aud, sub, exp: Math.floor(Date.now() / 1000) + 3600 })
}

function uiRequest(cookie?: string, headers: Record<string, string> = {}) {
  return new Request(`${UI_ORIGIN}/ui/`, { headers: { ...(cookie ? { cookie: `${UI_SESSION_COOKIE}=${cookie}` } : {}), ...headers } })
}

test('Tailscale session cookies use HMAC-SHA256 and check audience, expiry and payload fields', async () => {
  assert.equal(isValidSessionSecret(` ${SESSION_SECRET} `), true)
  assert.equal(isValidSessionSecret('abc'), false)
  const now = Math.floor(Date.now() / 1000)
  const token = await signUiSessionCookie(SESSION_SECRET, { jti: 'session-1', aud: UI_ORIGIN, sub: 'slack:UALLOWED', exp: now + 60 })
  assert.deepEqual(await verifyUiSessionCookie(SESSION_SECRET, token, UI_ORIGIN, now), {
    jti: 'session-1',
    aud: UI_ORIGIN,
    sub: 'slack:UALLOWED',
    exp: now + 60,
  })
  assert.equal(await verifyUiSessionCookie(SESSION_SECRET, token, 'https://other.example.com', now), null)
  const expired = await signUiSessionCookie(SESSION_SECRET, { jti: 'session-2', aud: UI_ORIGIN, sub: 'slack:UALLOWED', exp: now })
  assert.equal(await verifyUiSessionCookie(SESSION_SECRET, expired, UI_ORIGIN, now), null)
  assert.equal(await verifyUiSessionCookie('b'.repeat(64), token, UI_ORIGIN, now), null)
  assert.equal(await verifyUiSessionCookie(SESSION_SECRET, 'not-a-cookie', UI_ORIGIN, now), null)
})

test('a valid Tailscale cookie must still name a live session in D1', async () => {
  const { DB, sqlite } = fakeD1()
  const env = tailscaleEnv(DB)
  sqlite.prepare('INSERT INTO ui_sessions (jti, sub, expires_at, revoked_at) VALUES (?, ?, ?, NULL)').run('live-session', 'slack:UALLOWED', Date.now() + 60_000)
  const result = await accessIdentity(uiRequest(await sessionCookie('live-session')), env)
  assert.deepEqual(result, { ok: true, identity: { email: 'slack:UALLOWED' } })
})

test('a revoked session id is refused even with a valid cookie signature', async () => {
  const { DB, sqlite } = fakeD1()
  const env = tailscaleEnv(DB)
  sqlite.prepare('INSERT INTO ui_sessions (jti, sub, expires_at, revoked_at) VALUES (?, ?, ?, ?)').run('revoked-session', 'slack:UALLOWED', Date.now() + 60_000, Date.now())
  const result = await accessIdentity(uiRequest(await sessionCookie('revoked-session')), env)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.status, 403)
})

test('removing a Slack user from the allowlist revokes their effective UI access', async () => {
  const { DB, sqlite } = fakeD1()
  const env = { ...tailscaleEnv(DB), ALLOWED_SLACK_USERS: 'UOTHER' }
  sqlite.prepare('INSERT INTO ui_sessions (jti, sub, expires_at, revoked_at) VALUES (?, ?, ?, NULL)').run('live-session', 'slack:UALLOWED', Date.now() + 60_000)
  const result = await accessIdentity(uiRequest(await sessionCookie('live-session')), env)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.status, 403)
})

test('the Tailscale header fast-path needs both identity headers and a listed login', async () => {
  const { DB } = fakeD1()
  const env = { ...tailscaleEnv(DB), ALLOWED_TAILSCALE_USERS: 'person@example.com, other@example.com' }
  const valid = await accessIdentity(uiRequest(undefined, { 'tailscale-user-login': ' Person@Example.com ', 'tailscale-user-name': 'Example Person' }), env)
  assert.deepEqual(valid, { ok: true, identity: { email: 'person@example.com' } })
  const missingName = await accessIdentity(uiRequest(undefined, { 'tailscale-user-login': 'person@example.com' }), env)
  assert.equal(missingName.ok, false)
  assert.equal(!missingName.ok && missingName.status, 403)
  const unlisted = await accessIdentity(uiRequest(undefined, { 'tailscale-user-login': 'stranger@example.com', 'tailscale-user-name': 'Stranger' }), env)
  assert.equal(unlisted.ok, false)
  assert.equal(!unlisted.ok && unlisted.status, 403)
})

test('Tailscale UI auth fails closed without a cookie or trusted identity headers', async () => {
  const { DB } = fakeD1()
  const result = await accessIdentity(uiRequest(), tailscaleEnv(DB))
  assert.deepEqual(result, { ok: false, status: 403, error: 'Sign in required: send "!ui" in a Slack DM to the bot for a one-time login link.' })
})

test('a missing or short Tailscale session secret closes the UI with 503', async () => {
  const { DB } = fakeD1()
  for (const secret of [undefined, 'abc', 'a'.repeat(63)]) {
    const result = await accessIdentity(uiRequest(), { ...tailscaleEnv(DB), UI_SESSION_SECRET: secret })
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.status, 503)
  }
})

test('Tailscale UI auth refuses requests with 503 if DB is missing (never skips revocation)', async () => {
  const { DB: _ignored, ...envWithoutDb } = tailscaleEnv(undefined as unknown as D1Database)
  const result = await accessIdentity(uiRequest(await sessionCookie('live-session')), envWithoutDb)
  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.status, 503)
})

test('one-time UI login links create revocable sessions and cannot be redeemed twice', async () => {
  const { DB } = fakeD1()
  const env = tailscaleEnv(DB)
  const now = Date.now()
  const login = await createUiLoginToken(env, 'UALLOWED', now)
  assert.ok(login)
  assert.match(login.token, /^[0-9a-f]{64}$/)
  assert.equal(login.url, `${UI_ORIGIN}/ui/auth?t=${login.token}`)
  const redeemed = await redeemUiLoginToken(env, login.token, UI_ORIGIN, now)
  assert.equal(redeemed.ok, true)
  if (!redeemed.ok) return
  assert.equal(redeemed.userId, 'UALLOWED')
  assert.ok(await verifyUiSessionCookie(SESSION_SECRET, redeemed.cookieValue, UI_ORIGIN))
  assert.equal((await redeemUiLoginToken(env, login.token, UI_ORIGIN, now)).ok, false)
  assert.equal(await revokeUserUiSessions(env, 'UALLOWED', now + 1000), 1)
  assert.equal(await revokeUserUiSessions(env, 'UALLOWED', now + 2000), 0)
  const refused = await accessIdentity(uiRequest(redeemed.cookieValue), env)
  assert.equal(refused.ok, false)
})
