export function parseAllowedUsers(raw?: string): Set<string> {
  return new Set((raw ?? '').split(/[\s,]+/).map((user) => user.trim()).filter((user) => /^[UW][A-Z0-9]{2,30}$/.test(user)))
}

export function isSlackUserAllowed(env: { RUNTIME?: string; ALLOWED_SLACK_USERS?: string }, userId: string | undefined): boolean {
  const allowed = parseAllowedUsers(env.ALLOWED_SLACK_USERS)
  if (!allowed.size) return env.RUNTIME !== 'node'
  return Boolean(userId && allowed.has(userId))
}
