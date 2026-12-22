import { afterEach, assert, describe, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { RawOrchData } from './collectors/orchestration.ts'
import type { RawSwarmData } from './collectors/swarm.ts'
import { SNAPSHOT_BUDGET_BYTES, snapshotUtf8Bytes } from './model/distill.ts'
import { findNonJsonPaths } from './model/json.ts'
import { resolveWorkspaceAnchor } from './model/workspace.ts'
import { createSwarmRadarWebServer, type SwarmRadarWebServer } from './web-server.ts'
import * as workerMain from './worker.ts'
import {
  __setWorkerHooksForTest,
  NOTIFIED_STORAGE_KEY,
  resolveCrossHostWorkspaceId
} from './worker.ts'

const NOW = 1_796_728_900_000

let worker: TestWorker | undefined
let webServer: SwarmRadarWebServer | undefined

afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  if (webServer) {
    await webServer.close()
    webServer = undefined
  }
  __setWorkerHooksForTest(null)
})

function sampleSwarm(): RawSwarmData {
  return {
    swarmKey: '/tmp/agy::sw_worker',
    swarmId: 'sw_worker',
    swarmDir: '/tmp/agy/brain/sw_worker/.system_generated/swarm',
    appDataDir: '/tmp/agy',
    title: 'Worker Test Swarm',
    createdAtMs: NOW - 600_000,
    dirMtimeMs: NOW - 10_000,
    maxBoardSeq: 3,
    plan: {
      goalTitle: 'Worker Test Swarm',
      goalLine: 'Verify worker handlers',
      tasks: { alpha: 'Build' },
      threads: [{ id: 't1', title: 'Track 1', goal: 'Build', tasks: ['alpha'] }]
    },
    members: [
      {
        name: 'alpha',
        conversationId: 'cid_alpha',
        role: 'worker',
        addedBy: null,
        desiredState: 'RUNNING',
        desiredModel: 'gemini-flash-worker-agy',
        appliedModel: 'gemini-flash-worker-agy',
        model: 'gemini-flash-worker-agy',
        phase: 'RUNNING',
        wakeMode: 'working',
        waitSince: 3,
        lastReadSeq: 3,
        lastNudgedSeq: 3,
        killed: false,
        summaryStatus: 'CASCADE_RUN_STATUS_RUNNING',
        summaryTitle: '',
        stepCount: 8,
        notFullyIdle: true,
        summaryKilled: false,
        lastModifiedMs: NOW - 5_000,
        workspacePaths: ['/repo/alpha']
      }
    ],
    boardEntries: [
      {
        seq: 3,
        agent: 'alpha',
        text: 'Running checks now',
        timeMs: NOW - 5_000,
        kind: null,
        mentions: []
      }
    ]
  }
}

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

describe('swarm-radar worker', () => {
  test('serves snapshot, lazy detail requests, focus target, refresh command, and updates status bar', async () => {
    __setWorkerHooksForTest({
      disablePolling: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [sampleSwarm()], warnings: [] }),
      collectOrchestration: async () => emptyOrch(),
      readSwarmMemberTranscript: async () => ({
        steps: [
          { stepIndex: 8, timeMs: NOW - 5_000, kind: 'tool', title: 'read_file', detail: 'Path=/repo/a' }
        ]
      }),
      readOrchDispatchDetail: async (dispatchId) => ({
        dispatchId,
        source: 'archive',
        lines: ['PASS 10/10'],
        truncated: false
      })
    })

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'ws_alpha',
              kind: 'worktree',
              name: 'alpha',
              path: '/repo/alpha',
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.open': { opened: true },
        'terminal.focus': { focused: true },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })

    const snap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.deepEqual(findNonJsonPaths(snap), [])
    assert.equal(snap.swarms.length, 1)
    assert.equal(snap.statusBar.text, 'Swarm 1/1')
    assert.equal(snap.swarms[0].members[0].focus?.workspaceId, 'ws_alpha')

    // Status bar was updated
    const sbCalls = host.callsOf('statusBar.update')
    assert.ok(sbCalls.length >= 1)

    // Lazy swarm member detail (must be strict JSON even with no warning)
    const memberDetail = await worker.request('radar.swarmMemberDetail', {
      swarmKey: '/tmp/agy::sw_worker',
      memberName: 'alpha'
    })
    assert.deepEqual(findNonJsonPaths(memberDetail), [])
    assert.equal(memberDetail.steps.length, 1)
    assert.equal(memberDetail.steps[0].title, 'read_file')

    // Lazy orchestration dispatch detail (strict JSON)
    const dispatchDetail = await worker.request('radar.orchDispatchDetail', {
      dispatchId: 'ctx_99'
    })
    assert.deepEqual(findNonJsonPaths(dispatchDetail), [])
    assert.equal(dispatchDetail.source, 'archive')
    assert.deepEqual(dispatchDetail.lines, ['PASS 10/10'])

    // Focus target by terminalId (strict JSON)
    const termFocus = await worker.request('radar.focusTarget', { terminalId: 'term_1' })
    assert.deepEqual(findNonJsonPaths(termFocus), [])
    assert.equal(termFocus.focused, true)
    assert.equal(host.callsOf('terminal.focus').length, 1)

    // Focus target by workspacePath fallback -> workspace.open (strict JSON)
    const wsFocus = await worker.request('radar.focusTarget', { workspacePath: '/repo/alpha' })
    assert.deepEqual(findNonJsonPaths(wsFocus), [])
    assert.equal(wsFocus.focused, true)
    assert.equal(host.callsOf('workspace.open').length, 1)

    // Refresh command returns concise text and broadcasts strict JSON radar.updated
    const cmdOut = await worker.command('swarm-radar.refresh')
    assert.equal(typeof cmdOut, 'string')
    assert.ok(String(cmdOut).includes('Swarm 1/1'))
    const updatedPost = worker.posts.find((p) => p.event === 'radar.updated')
    assert.ok(updatedPost)
    assert.deepEqual(findNonJsonPaths(updatedPost.payload), [])

    // Reacts cleanly to agent.status.changed event
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws_alpha',
      paneKey: 'pane-1',
      terminalId: 'term_1',
      state: 'working',
      receivedAt: NOW
    })

    assert.deepEqual(worker.refusals, [])
  })

  test('sourceMode=remote fetches snapshot/details via HTTP, receives live SSE pushes, and reports offline cleanly', async () => {
    let remoteStep = 8
    let clock = NOW
    webServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      disablePolling: true,
      hooks: {
        now: () => clock,
        collectSwarms: async () => {
          const sw = sampleSwarm()
          sw.title = 'Remote Server Swarm'
          sw.members[0].stepCount = remoteStep
          return { swarms: [sw], warnings: [] }
        },
        collectOrchestration: async () => emptyOrch(),
        readSwarmMemberTranscript: async () => ({
          steps: [
            { stepIndex: 15, timeMs: NOW, kind: 'tool', title: 'remote_tool', detail: 'ok' }
          ]
        }),
        readOrchDispatchDetail: async (dispatchId) => ({
          dispatchId,
          source: 'archive',
          lines: ['REMOTE DISPATCH OK'],
          truncated: false
        })
      }
    })
    const { url } = await webServer.start()

    __setWorkerHooksForTest({
      disablePolling: true,
      now: () => clock,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [], warnings: [] }),
      collectOrchestration: async () => emptyOrch()
    })

    const host = mockHost({
      settings: {
        sourceMode: 'remote',
        remoteApiUrl: url
      },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })

    const snap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.deepEqual(findNonJsonPaths(snap), [])
    assert.equal(snap.source?.mode, 'remote')
    assert.equal(snap.source?.endpoint, url)
    assert.equal(snap.swarms[0].title, 'Remote Server Swarm')
    assert.equal(snap.swarms[0].members[0].stepCount, 8)

    // Lazy details route to remote API
    const memberDetail = await worker.request('radar.swarmMemberDetail', {
      swarmKey: '/tmp/agy::sw_worker',
      memberName: 'alpha'
    })
    assert.deepEqual(findNonJsonPaths(memberDetail), [])
    assert.equal(memberDetail.steps[0].title, 'remote_tool')

    const dispatchDetail = await worker.request('radar.orchDispatchDetail', {
      dispatchId: 'ctx_remote_1'
    })
    assert.deepEqual(findNonJsonPaths(dispatchDetail), [])
    assert.deepEqual(dispatchDetail.lines, ['REMOTE DISPATCH OK'])

    // Trigger remote change -> SSE pushes radar.updated to worker panels & updates status bar
    remoteStep = 21
    clock += 2000
    await new Promise((r) => setTimeout(r, 120))
    await webServer.refresh({ forceRefresh: true, broadcast: true })

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2500
      const check = () => {
        const pushed = worker?.posts.find((p) => {
          if (p.event !== 'radar.updated') return false
          const payload = p.payload as {
            source?: { mode?: string }
            swarms?: { members?: { stepCount?: number }[] }[]
          }
          return payload.source?.mode === 'remote' && payload.swarms?.[0]?.members?.[0]?.stepCount === 21
        })
        if (pushed) {
          resolve()
          return
        }
        if (Date.now() > deadline) {
          reject(new Error('Timed out waiting for SSE-driven radar.updated post'))
          return
        }
        setTimeout(check, 40)
      }
      check()
    })

    // Shut down remote server -> forceRefresh returns clean offline snapshot + warning status bar
    await webServer.close()
    webServer = undefined

    const offlineSnap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.deepEqual(findNonJsonPaths(offlineSnap), [])
    assert.equal(offlineSnap.source?.mode, 'remote')
    assert.equal(offlineSnap.swarms.length, 0)
    assert.equal(offlineSnap.statusBar.text, 'Radar offline')
    assert.equal(offlineSnap.statusBar.tone, 'warning')
    assert.ok(offlineSnap.warnings.some((w) => w.includes('Remote API unreachable')))
    assert.deepEqual(worker.refusals, [])
  })

  test('sourceMode=auto switches from quiet local to remote and falls back cleanly if remote is down', async () => {
    let localHasSwarm = false
    webServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      disablePolling: true,
      hooks: {
        now: () => NOW,
        collectSwarms: async () => {
          const sw = sampleSwarm()
          sw.title = 'Auto Remote Swarm'
          return { swarms: [sw], warnings: [] }
        },
        collectOrchestration: async () => emptyOrch()
      }
    })
    const { url } = await webServer.start()

    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({
        swarms: localHasSwarm ? [sampleSwarm()] : [],
        warnings: []
      }),
      collectOrchestration: async () => emptyOrch()
    })

    const host = mockHost({
      settings: {
        sourceMode: 'auto',
        remoteApiUrl: url
      },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })

    // Local quiet -> automatically uses remote
    const autoRemote = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(autoRemote.source?.mode, 'remote')
    assert.equal(autoRemote.source?.endpoint, url)
    assert.equal(autoRemote.swarms[0].title, 'Auto Remote Swarm')

    // Local becomes active -> prefers local directly
    localHasSwarm = true
    const autoLocal = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(autoLocal.source?.mode, 'local')
    assert.equal(autoLocal.source?.endpoint, undefined)
    assert.equal(autoLocal.swarms[0].title, 'Worker Test Swarm')

    // Local quiet again & remote server shut down -> falls back to local snapshot + brief warning
    localHasSwarm = false
    await webServer.close()
    webServer = undefined
    const fallbackLocal = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.deepEqual(findNonJsonPaths(fallbackLocal), [])
    assert.equal(fallbackLocal.source?.mode, 'local')
    assert.equal(fallbackLocal.swarms.length, 0)
    assert.ok(fallbackLocal.warnings.some((w) => w.includes('Remote fallback unavailable')))
  })

  test('matches cross-host workspaces (exact id, ::<path> suffix, and path) in radar.focusTarget', async () => {
    const workspaces = [
      { id: 'ws_local', name: 'local-app', path: '/Users/dev/local-app' },
      {
        id: 'runtime:devbox::/workspace/projects/swarm-radar',
        name: 'swarm-radar',
        path: '/workspace/projects/swarm-radar'
      },
      {
        id: 'ssh:devbox::/workspace/api-gateway',
        name: 'api-gateway',
        path: '/workspace/api-gateway'
      }
    ]

    // Direct helper checks
    assert.equal(resolveCrossHostWorkspaceId({ workspaceId: 'ws_local' }, workspaces), 'ws_local')
    assert.equal(
      resolveCrossHostWorkspaceId(
        { workspaceId: 'repo_linux::/workspace/projects/swarm-radar' },
        workspaces
      ),
      'runtime:devbox::/workspace/projects/swarm-radar'
    )
    assert.equal(
      resolveCrossHostWorkspaceId({ workspacePath: '/workspace/api-gateway/src/' }, workspaces),
      'ssh:devbox::/workspace/api-gateway'
    )
    // Windows path normalization & case-insensitive drive letter matching
    assert.equal(
      resolveCrossHostWorkspaceId(
        { workspacePath: 'c:\\Users\\Dev\\App\\packages\\web' },
        [{ id: 'ws_win', name: 'App', path: 'C:/Users/Dev/App' }]
      ),
      'ws_win'
    )

    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [], warnings: [] }),
      collectOrchestration: async () => emptyOrch()
    })

    const host = mockHost({
      settings: { sourceMode: 'local' },
      results: {
        'workspace.list': {
          workspaces: workspaces.map((w) => ({
            ...w,
            kind: 'worktree',
            branch: 'main',
            hostId: w.id.startsWith('runtime:') ? 'runtime:devbox' : w.id.startsWith('ssh:') ? 'ssh:devbox' : 'local'
          })),
          truncated: false
        },
        'workspace.open': { opened: true },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })

    // Remote workspaceId with different host prefix -> matches paired runtime:devbox workspace by ::<path> suffix!
    const focusRes = await worker.request('radar.focusTarget', {
      workspaceId: 'local_repo_1::/workspace/projects/swarm-radar'
    })
    assert.equal(focusRes.focused, true)
    const openCalls = host.callsOf('workspace.open') as { workspaceId: string }[]
    assert.equal(openCalls.length, 1)
    assert.equal(
      openCalls[0].workspaceId,
      'runtime:devbox::/workspace/projects/swarm-radar'
    )
  })

  test('reacts to settings changes by reconfiguring source mode and refreshing', async () => {
    let currentSettings: Record<string, unknown> = {
      sourceMode: 'local',
      remoteApiUrl: 'http://fake.remote:8111'
    }
    let remoteCalls = 0
    let sseOpened = 0
    let sseClosed = 0

    __setWorkerHooksForTest({
      disablePolling: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [], warnings: [] }),
      collectOrchestration: async () => emptyOrch(),
      fetchRemoteSnapshot: async () => {
        remoteCalls += 1
        return {
          ok: true,
          endpoint: 'http://fake.remote:8111',
          warnings: [],
          data: {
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
            statusBar: { text: 'Remote OK', tone: 'accent', tooltip: 'Remote OK' },
            truncated: false
          }
        }
      },
      connectRemoteEvents: (ep) => {
        sseOpened += 1
        return {
          endpoint: ep,
          close() {
            sseClosed += 1
          }
        }
      }
    })

    const host = mockHost({
      settings: currentSettings as Record<string, string>,
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })

    const localSnap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(localSnap.source?.mode, 'local')
    assert.equal(remoteCalls, 0)
    assert.equal(sseOpened, 0)

    // Switch settings to remote via host.respond for settings.get and invoke refresh
    currentSettings = { sourceMode: 'remote', remoteApiUrl: 'http://fake.remote:8111' }
    host.respond('settings.get', { settings: currentSettings })
    const remoteSnap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(remoteSnap.source?.mode, 'remote')
    assert.equal(remoteCalls, 1)
    assert.equal(sseOpened, 1)

    // Switch back to local -> closes SSE cleanly
    currentSettings = { sourceMode: 'local', remoteApiUrl: 'http://fake.remote:8111' }
    host.respond('settings.get', { settings: currentSettings })
    const backLocal = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(backLocal.source?.mode, 'local')
    assert.equal(sseClosed, 1)

    // Also verify orca.settings.onDidChange automatically reconfigures SSE and broadcasts radar.updated
    await worker.deactivate()
    worker = undefined

    const settingsListeners: (() => void)[] = []
    let liveSettings: Record<string, unknown> = {
      sourceMode: 'local',
      remoteApiUrl: 'http://fake.remote:8111'
    }
    const postedEvents: { event: string; payload: unknown }[] = []
    const noopDisp = { dispose() {} }
    const stubOrca = {
      api: { major: 1, minor: 10 },
      commands: { register: () => noopDisp },
      events: { on: () => noopDisp },
      hooks: { on: () => noopDisp },
      host: {
        call: async (method: string) =>
          method === 'workspace.list' ? { workspaces: [], truncated: false } : { ok: true }
      },
      panels: {
        handle: () => noopDisp,
        post: (event: string, payload: unknown) => {
          postedEvents.push({ event, payload })
        }
      },
      storage: { get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => [], onDidChange: () => noopDisp },
      settings: {
        get: async () => liveSettings,
        set: async () => {},
        onDidChange: (fn: () => void) => {
          settingsListeners.push(fn)
          return noopDisp
        }
      },
      secrets: { get: async () => null, set: async () => {}, delete: async () => {}, protection: async () => 'unavailable' },
      grantedCapabilities: ['workspace:read', 'workspace:write', 'agent:read', 'storage:own', 'settings:own'],
      log: () => {}
    }

    workerMain.default(stubOrca as unknown as Parameters<typeof workerMain.default>[0])
    try {
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(settingsListeners.length, 1, 'Expected worker to register orca.settings.onDidChange')
      const remoteBefore = remoteCalls
      const sseBefore = sseOpened

      liveSettings = { sourceMode: 'remote', remoteApiUrl: 'http://fake.remote:8111' }
      settingsListeners[0]()
      await new Promise((r) => setTimeout(r, 40))

      assert.equal(remoteCalls, remoteBefore + 1)
      assert.equal(sseOpened, sseBefore + 1)
      assert.ok(
        postedEvents.some(
          (p) =>
            p.event === 'radar.updated' &&
            (p.payload as { source?: { mode?: string } })?.source?.mode === 'remote'
        )
      )
    } finally {
      workerMain.deactivate()
    }
  })

  test('empty remoteApiUrl in auto mode silently stays local with zero remote attempts and zero warnings', async () => {
    let remoteCalls = 0
    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [], warnings: [] }),
      collectOrchestration: async () => emptyOrch(),
      fetchRemoteSnapshot: async () => {
        remoteCalls += 1
        return { ok: false, error: 'should not be called', warnings: [] }
      }
    })

    const host = mockHost({
      settings: { sourceMode: 'auto', remoteApiUrl: '' },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })
    const snap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(remoteCalls, 0)
    assert.equal(snap.source?.mode, 'local')
    assert.deepEqual(snap.warnings, [])
    assert.equal(snap.statusBar.text, 'Radar quiet')
  })

  test('anchors current workspace on workspace.changed across local/runtime/ssh and supports locateWorkspace command', async () => {
    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [sampleSwarm()], warnings: [] }),
      collectOrchestration: async () => emptyOrch()
    })

    const host = mockHost({
      settings: { sourceMode: 'local' },
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'runtime:dev::/repo/alpha',
              kind: 'worktree',
              name: 'alpha',
              path: '/repo/alpha',
              branch: 'main',
              hostId: 'runtime:dev'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'runtime:dev::/repo/alpha',
          branch: 'main',
          displayName: 'alpha',
          terminals: []
        },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })
    const snap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.ok(snap.anchor)
    assert.equal(snap.anchor?.kind, 'swarm_member')
    assert.equal(snap.anchor?.memberName, 'alpha')
    assert.equal(snap.anchor?.swarmKey, '/tmp/agy::sw_worker')

    // Command locates current workspace and posts radar.locate to panels
    const located = await worker.command('swarm-radar.locateWorkspace')
    assert.ok(String(located).includes('@alpha'))
    const locatePost = worker.posts.find((p) => p.event === 'radar.locate')
    assert.ok(locatePost)
    assert.equal((locatePost?.payload as { memberName?: string }).memberName, 'alpha')

    // Switching to an unrelated workspace clears the anchor
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ssh:other::/unrelated/repo',
        branch: 'main',
        displayName: 'other',
        terminals: []
      }
    })
    const cleared = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(cleared.anchor, null)

    // Direct helper test for longest-prefix matching on nested path
    const prefixAnchor = resolveWorkspaceAnchor(
      snap,
      [{ id: 'ssh:box::/repo/alpha/subpkg', name: 'subpkg', path: '/repo/alpha/subpkg' }],
      { workspaceId: 'ssh:box::/repo/alpha/subpkg', displayName: 'subpkg', terminals: [] }
    )
    assert.equal(prefixAnchor?.memberName, 'alpha')
    assert.equal(prefixAnchor?.matchedBy, 'path_prefix')
  })

  test('deduplicates desktop notifications across startup, reload, source switch, and new attention events', async () => {
    let clock = NOW
    let currentOrch = emptyOrch()
    currentOrch.runs = [
      { id: 'run_1', objective: 'Deploy v1', coordinatorHandle: null, createdAtMs: NOW - 60_000, updatedAtMs: NOW - 10_000 }
    ]
    currentOrch.tasks = [
      { id: 't_1', runId: 'run_1', parentId: null, title: 'Verify staging', spec: '', status: 'blocked', deps: [], result: null, createdAtMs: NOW - 60_000, completedAtMs: null }
    ]
    currentOrch.gates = [
      { id: 'gate_existing', runId: 'run_1', taskId: 't_1', question: 'Pre-existing gate?', options: ['Yes', 'No'], status: 'pending', resolution: null, createdAtMs: NOW - 50_000 }
    ]

    let currentSwarms: RawSwarmData[] = []

    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => clock,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: currentSwarms, warnings: [] }),
      collectOrchestration: async () => currentOrch
    })

    const host = mockHost({
      settings: { sourceMode: 'local', notifyOnAttention: true },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true },
        'notifications.show': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })

    // 1. Initial startup must NOT replay pre-existing decision gate
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(host.callsOf('notifications.show').length, 0)

    // 2. Newly appearing pending gate emits exactly one notification
    clock += 5_000
    currentOrch = {
      ...currentOrch,
      gates: [
        ...currentOrch.gates,
        { id: 'gate_new', runId: 'run_1', taskId: 't_1', question: 'Approve canary?', options: ['Go', 'Wait'], status: 'pending', resolution: null, createdAtMs: clock }
      ]
    }
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(host.callsOf('notifications.show').length, 1)
    assert.ok(String((host.callsOf('notifications.show')[0] as { body: string }).body).includes('Approve canary?'))

    // 3. Re-refreshing with same gate does NOT re-emit
    clock += 5_000
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(host.callsOf('notifications.show').length, 1)

    // 4. Newly appearing stalled swarm member emits once
    const stalledSwarm = sampleSwarm()
    stalledSwarm.members[0].lastModifiedMs = clock - 15 * 60_000
    stalledSwarm.boardEntries[0].timeMs = clock - 15 * 60_000
    currentSwarms = [stalledSwarm]
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(host.callsOf('notifications.show').length, 2)

    // 5. Plugin reload with persisted storage must NOT replay existing gate or stall
    const persisted = host.callsOf('storage.set') as { key: string; value: { seenKeys: string[] } }[]
    const lastSaved = [...persisted].reverse().find((entry) => entry.key === NOTIFIED_STORAGE_KEY)
    assert.ok(lastSaved, 'Expected seen notification keys to be persisted in orca.storage')

    await worker.deactivate()
    worker = undefined

    const hostReload = mockHost({
      settings: { sourceMode: 'local', notifyOnAttention: true },
      storage: { [NOTIFIED_STORAGE_KEY]: lastSaved!.value },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true },
        'notifications.show': { ok: true }
      }
    })
    worker = await mountWorker(workerMain, { host: hostReload })
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(hostReload.callsOf('notifications.show').length, 0)

    // 6. Source switch (local -> remote) must NOT replay remote's existing items
    hostReload.respond('settings.get', {
      settings: { sourceMode: 'remote', remoteApiUrl: 'http://remote.test:8111', notifyOnAttention: true }
    })
    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => clock,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [], warnings: [] }),
      collectOrchestration: async () => emptyOrch(),
      fetchRemoteSnapshot: async () => ({
        ok: true,
        endpoint: 'http://remote.test:8111',
        warnings: [],
        data: {
          generatedAtMs: clock,
          warnings: [],
          alerts: [
            {
              id: 'orch:gate:remote_historical',
              severity: 'danger',
              source: 'orchestration',
              kind: 'decision_gate',
              title: 'Decision gate awaiting answer',
              detail: 'Existing remote gate',
              atMs: clock - 10_000,
              runId: 'run_r',
              gateId: 'remote_historical'
            }
          ],
          swarms: [],
          archivedSwarms: [],
          orchestrationRuns: [],
          archivedRuns: [],
          recentMessages: [],
          counts: { swarmWorking: 0, swarmTotal: 0, orchActive: 1, orchRunsActive: 1, alertsDanger: 1, alertsWarning: 0, alertsTotal: 1 },
          statusBar: { text: 'Orch 1 · !1', tone: 'danger', tooltip: 'Remote' },
          truncated: false
        }
      })
    })
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(hostReload.callsOf('notifications.show').length, 0)
  })

  test('nextAttention cycles decision gates -> failures -> stalls and reports when clear', async () => {
    const stalledSwarm = sampleSwarm()
    stalledSwarm.members[0].lastModifiedMs = NOW - 15 * 60_000
    stalledSwarm.boardEntries[0].timeMs = NOW - 15 * 60_000

    const orch = emptyOrch()
    orch.runs = [{ id: 'run_triage', objective: 'Triage test', coordinatorHandle: null, createdAtMs: NOW - 60_000, updatedAtMs: NOW - 5_000 }]
    orch.tasks = [
      { id: 't_gate', runId: 'run_triage', parentId: null, title: 'Gate task', spec: '', status: 'blocked', deps: [], result: null, createdAtMs: NOW - 50_000, completedAtMs: null },
      { id: 't_fail', runId: 'run_triage', parentId: null, title: 'Failing build', spec: '', status: 'failed', deps: [], result: null, createdAtMs: NOW - 40_000, completedAtMs: null }
    ]
    orch.dispatches = [
      {
        id: 'ctx_gate', runId: 'run_triage', taskId: 't_gate', assigneeHandle: 'w1', assigneePaneKey: null, creatorDispatchId: null,
        status: 'dispatched', failureCount: 0, lastFailure: null, terminationReason: null, depth: 1, dispatchedAtMs: NOW - 50_000,
        completedAtMs: null, createdAtMs: NOW - 50_000, lastHeartbeatAtMs: NOW - 10_000, progressNote: null, progressUpdatedAtMs: null,
        workerState: 'ready', worktreeId: 'ws_gate', agentTerminalHandle: 'term_gate', workerLastError: null, workerUpdatedAtMs: NOW - 10_000,
        presence: 'working', presenceUpdatedAtMs: NOW - 10_000, dockState: null, dockModel: null, dockReason: null, dockChangedAtMs: null
      },
      {
        id: 'ctx_fail', runId: 'run_triage', taskId: 't_fail', assigneeHandle: 'w2', assigneePaneKey: null, creatorDispatchId: null,
        status: 'failed', failureCount: 1, lastFailure: 'Test suite failed', terminationReason: null, depth: 1, dispatchedAtMs: NOW - 40_000,
        completedAtMs: null, createdAtMs: NOW - 40_000, lastHeartbeatAtMs: null, progressNote: null, progressUpdatedAtMs: null,
        workerState: 'failed', worktreeId: 'ws_fail', agentTerminalHandle: 'term_fail', workerLastError: null, workerUpdatedAtMs: NOW - 10_000,
        presence: 'gone', presenceUpdatedAtMs: NOW - 10_000, dockState: null, dockModel: null, dockReason: null, dockChangedAtMs: null
      }
    ]
    orch.gates = [
      { id: 'gate_1', runId: 'run_triage', taskId: 't_gate', question: 'Approve release?', options: ['Yes', 'No'], status: 'pending', resolution: null, createdAtMs: NOW - 20_000 }
    ]

    let emptyMode = false
    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: emptyMode ? [] : [stalledSwarm], warnings: [] }),
      collectOrchestration: async () => (emptyMode ? emptyOrch() : orch)
    })

    const host = mockHost({
      settings: { sourceMode: 'local', notifyOnAttention: false },
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'ws_gate', kind: 'worktree', name: 'gate', path: '/repo/gate', branch: 'main', hostId: 'local' },
            { id: 'ws_fail', kind: 'worktree', name: 'fail', path: '/repo/fail', branch: 'main', hostId: 'local' },
            { id: 'ws_alpha', kind: 'worktree', name: 'alpha', path: '/repo/alpha', branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'terminal.focus': { focused: true },
        'workspace.open': { opened: true },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })
    await worker.request('radar.snapshot', { forceRefresh: true })

    // 1st press -> decision gate (tier 0)
    const r1 = await worker.command('swarm-radar.nextAttention')
    assert.ok(String(r1).includes('1/3'))
    assert.ok(String(r1).includes('Decision gate'))
    assert.equal((host.callsOf('terminal.focus')[0] as { terminalId: string }).terminalId, 'term_gate')

    // 2nd press -> failure (tier 1)
    const r2 = await worker.command('swarm-radar.nextAttention')
    assert.ok(String(r2).includes('2/3'))
    assert.ok(String(r2).includes('Dispatch failed'))
    assert.equal((host.callsOf('terminal.focus')[1] as { terminalId: string }).terminalId, 'term_fail')

    // 3rd press -> stall (tier 2)
    const r3 = await worker.command('swarm-radar.nextAttention')
    assert.ok(String(r3).includes('3/3'))
    assert.ok(String(r3).includes('@alpha stalled'))
    assert.equal((host.callsOf('workspace.open')[0] as { workspaceId: string }).workspaceId, 'ws_alpha')

    // 4th press wraps around back to 1/3
    const r4 = await worker.command('swarm-radar.nextAttention')
    assert.ok(String(r4).includes('1/3'))

    // When clear -> updates status bar to "No items need attention"
    emptyMode = true
    await worker.request('radar.snapshot', { forceRefresh: true })
    const clearOut = await worker.command('swarm-radar.nextAttention')
    assert.equal(clearOut, 'No items need attention')
    const sbCalls = host.callsOf('statusBar.update') as { text: string }[]
    assert.equal(sbCalls[sbCalls.length - 1].text, 'No items need attention')
  })

  test('enforces < 240 KiB IPC payload budget on oversized remote snapshots and radar.updated pushes', async () => {
    const hugeText = 'Q'.repeat(3000)
    const oversizedRemote = {
      generatedAtMs: NOW,
      warnings: [],
      alerts: [],
      swarms: Array.from({ length: 8 }, (_, idx) => ({
        swarmKey: `/remote::sw_${idx}`,
        swarmId: `sw_${idx}`,
        title: `Oversized Remote Swarm ${idx}`,
        goalLine: hugeText,
        appDataDir: '/remote',
        createdAtMs: NOW - 60_000,
        lastActivityMs: NOW - 10_000,
        maxBoardSeq: 10,
        active: true,
        counts: { working: 1, waiting: 0, alert: 0, killed: 0, total: 1 },
        threads: [],
        members: [
          {
            name: 'coordinator',
            conversationId: `cid_${idx}`,
            role: 'coordinator',
            addedBy: null,
            model: 'gemini-flash',
            rawModel: 'gemini-flash',
            status: 'RUNNING' as const,
            lastActivityMs: NOW - 5_000,
            unreadLag: 0,
            lastReadSeq: 10,
            stepCount: 12,
            latestUpdate: hugeText,
            threadId: null,
            workspacePath: '/repo/alpha'
          }
        ],
        recentPosts: Array.from({ length: 15 }, (__, p) => ({
          seq: p + 1,
          agent: 'coordinator',
          timeMs: NOW - 1000,
          preview: hugeText,
          text: hugeText,
          mentions: [],
          kind: null
        })),
        mentionEdges: []
      })),
      archivedSwarms: [],
      orchestrationRuns: [],
      archivedRuns: [],
      recentMessages: [],
      counts: { swarmWorking: 8, swarmTotal: 8, orchActive: 0, orchRunsActive: 0, alertsDanger: 0, alertsWarning: 0, alertsTotal: 0 },
      statusBar: { text: 'Swarm 8/8', tone: 'accent' as const, tooltip: 'Swarm 8/8' },
      truncated: false
    }

    assert.ok(snapshotUtf8Bytes(oversizedRemote) > SNAPSHOT_BUDGET_BYTES)

    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => NOW,
      resolveRuntime: async () => ({ userDataPath: '/tmp/ud', runtime: null }),
      collectSwarms: async () => ({ swarms: [], warnings: [] }),
      collectOrchestration: async () => emptyOrch(),
      fetchRemoteSnapshot: async () => ({
        ok: true,
        endpoint: 'http://remote.test:8111',
        warnings: [],
        data: oversizedRemote
      })
    })

    const host = mockHost({
      settings: { sourceMode: 'remote', remoteApiUrl: 'http://remote.test:8111' },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })
    const snap = await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(snap.truncated, true)
    assert.ok(snapshotUtf8Bytes(snap) < SNAPSHOT_BUDGET_BYTES)
    await worker.command('swarm-radar.refresh')
    const pushed = worker.posts.find((p) => p.event === 'radar.updated')
    assert.ok(pushed)
    assert.ok(snapshotUtf8Bytes(pushed!.payload) < SNAPSHOT_BUDGET_BYTES)
  })

  test('gates runtime socket probe in worker behind enableRuntimeSocketProbe setting (default false)', async () => {
    const resolveCalls: boolean[] = []
    const orchCalls: { enable: boolean; hasRuntime: boolean }[] = []
    const detailCalls: { enable: boolean; hasRuntime: boolean }[] = []

    const fakeRuntime = {
      userDataPath: '/tmp/ud',
      metadata: {
        runtimeId: 'rt-test',
        pid: 1234,
        endpoint: '/tmp/orca.sock',
        authToken: 'test-token'
      }
    }

    __setWorkerHooksForTest({
      disablePolling: true,
      disableSse: true,
      now: () => NOW,
      resolveRuntime: async (opts) => {
        const enabled = Boolean(opts?.enableRuntimeSocketProbe)
        resolveCalls.push(enabled)
        // Even if a buggy resolver returned runtime while disabled, worker must drop it to null
        return { userDataPath: '/tmp/ud', runtime: fakeRuntime }
      },
      collectSwarms: async () => ({ swarms: [], warnings: [] }),
      collectOrchestration: async (opts) => {
        orchCalls.push({
          enable: Boolean(opts.enableRuntimeSocketProbe),
          hasRuntime: Boolean(opts.runtime)
        })
        return emptyOrch()
      },
      readOrchDispatchDetail: async (dispatchId, opts) => {
        detailCalls.push({
          enable: Boolean(opts?.enableRuntimeSocketProbe),
          hasRuntime: Boolean(opts?.runtime)
        })
        return {
          dispatchId,
          source: opts?.enableRuntimeSocketProbe && opts?.runtime ? 'runtime' : 'archive',
          lines: [opts?.enableRuntimeSocketProbe ? 'LIVE' : 'DB_ONLY'],
          truncated: false
        }
      }
    })

    // 1. Default settings (enableRuntimeSocketProbe omitted -> false)
    const host = mockHost({
      settings: { sourceMode: 'local' },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    worker = await mountWorker(workerMain, { host })
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.deepEqual(resolveCalls, [false])
    assert.deepEqual(orchCalls, [{ enable: false, hasRuntime: false }])

    const detailOff = await worker.request('radar.orchDispatchDetail', { dispatchId: 'ctx_1' })
    assert.equal(detailOff.source, 'archive')
    assert.deepEqual(detailOff.lines, ['DB_ONLY'])
    assert.deepEqual(detailCalls, [{ enable: false, hasRuntime: false }])

    // 2. Explicitly opt in via settings (enableRuntimeSocketProbe: true)
    host.respond('settings.get', {
      settings: { sourceMode: 'local', enableRuntimeSocketProbe: true }
    })
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.equal(resolveCalls[resolveCalls.length - 1], true)
    assert.deepEqual(orchCalls[orchCalls.length - 1], { enable: true, hasRuntime: true })

    const detailOn = await worker.request('radar.orchDispatchDetail', { dispatchId: 'ctx_1' })
    assert.equal(detailOn.source, 'runtime')
    assert.deepEqual(detailOn.lines, ['LIVE'])
    assert.deepEqual(detailCalls[detailCalls.length - 1], { enable: true, hasRuntime: true })

    // 3. Opt back out -> drops runtime immediately
    host.respond('settings.get', {
      settings: { sourceMode: 'local', enableRuntimeSocketProbe: false }
    })
    await worker.request('radar.snapshot', { forceRefresh: true })
    assert.deepEqual(orchCalls[orchCalls.length - 1], { enable: false, hasRuntime: false })
    const detailOffAgain = await worker.request('radar.orchDispatchDetail', { dispatchId: 'ctx_1' })
    assert.equal(detailOffAgain.source, 'archive')
    assert.deepEqual(detailCalls[detailCalls.length - 1], { enable: false, hasRuntime: false })
  })
})
