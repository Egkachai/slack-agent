/**
 * The models a thread can pick with `!model <alias>`. This is the ONE place the aliases, model ids,
 * runners and tiers live; change a model here and every thread picks it up on its next turn.
 */
export type ModelRunner = 'agy' | 'claude'
export type ModelTier = 'tier1' | 'daily' | 'worker'
export type ModelSpec = { id: string; runner: ModelRunner; tier: ModelTier }

export const MODEL_SPECS = {
  neon: { id: 'gemini-4-neon-medium', runner: 'agy', tier: 'daily' },
  hydrogen: { id: 'gemini-4-hydrogen-medium', runner: 'agy', tier: 'worker' },
  carbon: { id: 'gemini-4-carbon-high', runner: 'agy', tier: 'tier1' },
  opus: { id: 'claude-opus-5-5', runner: 'claude', tier: 'tier1' },
  sonnet: { id: 'claude-sonnet-5-5', runner: 'claude', tier: 'daily' },
  haiku: { id: 'claude-haiku-5-5', runner: 'claude', tier: 'worker' },
  'agy-opus': { id: 'claude-opus-5-5-high', runner: 'agy', tier: 'tier1' },
  'agy-sonnet': { id: 'claude-sonnet-5-5-medium', runner: 'agy', tier: 'daily' },
} as const satisfies Record<string, ModelSpec>

export type ModelAlias = keyof typeof MODEL_SPECS

export const MODELS = Object.fromEntries(Object.entries(MODEL_SPECS).map(([alias, spec]) => [alias, spec.id])) as Record<ModelAlias, string>

export const DEFAULT_MODEL: ModelAlias = 'neon'
export const DEFAULT_ROUTINE_MODEL: ModelAlias = 'hydrogen'

export function isModelAlias(value: unknown): value is ModelAlias {
  return typeof value === 'string' && Object.hasOwn(MODEL_SPECS, value)
}

/** The model id to pass to the selected runner. Anything unknown falls back to the default. */
export function modelId(alias: string | null | undefined): string {
  return modelSpec(alias).id
}

export function modelSpec(alias: string | null | undefined): ModelSpec {
  return MODEL_SPECS[isModelAlias(alias) ? alias : DEFAULT_MODEL]
}

export function modelRunner(alias: string | null | undefined): ModelRunner {
  return modelSpec(alias).runner
}

/** The thread's own pick wins, then the channel's default, then neon. */
export function resolveModel(threadModel?: string | null, channelDefault?: string | null): ModelAlias {
  if (isModelAlias(threadModel)) return threadModel
  if (isModelAlias(channelDefault)) return channelDefault
  return DEFAULT_MODEL
}

/** A routine's own pick wins, then the channel's default, then hydrogen. */
export function resolveRoutineModel(routineModel?: string | null, channelDefault?: string | null): ModelAlias {
  if (isModelAlias(routineModel)) return routineModel
  if (isModelAlias(channelDefault)) return channelDefault
  return DEFAULT_ROUTINE_MODEL
}

export type ModelCommand = { kind: 'show' } | { kind: 'set'; alias: ModelAlias } | { kind: 'unknown'; given: string }

/**
 * `!model` shows the thread's model, `!model sonnet` sets it. Returns null when the message is not
 * a model command, so it runs as a normal turn. The whole message must be the command: a message
 * that only starts with it ("!model sonnet and fix the bug") is not one, so nothing is half-run.
 */
export function parseModelCommand(text: string): ModelCommand | null {
  const m = text.trim().match(/^!model(?:\s+(\S+))?$/i)
  if (!m) return null
  if (!m[1]) return { kind: 'show' }
  const given = m[1].toLowerCase()
  return isModelAlias(given) ? { kind: 'set', alias: given } : { kind: 'unknown', given: m[1] }
}

export function describeModel(alias: ModelAlias) {
  return `\`${alias}\` (${MODEL_SPECS[alias].id}, ${MODEL_SPECS[alias].runner})`
}

export function modelChoices() {
  return Object.keys(MODEL_SPECS).map((a) => `\`${a}\``).join(', ')
}
