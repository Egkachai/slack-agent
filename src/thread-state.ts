import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env.ts'
import { ThreadController } from './thread-controller.ts'
import type { AcceptResult, ChannelModel, FinishResult, ModelCommandResult, Outcome, SlackMessage, Turn } from './thread.ts'
import type { ModelAlias, ModelCommand } from './models.ts'
import type { LiveEntry } from './live.ts'

export class ThreadState extends DurableObject<Env> {
  private controller: ThreadController

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.controller = new ThreadController(ctx.storage, env)
  }

  accept(channel: string, threadTs: string, origin: string, msg: SlackMessage, mention: boolean, channelModel?: ChannelModel) {
    return this.controller.accept(channel, threadTs, origin, msg, mention, channelModel)
  }
  acceptRoutineRun(channel: string, threadTs: string, origin: string, msg: SlackMessage, model: ModelAlias | null, channelModel?: ChannelModel): Promise<AcceptResult> {
    return this.controller.acceptRoutineRun(channel, threadTs, origin, msg, model, channelModel)
  }
  modelCommand(channel: string, threadTs: string, origin: string, msg: SlackMessage, command: ModelCommand, mention: boolean, channelModel?: ChannelModel): Promise<ModelCommandResult> {
    return this.controller.modelCommand(channel, threadTs, origin, msg, command, mention, channelModel)
  }
  abortStart(turn: Turn) { return this.controller.abortStart(turn) }
  finish(turnId: string, outcome?: Outcome): Promise<FinishResult> { return this.controller.finish(turnId, outcome) }
  statusOf(turnId: string) { return this.controller.statusOf(turnId) }
  setStatus(turnId: string, statusTs: string) { return this.controller.setStatus(turnId, statusTs) }
  requestStop(turnId: string, user: string) { return this.controller.requestStop(turnId, user) }
  progress(turnId: string) { return this.controller.progress(turnId) }
  searchView(turnId: string) { return this.controller.searchView(turnId) }
  authorView(turnId: string) { return this.controller.authorView(turnId) }
  appendLive(turnId: string, entries: LiveEntry[]) { return this.controller.appendLive(turnId, entries) }
  liveView() { return this.controller.liveView() }
  noteOnce(turnId: string, key: string) { return this.controller.noteOnce(turnId, key) }
  alarm() { return this.controller.alarm() }
}

export { threadStub } from './thread-stub.ts'
