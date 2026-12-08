import { expect, mock, test } from 'claude-code/testing'
import { jobsNow } from './intercept'

// The CLI is stubbed at $.process.run: these check the hook's answers, not the pipeline.
const ran = (stdout: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(stdout), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

const AGENT = { tool: 'Agent', description: 'rename x', prompt: 'Rename x.\nVerify: npm test', subagent_type: 'grunt' } as const

test('a launched grunt call answers async_launched without running the Claude agent', async ($, on) => {
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/repo' }))
  let stdin = ''
  on('process.run', (_, e) => {
    stdin = e.init?.stdin ?? ''
    return ran({ launched: { id: 'j1', logFile: '/h/logs/j1.log', reportFile: '/h/reports/j1.md', route: { vendor: 'codex', model: 'm', effort: 'medium' }, reason: 'r' } })
  })
  let claudeRan = false
  on('tool.call', () => ((claudeRan = true), { result: {} }))

  const out = await $.tool.call(AGENT)
  expect(claudeRan).toBe(false)
  expect(out.result).toMatchObject({ status: 'async_launched', agentId: 'alloyd-j1', outputFile: '/h/logs/j1.log', canContinueAgent: false })
  expect(JSON.parse(stdin)).toMatchObject({ subagentType: 'grunt', cwd: '/repo', session: 's1' })
})

test('a stay runs the Claude agent and notes why, unless the type is unmapped', async ($, on) => {
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/repo' }))
  let stay = 'Codex is hot (90%)'
  on('process.run', () => ran({ stay }))
  on('tool.call', () => ({ result: { status: 'completed' } }))

  const hot = await $.tool.call(AGENT)
  expect(hot.context).toEqual(['[alloyd] grunt stayed on Claude: Codex is hot (90%)'])

  stay = 'Explore is not in the intercept map'
  const unmapped = await $.tool.call({ ...AGENT, subagent_type: 'Explore' })
  expect(unmapped.context).toBeUndefined()
})

test('a failing launcher falls through to Claude', async ($, on) => {
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'usage: ...', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('tool.call', () => ({ result: { status: 'completed' } }))

  const out = await $.tool.call(AGENT)
  expect(out.context?.[0]).toMatch(/launcher failed \(dispatch-cli agent exited 1: usage/)
})

// A tool row is the engine's; the kit shows the ToolUse hook hears it whatever `plugin` says.
const toolUse = (output: unknown, surface: 'terminal' | 'desktop') => ({
  plugin: 'engine',
  component: 'ToolUse',
  requestId: 'tu1',
  surface,
  props: { tool_use_id: 'tu1', tool: 'Agent', input: {}, isRunning: false, isErrored: false, isInterrupted: false, output },
}) as const

test('an Agent row alloyd routed carries the Codex badge, on terminal and desktop', async ($, on) => {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>agent row</Text>
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const routed = await $.ui.mount(toolUse({ status: 'async_launched', agentId: 'alloyd-j1' }, surface))
    expect((await routed.find({ type: 'Text', text: /Codex/ }))?.text).toBe('⇄ Codex · alloyd job j1')
    expect(await routed.find({ type: 'Text', text: /agent row/ })).toBeDefined()
    await routed.unmount()

    const native = await $.ui.mount(toolUse({ status: 'completed', agentId: 'a42' }, surface))
    expect(await native.find({ type: 'Text', text: /Codex/ })).toBeUndefined()
    await native.unmount()
  }
})

test('the AbovePrompt row draws the Codex meter from state', async ($, on) => {
  const resetsAt = Math.round(Date.now() / 1000) + 3 * 3600 + 60
  on('state.get', () => ({ value: { value: { vendor: 'codex', windows: [{ usedPercent: 41.6, resetsAt }, { usedPercent: 18, resetsAt: 0 }], freshnessTs: 1, stale: false }, version: 1 } }))
  const ui = await $.ui.mount({
    plugin: 'alloyd',
    component: 'AbovePrompt',
    requestId: 'ap',
    surface: 'desktop',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
  })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('Codex 42% ↻3h · 18%')
  await ui.unmount()
})

// ---- The delivery watcher, driven by a mock clock; the CLI is stubbed by subcommand ----

type Sub = (args: readonly string[], stdin: string) => unknown
function cliStub(on: Parameters<Parameters<typeof test>[1]>[1], subs: Record<string, Sub>, calls: string[]) {
  on('process.run', (_, e) => {
    const [sub = '', ...rest] = e.argv.slice(2)
    calls.push([sub, ...rest].join(' '))
    const handler = subs[sub]
    if (!handler) return ran({})
    const out = handler(rest, e.init?.stdin ?? '')
    return out instanceof Promise ? out.then(ran) : ran(out)
  })
}

const STALE = { claude: { vendor: 'claude', windows: [], freshnessTs: 0, stale: true }, codex: { vendor: 'codex', windows: [], freshnessTs: 0, stale: true } }
const DONE = { id: 'j1', subagentType: 'grunt', vendor: 'codex', model: 'm', effort: 'medium', status: 'done', verifyExit: 0, verifySkipped: false, fileCount: 1, reportFile: '/h/reports/j1.md', logFile: '/h/logs/j1.log' }

async function startSession($: Parameters<Parameters<typeof test>[1]>[0], on: Parameters<Parameters<typeof test>[1]>[1]) {
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.start', (_, e) => e)
  await $.session.start({ cwd: '/repo' } as never)
}

test('the watcher delivers a finished job as a notice, then claims it', async ($, on) => {
  const clock = mock.clock(on)
  const calls: string[] = []
  let delivered = false
  cliStub(on, {
    usage: () => STALE,
    jobs: () => ({ deliver: delivered ? [] : [DONE], pending: 0 }),
    delivered: () => ((delivered = true), { claimed: true }),
  }, calls)
  const notices: string[] = []
  on('prompt.submit', (_, e) => (notices.push(e.text), { text: e.text }))
  await startSession($, on)
  await clock.advance(10_000)
  expect(notices.length).toBe(1)
  expect(notices[0]).toMatch(/^\[alloyd\] job j1: grunt → codex\/m \(medium\) finished · verify exit 0 · 1 file\(s\) patched\. .*\/h\/reports\/j1\.md/)
  expect(calls).toContain('delivered j1')
})

test('a hung probe does not hold delivery', async ($, on) => {
  const clock = mock.clock(on)
  const calls: string[] = []
  cliStub(on, {
    usage: args => (args.includes('--probe') ? new Promise(() => {}) : STALE),
    jobs: () => ({ deliver: calls.includes('delivered j1') ? [] : [DONE], pending: 0 }),
    delivered: () => ({ claimed: true }),
  }, calls)
  const notices: string[] = []
  on('prompt.submit', (_, e) => (notices.push(e.text), { text: e.text }))
  await startSession($, on)
  await clock.advance(10_000)
  expect(calls).toContain('usage --probe')
  expect(notices.length).toBe(1)
})

test('a failed job with no edits re-runs on Claude after the claim, and says so', async ($, on) => {
  const clock = mock.clock(on)
  const calls: string[] = []
  const failed = { ...DONE, status: 'failed', fileCount: 0, fallback: { subagentType: 'grunt', prompt: 'Rename x.\nVerify: npm test', description: 'rename x' } }
  cliStub(on, {
    usage: () => STALE,
    jobs: () => ({ deliver: calls.includes('delivered j1') ? [] : [failed], pending: 0 }),
    delivered: () => ({ claimed: true }),
  }, calls)
  let spawned: unknown
  on('agent.spawn', (_, e) => ((spawned = e), { model: 'sonnet', agentId: 'a7' }))
  const notices: string[] = []
  on('prompt.submit', (_, e) => (notices.push(e.text), { text: e.text }))
  await startSession($, on)
  await clock.advance(10_000)
  expect(spawned).toMatchObject({ subagent_type: 'grunt', prompt: 'Rename x.\nVerify: npm test' })
  expect(notices[0]).toMatch(/failed before making any edits .* re-ran it on Claude as agent /) // the kit strips a hook's agentId (core sets it)
})

test('a failed job that was not re-run says why', async ($, on) => {
  const clock = mock.clock(on)
  const calls: string[] = []
  const failed = { ...DONE, status: 'failed', fileCount: 0, noFallback: 'the working tree changed since launch' }
  cliStub(on, {
    usage: () => STALE,
    jobs: () => ({ deliver: calls.includes('delivered j1') ? [] : [failed], pending: 0 }),
    delivered: () => ({ claimed: true }),
  }, calls)
  const notices: string[] = []
  on('prompt.submit', (_, e) => (notices.push(e.text), { text: e.text }))
  await startSession($, on)
  await clock.advance(10_000)
  expect(notices[0]).toMatch(/FAILED · verify exit 0 · 0 file\(s\) patched\. alloyd did not re-run it on Claude: the working tree changed since launch\./)
})

test('a launcher failure cancels the job id it handed out', async ($, on) => {
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/repo' }))
  const calls: string[] = []
  let sent = ''
  on('process.run', (_, e) => {
    calls.push(e.argv.slice(2).join(' '))
    if (e.argv[2] === 'agent') {
      sent = e.init?.stdin ?? ''
      return { value: { exitCode: 1, stdout: '', stderr: 'boom', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return ran({ status: null })
  })
  on('tool.call', () => ({ result: { status: 'completed' } }))
  await $.tool.call(AGENT)
  const { id } = JSON.parse(sent) as { id: string }
  expect(id).toMatch(/^[0-9a-z]{6,12}-[0-9a-z]{1,12}$/) // the launcher's JOB_ID
  expect(calls).toContain(`cancel ${id}`)
})

// The kit's test engine does not run this plugin's own engine.create, so the
// noun's body (jobsNow) is called directly. The registered hook runs in its own
// module copy, so the drop-on-launch is not observable here.
test('jobs() lists this session from the CLI and caches per session', async () => {
  const job = { id: 'j1', subagentType: 'grunt', vendor: 'codex', model: 'm', effort: 'medium', status: 'running', startedAt: 1, cwd: '/repo' }
  const listed: string[][] = []
  const run = async (argv: readonly string[]) => (listed.push([...argv]), ran([job]).value)

  expect(await jobsNow(run, '/root', 's9')).toEqual([job])
  await jobsNow(run, '/root', 's9')
  expect(listed.length).toBe(1)
  expect(listed[0]).toEqual(['node', '/root/dist/dispatch-cli.js', 'session-jobs', 's9'])
  await jobsNow(run, '/root', 's8')
  expect(listed.length).toBe(2) // another session is not served from the cache

})
