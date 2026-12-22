import { defineCheck } from 'orca/testing'
import type { ObserverSnapshot, OrchDispatchDetail, SwarmMemberDetail } from '../protocol.ts'

const NOW = 1_796_728_900_000

export const activeMixedSnapshot: ObserverSnapshot = {
  generatedAtMs: NOW,
  warnings: [],
  alerts: [
    {
      id: 'orch:gate:gate_1',
      severity: 'danger',
      source: 'orchestration',
      kind: 'decision_gate',
      title: 'Decision gate awaiting answer',
      detail: 'Approve enabling adaptive connection pooling as the default?',
      atMs: NOW - 180_000,
      runId: 'run_rel_1',
      gateId: 'gate_1'
    },
    {
      id: 'swarm:stall:sw_1:cache-worker',
      severity: 'warning',
      source: 'swarm',
      kind: 'member_stalled',
      title: '@cache-worker stalled (14m)',
      detail: 'API Latency Optimization — RUNNING with no activity for 14m',
      atMs: NOW - 14 * 60_000,
      swarmKey: '/tmp/agy::sw_1',
      memberName: 'cache-worker',
      focus: { workspaceId: 'ws_cache', workspacePath: '/workspace/cache-engine', label: 'cache-engine' }
    },
    {
      id: 'swarm:lag:sw_1:query-worker',
      severity: 'warning',
      source: 'swarm',
      kind: 'member_lag',
      title: '@query-worker unread lag +2',
      detail: 'API Latency Optimization — read #10 of #12',
      atMs: NOW - 90_000,
      swarmKey: '/tmp/agy::sw_1',
      memberName: 'query-worker'
    }
  ],
  swarms: [
    {
      swarmKey: '/tmp/agy::sw_1',
      swarmId: 'sw_1',
      title: 'API Latency Optimization',
      goalLine: 'Reduce p99 gateway latency from 47.8ms toward 32ms with zero regressions.',
      appDataDir: '/tmp/agy',
      createdAtMs: NOW - 3_600_000,
      lastActivityMs: NOW - 25_000,
      maxBoardSeq: 12,
      active: true,
      counts: { working: 2, waiting: 1, alert: 2, killed: 0, total: 4 },
      threads: [
        {
          id: 't-profile',
          title: 'Baseline & Benchmarks',
          goal: 'Verify connection pooling delta under load.',
          memberNames: ['coordinator', 'bench-worker']
        },
        {
          id: 't-storage',
          title: 'Cache & Query Path',
          goal: 'Batch hot-key lookups and trim serializer overhead.',
          memberNames: ['cache-worker', 'query-worker']
        }
      ],
      members: [
        {
          name: 'coordinator',
          conversationId: 'cid_coord',
          role: 'coordinator',
          addedBy: null,
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'RUNNING',
          lastActivityMs: NOW - 25_000,
          unreadLag: 0,
          lastReadSeq: 12,
          stepCount: 42,
          latestUpdate: 'Tracking benchmark parity and cache handoff across tracks.',
          threadId: 't-profile',
          workspacePath: '/workspace/api-gateway',
          focus: { workspaceId: 'ws_api', workspacePath: '/workspace/api-gateway', label: 'api-gateway' }
        },
        {
          name: 'bench-worker',
          conversationId: 'cid_bench',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'RUNNING',
          lastActivityMs: NOW - 40_000,
          unreadLag: 0,
          lastReadSeq: 12,
          stepCount: 19,
          latestUpdate: 'Adaptive pool confirmed -8.4ms p99 with 4/4 parity suites passing.',
          threadId: 't-profile',
          workspacePath: '/workspace/api-gateway'
        },
        {
          name: 'cache-worker',
          conversationId: 'cid_cache',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'STALLED',
          lastActivityMs: NOW - 14 * 60_000,
          unreadLag: 0,
          lastReadSeq: 12,
          stepCount: 31,
          latestUpdate: 'Waiting on staging cluster load generator results.',
          threadId: 't-storage',
          workspacePath: '/workspace/cache-engine',
          focus: { workspaceId: 'ws_cache', workspacePath: '/workspace/cache-engine', label: 'cache-engine' }
        },
        {
          name: 'query-worker',
          conversationId: 'cid_query',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'claude-sonnet-4-5',
          rawModel: 'anthropic/claude-sonnet-4-5',
          status: 'IDLE',
          lastActivityMs: NOW - 120_000,
          unreadLag: 2,
          lastReadSeq: 10,
          stepCount: 15,
          latestUpdate: 'Waiting for benchmark breakdown before finalizing batch reader.',
          threadId: 't-storage',
          workspacePath: null
        }
      ],
      recentPosts: [
        {
          seq: 12,
          agent: 'bench-worker',
          timeMs: NOW - 40_000,
          preview: '@coordinator Adaptive pool confirmed -8.4ms p99 across both test suites.',
          text: '@coordinator Adaptive pool confirmed `-8.4ms p99` across both benchmark suites with passed parity checks.',
          mentions: ['coordinator'],
          kind: null
        }
      ],
      mentionEdges: [{ from: 'bench-worker', to: 'coordinator', count: 3, lastSeq: 12 }]
    }
  ],
  archivedSwarms: [],
  orchestrationRuns: [
    {
      runId: 'run_rel_1',
      objective: 'Ship v2.4 connection pool + verification suite',
      updatedAtMs: NOW - 30_000,
      active: true,
      counts: { active: 1, blocked: 0, failed: 0, done: 4, gates: 1, total: 5 },
      items: [
        {
          taskId: 'task_1',
          dispatchId: 'ctx_1',
          parentTaskId: null,
          deps: [],
          title: 'Verify integration parity across staging workloads',
          status: 'dispatched',
          dispatchStatus: 'dispatched',
          presence: 'working',
          stalled: false,
          model: 'claude-opus-4-1',
          assignee: 'worker:abc123',
          note: '4/4 HTTP suites passed; running long-lived streaming suite.',
          failure: null,
          startedAtMs: NOW - 320_000,
          updatedAtMs: NOW - 30_000,
          durationSec: 320,
          depth: 1,
          focus: { workspaceId: 'ws_api', terminalId: 'term_1', label: 'api-gateway' }
        }
      ],
      gates: [
        {
          id: 'gate_1',
          runId: 'run_rel_1',
          taskId: 'task_1',
          question: 'Approve enabling adaptive connection pooling as the default?',
          options: ['Approve', 'Hold'],
          status: 'pending',
          createdAtMs: NOW - 180_000
        }
      ],
      messages: [
        {
          id: 'msg_1',
          runId: 'run_rel_1',
          type: 'handoff',
          priority: 'high',
          from: 'worker:abc123',
          to: 'coordinator',
          subject: 'Integration parity check halfway',
          preview: 'HTTP suite matched 4/4; streaming suite running.',
          body: 'HTTP suite matched 4/4; streaming suite running.',
          createdAtMs: NOW - 60_000
        }
      ]
    }
  ],
  archivedRuns: [
    {
      runId: 'run_old_1',
      objective: 'Historical baseline audit',
      updatedAtMs: NOW - 48 * 3_600_000,
      doneCount: 6,
      failedCount: 0,
      totalCount: 6
    }
  ],
  recentMessages: [
    {
      id: 'msg_1',
      runId: 'run_rel_1',
      type: 'handoff',
      priority: 'high',
      from: 'worker:abc123',
      to: 'coordinator',
      subject: 'Integration parity check halfway',
      preview: 'HTTP suite matched 4/4; streaming suite running.',
      body: 'HTTP suite matched 4/4; streaming suite running.',
      createdAtMs: NOW - 60_000
    }
  ],
  counts: {
    swarmWorking: 2,
    swarmTotal: 4,
    orchActive: 2,
    orchRunsActive: 1,
    alertsDanger: 1,
    alertsWarning: 2,
    alertsTotal: 3
  },
  statusBar: {
    text: 'Swarm 2/4 · Orch 2 · !3',
    tone: 'danger',
    tooltip: 'Swarm Radar: 2 running / 4 swarm members, 2 active orchestration items, 3 alerts.'
  },
  anchor: {
    kind: 'swarm_member',
    label: '@coordinator',
    status: 'RUNNING',
    tone: 'accent',
    summary: 'Tracking benchmark parity and cache handoff across tracks.',
    workspaceId: 'ws_api',
    workspaceName: 'api-gateway',
    workspacePath: '/workspace/api-gateway',
    matchedBy: 'workspace_id',
    swarmKey: '/tmp/agy::sw_1',
    swarmTitle: 'API Latency Optimization',
    memberName: 'coordinator',
    focus: { workspaceId: 'ws_api', workspacePath: '/workspace/api-gateway', label: 'api-gateway' }
  },
  truncated: false
}

export const allQuietSnapshot: ObserverSnapshot = {
  generatedAtMs: NOW,
  warnings: [],
  alerts: [],
  swarms: [],
  archivedSwarms: [],
  orchestrationRuns: [],
  archivedRuns: [],
  recentMessages: [],
  counts: {
    swarmWorking: 0,
    swarmTotal: 0,
    orchActive: 0,
    orchRunsActive: 0,
    alertsDanger: 0,
    alertsWarning: 0,
    alertsTotal: 0
  },
  statusBar: {
    text: 'Radar quiet',
    tone: 'neutral',
    tooltip: 'Swarm Radar: no active swarms, orchestration runs, or alerts.'
  },
  anchor: null,
  truncated: false
}

const degradedSnapshot: ObserverSnapshot = {
  ...allQuietSnapshot,
  warnings: ['SQLite query skipped (/data/orchestration.db): database is locked']
}

const remoteActiveSnapshot: ObserverSnapshot = {
  ...activeMixedSnapshot,
  source: { mode: 'remote', endpoint: 'http://127.0.0.1:8111' }
}

export const oneByEightSwarmSnapshot: ObserverSnapshot = {
  generatedAtMs: NOW,
  warnings: [],
  alerts: [
    {
      id: 'swarm:lag:sw_1x8:w2-t3',
      severity: 'warning',
      source: 'swarm',
      kind: 'member_lag',
      title: '@w2-t3 unread lag +3',
      detail: 'Release v2.0 Parallel 1x8 — read #25 of #28',
      atMs: NOW - 45_000,
      swarmKey: '/tmp/agy::sw_1x8',
      memberName: 'w2-t3'
    }
  ],
  swarms: [
    {
      swarmKey: '/tmp/agy::sw_1x8',
      swarmId: 'sw_1x8',
      title: 'Release v2.0 Parallel 1x8',
      goalLine: 'Ship 8 parallel service upgrades with full contract test verification.',
      appDataDir: '/tmp/agy',
      createdAtMs: NOW - 5_400_000,
      lastActivityMs: NOW - 15_000,
      maxBoardSeq: 28,
      active: true,
      counts: { working: 7, waiting: 3, alert: 1, killed: 1, total: 12 },
      threads: [
        {
          id: 'wave2',
          title: 'Parallel Tracks',
          goal: '8 parallel worker tracks + 2 sub-helpers',
          memberNames: [
            'coordinator',
            'w2-t1a',
            'w2-t1b',
            'w2-t1c',
            'w2-t2a',
            'w2-t2b',
            'w2-t3',
            'w2-t4a',
            'w2-t4b',
            'w2-t1a-bench',
            'w2-t2a-verify',
            'w1-retired'
          ]
        }
      ],
      members: [
        {
          name: 'coordinator',
          conversationId: 'cid_1x8_coord',
          role: 'coordinator',
          addedBy: null,
          model: 'claude-opus-4-1',
          rawModel: 'anthropic/claude-opus-4-1',
          status: 'RUNNING',
          lastActivityMs: NOW - 15_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 64,
          latestUpdate: 'Synthesizing 8 worker tracks and gating integration checks.',
          threadId: 'wave2',
          workspacePath: '/workspace/platform-monorepo',
          focus: { workspaceId: 'ws_mono', workspacePath: '/workspace/platform-monorepo', label: 'platform-monorepo' }
        },
        {
          name: 'w2-t1a',
          conversationId: 'cid_1x8_1',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'claude-sonnet-4-5',
          rawModel: 'anthropic/claude-sonnet-4-5',
          status: 'RUNNING',
          lastActivityMs: NOW - 20_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 24,
          latestUpdate: 'Auth middleware refactor ready for load microbench.',
          threadId: 'wave2',
          workspacePath: '/workspace/platform-monorepo'
        },
        {
          name: 'w2-t1b',
          conversationId: 'cid_1x8_2',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'claude-sonnet-4-5',
          rawModel: 'anthropic/claude-sonnet-4-5',
          status: 'RUNNING',
          lastActivityMs: NOW - 35_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 18,
          latestUpdate: 'Tuning distributed lock lease renewal thresholds.',
          threadId: 'wave2',
          workspacePath: '/workspace/cache-engine'
        },
        {
          name: 'w2-t1c',
          conversationId: 'cid_1x8_3',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'RUNNING',
          lastActivityMs: NOW - 28_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 31,
          latestUpdate: 'Verifying OpenAPI schema snapshot parity across 4 services.',
          threadId: 'wave2',
          workspacePath: '/workspace/platform-monorepo'
        },
        {
          name: 'w2-t2a',
          conversationId: 'cid_1x8_4',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'claude-sonnet-4-5',
          rawModel: 'anthropic/claude-sonnet-4-5',
          status: 'RUNNING',
          lastActivityMs: NOW - 40_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 22,
          latestUpdate: 'Streaming JSON parser reduced memory allocations by 18%.',
          threadId: 'wave2',
          workspacePath: '/workspace/parser-core'
        },
        {
          name: 'w2-t2b',
          conversationId: 'cid_1x8_5',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'IDLE',
          lastActivityMs: NOW - 110_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 15,
          latestUpdate: 'Idle awaiting w2-t2a parser release artifact.',
          threadId: 'wave2',
          workspacePath: null
        },
        {
          name: 'w2-t3',
          conversationId: 'cid_1x8_6',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'RUNNING',
          lastActivityMs: NOW - 45_000,
          unreadLag: 3,
          lastReadSeq: 25,
          stepCount: 29,
          latestUpdate: 'Collecting Prometheus throughput counters from staging.',
          threadId: 'wave2',
          workspacePath: null
        },
        {
          name: 'w2-t4a',
          conversationId: 'cid_1x8_7',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'claude-opus-4-1',
          rawModel: 'anthropic/claude-opus-4-1',
          status: 'RUNNING',
          lastActivityMs: NOW - 22_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 17,
          latestUpdate: 'Zero-downtime migration script dry-run in progress.',
          threadId: 'wave2',
          workspacePath: null
        },
        {
          name: 'w2-t4b',
          conversationId: 'cid_1x8_8',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'IDLE',
          lastActivityMs: NOW - 150_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 12,
          latestUpdate: 'Prepared baseline flamegraph comparison report.',
          threadId: 'wave2',
          workspacePath: null
        },
        {
          name: 'w2-t1a-bench',
          conversationId: 'cid_1x8_sub1',
          role: 'worker',
          addedBy: 'w2-t1a',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'RUNNING',
          lastActivityMs: NOW - 18_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 9,
          latestUpdate: 'Running 20-second warmup load test on worker pool.',
          threadId: 'wave2',
          workspacePath: null
        },
        {
          name: 'w2-t2a-verify',
          conversationId: 'cid_1x8_sub2',
          role: 'worker',
          addedBy: 'w2-t2a',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'IDLE',
          lastActivityMs: NOW - 85_000,
          unreadLag: 0,
          lastReadSeq: 28,
          stepCount: 7,
          latestUpdate: 'Fuzz corpus diff check passed (0 mismatches).',
          threadId: 'wave2',
          workspacePath: null
        },
        {
          name: 'w1-retired',
          conversationId: 'cid_1x8_old',
          role: 'worker',
          addedBy: 'coordinator',
          model: 'gemini-flash',
          rawModel: 'gemini-flash-worker-agy',
          status: 'KILLED',
          lastActivityMs: NOW - 2_400_000,
          unreadLag: 0,
          lastReadSeq: 12,
          stepCount: 20,
          latestUpdate: 'Wave 1 worker retired after baseline handoff.',
          threadId: 'wave2',
          workspacePath: null
        }
      ],
      recentPosts: [],
      mentionEdges: [
        { from: 'w2-t1a', to: 'coordinator', count: 4, lastSeq: 28 },
        { from: 'w2-t1a', to: 'w2-t1c', count: 2, lastSeq: 27 },
        { from: 'w2-t2a', to: 'coordinator', count: 3, lastSeq: 26 },
        { from: 'w2-t4a', to: 'w2-t1b', count: 2, lastSeq: 24 }
      ]
    }
  ],
  archivedSwarms: [],
  orchestrationRuns: [],
  archivedRuns: [],
  recentMessages: [],
  counts: {
    swarmWorking: 7,
    swarmTotal: 12,
    orchActive: 0,
    orchRunsActive: 0,
    alertsDanger: 0,
    alertsWarning: 1,
    alertsTotal: 1
  },
  statusBar: {
    text: 'Swarm 7/12 · !1',
    tone: 'warning',
    tooltip: 'Swarm Radar: 7 running / 12 swarm members, 1 alert.'
  },
  anchor: {
    kind: 'swarm_member',
    label: '@coordinator',
    status: 'RUNNING',
    tone: 'accent',
    summary: 'Synthesizing 8 worker tracks and gating integration checks.',
    workspaceId: 'ws_mono',
    workspaceName: 'platform-monorepo',
    workspacePath: '/workspace/platform-monorepo',
    matchedBy: 'workspace_id',
    swarmKey: '/tmp/agy::sw_1x8',
    swarmTitle: 'Release v2.0 Parallel 1x8',
    memberName: 'coordinator',
    focus: { workspaceId: 'ws_mono', workspacePath: '/workspace/platform-monorepo', label: 'platform-monorepo' }
  },
  truncated: false
}

const sampleMemberDetail: SwarmMemberDetail = {
  swarmKey: '/tmp/agy::sw_1',
  memberName: 'cache-worker',
  conversationId: 'cid_cache',
  status: 'STALLED',
  model: 'gemini-flash',
  steps: [
    {
      stepIndex: 31,
      timeMs: NOW - 14 * 60_000,
      kind: 'tool',
      title: 'run_command',
      detail: 'CommandLine=npm test -- --grep cache-pool'
    }
  ]
}

const sampleDispatchDetail: OrchDispatchDetail = {
  dispatchId: 'ctx_1',
  source: 'runtime',
  lines: ['Running staging suite 1/4...', 'PASS: integration parity 4/4'],
  truncated: false
}

export default defineCheck({
  'active-mixed': {
    requests: {
      'radar.snapshot': () => activeMixedSnapshot,
      'radar.swarmMemberDetail': () => sampleMemberDetail,
      'radar.orchDispatchDetail': () => sampleDispatchDetail,
      'radar.focusTarget': () => ({ focused: true })
    }
  },
  'all-quiet': {
    requests: {
      'radar.snapshot': () => allQuietSnapshot
    }
  },
  degraded: {
    requests: {
      'radar.snapshot': () => degradedSnapshot
    }
  },
  'remote-active': {
    requests: {
      'radar.snapshot': () => remoteActiveSnapshot,
      'radar.swarmMemberDetail': () => sampleMemberDetail,
      'radar.orchDispatchDetail': () => sampleDispatchDetail,
      'radar.focusTarget': () => ({ focused: true })
    }
  },
  signals: {
    persisted: { plugin: { 'radar.tab': 'signals' } },
    requests: { 'radar.snapshot': () => activeMixedSnapshot }
  },
  '1x8-swarm': {
    persisted: { plugin: { 'radar.tab': 'dag' } },
    requests: {
      'radar.snapshot': () => oneByEightSwarmSnapshot,
      'radar.swarmMemberDetail': () => sampleMemberDetail,
      'radar.focusTarget': () => ({ focused: true })
    }
  }
})
