import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export interface BoxAssets {
  AGENT_INSTRUCTIONS: string
  GEMINI_INSTRUCTIONS: string
  RUNNER: string
  PROGRESS: string
  INBOX: string
  INBOX_HOOK: string
  FILES: string
  TOOLS: string
  MEMORY: string
}

export interface UiAssets {
  APP_JS: string
  SHELL: string
  STYLE: string
  TRANSCRIPT_JS: string
}

let registeredBox: BoxAssets | undefined
let registeredUi: UiAssets | undefined
let cachedBox: BoxAssets | undefined
let cachedUi: UiAssets | undefined

export function registerAssets(box: BoxAssets, ui: UiAssets) {
  registeredBox = box
  registeredUi = ui
}

export function getBoxAssets(): BoxAssets {
  if (registeredBox) return registeredBox
  if (!cachedBox) {
    const read = (name: string) => readFileSync(fileURLToPath(new URL(`../box/${name}`, import.meta.url).toString()), 'utf8')
    cachedBox = {
      AGENT_INSTRUCTIONS: read('CLAUDE.md'),
      GEMINI_INSTRUCTIONS: read('GEMINI.md'),
      RUNNER: read('run-turn.mjs'),
      PROGRESS: read('progress.mjs'),
      INBOX: read('inbox.mjs'),
      INBOX_HOOK: read('inbox-hook.mjs'),
      FILES: read('files.mjs'),
      TOOLS: read('tools.mjs'),
      MEMORY: read('memory.mjs'),
    }
  }
  return cachedBox
}

export function getUiAssets(): UiAssets {
  if (registeredUi) return registeredUi
  if (!cachedUi) {
    const read = (name: string) => readFileSync(fileURLToPath(new URL(`../ui/${name}`, import.meta.url).toString()), 'utf8')
    cachedUi = {
      APP_JS: read('app.js'),
      SHELL: read('page.html'),
      STYLE: read('style.css'),
      TRANSCRIPT_JS: read('transcript.js'),
    }
  }
  return cachedUi
}
