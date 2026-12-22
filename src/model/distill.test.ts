import { assert, describe, test } from 'orca/testing'
import type { RawOrchData } from '../collectors/orchestration.ts'
import type { RawSwarmData } from '../collectors/swarm.ts'
import {
  distillSnapshot,
  shortenModelName,
  SNAPSHOT_BUDGET_BYTES
} from './distill.ts'
import { findNonJsonPaths, toStrictJson } from './json.ts'

const NOW = 1_796_728_900_000

function emptyOrch(): RawOrchData {
  return {
    runs: [],
    tasks: [],
    dispatches: [],
    gates: [],
    providerFailures: [],
    messages: [],
    warnings: [],
    runtimeConnected: false
  }
}

describe('distillSnapshot', () => {
  test('shortens provider-prefixed and suffixed model names cleanly', () => {
    assert.equal(shortenModelName('gemini-flash-worker-agy'), 'gemini-flash')
    assert.equal(shortenModelName('gateway/Opus 5.5[1m]'), 'Opus 5.5')
    assert.equal(shortenModelName('anthropic/claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5')
    assert.equal(shortenModelName(''), '—')
  })

  test('detects swarm stalls, unread board lag, killed members, and groups by plan threads', () => {
    const swarm: RawSwarmData = {
      swarmKey: '/agy::sw1',
      swarmId: 'sw1',
      swarmDir: '/agy/brain/sw1/.system_generated/swarm',
      appDataDir: '/agy',
      title: 'Kernel Swarm',
      createdAtMs: NOW - 3_600_000,
      dirMtimeMs: NOW - 10_000,
      maxBoardSeq: 10,
      plan: {
        goalTitle: 'Kernel Swarm',
        goalLine: 'Cut latency below 35ms',
        tasks: { leadA: 'Profile Arm A' },
        threads: [
          { id: 't1', title: 'Track 1', goal: 'Profile', tasks: ['leadA'] }
        ]
      },
      members: [
        {
          name: 'coordinator',
          conversationId: 'c0',
          role: 'coordinator',
          addedBy: null,
          desiredState: 'RUNNING',
          desiredModel: 'gemini-flash-worker-agy',
          appliedModel: 'gemini-flash-worker-agy',
          model: 'gemini-flash-worker-agy',
          phase: 'RUNNING',
          wakeMode: 'working',
          waitSince: 10,
          lastReadSeq: 10,
          lastNudgedSeq: 10,
          killed: false,
          summaryStatus: 'CASCADE_RUN_STATUS_RUNNING',
          summaryTitle: 'Root',
          stepCount: 50,
          notFullyIdle: true,
          summaryKilled: false,
          lastModifiedMs: NOW - 20_000,
          workspacePaths: ['/repo/proj']
        },
        {
          name: 'leadA',
          conversationId: 'c1',
          role: 'worker',
          addedBy: 'coordinator',
          desiredState: 'RUNNING',
          desiredModel: 'gemini-flash-worker-agy',
          appliedModel: 'gemini-flash-worker-agy',
          model: 'gemini-flash-worker-agy',
          phase: 'RUNNING',
          wakeMode: 'working',
          waitSince: 10,
          lastReadSeq: 10,
          lastNudgedSeq: 10,
          killed: false,
          summaryStatus: 'CASCADE_RUN_STATUS_RUNNING',
          summaryTitle: '',
          stepCount: 20,
          notFullyIdle: true,
          summaryKilled: false,
          // Stale 15 minutes > 10m threshold
          lastModifiedMs: NOW - 15 * 60_000,
          workspacePaths: []
        },
        {
          name: 'helperA',
          conversationId: 'c2',
          role: 'worker',
          addedBy: 'leadA',
          desiredState: 'RUNNING',
          desiredModel: 'gemini-flash-worker-agy',
          appliedModel: 'gemini-flash-worker-agy',
          model: 'gemini-flash-worker-agy',
          phase: 'RUNNING',
          wakeMode: 'mentions',
          waitSince: 7,
          lastReadSeq: 7, // Unread lag +3
          lastNudgedSeq: 7,
          killed: false,
          summaryStatus: 'CASCADE_RUN_STATUS_IDLE',
          summaryTitle: '',
          stepCount: 12,
          notFullyIdle: false,
          summaryKilled: false,
          lastModifiedMs: NOW - 120_000,
          workspacePaths: []
        },
        {
          name: 'old-helper',
          conversationId: 'c3',
          role: 'worker',
          addedBy: 'leadA',
          desiredState: 'KILLED',
          desiredModel: 'gemini-flash-worker-agy',
          appliedModel: 'gemini-flash-worker-agy',
          model: 'gemini-flash-worker-agy',
          phase: 'KILLED',
          wakeMode: 'mentions',
          waitSince: 2,
          lastReadSeq: 2, // Killed -> must NOT trigger unread lag alert
          lastNudgedSeq: 2,
          killed: true,
          summaryStatus: 'CASCADE_RUN_STATUS_IDLE',
          summaryTitle: '',
          stepCount: 5,
          notFullyIdle: false,
          summaryKilled: true,
          lastModifiedMs: NOW - 1_800_000,
          workspacePaths: []
        }
      ],
      boardEntries: [
        {
          seq: 10,
          agent: 'coordinator',
          text: '@leadA @helperA Check latest numbers',
          timeMs: NOW - 15_000,
          kind: null,
          mentions: ['leada', 'helpera']
        }
      ]
    }

    const snap = distillSnapshot({
      nowMs: NOW,
      stallThresholdMin: 10,
      activeWindowHours: 24,
      swarms: [swarm],
      orchestration: emptyOrch(),
      workspaces: [{ id: 'ws_1', name: 'proj', path: '/repo/proj' }]
    })

    assert.equal(snap.swarms.length, 1)
    const s = snap.swarms[0]
    assert.equal(s.counts.working, 1)
    assert.equal(s.counts.waiting, 1)
    assert.equal(s.counts.killed, 1)
    assert.equal(s.counts.total, 4)

    // helperA inherits Track 1 from leadA via added_by
    const track1 = s.threads.find((t) => t.id === 't1')
    assert.ok(track1)
    assert.ok(track1.memberNames.includes('leadA'))
    assert.ok(track1.memberNames.includes('helperA'))
    assert.deepEqual(s.mentionEdges.map(edge => edge.to), ['leadA', 'helperA'])

    // Coordinator workspace matched for one-click focus
    const coord = s.members.find((m) => m.name === 'coordinator')
    assert.equal(coord?.focus?.workspaceId, 'ws_1')

    // Alerts: leadA stalled, helperA lag +1 (mentioned in seq 10), old-helper killed (NO lag alert for old-helper)
    assert.ok(snap.alerts.some((a) => a.kind === 'member_stalled' && a.memberName === 'leadA'))
    assert.ok(snap.alerts.some((a) => a.kind === 'member_lag' && a.memberName === 'helperA'))
    assert.ok(snap.alerts.some((a) => a.kind === 'member_killed' && a.memberName === 'old-helper'))
    assert.ok(!snap.alerts.some((a) => a.kind === 'member_lag' && a.memberName === 'old-helper'))
    assert.deepEqual(findNonJsonPaths(snap), [])

    assert.equal(snap.statusBar.tone, 'warning')
    assert.equal(snap.statusBar.text, 'Swarm 1/4 · !3')
  })

  test('suppresses false-positive alerts: mentions-only chatter, command provider failures, and stale stopped tasks', () => {
    const swarm: RawSwarmData = {
      swarmKey: '/agy::sw_quiet_mentions',
      swarmId: 'sw_quiet_mentions',
      swarmDir: '/agy/brain/sw_quiet_mentions/.system_generated/swarm',
      appDataDir: '/agy',
      title: 'Quiet Mentions Swarm',
      createdAtMs: NOW - 1_800_000,
      dirMtimeMs: NOW - 10_000,
      maxBoardSeq: 12,
      plan: null,
      members: [
        {
          name: 'track-a',
          conversationId: 'c_a',
          role: 'worker',
          addedBy: 'coordinator',
          desiredState: 'RUNNING',
          desiredModel: 'gemini-flash',
          appliedModel: 'gemini-flash',
          model: 'gemini-flash',
          phase: 'RUNNING',
          wakeMode: 'mentions',
          waitSince: 5,
          lastReadSeq: 5, // 7 newer posts exist, none mention @track-a
          lastNudgedSeq: 5,
          killed: false,
          summaryStatus: 'CASCADE_RUN_STATUS_IDLE',
          summaryTitle: '',
          stepCount: 10,
          notFullyIdle: false,
          summaryKilled: false,
          lastModifiedMs: NOW - 60_000,
          workspacePaths: []
        }
      ],
      boardEntries: [
        {
          seq: 11,
          agent: 'track-b',
          text: '@coordinator Track B finished microbench',
          timeMs: NOW - 30_000,
          kind: null,
          mentions: ['coordinator']
        },
        {
          seq: 12,
          agent: 'coordinator',
          text: '@track-b Great, moving to Arm C',
          timeMs: NOW - 10_000,
          kind: null,
          mentions: ['track-b']
        }
      ]
    }

    const orch = emptyOrch()
    orch.runs = [
      {
        id: 'run_mixed_age',
        objective: 'Run with 4-day-old stopped task',
        coordinatorHandle: null,
        createdAtMs: NOW - 96 * 3_600_000,
        updatedAtMs: NOW - 3_600_000 // bumped recently when a completed task finished
      }
    ]
    orch.tasks = [
      {
        id: 't_old_stopped',
        runId: 'run_mixed_age',
        parentId: null,
        title: 'Old stopped task',
        spec: '',
        status: 'blocked',
        deps: [],
        result: null,
        createdAtMs: NOW - 96 * 3_600_000,
        completedAtMs: null
      }
    ]
    orch.dispatches = [
      {
        id: 'ctx_old_stopped',
        runId: 'run_mixed_age',
        taskId: 't_old_stopped',
        assigneeHandle: 'structworker_old',
        assigneePaneKey: null,
        creatorDispatchId: null,
        status: 'failed',
        failureCount: 0,
        lastFailure: 'stopped',
        terminationReason: null,
        depth: 1,
        dispatchedAtMs: NOW - 96 * 3_600_000,
        completedAtMs: null,
        createdAtMs: NOW - 96 * 3_600_000,
        lastHeartbeatAtMs: null,
        progressNote: null,
        progressUpdatedAtMs: null,
        workerState: 'stopped',
        worktreeId: 'ws_unmatched', // unmatched workspace must NOT leave workspacePath: undefined
        agentTerminalHandle: null,
        workerLastError: null,
        workerUpdatedAtMs: NOW - 96 * 3_600_000,
        presence: 'resting',
        presenceUpdatedAtMs: NOW - 96 * 3_600_000,
        dockState: null,
        dockModel: null,
        dockReason: null,
        dockChangedAtMs: null
      }
    ]
    orch.providerFailures = [
      {
        id: 'pf_cmd',
        source: 's1',
        kind: 'command',
        title: 'pytest non-zero exit',
        reason: 'failed',
        changedAtMs: NOW - 60_000
      },
      {
        id: 'pf_worker',
        source: 's1',
        kind: 'worker',
        title: 'Agent API timeout',
        reason: '504 upstream',
        changedAtMs: NOW - 30_000
      }
    ]

    const snap = distillSnapshot({
      nowMs: NOW,
      stallThresholdMin: 10,
      activeWindowHours: 24,
      swarms: [swarm],
      orchestration: orch
    })

    // Mentions-only member with 0 unread mentions -> 0 lag, 0 swarm alerts
    assert.equal(snap.swarms[0].members[0].unreadLag, 0)
    // Run whose only non-done task is 4 days old collapses to archive
    assert.equal(snap.orchestrationRuns.length, 0)
    assert.equal(snap.archivedRuns.length, 1)
    // Command failure ignored, real worker provider failure kept
    assert.equal(snap.alerts.length, 1)
    assert.equal(snap.alerts[0].id, 'orch:pf:pf_worker')
    assert.deepEqual(findNonJsonPaths(snap), [])
  })

  test('toStrictJson removes undefined properties, non-finite numbers, BigInt, and Dates', () => {
    const dirty = {
      ok: true,
      missing: undefined,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      big: BigInt(42),
      when: new Date('2026-12-08T10:00:00.000Z'),
      nested: [{ a: 1, b: undefined }]
    }
    const clean = toStrictJson(dirty)
    assert.deepEqual(findNonJsonPaths(clean), [])
    assert.equal('missing' in (clean as Record<string, unknown>), false)
    assert.equal(clean.nan, null)
    assert.equal(clean.inf, null)
    assert.equal(clean.big, 42)
    assert.equal(clean.when, '2026-12-08T10:00:00.000Z')
  })

  test('prioritizes decision gates & failures over warnings and collapses archived runs', () => {
    const orch: RawOrchData = {
      runs: [
        {
          id: 'run_live',
          objective: 'Active integration run',
          coordinatorHandle: 'coord',
          createdAtMs: NOW - 1_800_000,
          updatedAtMs: NOW - 60_000
        },
        {
          id: 'run_done',
          objective: 'Completed run',
          coordinatorHandle: 'coord',
          createdAtMs: NOW - 7_200_000,
          updatedAtMs: NOW - 3_600_000
        },
        {
          id: 'run_ancient',
          objective: 'Old abandoned run',
          coordinatorHandle: 'coord',
          createdAtMs: NOW - 96 * 3_600_000,
          updatedAtMs: NOW - 72 * 3_600_000
        }
      ],
      tasks: [
        {
          id: 't_done',
          runId: 'run_live',
          parentId: null,
          title: 'Finished prep',
          spec: '',
          status: 'completed',
          deps: [],
          result: JSON.stringify({ subject: 'Verification passed', body: 'report details', outcome: 'succeeded' }),
          createdAtMs: NOW - 1_500_000,
          completedAtMs: NOW - 1_000_000
        },
        {
          id: 't_fail',
          runId: 'run_live',
          parentId: null,
          title: 'Build image',
          spec: '',
          status: 'failed',
          deps: [],
          result: null,
          createdAtMs: NOW - 900_000,
          completedAtMs: null
        },
        {
          id: 't_stale',
          runId: 'run_live',
          parentId: null,
          title: 'Run long eval',
          spec: '',
          status: 'dispatched',
          deps: ['t_done'],
          result: null,
          createdAtMs: NOW - 1_200_000,
          completedAtMs: null
        },
        {
          id: 't_old_done',
          runId: 'run_done',
          parentId: null,
          title: 'Old task',
          spec: '',
          status: 'completed',
          deps: [],
          result: 'done',
          createdAtMs: NOW - 7_000_000,
          completedAtMs: NOW - 3_600_000
        },
        {
          id: 't_ancient',
          runId: 'run_ancient',
          parentId: null,
          title: 'Stale abandoned task',
          spec: '',
          status: 'dispatched',
          deps: [],
          result: null,
          createdAtMs: NOW - 72 * 3_600_000,
          completedAtMs: null
        }
      ],
      dispatches: [
        {
          id: 'ctx_fail',
          runId: 'run_live',
          taskId: 't_fail',
          assigneeHandle: 'structworker_1',
          assigneePaneKey: null,
          creatorDispatchId: null,
          status: 'failed',
          failureCount: 1,
          lastFailure: 'exit code 137 OOM',
          terminationReason: null,
          depth: 1,
          dispatchedAtMs: NOW - 800_000,
          completedAtMs: null,
          createdAtMs: NOW - 850_000,
          lastHeartbeatAtMs: null,
          progressNote: null,
          progressUpdatedAtMs: null,
          workerState: 'failed',
          worktreeId: 'ws_build',
          agentTerminalHandle: 'term_build',
          workerLastError: null,
          workerUpdatedAtMs: NOW - 300_000,
          presence: 'gone',
          presenceUpdatedAtMs: NOW - 300_000,
          dockState: 'failed',
          dockModel: 'gateway/Opus 5.5[1m]',
          dockReason: 'OOM',
          dockChangedAtMs: NOW - 300_000
        },
        {
          id: 'ctx_stale',
          runId: 'run_live',
          taskId: 't_stale',
          assigneeHandle: 'structworker_2',
          assigneePaneKey: null,
          creatorDispatchId: null,
          status: 'dispatched',
          failureCount: 0,
          lastFailure: null,
          terminationReason: null,
          depth: 1,
          dispatchedAtMs: NOW - 1_200_000,
          completedAtMs: null,
          createdAtMs: NOW - 1_200_000,
          lastHeartbeatAtMs: NOW - 15 * 60_000,
          progressNote: 'Waiting on GPU pod',
          progressUpdatedAtMs: NOW - 15 * 60_000,
          workerState: 'ready',
          worktreeId: null,
          agentTerminalHandle: null,
          workerLastError: null,
          workerUpdatedAtMs: NOW - 15 * 60_000,
          presence: 'working',
          presenceUpdatedAtMs: NOW - 15 * 60_000,
          dockState: 'ready',
          dockModel: null,
          dockReason: null,
          dockChangedAtMs: NOW - 15 * 60_000
        }
      ],
      gates: [
        {
          id: 'gate_approve',
          runId: 'run_live',
          taskId: 't_stale',
          question: 'Proceed with fallback node?',
          options: ['Yes', 'No'],
          status: 'pending',
          resolution: null,
          createdAtMs: NOW - 60_000
        }
      ],
      providerFailures: [],
      messages: [],
      warnings: [],
      runtimeConnected: true
    }

    const snap = distillSnapshot({
      nowMs: NOW,
      stallThresholdMin: 10,
      activeWindowHours: 24,
      swarms: [],
      orchestration: orch,
      workspaces: [{ id: 'ws_build', name: 'build-wt', path: '/repo/build-wt' }]
    })

    // Only run_live is active; run_done and run_ancient collapse into archive
    assert.equal(snap.orchestrationRuns.length, 1)
    assert.equal(snap.archivedRuns.length, 2)
    const live = snap.orchestrationRuns[0]
    assert.equal(live.counts.done, 1)
    assert.equal(live.items.length, 3)
    assert.equal(live.items[2].taskId, 't_done')
    assert.equal(live.items[2].durationSec, 500)
    assert.equal(live.items[2].updatedAtMs, NOW - 1_000_000)
    assert.equal(live.items[2].note, 'Verification passed')
    assert.equal(live.items[0].status, 'failed')
    assert.equal(live.items[0].focus?.terminalId, 'term_build')
    assert.equal(live.items[1].stalled, true)

    // Alerts sorted: danger (gate + failed dispatch) before warning (stalled worker)
    assert.equal(snap.alerts.length, 3)
    assert.equal(snap.alerts[0].severity, 'danger')
    assert.equal(snap.alerts[1].severity, 'danger')
    assert.equal(snap.alerts[2].severity, 'warning')
    assert.equal(snap.alerts[2].kind, 'worker_stalled')
    assert.equal(snap.statusBar.tone, 'danger')
    orch.dispatches[0].lastFailure = JSON.stringify({
      provenance: 'worker_report', outcome: 'failed', subject: 'Build failed', body: 'Out of memory'
    })
    const reported = distillSnapshot({
      nowMs: NOW, stallThresholdMin: 10, activeWindowHours: 24, swarms: [], orchestration: orch
    })
    assert.equal(reported.orchestrationRuns[0].items[0].failure, 'Build failed')
    assert.equal(reported.alerts.find(alert => alert.kind === 'dispatch_failed')?.detail, 'Build failed')
  })

  test('enforces the 240 KiB snapshot payload budget on oversized messages', () => {
    const hugeBody = 'X'.repeat(4000)
    const orch = emptyOrch()
    orch.runs = [
      {
        id: 'run_big',
        objective: 'Big run',
        coordinatorHandle: null,
        createdAtMs: NOW - 10_000,
        updatedAtMs: NOW - 5_000
      }
    ]
    orch.tasks = Array.from({ length: 120 }, (_, i) => ({
      id: `task_${i}`,
      runId: 'run_big',
      parentId: null,
      title: `Task ${i} ${'longtitle'.repeat(10)}`,
      spec: hugeBody,
      status: 'dispatched',
      deps: [],
      result: hugeBody,
      createdAtMs: NOW - 5_000,
      completedAtMs: null
    }))
    orch.messages = Array.from({ length: 40 }, (_, i) => ({
      id: `msg_${i}`,
      runId: 'run_big',
      fromHandle: 'a',
      toHandle: 'b',
      subject: `Subject ${i}`,
      body: hugeBody,
      type: 'handoff',
      priority: 'normal',
      createdAtMs: NOW - 5_000
    }))

    const snap = distillSnapshot({
      nowMs: NOW,
      stallThresholdMin: 10,
      activeWindowHours: 24,
      swarms: [],
      orchestration: orch
    })

    const bytes = Buffer.byteLength(JSON.stringify(snap), 'utf8')
    assert.ok(bytes < SNAPSHOT_BUDGET_BYTES, `Expected < ${SNAPSHOT_BUDGET_BYTES}, got ${bytes}`)
  })

  test('strictly enforces < 240 KiB budget under extreme swarm + alert pressure while preserving anchor and pending gates', () => {
    const huge = 'Z'.repeat(2500)
    const swarms: RawSwarmData[] = Array.from({ length: 12 }, (_, idx) => ({
      swarmKey: `/agy::sw_${idx}`,
      swarmId: `sw_${idx}`,
      swarmDir: `/agy/brain/sw_${idx}/.system_generated/swarm`,
      appDataDir: '/agy',
      title: `Swarm ${idx} ${'title'.repeat(12)}`,
      createdAtMs: NOW - 60_000,
      dirMtimeMs: NOW - idx * 1000,
      maxBoardSeq: 30,
      plan: { goalTitle: `Swarm ${idx}`, goalLine: huge, tasks: {}, threads: [] },
      members: Array.from({ length: 24 }, (__, mIdx) => ({
        name: `member-${mIdx}`,
        conversationId: `cid_${idx}_${mIdx}`,
        role: mIdx === 0 ? 'coordinator' : 'worker',
        addedBy: mIdx === 0 ? null : 'member-0',
        desiredState: 'RUNNING',
        desiredModel: 'gemini-flash',
        appliedModel: 'gemini-flash',
        model: 'gemini-flash',
        phase: 'RUNNING',
        wakeMode: 'working',
        waitSince: 30,
        lastReadSeq: 20,
        lastNudgedSeq: 20,
        killed: false,
        summaryStatus: 'CASCADE_RUN_STATUS_RUNNING',
        summaryTitle: huge,
        stepCount: 40,
        notFullyIdle: true,
        summaryKilled: false,
        lastModifiedMs: NOW - 15 * 60_000,
        workspacePaths: [`/repo/sw_${idx}/m_${mIdx}`]
      })),
      boardEntries: Array.from({ length: 10 }, (__, pIdx) => ({
        seq: pIdx + 1,
        agent: 'member-0',
        text: huge,
        timeMs: NOW - 5_000,
        kind: null,
        mentions: ['member-1']
      }))
    }))

    const orch = emptyOrch()
    orch.runs = [{ id: 'run_gate', objective: 'Critical gated run', coordinatorHandle: null, createdAtMs: NOW - 10_000, updatedAtMs: NOW - 1_000 }]
    orch.tasks = [{ id: 't_gate', runId: 'run_gate', parentId: null, title: 'Gated task', spec: '', status: 'blocked', deps: [], result: null, createdAtMs: NOW - 5_000, completedAtMs: null }]
    orch.gates = [{ id: 'g_keep', runId: 'run_gate', taskId: 't_gate', question: 'Keep this decision?', options: ['Yes', 'No'], status: 'pending', resolution: null, createdAtMs: NOW - 1_000 }]

    const snap = distillSnapshot({
      nowMs: NOW,
      stallThresholdMin: 10,
      activeWindowHours: 24,
      swarms,
      orchestration: orch
    })
    const bytes = Buffer.byteLength(JSON.stringify(snap), 'utf8')
    assert.equal(snap.truncated, true)
    assert.ok(bytes < SNAPSHOT_BUDGET_BYTES, `Expected < ${SNAPSHOT_BUDGET_BYTES}, got ${bytes}`)
    assert.ok(snap.alerts.some((a) => a.kind === 'decision_gate' && a.gateId === 'g_keep'))
    assert.ok(snap.orchestrationRuns.some((r) => r.runId === 'run_gate' && r.gates.length === 1))
  })
})
