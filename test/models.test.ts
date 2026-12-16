// Model choice: eight aliases across agy and Claude, with separate thread and routine defaults.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_MODEL,
  DEFAULT_ROUTINE_MODEL,
  describeModel,
  MODEL_SPECS,
  MODELS,
  modelId,
  modelRunner,
  modelSpec,
  parseModelCommand,
  resolveModel,
  resolveRoutineModel,
} from '../src/models.ts'

test('the eight aliases map to their exact ids, runners and tiers', () => {
  assert.deepEqual(MODEL_SPECS, {
    neon: { id: 'gemini-4-neon-medium', runner: 'agy', tier: 'daily' },
    hydrogen: { id: 'gemini-4-hydrogen-medium', runner: 'agy', tier: 'worker' },
    carbon: { id: 'gemini-4-carbon-high', runner: 'agy', tier: 'tier1' },
    opus: { id: 'claude-opus-5-5', runner: 'claude', tier: 'tier1' },
    sonnet: { id: 'claude-sonnet-5-5', runner: 'claude', tier: 'daily' },
    haiku: { id: 'claude-haiku-5-5', runner: 'claude', tier: 'worker' },
    'agy-opus': { id: 'claude-opus-5-5-high', runner: 'agy', tier: 'tier1' },
    'agy-sonnet': { id: 'claude-sonnet-5-5-medium', runner: 'agy', tier: 'daily' },
  })
  assert.deepEqual(MODELS, {
    neon: 'gemini-4-neon-medium',
    hydrogen: 'gemini-4-hydrogen-medium',
    carbon: 'gemini-4-carbon-high',
    opus: 'claude-opus-5-5',
    sonnet: 'claude-sonnet-5-5',
    haiku: 'claude-haiku-5-5',
    'agy-opus': 'claude-opus-5-5-high',
    'agy-sonnet': 'claude-sonnet-5-5-medium',
  })
  assert.equal(DEFAULT_MODEL, 'neon')
  assert.equal(DEFAULT_ROUTINE_MODEL, 'hydrogen')
})

test('parses the command, case-insensitively, with or without a model', () => {
  assert.deepEqual(parseModelCommand('!model sonnet'), { kind: 'set', alias: 'sonnet' })
  assert.deepEqual(parseModelCommand('  !MODEL Haiku  '), { kind: 'set', alias: 'haiku' })
  assert.deepEqual(parseModelCommand('!model agy-opus'), { kind: 'set', alias: 'agy-opus' })
  assert.deepEqual(parseModelCommand('!model'), { kind: 'show' })
  assert.deepEqual(parseModelCommand('!model gpt'), { kind: 'unknown', given: 'gpt' })
})

test('a message that is not only the command runs as a normal turn', () => {
  assert.equal(parseModelCommand('!model sonnet and fix the bug'), null)
  assert.equal(parseModelCommand('which !model is this?'), null)
  assert.equal(parseModelCommand('!models'), null)
  assert.equal(parseModelCommand('hello'), null)
})

test('the thread pick wins, then the channel default, then neon', () => {
  assert.equal(resolveModel('haiku', 'sonnet'), 'haiku')
  assert.equal(resolveModel(undefined, 'sonnet'), 'sonnet')
  assert.equal(resolveModel(null, null), 'neon')
  assert.equal(resolveModel('toString', 'constructor'), 'neon')
})

test('a routine pick wins, then the channel default, then hydrogen', () => {
  assert.equal(resolveRoutineModel('carbon', 'sonnet'), 'carbon')
  assert.equal(resolveRoutineModel(null, 'sonnet'), 'sonnet')
  assert.equal(resolveRoutineModel(undefined, null), 'hydrogen')
  assert.equal(resolveRoutineModel('toString', 'constructor'), 'hydrogen')
})

test('an unknown or missing alias uses the default spec and runner', () => {
  assert.equal(modelId('sonnet'), 'claude-sonnet-5-5')
  assert.equal(modelId(undefined), 'gemini-4-neon-medium')
  assert.equal(modelId('__proto__'), 'gemini-4-neon-medium')
  assert.deepEqual(modelSpec(null), MODEL_SPECS.neon)
  assert.equal(modelRunner('carbon'), 'agy')
  assert.equal(modelRunner('opus'), 'claude')
  assert.equal(modelRunner(null), 'agy')
  assert.equal(describeModel('neon'), '`neon` (gemini-4-neon-medium, agy)')
})
