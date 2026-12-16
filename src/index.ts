import { fetchApp, runQueue, runScheduled } from './app.ts'
import { registerAssets } from './assets.ts'
import { CF_BOX_ASSETS, CF_UI_ASSETS } from './assets-cf.ts'
import type { Env } from './env.ts'
import type { TurnJob } from './turn.ts'

export { ThreadState } from './thread-state.ts'

registerAssets(CF_BOX_ASSETS, CF_UI_ASSETS)

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return fetchApp(request, env, ctx)
  },

  queue(batch: MessageBatch<TurnJob>, env: Env): Promise<void> {
    return runQueue(batch, env)
  },

  scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    return runScheduled(env)
  },
} satisfies ExportedHandler<Env, TurnJob>
