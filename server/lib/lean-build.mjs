import { validateLeanBuild } from '../../shared/lean-build.mjs'

// It reports twice a minute while it runs.
const BOT_QUIET_MS = 2 * 60_000, BOT_LISTS_MS = 24 * 3600_000

// A timeout may mean a build is running. Never retry on a different machine.
//
// A project on the Lean bot's list goes to that bot instead, as a message in its
// inbox, which keeps it while the bot is down. The bot answers the caller with a
// message, and keeps what it is doing on its own row.
export function createLeanBuildRequest({ bindingsFor, repository, send, bot = null, fleetStore, sendChat, now = Date.now }) {
  const isBots = project => !!bot?.projects.includes(project)
  async function askBot({ project, file, sourceRevision }, requester) {
    if (!/^fleet:[\w-]+$/.test(requester || '')) throw new Error('The Lean bot answers with a message, so this needs the fleet ID of whoever asks')
    const sent = await sendChat({ from: requester, to: bot.agent, max_recipients: 1, message: `Please check \`${file}\` of ${project} at \`${sourceRevision.slice(0, 7)}\`.`,
      metadata: { lean_build: { project, file, sourceRevision } } })
    const job = sent?.event_ids?.[0]
    if (!job) throw new Error('The request was not stored. Ask again.')
    return { state: 'queued', job: String(job), project, file, sourceRevision, answer: 'The Lean bot sends you a message when it is done.' }
  }
  async function botStatus({ project, job }, requester) {
    const event = await fleetStore.getEventById(Number(job)), ask = event?.metadata?.lean_build
    if (!ask || ask.project !== project || event.from !== requester) throw new Error(`No Lean build ${job} for this workspace and project`)
    const agent = await fleetStore.getAgent(bot.agent), listed = agent?.metadata?.lean_jobs?.find(row => String(row.request) === job)
    // The bot lists what has not ended, and what ended in the last day.
    if (!listed && now() - Date.parse(event.timestamp) > BOT_LISTS_MS && !await fleetStore.isUnreadPending(Number(job), bot.agent)) {
      return { job, ...ask, state: 'expired', text: 'The Lean bot no longer lists this check. It lists one for a day after it ends. Look for its message to you, or ask again.' }
    }
    const { request: _request, ...row } = listed || { state: 'queued', since: event.timestamp }
    const quiet = now() - (Date.parse(agent?.last_seen) || 0) > BOT_QUIET_MS
    const known = { job, ...ask, ...row }
    return !quiet || ['accepted', 'failed'].includes(known.state) ? known
      : { ...known, state: 'queued', waits_for: 'bot', text: `The Lean bot isn't running${agent?.last_seen ? `; it was last heard at ${agent.last_seen}` : ''}. The request is kept.` }
  }
  return async function request(args, requester) {
    validateLeanBuild(args, { allowLookup: true, allowPackage: isBots(args?.project) })
    const { project, file, sourceRevision } = args
    function dispatch(operation, params) {
      const bindings = bindingsFor(project)
      if (bindings.length !== 1) throw new Error(`${project} has ${bindings.length} linked checkouts. Lean requires one unambiguous build location.`)
      const { daemonKey, bindingId } = bindings[0]
      return send(daemonKey, operation, { ...params, bindingId, requester })
    }
    if (args.job) return isBots(project) ? botStatus(args, requester) : dispatch('lean-build-status', args)
    const git = await repository(project)
    const current = await git.head(project)
    if (!current) throw new Error(`${project} has no accepted revision`)
    if (sourceRevision !== undefined && current !== sourceRevision) throw new Error(`${project} is at ${current}, requested ${sourceRevision}`)
    const inputs = (await git.readManifest(current)).filter(entry =>
      entry.path.endsWith('.lean') || /(?:^|\/)(?:lakefile\.toml|lake-manifest\.json|lean-toolchain)$/.test(entry.path))
    if (!inputs.some(entry => entry.path === file)) throw new Error(`${file} is absent from ${project}@${current}`)
    if (sourceRevision === undefined) return { state: 'source', project, file, sourceRevision: current }
    return isBots(project) ? askBot(args, requester) : dispatch('lean-build', { ...args, inputs })
  }
}
