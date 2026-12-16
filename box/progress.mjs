// What Claude or agy is doing, read from its stream-json output, for the live status message in
// Slack. Plain functions so tests can check them without a sandbox.
// run-turn.mjs imports this from beside itself; the Worker writes both files (src/sandbox.ts).
//
// The Worker treats every word of this as untrusted and caps and escapes it (src/status.ts), so
// this file only has to be useful, not safe.

/** How often the runner reports to the Worker, and so how soon a Stop click lands. */
export const TICK_MS = 10_000

/** An unchanged status is re-sent this often anyway, so the clock in Slack keeps moving. */
export const RESEND_MS = 60_000

/** A fresh tracker for one turn. Feed it every stream event; read `activity` and `steps`. */
export function createProgress() {
  const progress = { activity: 'Thinking…', steps: 0 }
  Object.defineProperty(progress, 'agyToolSteps', { value: new Set() })
  Object.defineProperty(progress, 'agyLiveToolKeys', { value: new Set() })
  return progress
}

/** Updates the tracker from one stream-json event. Returns true when what it shows changed. */
export function onStreamEvent(progress, event) {
  if (event?.event === 'step_update') {
    const su = event.step_update
    if (su?.step_type === 'agent_response') {
      progress.activity = 'Writing…'
      return true
    }
    if (su?.step_type === 'thinking' || su?.thinking_delta) {
      progress.activity = 'Thinking…'
      return true
    }
    if (isAgyToolCall(su) && !isAgyToolResult(su) && su.state !== 'DONE') {
      const key = su.tool_call?.id ?? su.tool_call_id ?? su.step_index ?? agyToolName(su)
      if (progress.agyToolSteps.has(key)) return false
      progress.agyToolSteps.add(key)
      progress.steps += 1
      progress.activity = describeTool(agyToolName(su), agyToolInput(su))
      return true
    }
    return false
  }
  if (event?.type !== 'assistant') return false
  const content = Array.isArray(event.message?.content) ? event.message.content : []
  let changed = false
  for (const block of content) {
    if (block?.type === 'tool_use') {
      progress.steps += 1
      progress.activity = describeTool(block.name, block.input ?? {})
      changed = true
    } else if (block?.type === 'text' && block.text?.trim()) {
      progress.activity = 'Writing…'
      changed = true
    } else if (block?.type === 'thinking') {
      progress.activity = 'Thinking…'
      changed = true
    }
  }
  return changed
}

/** Longest text in one live entry. The Worker caps it again (src/live.ts). */
export const LIVE_TEXT_MAX = 4000
/** Most entries waiting to be sent; past it the oldest go, so a stuck Worker cannot fill memory. */
export const LIVE_QUEUE_MAX = 1000
/** Most entries sent with one report. */
export const LIVE_BATCH = 100

/**
 * What the transcript page shows of one stream-json event: Claude's text, thinking and tool calls,
 * and the tools' results. The finished turn's full transcript reaches R2 anyway; this is only the
 * live view, so long text is clipped.
 */
export function liveEntries(event, progress = null) {
  if (event?.event === 'step_update') {
    const su = event.step_update
    const out = []
    if (su?.step_type === 'agent_response' && su.text_delta) out.push({ kind: 'text', text: clip(su.text_delta, LIVE_TEXT_MAX, false) })
    else if ((su?.step_type === 'thinking' || su?.thinking_delta) && su.thinking_delta) out.push({ kind: 'thinking', text: clip(su.thinking_delta, LIVE_TEXT_MAX, false) })
    else if (isAgyToolResult(su)) out.push({ kind: agyToolFailed(su) ? 'error' : 'result', text: clip(agyResultText(su), LIVE_TEXT_MAX, false) })
    else if (isAgyToolCall(su) && su.state !== 'DONE') {
      const key = su.tool_call?.id ?? su.tool_call_id ?? su.step_index ?? agyToolName(su)
      if (progress?.agyLiveToolKeys?.has(key)) return out
      progress?.agyLiveToolKeys?.add(key)
      out.push({ kind: 'tool', name: String(agyToolName(su) ?? 'tool'), text: clip(JSON.stringify(agyToolInput(su), null, 2), LIVE_TEXT_MAX, false) })
    }
    return out
  }
  if (event?.event === 'result' && event.result?.status !== 'SUCCESS') {
    return [{ kind: 'error', text: clip(agyFailureText(event.result), LIVE_TEXT_MAX, false) }]
  }
  const content = Array.isArray(event?.message?.content) ? event.message.content : []
  const out = []
  if (event?.type === 'assistant') {
    for (const block of content) {
      if (block?.type === 'text' && block.text?.trim()) out.push({ kind: 'text', text: clip(block.text, LIVE_TEXT_MAX, false) })
      else if (block?.type === 'thinking' && block.thinking?.trim()) out.push({ kind: 'thinking', text: clip(block.thinking, LIVE_TEXT_MAX, false) })
      else if (block?.type === 'tool_use') out.push({ kind: 'tool', name: String(block.name ?? 'tool'), text: clip(JSON.stringify(block.input ?? {}, null, 2), LIVE_TEXT_MAX, false) })
    }
  } else if (event?.type === 'user') {
    for (const block of content) {
      if (block?.type !== 'tool_result') continue
      const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((c) => (c?.type === 'text' ? c.text : `[${c?.type ?? 'part'}]`)).join('\n') : ''
      out.push({ kind: block.is_error ? 'error' : 'result', text: clip(text, LIVE_TEXT_MAX, false) })
    }
  }
  return out
}

/** Adds entries to the send queue, coalescing streamed text/thinking deltas and capping at LIVE_QUEUE_MAX. */
export function queueLive(queue, entries) {
  for (const entry of entries) {
    const prev = queue.at(-1)
    if (
      prev &&
      entry &&
      typeof prev === 'object' &&
      typeof entry === 'object' &&
      prev.kind === entry.kind &&
      (entry.kind === 'text' || entry.kind === 'thinking') &&
      typeof prev.text === 'string' &&
      typeof entry.text === 'string' &&
      prev.text.length + entry.text.length <= LIVE_TEXT_MAX
    ) {
      prev.text += entry.text
    } else {
      queue.push(entry && typeof entry === 'object' ? { ...entry } : entry)
    }
  }
  if (queue.length > LIVE_QUEUE_MAX) queue.splice(0, queue.length - LIVE_QUEUE_MAX)
}

/** Puts a batch that was not delivered back at the front, still within LIVE_QUEUE_MAX. */
export function requeueLive(queue, entries) {
  queue.unshift(...entries)
  if (queue.length > LIVE_QUEUE_MAX) queue.splice(0, queue.length - LIVE_QUEUE_MAX)
}

/** One short line per tool call: what a person watching would want to know. */
export function describeTool(name, input) {
  switch (name) {
    case 'Bash':
    case 'run_command':
      return `Running ${code(firstLine(input.CommandLine ?? input.command), 80)}`
    case 'Read':
    case 'view_file':
      return `Reading ${code(baseName(input.AbsolutePath ?? input.TargetFile ?? input.file_path ?? input.path ?? input.target_file))}`
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
    case 'write_to_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'sed_file':
      return `Editing ${code(baseName(input.TargetFile ?? input.AbsolutePath ?? input.file_path ?? input.notebook_path ?? input.path ?? input.target_file))}`
    case 'Grep':
    case 'Glob':
    case 'grep_search':
    case 'find_by_name':
      return `Searching for ${code(input.Query ?? input.Pattern ?? input.pattern ?? input.query ?? input.name, 60)}`
    case 'WebSearch':
    case 'search_web':
      return `Searching the web for ${code(input.query ?? input.Query, 60)}`
    case 'WebFetch':
    case 'read_url_content':
      return `Reading ${code(hostOf(input.Url ?? input.url))}`
    case 'Task':
    case 'Agent':
    case 'invoke_subagent':
      return `Starting a helper: ${clip(input.description ?? input.task ?? 'subtask', 60)}`
    case 'TodoWrite':
      return 'Updating its to-do list'
    default:
      return `Using ${code(name ?? 'a tool', 60)}`
  }
}

function isAgyToolCall(su) {
  return su?.step_type === 'tool' || su?.step_type === 'tool_call' || Boolean(su?.tool_name || su?.tool_info?.name || su?.tool_call?.name)
}

function agyToolName(su) {
  return su?.tool_name ?? su?.tool_info?.name ?? su?.tool_call?.name
}

function agyToolInput(su) {
  return su?.tool_info?.parameters ?? su?.tool_input ?? su?.input ?? su?.tool_call?.input ?? su?.tool_call?.args ?? su?.tool_call?.arguments ?? {}
}

function isAgyToolResult(su) {
  return (
    su?.step_type === 'tool_result' ||
    su?.tool_result !== undefined ||
    (su?.step_type === 'tool' && su?.state === 'DONE' && (su?.tool_info?.output !== undefined || su?.tool_info?.error !== undefined))
  )
}

function agyToolFailed(su) {
  return Boolean(su?.is_error || su?.tool_info?.is_error || su?.tool_info?.error || su?.tool_result?.is_error || su?.state === 'ERROR' || su?.state === 'FAILED')
}

function agyResultText(su) {
  const value = su?.tool_info?.output ?? su?.tool_info?.error ?? su?.tool_result?.content ?? su?.tool_result?.output ?? su?.tool_result ?? su?.output ?? su?.result ?? su?.text_delta ?? su?.text ?? ''
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function agyFailureText(result) {
  const value = result?.response ?? result?.error ?? result?.message ?? result ?? 'agy failed'
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

/** True when the runner should send the status with this tick (it always sends the tick itself). */
export function shouldSendStatus({ changed, lastSentAt, now }) {
  return changed || now - lastSentAt >= RESEND_MS
}

function code(text, max = 60) {
  const t = clip(String(text ?? '').replaceAll('`', "'"), max)
  return t ? `\`${t}\`` : '…'
}

function clip(text, max, oneLine = true) {
  const t = oneLine ? String(text ?? '').replace(/\s+/g, ' ').trim() : String(text ?? '')
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

function firstLine(text) {
  return String(text ?? '').split('\n')[0]
}

function baseName(path) {
  return String(path ?? '').split('/').filter(Boolean).at(-1) ?? ''
}

function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return 'a web page'
  }
}
