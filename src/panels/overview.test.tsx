import { afterEach, assert, describe, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { activeMixedSnapshot, allQuietSnapshot, oneByEightSwarmSnapshot } from './overview.check.ts'
import * as overview from './overview.tsx'
import { collectSignals, liveSnapshot } from './insights.ts'

let panel: TestPanel | undefined
afterEach(() => {
  panel?.unmount()
  panel = undefined
})

describe('Swarm Radar overview', () => {
  test('Focus and Signals prioritize decisions, render workspace anchor, and lazily inspect targets', async () => {
    const calls: unknown[] = []
    const host = mockHost({
      requests: {
        'radar.snapshot': () => activeMixedSnapshot,
        'radar.focusTarget': (address) => {
          calls.push(address)
          return { focused: true }
        },
        'radar.orchDispatchDetail': (address) => {
          calls.push(address)
          return { ...address, source: 'runtime' as const, truncated: false, lines: ['tail output'] }
        },
        'radar.swarmMemberDetail': (address) => {
          calls.push(address)
          return {
            ...address,
            conversationId: 'member',
            model: 'test',
            status: 'STALLED' as const,
            steps: [{ stepIndex: 11, timeMs: null, kind: 'tool' as const, title: 'trace', detail: 'tail detail' }]
          }
        }
      }
    })
    panel = await mount(overview, { host, persisted: { plugin: { 'radar.tab': 'dag' } } })
    assert.equal(panel.findAll({ type: 'Tab' }).length, 2)
    assert.equal(panel.find({ text: /View DAG|DAG layout|DAG scope/ }), null)
    // Current workspace anchor strip is shown at top
    assert.ok(panel.find({ text: 'Current workspace' }))
    assert.ok(panel.find({ text: /@coordinator.*API Latency Optimization/ }))
    assert.ok(panel.find({ text: /Needs attention.*2/ }))
    assert.ok(panel.find({ text: 'Approve enabling adaptive connection pooling as the default?' }))
    assert.ok(panel.find({ type: 'Badge', text: '1' }))
    assert.ok(panel.find({ type: 'Badge', text: '2' }))
    assert.ok(panel.find({ text: 'Approve' }))
    assert.ok(panel.find({ text: 'Hold' }))
    assert.equal(panel.find({ text: /Historical baseline audit/ }), null)
    await panel.toggle({ label: 'Show archive' })
    assert.ok(panel.find({ text: /Historical baseline audit/ }))
    assert.equal(calls.length, 0)
    // First Focus button is on the Current workspace anchor strip, second is on the decision gate
    const focusButtons = panel.findAll({ type: 'Button', text: 'Focus' })
    await panel.press(focusButtons[1])
    assert.deepEqual(calls[0], { workspaceId: 'ws_api', terminalId: 'term_1' })
    await panel.press(panel.findAll({ type: 'Button', text: 'View context' })[0])
    assert.deepEqual(calls[1], { dispatchId: 'ctx_1' })
    assert.ok(panel.find({ type: 'CodeView' }))
    // First Inspect button is on the anchor strip, second is on the swarm card
    const inspectButtons = panel.findAll({ type: 'Button', text: 'Inspect' })
    await panel.press(inspectButtons[1])
    assert.deepEqual(calls[2], {
      swarmKey: activeMixedSnapshot.swarms[0].swarmKey,
      memberName: 'cache-worker'
    })
    assert.equal(panel.findAll({ type: 'CodeView' }).length, 1)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('Signals merges mail and board by recency, suppresses chatter, and filters authors', async () => {
    const snap = structuredClone(activeMixedSnapshot)
    const swarm = snap.swarms[0]
    const run = snap.orchestrationRuns[0]
    swarm.recentPosts.unshift({
      ...swarm.recentPosts[0],
      seq: 13,
      agent: 'reader',
      text: 'Periodic heartbeat ping',
      preview: 'Periodic heartbeat ping'
    })
    run.messages.push({
      ...run.messages[0],
      id: 'alert',
      type: 'escalation',
      subject: 'Manual approval needed for rollout',
      createdAtMs: snap.generatedAtMs
    })
    const signals = collectSignals(snap)
    assert.equal(signals.length, 4)
    assert.deepEqual(
      signals.filter((signal) => signal.high).map((signal) => signal.author),
      [run.messages[0].from, 'bench-worker']
    )
    panel = await mount(overview, { host: mockHost({ requests: { 'radar.snapshot': () => snap } }) })
    await panel.select({ label: 'Radar view' }, 'signals')
    assert.equal(panel.findAll({ type: 'Collapsible' }).length, 2)
    assert.ok(panel.find({ text: /Manual approval needed for rollout/ }))
    assert.equal(panel.find({ text: /Periodic heartbeat ping/ }), null)
    await panel.toggle({ label: 'All messages' })
    assert.equal(panel.findAll({ type: 'Collapsible' }).length, 4)
    await panel.select({ label: 'Member' }, '@reader')
    assert.equal(panel.findAll({ type: 'Collapsible' }).length, 1)
    assert.ok(panel.find({ text: /Periodic heartbeat ping/ }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
  })

  test('quiet state hides attention, anchor strip, and remote badge', async () => {
    panel = await mount(overview, { host: mockHost({ requests: { 'radar.snapshot': () => allQuietSnapshot } }) })
    assert.ok(panel.find({ text: /All quiet/ }))
    assert.equal(panel.find({ text: /Needs attention|Remote|Current workspace/ }), null)
    assert.deepEqual(panel.errors, [])
  })

  test('a live update preserves expanded archives without duplicating reactivated runs or mixing sources', () => {
    const snap = structuredClone(activeMixedSnapshot)
    const saved = snap.archivedRuns[0]
    snap.archivedRuns.push({ ...saved, runId: snap.orchestrationRuns[0].runId })
    const update = { ...activeMixedSnapshot, archivedRuns: [] }
    assert.deepEqual(liveSnapshot(snap, update, true).archivedRuns, [saved])
    assert.equal(liveSnapshot(snap, update, false), update)
    const remote = { ...update, source: { mode: 'remote' as const } }
    assert.equal(liveSnapshot(snap, remote, true), remote)
  })

  test('failed dispatch and pending gate retain context even if the gate alert was trimmed', async () => {
    const snap = structuredClone(activeMixedSnapshot)
    const run = snap.orchestrationRuns[0]
    snap.alerts = [
      {
        id: 'failed',
        kind: 'dispatch_failed',
        source: 'orchestration',
        severity: 'danger',
        runId: run.runId,
        dispatchId: run.items[0].dispatchId!,
        atMs: snap.generatedAtMs,
        title: 'Dispatch circuit broken',
        detail: 'Network errors exceeded consecutive retry limit'
      }
    ]
    panel = await mount(overview, { host: mockHost({ requests: { 'radar.snapshot': () => snap } }) })
    assert.ok(panel.find({ text: /Needs attention.*2/ }))
    assert.ok(panel.find({ text: /Network errors exceeded consecutive retry limit/ }))
    assert.ok(panel.find({ text: 'Hold' }))
    assert.equal(panel.findAll({ type: 'Button', text: 'View context' }).length, 2)
    assert.deepEqual(panel.warnings, [])
  })

  test('large remote swarms use a compact summary and hide idle and retired members', async () => {
    const snap = { ...oneByEightSwarmSnapshot, anchor: null, source: { mode: 'remote' as const } }
    panel = await mount(overview, { host: mockHost({ requests: { 'radar.snapshot': () => snap } }) })
    assert.ok(panel.find({ text: 'Remote' }))
    assert.equal(panel.findAll({ type: 'Card' }).length, 1)
    assert.equal(panel.findAll({ type: 'Button', text: 'Inspect' }).length, 1)
    assert.ok(panel.find({ text: /Synthesizing 8 worker tracks/ }))
    assert.equal(panel.find({ text: /@w1-retired|@w2-t4b|Needs attention/ }), null)
    assert.ok(panel.findAll({ type: 'Badge', text: /^@/ }).length <= 2)
    assert.deepEqual(panel.warnings, [])
  })
})
