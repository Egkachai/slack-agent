import AGENT_INSTRUCTIONS from '../box/CLAUDE.md'
import GEMINI_INSTRUCTIONS from '../box/GEMINI.md'
import RUNNER from '../box/run-turn.mjs'
import PROGRESS from '../box/progress.mjs'
import INBOX from '../box/inbox.mjs'
import INBOX_HOOK from '../box/inbox-hook.mjs'
import FILES from '../box/files.mjs'
import TOOLS from '../box/tools.mjs'
import MEMORY from '../box/memory.mjs'
import APP_JS from '../ui/app.js'
import SHELL from '../ui/page.html'
import STYLE from '../ui/style.css'
import TRANSCRIPT_JS from '../ui/transcript.js'
import type { BoxAssets, UiAssets } from './assets.ts'

export const CF_BOX_ASSETS: BoxAssets = {
  AGENT_INSTRUCTIONS,
  GEMINI_INSTRUCTIONS,
  RUNNER,
  PROGRESS,
  INBOX,
  INBOX_HOOK,
  FILES,
  TOOLS,
  MEMORY,
}

export const CF_UI_ASSETS: UiAssets = {
  APP_JS,
  SHELL,
  STYLE,
  TRANSCRIPT_JS,
}
