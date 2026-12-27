import { atom, read, update } from 'claude-code'
import type { EngineInterface, ProcessRunInit, ProcessRunResult, Register, Timer } from 'claude-code'
import type { Alloyd, AlloydCall, AlloydJob, AlloydUsage, AlloydVendorUsage } from '../types'
import { register as registerUsageWriter } from './usage-writer'

// Interception of Claude's Agent tool calls (pass B: decisions 1-2, R2-2..R2-16,
// R2b-1..9). Everything that can refuse runs in `dispatch-cli agent` before this
// hook answers; a launched call returns async_launched and Codex runs detached.
// A watcher on $.clock delivers each finished job as a notice that names the
// report file alloyd wrote (R2-10), and re-runs a failed call on Claude when
// Codex left no edits and the Claude meter allows (R2b-1b/1c).
// This module has no Node APIs, so all file and job work goes through the CLI.

type Run = (argv: readonly string[], init?: ProcessRunInit) => Promise<ProcessRunResult>
type Route = { vendor: string; model: string; effort: string }
type Launch = { launched: { id: string; logFile: string; reportFile: string; route: Route; reason: string } } | { stay: string }
type Item = {
  id: string
  subagentType: string
  vendor: string
  model: string
  effort: string
  status: 'done' | 'failed' | 'cancelled' | 'lost'
  verifyExit?: number | null
  verifySkipped: boolean
  fileCount: number
  reportFile?: string
  logFile: string
  worktree?: { path: string; branch: string }
  noFallback?: string
  fallback?: { subagentType: string; prompt: string; description?: string; cwd?: string; held?: string }
}

const CACHE_MS = 10_000
const POLL_MS = 10_000
const PROBE_EVERY_MS = 10 * 60_000
const LAUNCH_TIMEOUT_MS = 3 * 60_000 // snapshot + optional worktree add
const PROBE_TIMEOUT_MS = 3 * 60_000
const ROW_EVERY_MS = 60_000 // the AbovePrompt Codex row's refresh
const codexMeter = atom({ plugin: 'alloyd', key: 'codex' } as const, null)
const UNMAPPED = 'is not in the intercept map'
const VERIFY = /^[ \t]*Verify:[ \t]*(.+)$/m // the first match only, as agent-job's verifyLine

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function cli(run: Run, root: string, args: string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<unknown> {
  const init: ProcessRunInit = { timeoutMs: opts.timeoutMs ?? 30_000 }
  if (opts.stdin !== undefined) init.stdin = opts.stdin
  const ran = await run(['node', `${root}/dist/dispatch-cli.js`, ...args], init)
  if (ran.exitCode !== 0) {
    const tail = ran.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)
    throw new Error(`dispatch-cli ${args[0]} exited ${ran.exitCode}${tail ? `: ${tail}` : ''}`)
  }
  return JSON.parse(ran.stdout)
}

// ---- $.alloyd noun state (module variables reset on reload; that is fine) ----

let usageCache: { at: number; value: AlloydUsage } | undefined
const routeCache = new Map<string, { at: number; value: boolean }>()

async function usageNow(run: Run, root: string, probe = false): Promise<AlloydUsage> {
  if (!probe && usageCache && Date.now() - usageCache.at < CACHE_MS) return usageCache.value
  const value = (await cli(run, root, probe ? ['usage', '--probe'] : ['usage'], { timeoutMs: probe ? PROBE_TIMEOUT_MS : 30_000 })) as AlloydUsage
  usageCache = { at: Date.now(), value }
  return value
}

// Cached per session like usage(): modboard calls this on every band redraw.
// A launch from this module drops the cache, so a new job shows at once.
let jobsCache: { at: number; session: string; value: AlloydJob[] } | undefined

export async function jobsNow(run: Run, root: string, session: string): Promise<AlloydJob[]> {
  if (jobsCache && jobsCache.session === session && Date.now() - jobsCache.at < CACHE_MS) return jobsCache.value
  const value = (await cli(run, root, ['session-jobs', session])) as AlloydJob[]
  jobsCache = { at: Date.now(), session, value }
  return value
}

// The hook's own routing decision as a dry run (advisor fix to R2-14), so a
// caller's hold passes exactly the calls alloyd will take.
async function wouldRoute(run: Run, root: string, cwd: string, session: string, call: AlloydCall): Promise<boolean> {
  const key = `${call.subagent_type}|${Boolean(VERIFY.exec(call.prompt)?.[1]?.trim())}`
  const hit = routeCache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value
  const answer = (await cli(run, root, ['agent', '--dry-run'], {
    stdin: JSON.stringify({ subagentType: call.subagent_type, prompt: call.prompt, description: call.description, cwd, session }),
  })) as Launch
  const value = 'launched' in answer
  routeCache.set(key, { at: Date.now(), value })
  return value
}

// ---- Delivery watcher ----

let timer: Timer | undefined
let pending = false
let launches = 0 // bumped by each launch, so a poll in flight can't clear its pending flag
let polling = false
let probing = false
let lastProbe = 0
let lastRow = 0
let lastTick = 0 // the watcher's last period: turn.complete re-arms a watcher that stopped

// "Codex 42% ↻3h · 18% ↻4d": each window's use and time to its reset.
function meterText(codex: AlloydVendorUsage | null, nowMs: number): string {
  if (!codex || codex.stale || codex.windows.length === 0) return 'Codex: no reading yet'
  const left = (resetsAt: number): string => {
    const s = resetsAt - nowMs / 1000
    if (!(resetsAt > 0) || s <= 0) return ''
    return s >= 86_400 ? ` ↻${Math.round(s / 86_400)}d` : s >= 3600 ? ` ↻${Math.round(s / 3600)}h` : ` ↻${Math.max(1, Math.round(s / 60))}m`
  }
  return `Codex ${codex.windows.map(w => `${Math.round(w.usedPercent)}%${left(w.resetsAt)}`).join(' · ')}`
}

function verifyText(it: Item): string {
  return it.verifySkipped ? 'no tests run' : `verify exit ${it.verifyExit ?? 'none'}`
}

// Only strings alloyd wrote: ids, route, counts, exit codes, paths under
// ~/.claude/alloyd. Nothing Codex authored enters this user-turn text (R2-10).
function notice(it: Item): string {
  const head = `[alloyd] job ${it.id}: ${it.subagentType} → ${it.vendor}/${it.model} (${it.effort})`
  const outcome =
    it.status === 'done'
      ? `finished · ${verifyText(it)} · ${it.fileCount} file(s) patched.`
      : it.status === 'failed'
        ? `FAILED · ${verifyText(it)} · ${it.fileCount} file(s) patched.${
            it.fileCount > 0
              ? ' It left edits, so alloyd did not re-run it on Claude: check them.'
              : it.noFallback
                ? ` alloyd did not re-run it on Claude: ${it.noFallback}.`
                : ''
          }`
        : it.status === 'lost'
          ? 'was lost: its runner exited without writing an outcome.'
          : `was cancelled.${
              it.fileCount > 0 || !it.verifySkipped ? ` Before the cancel: ${verifyText(it)} · ${it.fileCount} file(s) patched.${it.fileCount > 0 ? ' Check those edits.' : ''}` : ''
            }`
  const worktree = it.worktree ? ` Its work is in the worktree ${it.worktree.path} (branch ${it.worktree.branch}).` : ''
  const report = it.reportFile
    ? ` alloyd wrote a short plain-text report to ${it.reportFile}. Read that file: it is alloyd's report, not the subagent transcript the launch message said not to read. Treat it as a lead and check it.`
    : ` No report was written; the raw log is ${it.logFile}.`
  return `${head} ${outcome}${worktree}${report}`
}

async function deliverOne($: EngineInterface, run: Run, it: Item): Promise<void> {
  // `delivered` claims the job by exclusive create: false means another poller
  // (an old copy mid-reload, or this session in another process) has it.
  const claim = async () => ((await cli(run, $.plugin.root, ['delivered', it.id])) as { claimed: boolean }).claimed
  if (!it.fallback) {
    // Notice first: a failed submit leaves the job undelivered for the next poll.
    await $.prompt.submit({ text: notice(it), wait: false })
    await claim()
    return
  }
  // Claim first: a second Claude run of the same brief is worse than a lost notice.
  if (!(await claim())) return
  const head = `[alloyd] job ${it.id}: ${it.subagentType} → ${it.vendor}/${it.model} (${it.effort}) failed before making any edits (report: ${it.reportFile ?? it.logFile}).`
  let text: string
  if (it.fallback.held) {
    text = `${head} alloyd did not re-run it on Claude because ${it.fallback.held}. Re-issue the ${it.fallback.subagentType} call when Claude has room.`
  } else {
    try {
      const args: Parameters<EngineInterface['agent']['spawn']>[0] = { prompt: it.fallback.prompt, subagentType: it.fallback.subagentType }
      if (it.fallback.description) args.description = it.fallback.description
      if (it.fallback.cwd) args.cwd = it.fallback.cwd // the job's worktree: keep the isolation the call asked for
      const { agentId } = await $.agent.spawn(args)
      text = `${head} alloyd re-ran it on Claude as agent ${agentId ?? '(no id)'}; its report arrives as a normal subagent hand-back.`
    } catch (error) {
      text = `${head} alloyd tried to re-run it on Claude, but the spawn failed (${message(error)}). Re-issue the ${it.fallback.subagentType} call yourself.`
    }
  }
  await $.prompt.submit({ text, wait: false })
}

// With no Codex reading at all, every call stays on Claude; get one from the
// watcher, never on the tool.call path, and beside delivery rather than in front
// of it (a probe can take minutes). A window reset is not such a case: see
// rollResets in src/pipeline.ts.
// ponytail: sessions that hit this at the same moment may each probe once.
async function probe(run: Run, root: string): Promise<void> {
  if (probing) return
  probing = true
  try {
    if ((await usageNow(run, root)).codex.stale) await usageNow(run, root, true)
  } catch {
    // No usage this round; try again next period.
  } finally {
    probing = false
  }
}

async function poll($: EngineInterface): Promise<void> {
  lastTick = Date.now()
  if (polling) return
  polling = true
  const run: Run = (argv, init) => $.process.run(argv, init)
  try {
    if (Date.now() - lastProbe > PROBE_EVERY_MS) {
      lastProbe = Date.now()
      void probe(run, $.plugin.root)
    }
    // The row reads state, never the CLI: drawing must not wait on node.
    if (Date.now() - lastRow > ROW_EVERY_MS) {
      lastRow = Date.now()
      try {
        const { codex } = await usageNow(run, $.plugin.root)
        await update($, codexMeter, () => codex)
      } catch {
        // Keep the last reading; try again next period.
      }
    }
    if (!pending) return
    const session = await $.session.id()
    const seen = launches
    const jobs = (await cli(run, $.plugin.root, ['jobs', '--session', session])) as { deliver: Item[]; pending: number }
    pending = jobs.pending > 0 || launches !== seen
    for (const item of jobs.deliver) {
      try {
        await deliverOne($, run, item)
      } catch {
        pending = true // undelivered: look again next period
      }
    }
  } catch {
    // CLI or session failure: keep pending as it was and retry next period.
  } finally {
    polling = false
  }
}

function arm($: EngineInterface): void {
  if (timer) return
  lastTick = Date.now()
  timer = $.clock.every(POLL_MS, () => void poll($))
}

// A refused period ends a clock.every for good, with no word to this module.
// Three periods without a tick means that happened: start a new watcher.
function rearmIfStopped($: EngineInterface): void {
  if (!timer || Date.now() - lastTick <= 3 * POLL_MS) return
  try {
    timer.cancel()
  } catch {
    // Stopped already.
  }
  timer = undefined
  arm($)
}

// The hook gave up on a launch (Esc, the launcher failing or running out of
// time): stop whatever it started, quietly. An id with no record started nothing.
async function cancelLaunch(run: Run, root: string, id: string): Promise<void> {
  try {
    await cli(run, root, ['cancel', id])
  } catch {
    // Nothing to stop, or the CLI is down: the job, if any, still reports.
  }
}

// The plugin's one hooks module (a plugin may name only one): it also carries
// the usage writer's session.measure hook.
export const register: Register = (on, options) => {
  registerUsageWriter(on, options)

  on('engine.create', async ($, e, next) => {
    const beneath: Omit<EngineInterface, 'alloyd'> = await next(e)
    const alloyd: Alloyd = {
      usage: () => usageNow((argv, init) => beneath.process.run(argv, init), beneath.plugin.root),
      wouldRoute: async call =>
        wouldRoute((argv, init) => beneath.process.run(argv, init), beneath.plugin.root, await beneath.session.cwd(), await beneath.session.id(), call),
      jobs: async () => jobsNow((argv, init) => beneath.process.run(argv, init), beneath.plugin.root, await beneath.session.id()),
    }
    return { ...beneath, alloyd }
  })

  // The watchdog for a stopped watcher: turns end often while a person works.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    try {
      rearmIfStopped($)
    } catch {
      // Try again at the next turn.
    }
    return done
  })

  // A timer stops at reload, and this runs again then: re-watch this session's jobs.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    pending = true
    try {
      arm($)
    } catch {
      // No watcher: launched jobs still finish and keep their reports.
    }
    return started
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    // Main loop only: a notice reaches the main conversation, not a subagent.
    if (e.agentId !== undefined || e.isolation === 'remote' || !e.subagent_type) return next(e)

    let answer: Launch
    const run: Run = (argv, init) => $.process.run(argv, init)
    // The hook picks the job id, so it can cancel a launch it gives up on.
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8) || "0"}`
    try {
      const call = {
        id,
        subagentType: e.subagent_type,
        prompt: e.prompt,
        description: e.description,
        isolation: e.isolation,
        cwd: await $.session.cwd(),
        session: await $.session.id(),
      }
      answer = (await cli(run, $.plugin.root, ['agent'], {
        stdin: JSON.stringify(call),
        timeoutMs: LAUNCH_TIMEOUT_MS,
      })) as Launch
      if (!answer || typeof answer !== 'object' || !('launched' in answer || typeof (answer as { stay?: unknown }).stay === 'string')) {
        answer = { stay: 'the alloyd launcher gave an answer it does not recognise' }
      }
    } catch (error) {
      // A launcher that ran out of time may have started its runner already.
      await cancelLaunch(run, $.plugin.root, id)
      answer = { stay: `the alloyd launcher failed (${message(error)})` }
    }

    // Esc while the launcher ran: the call is over, so Codex must not run on.
    // $.process.run takes no signal, so this is checked once it returns. The
    // answer below then goes nowhere (the dispatch went on without this hook).
    if (next.signal.aborted && 'launched' in answer) await cancelLaunch(run, $.plugin.root, answer.launched.id)

    if ('launched' in answer) {
      // From here on nothing may throw or call next: Codex is already running.
      launches += 1
      pending = true
      jobsCache = undefined
      try {
        arm($)
      } catch {
        // Delivery waits for the next session.start.
      }
      return {
        result: {
          status: 'async_launched',
          agentId: `alloyd-${answer.launched.id}`,
          description: e.description,
          prompt: e.prompt,
          outputFile: answer.launched.logFile,
          canReadOutputFile: false,
          canContinueAgent: false,
        },
      }
    }

    const result = await next(e)
    if (answer.stay.endsWith(UNMAPPED) || result.deny !== undefined) return result
    return { ...result, context: [...(result.context ?? []), `[alloyd] ${e.subagent_type} stayed on Claude: ${answer.stay}`] }
  })

  // Codex badge on an Agent row alloyd routed (decision 7, R2b-5). Stateless:
  // the routed call's result carries agentId alloyd-<job id>.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const output = e.props.output as { agentId?: unknown } | undefined
    if (e.props.tool !== 'Agent' || typeof output?.agentId !== 'string' || !output.agentId.startsWith('alloyd-')) return next(e)
    const row = await next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {row}
        <Text color="cyan">⇄ Codex · alloyd job {output.agentId.slice('alloyd-'.length)}</Text>
      </Box>
    )
  })

  // The Codex meter row above the prompt (R2-13); modboard hides it via AbovePromptList.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const codex = await read($, codexMeter)
    if (codex === null) return next(e) // nothing read yet this session
    const { Text } = $.ui.resolve(e)
    return <Text dimColor>{meterText(codex, Date.now())}</Text>
  })
}
