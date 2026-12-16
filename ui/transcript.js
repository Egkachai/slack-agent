// Reads a Claude Code or agy transcript (the JSONL a turn backs up to R2) into the entries the
// transcript page shows: every prompt, text and thinking, each tool call and its result. Plain
// functions, so tests can check them; app.js renders the entries as text.
//
// Each backup is the WHOLE session up to that turn (box/run-turn.mjs), so the newest one holds
// every turn of the thread.

/** Entries from one transcript's text. Lines that are not JSON, or not a message, are skipped. */
export function transcriptEntries(jsonl) {
  const out = []
  const agy = freshAgyTurn()
  for (const line of String(jsonl).split('\n')) {
    if (!line.trim()) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row?.event === 'prompt') {
      Object.assign(agy, freshAgyTurn())
      out.push(...rowEntries(row))
    } else if (row?.event === 'step_update' || row?.event === 'result') {
      out.push(...agyEntries(row, agy))
    } else {
      agy.lastDelta = null
      out.push(...rowEntries(row))
    }
  }
  return out
}

/** Entries from one transcript row. */
export function rowEntries(row) {
  const at = typeof row?.timestamp === 'string' ? row.timestamp : null
  const content = row?.message?.content
  const out = []
  const add = (entry) => out.push(at ? { ...entry, at } : entry)
  if (row?.event === 'prompt') {
    if (typeof row.text === 'string' && row.text.trim()) add({ kind: 'prompt', text: row.text })
    return out
  }
  if (row?.event === 'step_update' || row?.event === 'result') return agyEntries(row, freshAgyTurn())
  if (row?.type === 'user') {
    // Claude Code's own notes ride as user rows marked isMeta; they are not what anyone typed.
    if (row.isMeta) return out
    if (typeof content === 'string') {
      if (content.trim()) add({ kind: 'prompt', text: content })
      return out
    }
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === 'text' && block.text?.trim()) add({ kind: 'prompt', text: block.text })
      else if (block?.type === 'tool_result') add({ kind: block.is_error ? 'error' : 'result', text: resultText(block.content) })
    }
  } else if (row?.type === 'assistant') {
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === 'text' && block.text?.trim()) add({ kind: 'text', text: block.text })
      else if (block?.type === 'thinking' && block.thinking?.trim()) add({ kind: 'thinking', text: block.thinking })
      else if (block?.type === 'tool_use') add({ kind: 'tool', name: String(block.name ?? 'tool'), text: JSON.stringify(block.input ?? {}, null, 2) })
    }
  }
  return out
}

function freshAgyTurn() {
  return { agentText: false, lastDelta: null, toolSteps: new Set(), resultSteps: new Set() }
}

function agyEntries(row, state) {
  const at = typeof row?.timestamp === 'string' ? row.timestamp : null
  const out = []
  const add = (entry) => {
    const withTime = at ? { ...entry, at } : entry
    out.push(withTime)
    return withTime
  }
  if (row?.event === 'result') {
    state.lastDelta = null
    const result = row.result ?? {}
    if (result.status !== 'SUCCESS') {
      add({ kind: 'error', text: agyFailureText(result) })
    } else if (typeof result.response === 'string' && result.response.trim() && !state.agentText) {
      add({ kind: 'text', text: result.response })
    }
    state.agentText = false
    state.toolSteps.clear()
    state.resultSteps.clear()
    return out
  }

  const su = row?.step_update
  if (!su) return out
  const continuesText = state.lastDelta?.kind === 'text' && state.lastDelta.stepIndex === su.step_index
  if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && (su.text_delta.trim() || continuesText)) {
    if (continuesText) {
      state.lastDelta.entry.text += su.text_delta
      return out
    }
    const entry = add({ kind: 'text', text: su.text_delta })
    state.lastDelta = { kind: 'text', stepIndex: su.step_index, entry }
    state.agentText = true
    return out
  }
  const continuesThinking = state.lastDelta?.kind === 'thinking' && state.lastDelta.stepIndex === su.step_index
  if ((su.step_type === 'thinking' || su.thinking_delta) && typeof su.thinking_delta === 'string' && (su.thinking_delta.trim() || continuesThinking)) {
    if (continuesThinking) {
      state.lastDelta.entry.text += su.thinking_delta
      return out
    }
    const entry = add({ kind: 'thinking', text: su.thinking_delta })
    state.lastDelta = { kind: 'thinking', stepIndex: su.step_index, entry }
    return out
  }
  state.lastDelta = null
  if (isAgyToolResult(su)) {
    const key = su.tool_call?.id ?? su.tool_call_id ?? su.step_index ?? 'result'
    if (state.resultSteps.has(key)) return out
    state.resultSteps.add(key)
    add({ kind: agyToolFailed(su) ? 'error' : 'result', text: agyResultText(su) })
  } else if (isAgyToolCall(su) && su.state !== 'DONE') {
    const key = su.tool_call?.id ?? su.tool_call_id ?? su.step_index ?? agyToolName(su)
    if (state.toolSteps.has(key)) return out
    state.toolSteps.add(key)
    add({ kind: 'tool', name: String(agyToolName(su) ?? 'tool'), text: JSON.stringify(agyToolInput(su), null, 2) })
  }
  return out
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

function resultText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c?.type === 'text' ? c.text : `[${c?.type ?? 'part'}]`)).join('\n')
}

/** What the page labels each kind. */
export const LABELS = { prompt: 'Message', text: 'Agent', thinking: 'Thinking', tool: 'Tool', result: 'Result', error: 'Error' }
