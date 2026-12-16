import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isSlackUserAllowed, parseAllowedUsers } from '../src/access-slack.ts'
import { fetchApp } from '../src/app.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('Slack user allowlists are open on Cloudflare by default and closed on Node', () => {
  assert.equal(isSlackUserAllowed({}, 'UANYONE'), true)
  assert.equal(isSlackUserAllowed({ RUNTIME: 'cloudflare' }, undefined), true)
  assert.equal(isSlackUserAllowed({ RUNTIME: 'node' }, 'UANYONE'), false)
  assert.equal(isSlackUserAllowed({ RUNTIME: 'node', ALLOWED_SLACK_USERS: 'UALLOWED, WOTHER' }, 'UALLOWED'), true)
  assert.equal(isSlackUserAllowed({ RUNTIME: 'node', ALLOWED_SLACK_USERS: 'UALLOWED, WOTHER' }, 'UBLOCKED'), false)
  assert.equal(isSlackUserAllowed({ RUNTIME: 'node', ALLOWED_SLACK_USERS: 'UALLOWED' }, undefined), false)
  assert.deepEqual([...parseAllowedUsers(' UALLOWED,WOTHER\ninvalid ulower ')], ['UALLOWED', 'WOTHER'])
})

test('Slack event and interactive handlers enforce the allowlist before changing thread state', () => {
  const app = readFileSync(join(root, 'src', 'app.ts'), 'utf8')
  const events = app.slice(app.indexOf('async function slackEvents'), app.indexOf('async function sandboxCallback'))
  assert.ok(events.indexOf('isSlackUserAllowed(env, event.user)') < events.indexOf('parseModelCommand(msg.text)'))
  assert.ok(events.indexOf('isSlackUserAllowed(env, event.user)') < events.indexOf('thread.accept('))
  assert.match(events, /msg\.text\.trim\(\) === '!ui'/)
  assert.match(events, /msg\.text\.trim\(\) === '!ui logout'/)
  const interactive = app.slice(app.indexOf('async function slackInteractive'), app.indexOf('async function sandboxFile'))
  assert.ok(interactive.indexOf('isSlackUserAllowed(env, click.user)') < interactive.indexOf('requestStop('))
})

test('listener scopes expose only their own route families', async () => {
  const ctx = { waitUntil(_promise: Promise<unknown>) {} }
  const env = {} as never
  for (const path of ['/ui/', '/sandbox/memory', '/slack/events']) {
    const response = await fetchApp(new Request(`https://example.com${path}`), env, ctx, { listener: 'webhook' })
    assert.equal(response.status, 404, path)
  }
  assert.equal((await fetchApp(new Request('https://example.com/'), env, ctx, { listener: 'webhook' })).status, 200)
  assert.equal((await fetchApp(new Request('https://example.com/ui/'), env, ctx, { listener: 'sandbox' })).status, 404)
  assert.equal((await fetchApp(new Request('https://example.com/slack/events', { method: 'POST' }), env, ctx, { listener: 'ui' })).status, 404)
  assert.equal((await fetchApp(new Request('https://example.com/'), env, ctx)).status, 200)
})
