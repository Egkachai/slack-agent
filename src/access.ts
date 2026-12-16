/**
 * Cloudflare Access for the web UI (/ui and its API). Access sits in front of /ui and signs the
 * reader in; on every request it lets through, it adds a signed JWT in the `Cf-Access-Jwt-Assertion`
 * header. The Worker checks that JWT itself as well, so a request that reaches the Worker some other
 * way (no Access application, a typo in its path, the workers.dev host left open) gets nothing.
 *
 * The rules:
 *
 * 1. NOT SET UP MEANS CLOSED. With ACCESS_TEAM_DOMAIN or ACCESS_AUD empty, every UI request is
 *    refused. There is no password or "dev mode" fallback.
 * 2. THE JWT MUST BE OURS. RS256 only, signed by a key from the team's own key list
 *    (https://<team>.cloudflareaccess.com/cdn-cgi/access/certs), issued by that team, for this
 *    application's AUD tag, and inside its time window.
 * 3. WHO IT IS COMES FROM THE JWT. The page shows the email, and changes record it as `updated_by`.
 *
 * The checks are plain functions (tested without the network); `accessKeys` is the one fetch.
 * Tailscale mode instead accepts a revocable HMAC-signed session cookie, or its verified identity
 * headers for a login in ALLOWED_TAILSCALE_USERS. Both modes fail closed when not configured.
 */

import { isSlackUserAllowed } from './access-slack.ts'
import { dbChanges, dbFirst, dbRun } from './db.ts'
import { canonicalUiOrigin, uiOrigin } from './ui.ts'

export const UI_SESSION_COOKIE = '__Host-slack_agent_ui'
export const UI_LOGIN_TTL_MS = 5 * 60_000
export const UI_SESSION_TTL_MS = 24 * 60 * 60_000

export interface AccessConfig {
  /** `https://<team>.cloudflareaccess.com`, from normaliseTeamDomain. */
  issuer: string
  aud: string
}

export interface AccessIdentity {
  /** The signed-in person's email, or a service token's name. */
  email: string
}

export type AccessResult = { ok: true; identity: AccessIdentity } | { ok: false; status: number; error: string }

/** A clock skew allowance for `exp` and `nbf`. */
const LEEWAY_SECONDS = 60

/**
 * `myteam`, `myteam.cloudflareaccess.com` or `https://myteam.cloudflareaccess.com/` all mean the
 * same team. Anything else (another host, a path) is refused, so a typo cannot point the key fetch
 * somewhere else.
 */
export function normaliseTeamDomain(raw: string | undefined): string | null {
  let host = (raw ?? '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '')
  if (!host) return null
  if (!host.includes('.')) host = `${host}.cloudflareaccess.com`
  if (!/^[a-z0-9-]{1,63}\.cloudflareaccess\.com$/.test(host)) return null
  return `https://${host}`
}

/** Rule 1: both vars set and well formed, or null. */
export function accessConfig(env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string }): AccessConfig | null {
  const issuer = normaliseTeamDomain(env.ACCESS_TEAM_DOMAIN)
  const aud = (env.ACCESS_AUD ?? '').trim()
  if (!issuer || !/^[A-Za-z0-9]{16,128}$/.test(aud)) return null
  return { issuer, aud }
}

export interface UiAuthEnv {
  DB?: D1Database
  RUNTIME?: string
  UI_HOST?: string
  UI_AUTH_MODE?: string
  UI_SESSION_SECRET?: string
  ALLOWED_SLACK_USERS?: string
  ALLOWED_TAILSCALE_USERS?: string
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
}

type UiLoginEnv = UiAuthEnv & { DB: D1Database }

export function isValidSessionSecret(secret: string | undefined): boolean {
  return /^[0-9a-f]{64,}$/i.test((secret ?? '').trim())
}

export interface UiSessionPayload {
  jti: string
  aud: string
  sub: string
  exp: number
}

export async function signUiSessionCookie(secret: string, payload: UiSessionPayload): Promise<string> {
  const body = toB64Url(new TextEncoder().encode(JSON.stringify(payload)))
  const key = await sessionKey(secret)
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))
  return `${body}.${toB64Url(signature)}`
}

export async function verifyUiSessionCookie(secret: string, token: string, expectedAud: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<UiSessionPayload | null> {
  const parts = token.split('.')
  if (parts.length !== 2) return null
  try {
    const key = await sessionKey(secret)
    const valid = await crypto.subtle.verify('HMAC', key, fromB64Url(parts[1]), new TextEncoder().encode(parts[0]))
    if (!valid) return null
    const payload = JSON.parse(new TextDecoder().decode(fromB64Url(parts[0]))) as Partial<UiSessionPayload> | null
    if (!payload || typeof payload !== 'object') return null
    if (payload.aud !== expectedAud) return null
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null
    if (typeof payload.jti !== 'string' || !payload.jti || typeof payload.sub !== 'string' || !payload.sub) return null
    return { jti: payload.jti, aud: payload.aud, sub: payload.sub, exp: payload.exp }
  } catch {
    return null
  }
}

export function parseCookieHeader(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const cookie = part.trim()
    const equals = cookie.indexOf('=')
    if (equals > 0 && cookie.slice(0, equals) === name) return cookie.slice(equals + 1).trim() || null
  }
  return null
}

export async function createUiLoginToken(env: UiLoginEnv, userId: string, now = Date.now()): Promise<{ token: string; url: string } | null> {
  const home = uiOrigin(env)
  if (!home) return null
  const token = hex(crypto.getRandomValues(new Uint8Array(32)))
  const tokenHash = await sha256Hex(token)
  await dbRun(env, 'INSERT INTO ui_login_tokens (token_hash, user_id, expires_at, used_at) VALUES (?, ?, ?, NULL)', tokenHash, userId, now + UI_LOGIN_TTL_MS)
  return { token, url: `${home}/ui/auth?t=${token}` }
}

export async function redeemUiLoginToken(
  env: UiLoginEnv,
  rawToken: string | null,
  expectedAud: string,
  now = Date.now(),
): Promise<{ ok: true; cookieValue: string; userId: string } | { ok: false; error: string }> {
  if (!isValidSessionSecret(env.UI_SESSION_SECRET)) return { ok: false, error: 'Tailscale UI auth is not configured.' }
  if (!rawToken || !/^[0-9a-f]{64}$/i.test(rawToken)) return { ok: false, error: 'That login link is not valid.' }
  const tokenHash = await sha256Hex(rawToken)
  const changes = await dbChanges(
    env,
    'UPDATE ui_login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?',
    now,
    tokenHash,
    now,
  )
  if (changes !== 1) return { ok: false, error: 'That login link has expired or was already used.' }
  const login = await dbFirst<{ user_id: string }>(env, 'SELECT user_id FROM ui_login_tokens WHERE token_hash = ?', tokenHash)
  if (!login || !isSlackUserAllowed(env, login.user_id)) return { ok: false, error: 'This Slack user is not allowed to use the web UI.' }

  const jti = crypto.randomUUID()
  const sub = `slack:${login.user_id}`
  const expiresAtMs = now + UI_SESSION_TTL_MS
  const exp = Math.floor(expiresAtMs / 1000)
  await dbRun(env, 'INSERT INTO ui_sessions (jti, sub, expires_at, revoked_at) VALUES (?, ?, ?, NULL)', jti, sub, expiresAtMs)
  const cookieValue = await signUiSessionCookie(env.UI_SESSION_SECRET!.trim(), { jti, aud: expectedAud, sub, exp })
  return { ok: true, cookieValue, userId: login.user_id }
}

export async function revokeUserUiSessions(env: UiLoginEnv, userId: string, now = Date.now()): Promise<number> {
  return dbChanges(env, 'UPDATE ui_sessions SET revoked_at = ? WHERE sub = ? AND revoked_at IS NULL', now, `slack:${userId}`)
}

async function sessionKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function sha256Hex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function toB64Url(bytes: Uint8Array): string {
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export interface AccessJwk extends JsonWebKey {
  kid?: string
}

/**
 * Rule 2. `keys` returns the team's keys; it is called again with `refresh: true` once when the
 * JWT names a key it does not have (Access rotates them).
 */
export async function verifyAccessJwt(
  token: string | null | undefined,
  config: AccessConfig,
  keys: (refresh: boolean) => Promise<AccessJwk[]>,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<AccessResult> {
  const refuse = (error: string): AccessResult => ({ ok: false, status: 403, error })
  if (!token) return refuse('no Access token: open this page through Cloudflare Access')
  const parts = token.split('.')
  if (parts.length !== 3) return refuse('malformed Access token')

  const header = decodeJson(parts[0]) as { alg?: unknown; kid?: unknown } | null
  const claims = decodeJson(parts[1]) as Record<string, unknown> | null
  if (!header || !claims) return refuse('malformed Access token')
  if (header.alg !== 'RS256') return refuse('Access token is not RS256')
  if (typeof header.kid !== 'string') return refuse('Access token names no key')

  let jwk = (await keys(false)).find((k) => k.kid === header.kid)
  if (!jwk) jwk = (await keys(true)).find((k) => k.kid === header.kid)
  if (!jwk) return refuse('Access token is signed by an unknown key')

  let valid = false
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64Url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`))
  } catch {
    valid = false
  }
  if (!valid) return refuse('Access token signature does not match')

  const claimError = checkClaims(claims, config, nowSeconds)
  if (claimError) return refuse(claimError)
  const email = typeof claims.email === 'string' && claims.email ? claims.email : typeof claims.common_name === 'string' ? claims.common_name : ''
  return { ok: true, identity: { email: email || 'unknown' } }
}

/** The issuer, audience and time window. Null when they are fine, else what is wrong. */
export function checkClaims(claims: Record<string, unknown>, config: AccessConfig, nowSeconds: number): string | null {
  if (claims.iss !== config.issuer) return 'Access token is from another team'
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!aud.includes(config.aud)) return 'Access token is for another application'
  if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_SECONDS < nowSeconds) return 'Access token has expired'
  if (typeof claims.nbf === 'number' && claims.nbf - LEEWAY_SECONDS > nowSeconds) return 'Access token is not valid yet'
  return null
}

// ---------------------------------------------------------------------------------------------
// The key list, cached per isolate.

const KEY_TTL_MS = 10 * 60_000
/** A forced refresh at most this often, so a stream of bad tokens cannot hammer the key list. */
const MIN_REFRESH_MS = 60_000
const cache = new Map<string, { at: number; keys: AccessJwk[] }>()

/** The team's signing keys, from cache when fresh. */
export async function accessKeys(issuer: string, refresh: boolean, now = Date.now()): Promise<AccessJwk[]> {
  const hit = cache.get(issuer)
  if (hit && now - hit.at < (refresh ? MIN_REFRESH_MS : KEY_TTL_MS)) return hit.keys
  const res = await fetch(`${issuer}/cdn-cgi/access/certs`)
  if (!res.ok) throw new Error(`Access key list answered ${res.status}`)
  const json = (await res.json()) as { keys?: AccessJwk[] }
  const keys = Array.isArray(json.keys) ? json.keys.filter((k) => k.kty === 'RSA') : []
  cache.set(issuer, { at: now, keys })
  return keys
}

/** The whole check for one request: Cloudflare Access, or the Tailscale cookie/header modes. */
export async function accessIdentity(request: Request, env: UiAuthEnv): Promise<AccessResult> {
  if (env.UI_AUTH_MODE !== 'tailscale') {
    const config = accessConfig(env)
    if (!config) return { ok: false, status: 503, error: 'The web UI is not set up: set ACCESS_TEAM_DOMAIN and ACCESS_AUD (README, "Web UI").' }
    try {
      return await verifyAccessJwt(request.headers.get('cf-access-jwt-assertion'), config, (refresh) => accessKeys(config.issuer, refresh))
    } catch (err) {
      console.error('could not check the Access token:', (err as Error).message)
      return { ok: false, status: 502, error: 'could not reach Cloudflare Access to check the sign-in' }
    }
  }

  if (!isValidSessionSecret(env.UI_SESSION_SECRET)) {
    return { ok: false, status: 503, error: 'Tailscale UI auth is not configured: set UI_HOST and a 64-hex UI_SESSION_SECRET.' }
  }
  if (!env.DB) {
    return { ok: false, status: 503, error: 'Tailscale UI auth requires DB for session verification.' }
  }
  const aud = canonicalUiOrigin(env)
  if (!aud) {
    return { ok: false, status: 503, error: 'Tailscale UI auth is not configured: set UI_HOST and a 64-hex UI_SESSION_SECRET.' }
  }
  const secret = env.UI_SESSION_SECRET!.trim()
  const cookie = parseCookieHeader(request.headers.get('cookie'), UI_SESSION_COOKIE)
  const payload = cookie ? await verifyUiSessionCookie(secret, cookie, aud) : null
  if (payload?.sub.startsWith('slack:')) {
    const userId = payload.sub.slice(6)
    if (isSlackUserAllowed(env, userId)) {
      const session = await dbFirst<{ jti: string }>(
        env as UiAuthEnv & { DB: D1Database },
        'SELECT jti FROM ui_sessions WHERE jti = ? AND sub = ? AND revoked_at IS NULL AND expires_at > ?',
        payload.jti,
        payload.sub,
        Date.now(),
      )
      if (session) return { ok: true, identity: { email: payload.sub } }
    }
  }

  const login = request.headers.get('tailscale-user-login')?.trim().toLowerCase()
  const name = request.headers.get('tailscale-user-name')?.trim()
  if (login && name) {
    const allowed = new Set((env.ALLOWED_TAILSCALE_USERS ?? '').toLowerCase().split(/[\s,]+/).map((user) => user.trim()).filter(Boolean))
    if (allowed.has(login)) return { ok: true, identity: { email: login } }
  }
  return { ok: false, status: 403, error: 'Sign in required: send "!ui" in a Slack DM to the bot for a one-time login link.' }
}

function decodeJson(part: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(fromB64Url(part)))
  } catch {
    return null
  }
}

function fromB64Url(text: string): Uint8Array {
  const b64 = text.replaceAll('-', '+').replaceAll('_', '/')
  return Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0))
}
