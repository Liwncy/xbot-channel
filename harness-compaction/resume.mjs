import BoundedCompactionEngine from './index.mjs'

export default function apply(ctx, config) {
  ctx.on('agent/created', async ({ agent, source }) => {
    // The mailbox resumes through agents.resume directly, without mounting a preset.
    if (source !== 'resume' || !agent.session.id.startsWith('xbot-')) return
    const { agentPresets } = ctx
    if (agentPresets.presetForSession(agent.session) !== 'xbot' || agentPresets.composedPreset(agent.ctx)) return

    await agent.ctx.isolate('compaction').plugin(BoundedCompactionEngine, config)
    ctx.logger.info('Bounded compaction mounted for a resumed xbot session')
  })
}
