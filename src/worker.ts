import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  collectOrchestration,
  readOrchDispatchDetail,
  type RawOrchData
} from './collectors/orchestration.ts'
import {
  connectRemoteEvents,
  fetchRemoteOrchDispatchDetail,
  fetchRemoteSnapshot,
  fetchRemoteSwarmMemberDetail,
  formatRemoteEndpointLabel,
  parseRemoteBaseUrls,
  type RemoteEventStream
} from './collectors/remote.ts'
import {
  resolveOrcaUserDataPath,
  type LocatedRuntime
} from './collectors/runtime-client.ts'
import {
  collectSwarms,
  readSwarmMemberTranscript,
  type RawSwarmData
} from './collectors/swarm.ts'
import {
  distillSnapshot,
  enforceSnapshotBudget,
  truncateText,
  type WorkspaceHint
} from './model/distill.ts'
import { toStrictJson } from './model/json.ts'
import {
  collectAttentionQueue,
  resolveCrossHostWorkspaceId,
  resolveWorkspaceAnchor,
  type AttentionTarget,
  type WorkspaceContextPayload
} from './model/workspace.ts'
import type {
  FocusTarget,
  LocatePayload,
  ObserverSnapshot,
  OrchDispatchDetail,
  RadarSettings,
  RadarSourceMode,
  SwarmMemberDetail
} from './protocol.ts'

export { resolveCrossHostWorkspaceId }

export const DEFAULT_REMOTE_API_URL = ''
export const NOTIFIED_STORAGE_KEY = 'swarm-radar.notifiedAttention.v1'

const MAX_PERSISTED_NOTIFICATION_KEYS = 500
const MAX_NOTIFICATIONS_PER_TICK = 5

const DEFAULT_SETTINGS: RadarSettings = {
  sourceMode: 'auto',
  remoteApiUrl: DEFAULT_REMOTE_API_URL,
  extraAgyRoots: '',
  notifyOnAttention: true,
  stallThresholdMin: 10,
  activeWindowHours: 24,
  pollIntervalSec: 3,
  enableRuntimeSocketProbe: false
}

const DEFAULT_REFRESH_DEBOUNCE_MS = 400

export interface WorkerCollectorHooks {
  collectSwarms?: (opts: {
    userDataPath?: string | null
    extraAgyRoots?: string
  }) => Promise<{ swarms: RawSwarmData[]; warnings: string[] }>
  collectOrchestration?: (opts: {
    userDataPath?: string | null
    runtime?: LocatedRuntime['metadata'] | null
    enableRuntimeSocketProbe?: boolean
    signal?: AbortSignal
  }) => Promise<RawOrchData>
  readSwarmMemberTranscript?: typeof readSwarmMemberTranscript
  readOrchDispatchDetail?: typeof readOrchDispatchDetail
  resolveRuntime?: (opts?: { enableRuntimeSocketProbe?: boolean }) => Promise<{
    userDataPath: string | null
    runtime: LocatedRuntime | null
  }>
  fetchRemoteSnapshot?: typeof fetchRemoteSnapshot
  fetchRemoteSwarmMemberDetail?: typeof fetchRemoteSwarmMemberDetail
  fetchRemoteOrchDispatchDetail?: typeof fetchRemoteOrchDispatchDetail
  connectRemoteEvents?: typeof connectRemoteEvents
  allowRealRemote?: boolean
  disableSse?: boolean
  now?: () => number
  disablePolling?: boolean
}

let testHooks: WorkerCollectorHooks | null = null

/** Allows unit tests to inject deterministic fixture collectors without touching disk or sockets. */
export function __setWorkerHooksForTest(hooks: WorkerCollectorHooks | null): void {
  testHooks = hooks
}

let activeStop: (() => void) | null = null

function parseSourceMode(raw: unknown): RadarSourceMode {
  if (raw === 'auto' || raw === 'remote' || raw === 'local') {
    return raw
  }
  return DEFAULT_SETTINGS.sourceMode
}

function parseSettings(raw: Record<string, unknown>): RadarSettings {
  const sourceMode = parseSourceMode(raw.sourceMode)
  const remoteApiUrl =
    typeof raw.remoteApiUrl === 'string' ? raw.remoteApiUrl.trim() : DEFAULT_SETTINGS.remoteApiUrl
  const extraAgyRoots =
    typeof raw.extraAgyRoots === 'string' ? raw.extraAgyRoots : DEFAULT_SETTINGS.extraAgyRoots
  const notifyOnAttention =
    typeof raw.notifyOnAttention === 'boolean'
      ? raw.notifyOnAttention
      : DEFAULT_SETTINGS.notifyOnAttention
  const enableRuntimeSocketProbe =
    typeof raw.enableRuntimeSocketProbe === 'boolean'
      ? raw.enableRuntimeSocketProbe
      : DEFAULT_SETTINGS.enableRuntimeSocketProbe
  const stall = Number(raw.stallThresholdMin)
  const activeWin = Number(raw.activeWindowHours)
  const poll = Number(raw.pollIntervalSec)
  return {
    sourceMode,
    remoteApiUrl,
    extraAgyRoots,
    notifyOnAttention,
    stallThresholdMin:
      Number.isFinite(stall) && stall >= 1 && stall <= 240
        ? Math.round(stall)
        : DEFAULT_SETTINGS.stallThresholdMin,
    activeWindowHours:
      Number.isFinite(activeWin) && activeWin >= 1 && activeWin <= 168
        ? Math.round(activeWin)
        : DEFAULT_SETTINGS.activeWindowHours,
    pollIntervalSec:
      Number.isFinite(poll) && poll >= 1 && poll <= 60
        ? Math.round(poll)
        : DEFAULT_SETTINGS.pollIntervalSec,
    enableRuntimeSocketProbe
  }
}

function getPluginDir(): string | undefined {
  try {
    return dirname(dirname(fileURLToPath(import.meta.url)))
  } catch {
    return undefined
  }
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const clean = item.trim()
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

interface NotifiableItem {
  key: string
  title: string
  body: string
}

function collectNotifiableAttention(snapshot: ObserverSnapshot): NotifiableItem[] {
  const queue = collectAttentionQueue(snapshot)
  const out: NotifiableItem[] = []
  for (const item of queue) {
    if (item.kind === 'decision_gate') {
      out.push({
        key: `gate:${item.gateId || item.id}`,
        title: 'Swarm Radar · Decision needed',
        body: truncateText(item.detail || item.title, 160)
      })
    } else if (item.kind === 'dispatch_failed' || item.kind === 'member_error') {
      out.push({
        key: `fail:${item.id}`,
        title: 'Swarm Radar · Failure detected',
        body: truncateText(`${item.title}${item.detail ? ` — ${item.detail}` : ''}`, 160)
      })
    } else if (item.kind === 'worker_stalled' || item.kind === 'member_stalled') {
      out.push({
        key: `stall:${item.id}`,
        title: 'Swarm Radar · Activity stalled',
        body: truncateText(`${item.title}${item.detail ? ` — ${item.detail}` : ''}`, 160)
      })
    }
  }
  return out
}

function snapshotSourceKey(snapshot: ObserverSnapshot): string {
  if (snapshot.source?.mode === 'remote') {
    return `remote:${snapshot.source.endpoint || 'unconfigured'}`
  }
  return 'local'
}

function decorateRemoteSnapshot(
  remote: ObserverSnapshot,
  endpoint: string,
  extraWarnings: readonly string[] = []
): ObserverSnapshot {
  const hostLabel = formatRemoteEndpointLabel(endpoint)
  const tooltipBase = remote.statusBar?.tooltip || 'Swarm Radar'
  const tooltip = tooltipBase.includes(hostLabel)
    ? tooltipBase
    : `${tooltipBase} [Remote: ${hostLabel}]`
  const mergedWarnings = dedupeStrings([...extraWarnings, ...(remote.warnings ?? [])])
  return toStrictJson({
    ...remote,
    warnings: mergedWarnings,
    statusBar: {
      ...remote.statusBar,
      tooltip
    },
    source: {
      mode: 'remote',
      endpoint
    }
  })
}

function buildRemoteOfflineSnapshot(options: {
  nowMs: number
  rawUrl: string
  error: string
  warnings: readonly string[]
}): ObserverSnapshot {
  const parsed = parseRemoteBaseUrls(options.rawUrl)
  const primaryEndpoint = parsed.urls[0]
  const targetLabel = primaryEndpoint
    ? formatRemoteEndpointLabel(primaryEndpoint)
    : options.rawUrl.trim() || 'not configured'
  const mainWarning = `Remote API unreachable (${targetLabel}): ${options.error}`
  const warnings = dedupeStrings([
    ...options.warnings.filter((w) => w !== options.error),
    mainWarning
  ])

  const source = primaryEndpoint
    ? ({ mode: 'remote', endpoint: primaryEndpoint } as const)
    : ({ mode: 'remote' } as const)

  return toStrictJson({
    generatedAtMs: options.nowMs,
    warnings,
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
      text: 'Radar offline',
      tone: 'warning',
      tooltip: `Swarm Radar: Remote API unreachable (${targetLabel}) — ${options.error}. Click to retry.`
    },
    source,
    anchor: null,
    truncated: false
  })
}

function attentionLocatePayload(item: AttentionTarget): LocatePayload | null {
  if (item.swarmKey && item.memberName) {
    return {
      kind: 'swarm_member',
      swarmKey: item.swarmKey,
      memberName: item.memberName,
      label: item.title
    }
  }
  if (item.runId && item.taskId) {
    return {
      kind: 'orch_item',
      runId: item.runId,
      taskId: item.taskId,
      label: item.title
    }
  }
  return null
}

export default function activate(orca: OrcaWorkerApi): void {
  activeStop?.()

  let disposed = false
  let settings: RadarSettings = { ...DEFAULT_SETTINGS }
  let latestSnapshot: ObserverSnapshot | null = null
  let lastRawSwarms: RawSwarmData[] = []
  let cachedUserDataPath: string | null = null
  let cachedRuntime: LocatedRuntime | null = null
  let currentWorkspaceContext: WorkspaceContextPayload | null = null
  let hasWorkspaceContext = false
  let inflight: Promise<ObserverSnapshot> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let lastStatusBarKey = ''
  let activeSourceMode: 'local' | 'remote' = 'local'
  let activeRemoteEndpoint: string | null = null
  let sseHandle: RemoteEventStream | null = null
  let sseEndpoint: string | null = null
  let lastSsePushMs = 0
  let lastAttentionId: string | null = null

  // Deduplicated desktop notification state
  let seenKeysLoaded = false
  let seenNotificationKeys: string[] = []
  let seenNotificationSet = new Set<string>()
  let primedSourceKey: string | null = null
  let notificationChain: Promise<void> = Promise.resolve()

  const disposables: { dispose(): void }[] = []

  const hooks = testHooks

  function nowMs(): number {
    return hooks?.now ? hooks.now() : Date.now()
  }

  function canUseRemote(remoteApiUrl: string): boolean {
    const trimmed = remoteApiUrl.trim()
    if (!trimmed) {
      return false
    }
    return true
  }

  async function loadSettings(): Promise<RadarSettings> {
    try {
      const raw = await orca.settings.get()
      settings = parseSettings(raw as Record<string, unknown>)
    } catch {
      settings = { ...DEFAULT_SETTINGS }
    }
    return settings
  }

  async function fetchWorkspaces(): Promise<WorkspaceHint[]> {
    try {
      const res = await orca.host.call('workspace.list', {})
      return (res.workspaces ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        path: w.path,
        branch: w.branch,
        hostId: w.hostId
      }))
    } catch {
      return []
    }
  }

  async function ensureWorkspaceContext(): Promise<WorkspaceContextPayload | null> {
    if (hasWorkspaceContext) {
      return currentWorkspaceContext
    }
    try {
      const ctx = await orca.host.call('workspace.readContext', {})
      if (ctx && typeof ctx === 'object') {
        currentWorkspaceContext = {
          workspaceId: ctx.workspaceId ?? null,
          branch: ctx.branch ?? null,
          displayName: ctx.displayName ?? null,
          terminals: Array.isArray(ctx.terminals) ? ctx.terminals : []
        }
        hasWorkspaceContext = true
      }
    } catch {
      // workspace.readContext may be unavailable in non-desktop hosts or tests without a mock
    }
    return currentWorkspaceContext
  }

  async function attachAnchorAndEnforceBudget(
    snapshot: ObserverSnapshot,
    preloadedWorkspaces?: readonly WorkspaceHint[]
  ): Promise<ObserverSnapshot> {
    const [workspaces, ctx] = await Promise.all([
      preloadedWorkspaces ? Promise.resolve(preloadedWorkspaces) : fetchWorkspaces(),
      ensureWorkspaceContext()
    ])
    const anchor = resolveWorkspaceAnchor(snapshot, workspaces, ctx)
    return enforceSnapshotBudget({
      ...snapshot,
      anchor
    })
  }

  async function ensureSeenNotificationsLoaded(): Promise<void> {
    if (seenKeysLoaded) return
    seenKeysLoaded = true
    try {
      const stored = (await orca.storage.get(NOTIFIED_STORAGE_KEY)) as
        | { seenKeys?: unknown }
        | null
        | undefined
      const keys = Array.isArray(stored?.seenKeys)
        ? stored.seenKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
        : []
      seenNotificationKeys = keys.slice(-MAX_PERSISTED_NOTIFICATION_KEYS)
      seenNotificationSet = new Set(seenNotificationKeys)
    } catch {
      seenNotificationKeys = []
      seenNotificationSet = new Set()
    }
  }

  async function persistSeenNotifications(): Promise<void> {
    if (seenNotificationKeys.length > MAX_PERSISTED_NOTIFICATION_KEYS) {
      seenNotificationKeys = seenNotificationKeys.slice(-MAX_PERSISTED_NOTIFICATION_KEYS)
      seenNotificationSet = new Set(seenNotificationKeys)
    }
    try {
      await orca.storage.set(NOTIFIED_STORAGE_KEY, {
        seenKeys: seenNotificationKeys
      })
    } catch {
      // Ignore storage write failures cleanly
    }
  }

  function evaluateNotifications(snapshot: ObserverSnapshot): Promise<void> {
    const run = async () => {
      if (disposed) return
      await ensureSeenNotificationsLoaded()

      const sourceKey = snapshotSourceKey(snapshot)
      const items = collectNotifiableAttention(snapshot)
      let dirty = false

      // On startup, plugin reload, or source switch: prime current keys without replaying history.
      if (primedSourceKey !== sourceKey) {
        primedSourceKey = sourceKey
        for (const item of items) {
          if (!seenNotificationSet.has(item.key)) {
            seenNotificationSet.add(item.key)
            seenNotificationKeys.push(item.key)
            dirty = true
          }
        }
        if (dirty) {
          await persistSeenNotifications()
        }
        return
      }

      const newlyAppearing: NotifiableItem[] = []
      for (const item of items) {
        if (!seenNotificationSet.has(item.key)) {
          seenNotificationSet.add(item.key)
          seenNotificationKeys.push(item.key)
          dirty = true
          newlyAppearing.push(item)
        }
      }

      if (dirty) {
        await persistSeenNotifications()
      }

      if (!settings.notifyOnAttention || newlyAppearing.length === 0) {
        return
      }

      for (const item of newlyAppearing.slice(0, MAX_NOTIFICATIONS_PER_TICK)) {
        if (disposed) return
        try {
          await orca.host.call('notifications.show', {
            title: item.title,
            body: item.body
          })
        } catch (err) {
          orca.log(`Swarm Radar notification skipped: ${String(err)}`)
        }
      }
    }

    notificationChain = notificationChain.then(run, run)
    return notificationChain
  }

  async function pushStatusBar(
    sb: { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; tooltip: string }
  ): Promise<void> {
    const key = `${sb.text}|${sb.tone}|${sb.tooltip}`
    if (key === lastStatusBarKey) {
      return
    }
    lastStatusBarKey = key
    try {
      await orca.host.call('statusBar.update', {
        id: 'summary',
        text: sb.text,
        tone: sb.tone,
        tooltip: sb.tooltip
      })
    } catch {
      // statusBar.update is desktop-only; ignore cleanly in non-desktop hosts
    }
  }

  function postSnapshot(snapshot: ObserverSnapshot): void {
    if (disposed) {
      return
    }
    try {
      orca.panels.post('radar.updated', enforceSnapshotBudget(snapshot))
    } catch {
      // ignore panel post failures if no panels open
    }
  }

  function postLocate(payload: LocatePayload): void {
    if (disposed) return
    try {
      orca.panels.post('radar.locate', toStrictJson(payload))
    } catch {
      // ignore if no panels open
    }
  }

  async function focusTarget(input: {
    workspacePath?: string
    workspaceId?: string
    terminalId?: string
  }): Promise<{ focused: boolean; reason?: string }> {
    if (input.terminalId) {
      try {
        const res = await orca.host.call('terminal.focus', { terminalId: input.terminalId })
        if (res.focused) {
          return toStrictJson({ focused: true })
        }
      } catch {
        // Fall through to workspace.open when terminal is gone or on another host
      }
    }

    let workspaceId: string | undefined
    if (input.workspaceId || input.workspacePath) {
      const workspaces = await fetchWorkspaces()
      workspaceId = resolveCrossHostWorkspaceId(input, workspaces) ?? input.workspaceId
    }

    if (workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        return toStrictJson({ focused: true })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return toStrictJson({ focused: false, reason: msg })
      }
    }

    return toStrictJson({
      focused: false,
      reason: input.workspacePath
        ? `No open Orca workspace matched ${input.workspacePath}`
        : 'No focusable workspace or terminal target for this item.'
    })
  }

  function ensureSse(endpoint: string | null): void {
    if (disposed || hooks?.disableSse || !endpoint) {
      if (sseHandle) {
        try {
          sseHandle.close()
        } catch {
          // ignore
        }
        sseHandle = null
      }
      sseEndpoint = null
      return
    }

    if (sseHandle && sseEndpoint === endpoint) {
      return
    }

    if (sseHandle) {
      try {
        sseHandle.close()
      } catch {
        // ignore
      }
      sseHandle = null
    }

    sseEndpoint = endpoint
    const connector = hooks?.connectRemoteEvents ?? connectRemoteEvents
    sseHandle = connector(endpoint, {
      onSnapshot: (remoteSnap, ep) => {
        if (disposed || sseEndpoint !== ep) {
          return
        }
        lastSsePushMs = nowMs()
        void (async () => {
          const decorated = await attachAnchorAndEnforceBudget(
            decorateRemoteSnapshot(remoteSnap, ep)
          )
          if (disposed || sseEndpoint !== ep) return
          latestSnapshot = decorated
          activeSourceMode = 'remote'
          activeRemoteEndpoint = ep
          await pushStatusBar(decorated.statusBar)
          await evaluateNotifications(decorated)
          postSnapshot(decorated)
        })()
      },
      onError: (msg, ep) => {
        if (!disposed) {
          orca.log(`Remote SSE (${formatRemoteEndpointLabel(ep)}): ${msg}`)
        }
      }
    })
  }

  async function collectLocalSnapshot(options: {
    includeArchive?: boolean
    signal?: AbortSignal
  }): Promise<{ snapshot: ObserverSnapshot; workspaces: WorkspaceHint[] }> {
    const enableProbe = settings.enableRuntimeSocketProbe === true
    const resolved = hooks?.resolveRuntime
      ? await hooks.resolveRuntime({ enableRuntimeSocketProbe: enableProbe })
      : await resolveOrcaUserDataPath({
          pluginDir: getPluginDir(),
          enableRuntimeSocketProbe: enableProbe
        })
    cachedUserDataPath = resolved.userDataPath
    cachedRuntime = enableProbe ? resolved.runtime : null

    const [swarmRes, orchRes, workspaces] = await Promise.all([
      hooks?.collectSwarms
        ? hooks.collectSwarms({
            userDataPath: cachedUserDataPath,
            extraAgyRoots: settings.extraAgyRoots
          })
        : collectSwarms({
            userDataPath: cachedUserDataPath,
            extraAgyRoots: settings.extraAgyRoots
          }),
      hooks?.collectOrchestration
        ? hooks.collectOrchestration({
            userDataPath: cachedUserDataPath,
            runtime: enableProbe ? (cachedRuntime?.metadata ?? null) : null,
            enableRuntimeSocketProbe: enableProbe,
            signal: options.signal
          })
        : collectOrchestration({
            userDataPath: cachedUserDataPath,
            runtime: enableProbe ? (cachedRuntime?.metadata ?? null) : null,
            enableRuntimeSocketProbe: enableProbe,
            signal: options.signal
          }),
      fetchWorkspaces()
    ])

    lastRawSwarms = swarmRes.swarms

    const snapshot = toStrictJson({
      ...distillSnapshot({
        nowMs: nowMs(),
        stallThresholdMin: settings.stallThresholdMin,
        activeWindowHours: settings.activeWindowHours,
        includeArchive: options.includeArchive,
        swarms: swarmRes.swarms,
        orchestration: orchRes,
        workspaces,
        extraWarnings: swarmRes.warnings
      }),
      source: { mode: 'local' as const }
    })

    return { snapshot, workspaces }
  }

  async function refresh(options: {
    includeArchive?: boolean
    forceRefresh?: boolean
    broadcast?: boolean
    signal?: AbortSignal
  } = {}): Promise<ObserverSnapshot> {
    if (!options.forceRefresh && inflight) {
      return inflight
    }

    const work = (async (): Promise<ObserverSnapshot> => {
      await loadSettings()
      const remoteFetcher = hooks?.fetchRemoteSnapshot ?? fetchRemoteSnapshot
      let snapshot: ObserverSnapshot
      let preloadedWorkspaces: WorkspaceHint[] | undefined

      if (settings.sourceMode === 'local') {
        ensureSse(null)
        activeSourceMode = 'local'
        activeRemoteEndpoint = null
        const local = await collectLocalSnapshot({
          includeArchive: options.includeArchive,
          signal: options.signal
        })
        snapshot = local.snapshot
        preloadedWorkspaces = local.workspaces
      } else if (settings.sourceMode === 'remote') {
        if (!canUseRemote(settings.remoteApiUrl)) {
          ensureSse(null)
          activeSourceMode = 'remote'
          activeRemoteEndpoint = null
          snapshot = buildRemoteOfflineSnapshot({
            nowMs: nowMs(),
            rawUrl: settings.remoteApiUrl,
            error: 'No remote API URL configured.',
            warnings: []
          })
        } else {
          const res = await remoteFetcher(settings.remoteApiUrl, {
            includeArchive: options.includeArchive,
            forceRefresh: options.forceRefresh,
            signal: options.signal
          })
          if (res.ok) {
            activeSourceMode = 'remote'
            activeRemoteEndpoint = res.endpoint
            snapshot = decorateRemoteSnapshot(res.data, res.endpoint, res.warnings)
            ensureSse(res.endpoint)
          } else {
            ensureSse(null)
            activeSourceMode = 'remote'
            activeRemoteEndpoint = null
            snapshot = buildRemoteOfflineSnapshot({
              nowMs: nowMs(),
              rawUrl: settings.remoteApiUrl,
              error: res.error,
              warnings: res.warnings
            })
          }
        }
      } else {
        // Auto mode: prefer local when active swarms or active orchestration runs exist,
        // or when remoteApiUrl is empty (local-only with zero remote attempts or offline errors).
        const local = await collectLocalSnapshot({
          includeArchive: options.includeArchive,
          signal: options.signal
        })
        preloadedWorkspaces = local.workspaces
        const hasLocalActivity =
          local.snapshot.swarms.length > 0 || local.snapshot.orchestrationRuns.length > 0

        if (hasLocalActivity || !canUseRemote(settings.remoteApiUrl)) {
          ensureSse(null)
          activeSourceMode = 'local'
          activeRemoteEndpoint = null
          snapshot = local.snapshot
        } else {
          const res = await remoteFetcher(settings.remoteApiUrl, {
            includeArchive: options.includeArchive,
            forceRefresh: options.forceRefresh,
            signal: options.signal
          })
          if (res.ok) {
            activeSourceMode = 'remote'
            activeRemoteEndpoint = res.endpoint
            snapshot = decorateRemoteSnapshot(res.data, res.endpoint, res.warnings)
            ensureSse(res.endpoint)
          } else {
            ensureSse(null)
            activeSourceMode = 'local'
            activeRemoteEndpoint = null
            const fallbackNote = `Remote fallback unavailable (${res.error}); showing local state.`
            snapshot = toStrictJson({
              ...local.snapshot,
              warnings: dedupeStrings([
                ...local.snapshot.warnings,
                ...res.warnings.filter((w) => w !== res.error),
                fallbackNote
              ]),
              source: { mode: 'local' as const }
            })
          }
        }
      }

      snapshot = await attachAnchorAndEnforceBudget(snapshot, preloadedWorkspaces)
      latestSnapshot = snapshot
      await pushStatusBar(snapshot.statusBar)
      await evaluateNotifications(snapshot)

      if (options.broadcast !== false && !disposed) {
        postSnapshot(snapshot)
      }
      return snapshot
    })()

    inflight = work
    try {
      return await work
    } finally {
      if (inflight === work) {
        inflight = null
      }
    }
  }

  function scheduleRefresh(): void {
    if (disposed || debounceTimer !== null) {
      return
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!disposed) {
        void refresh({ broadcast: true })
      }
    }, DEFAULT_REFRESH_DEBOUNCE_MS)
  }

  function restartPolling(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (disposed || hooks?.disablePolling) {
      return
    }
    const intervalMs = Math.max(1000, settings.pollIntervalSec * 1000)
    pollTimer = setInterval(() => {
      if (disposed) {
        return
      }
      // In remote-only mode with a live SSE stream pushing recent updates, avoid redundant polling
      if (
        settings.sourceMode === 'remote' &&
        sseHandle !== null &&
        sseEndpoint !== null &&
        lastSsePushMs > 0 &&
        nowMs() - lastSsePushMs < Math.max(15_000, intervalMs * 5)
      ) {
        return
      }
      void refresh({ broadcast: true })
    }, intervalMs)
  }

  // --- Panel Request Handlers ---
  disposables.push(
    orca.panels.handle('radar.snapshot', async (input, { signal }) => {
      const force = Boolean(input?.forceRefresh)
      const includeArchive = Boolean(input?.includeArchive)
      if (!force && !includeArchive && latestSnapshot) {
        const ageMs = nowMs() - latestSnapshot.generatedAtMs
        if (ageMs < 1000) {
          return enforceSnapshotBudget(latestSnapshot)
        }
      }
      return enforceSnapshotBudget(
        await refresh({ includeArchive, forceRefresh: force, broadcast: false, signal })
      )
    })
  )

  disposables.push(
    orca.panels.handle('radar.swarmMemberDetail', async (input, { signal }): Promise<SwarmMemberDetail> => {
      if (!latestSnapshot) {
        await refresh({ broadcast: false, signal })
      }
      if (activeSourceMode === 'remote' || latestSnapshot?.source?.mode === 'remote') {
        const targetUrls = activeRemoteEndpoint || settings.remoteApiUrl
        const remoteReader = hooks?.fetchRemoteSwarmMemberDetail ?? fetchRemoteSwarmMemberDetail
        const res = await remoteReader(targetUrls, {
          swarmKey: input.swarmKey,
          memberName: input.memberName,
          signal
        })
        if (res.ok) {
          return toStrictJson(res.data)
        }
        return toStrictJson({
          swarmKey: input.swarmKey,
          memberName: input.memberName,
          conversationId: '',
          status: 'IDLE',
          model: '—',
          steps: [],
          warning: `Remote member detail unavailable: ${res.error}`
        })
      }

      const swarm = latestSnapshot?.swarms.find((s) => s.swarmKey === input.swarmKey)
      const rawSwarm = lastRawSwarms.find((s) => s.swarmKey === input.swarmKey)
      const member = swarm?.members.find((m) => m.name === input.memberName)
      if (!swarm || !member) {
        return toStrictJson({
          swarmKey: input.swarmKey,
          memberName: input.memberName,
          conversationId: '',
          status: 'IDLE',
          model: '—',
          steps: [],
          warning: `Member "${input.memberName}" was not found in the active swarm snapshot.`
        })
      }

      const appDataDir = rawSwarm?.appDataDir ?? swarm.appDataDir
      const reader = hooks?.readSwarmMemberTranscript ?? readSwarmMemberTranscript
      const res = await reader(appDataDir, member.conversationId, 15)
      const detail: SwarmMemberDetail = {
        swarmKey: swarm.swarmKey,
        memberName: member.name,
        conversationId: member.conversationId,
        status: member.status,
        model: member.model,
        steps: res.steps
      }
      if (res.warning) {
        detail.warning = res.warning
      }
      return toStrictJson(detail)
    })
  )

  disposables.push(
    orca.panels.handle('radar.orchDispatchDetail', async (input, { signal }): Promise<OrchDispatchDetail> => {
      if (!latestSnapshot) {
        await loadSettings()
        if (settings.sourceMode !== 'local') {
          await refresh({ broadcast: false, signal })
        }
      }
      if (activeSourceMode === 'remote' || latestSnapshot?.source?.mode === 'remote') {
        const targetUrls = activeRemoteEndpoint || settings.remoteApiUrl
        const remoteReader = hooks?.fetchRemoteOrchDispatchDetail ?? fetchRemoteOrchDispatchDetail
        const res = await remoteReader(targetUrls, {
          dispatchId: input.dispatchId,
          signal
        })
        if (res.ok) {
          return toStrictJson(res.data)
        }
        return toStrictJson({
          dispatchId: input.dispatchId,
          source: 'none',
          lines: [],
          truncated: false,
          warning: `Remote dispatch detail unavailable: ${res.error}`
        })
      }

      const enableProbe = settings.enableRuntimeSocketProbe === true
      if (!enableProbe) {
        cachedRuntime = null
      }
      if (!cachedUserDataPath || (enableProbe && !cachedRuntime)) {
        const resolved = hooks?.resolveRuntime
          ? await hooks.resolveRuntime({ enableRuntimeSocketProbe: enableProbe })
          : await resolveOrcaUserDataPath({
              pluginDir: getPluginDir(),
              enableRuntimeSocketProbe: enableProbe
            })
        cachedUserDataPath = resolved.userDataPath
        cachedRuntime = enableProbe ? resolved.runtime : null
      }
      const reader = hooks?.readOrchDispatchDetail ?? readOrchDispatchDetail
      return toStrictJson(
        await reader(input.dispatchId, {
          userDataPath: cachedUserDataPath,
          runtime: enableProbe ? (cachedRuntime?.metadata ?? null) : null,
          enableRuntimeSocketProbe: enableProbe,
          signal
        })
      )
    })
  )

  disposables.push(
    orca.panels.handle('radar.focusTarget', async (input) => focusTarget(input))
  )

  // --- Contributed Commands ---
  disposables.push(
    orca.commands.register('swarm-radar.refresh', async (_args, { signal }) => {
      const snap = await refresh({ forceRefresh: true, broadcast: true, signal })
      return `Swarm Radar refreshed: ${snap.statusBar.text}`
    })
  )

  disposables.push(
    orca.commands.register('swarm-radar.locateWorkspace', async (_args, { signal }) => {
      const snap = latestSnapshot
        ? await attachAnchorAndEnforceBudget(latestSnapshot)
        : await refresh({ forceRefresh: true, broadcast: false, signal })
      latestSnapshot = snap
      postSnapshot(snap)

      const anchor = snap.anchor
      if (!anchor) {
        return 'Current workspace does not match any active Swarm member or Orchestration worker.'
      }

      postLocate({
        kind: anchor.kind,
        ...(anchor.swarmKey ? { swarmKey: anchor.swarmKey } : {}),
        ...(anchor.memberName ? { memberName: anchor.memberName } : {}),
        ...(anchor.runId ? { runId: anchor.runId } : {}),
        ...(anchor.taskId ? { taskId: anchor.taskId } : {}),
        label: anchor.label
      })

      const scope = anchor.swarmTitle || anchor.runObjective || ''
      return scope
        ? `Located current workspace: ${anchor.label} (${anchor.status}) in ${scope}`
        : `Located current workspace: ${anchor.label} (${anchor.status})`
    })
  )

  disposables.push(
    orca.commands.register('swarm-radar.nextAttention', async (_args, { signal }) => {
      const snap = latestSnapshot ?? (await refresh({ forceRefresh: true, broadcast: true, signal }))
      const queue = collectAttentionQueue(snap)
      if (queue.length === 0) {
        lastAttentionId = null
        await pushStatusBar({
          text: 'No items need attention',
          tone: 'neutral',
          tooltip: 'Swarm Radar: no pending decision gates, failures, or stalls.'
        })
        return 'No items need attention'
      }

      const prevIdx = lastAttentionId ? queue.findIndex((item) => item.id === lastAttentionId) : -1
      const nextIdx = (prevIdx + 1) % queue.length
      const chosen = queue[nextIdx]
      lastAttentionId = chosen.id

      const locate = attentionLocatePayload(chosen)
      if (locate) {
        postLocate(locate)
      }

      let focused = false
      if (chosen.focus) {
        const res = await focusTarget(chosen.focus)
        focused = res.focused
      }

      const position = `${nextIdx + 1}/${queue.length}`
      const prefix = focused ? `Focused (${position})` : `Attention (${position})`
      return `${prefix}: ${chosen.title}`
    })
  )

  // --- Orca Events ---
  disposables.push(orca.events.on('agent.status.changed', () => scheduleRefresh()))
  disposables.push(
    orca.events.on('workspace.changed', (payload) => {
      const ctx = payload?.context ?? null
      hasWorkspaceContext = true
      currentWorkspaceContext = ctx
        ? {
            workspaceId: ctx.workspaceId ?? null,
            branch: ctx.branch ?? null,
            displayName: ctx.displayName ?? null,
            terminals: Array.isArray(ctx.terminals) ? ctx.terminals : []
          }
        : null

      if (latestSnapshot) {
        void (async () => {
          if (disposed || !latestSnapshot) return
          const updated = await attachAnchorAndEnforceBudget(latestSnapshot)
          if (disposed) return
          latestSnapshot = updated
          postSnapshot(updated)
        })()
      }
      scheduleRefresh()
    })
  )
  disposables.push(orca.events.on('workspace.created', () => scheduleRefresh()))
  disposables.push(orca.events.on('workspace.removed', () => scheduleRefresh()))

  // --- Settings Changes ---
  disposables.push(
    orca.settings.onDidChange(() => {
      void loadSettings().then(() => {
        if (!settings.enableRuntimeSocketProbe) {
          cachedRuntime = null
        }
        ensureSse(null)
        restartPolling()
        void refresh({ forceRefresh: true, broadcast: true })
      })
    })
  )

  // Initial refresh + polling setup
  void loadSettings().then(() => {
    restartPolling()
    if (!hooks?.disablePolling) {
      void refresh({ broadcast: true })
    }
  })

  activeStop = () => {
    disposed = true
    ensureSse(null)
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // ignore
      }
    }
    disposables.length = 0
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
