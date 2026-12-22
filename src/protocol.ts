// Shared protocol contract & distilled snapshot types for Swarm Radar.
// Imported by the worker, the native components panel, and the HTML map panel.

export type AlertSeverity = 'danger' | 'warning'
export type AlertSource = 'swarm' | 'orchestration'
export type AlertKind =
  | 'decision_gate'
  | 'dispatch_failed'
  | 'provider_failure'
  | 'worker_stalled'
  | 'member_killed'
  | 'member_error'
  | 'member_stalled'
  | 'member_lag'

export interface FocusTarget {
  workspaceId?: string
  workspacePath?: string
  terminalId?: string
  label?: string
}

export interface AlertItem {
  id: string
  severity: AlertSeverity
  source: AlertSource
  kind: AlertKind
  title: string
  detail: string
  atMs: number | null
  swarmKey?: string
  memberName?: string
  runId?: string
  dispatchId?: string
  gateId?: string
  focus?: FocusTarget
}

export type SwarmMemberStatus = 'RUNNING' | 'IDLE' | 'STALLED' | 'KILLED' | 'ERROR'

export interface SwarmMemberView {
  name: string
  conversationId: string
  role: string
  addedBy: string | null
  model: string
  rawModel: string
  status: SwarmMemberStatus
  lastActivityMs: number | null
  unreadLag: number
  lastReadSeq: number
  stepCount: number
  latestUpdate: string
  threadId: string | null
  workspacePath: string | null
  focus?: FocusTarget
}

export interface SwarmThreadGroup {
  id: string
  title: string
  goal: string
  memberNames: string[]
}

export interface SwarmBoardPost {
  seq: number
  agent: string
  timeMs: number | null
  preview: string
  text: string
  mentions: string[]
  kind: string | null
}

export interface SwarmMentionEdge {
  from: string
  to: string
  count: number
  lastSeq: number
}

export interface SwarmSummary {
  swarmKey: string
  swarmId: string
  title: string
  goalLine: string
  appDataDir: string
  createdAtMs: number | null
  lastActivityMs: number | null
  maxBoardSeq: number
  active: boolean
  counts: {
    working: number
    waiting: number
    alert: number
    killed: number
    total: number
  }
  threads: SwarmThreadGroup[]
  members: SwarmMemberView[]
  recentPosts: SwarmBoardPost[]
  mentionEdges: SwarmMentionEdge[]
}

export interface SwarmArchiveItem {
  swarmKey: string
  swarmId: string
  title: string
  goalLine: string
  lastActivityMs: number | null
  memberCount: number
  maxBoardSeq: number
}

export type OrchTaskStatus =
  | 'pending'
  | 'ready'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'blocked'

export interface OrchItemView {
  taskId: string
  dispatchId: string | null
  parentTaskId: string | null
  deps: string[]
  title: string
  status: OrchTaskStatus
  dispatchStatus: string | null
  presence: string | null
  stalled: boolean
  model: string | null
  assignee: string | null
  note: string
  failure: string | null
  startedAtMs: number | null
  updatedAtMs: number | null
  durationSec: number | null
  depth: number
  focus?: FocusTarget
}

export interface OrchGateView {
  id: string
  runId: string
  taskId: string
  question: string
  options: string[]
  status: string
  createdAtMs: number | null
}

export interface OrchMessageView {
  id: string
  runId: string
  type: string
  priority: string
  from: string
  to: string
  subject: string
  preview: string
  body: string
  createdAtMs: number | null
}

export interface OrchRunSummary {
  runId: string
  objective: string
  updatedAtMs: number | null
  active: boolean
  counts: {
    active: number
    blocked: number
    failed: number
    done: number
    gates: number
    total: number
  }
  items: OrchItemView[]
  gates: OrchGateView[]
  messages: OrchMessageView[]
}

export interface OrchArchiveItem {
  runId: string
  objective: string
  updatedAtMs: number | null
  doneCount: number
  failedCount: number
  totalCount: number
}

export interface StatusBarSummary {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}

export interface SnapshotSource {
  mode: 'local' | 'remote'
  endpoint?: string
}

export type AnchorMatchKind = 'workspace_id' | 'terminal_id' | 'path_exact' | 'path_prefix'

export interface WorkspaceAnchor {
  kind: 'swarm_member' | 'orch_item'
  label: string
  status: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  summary: string
  workspaceId?: string
  workspaceName?: string
  workspacePath?: string
  matchedBy: AnchorMatchKind
  swarmKey?: string
  swarmTitle?: string
  memberName?: string
  runId?: string
  runObjective?: string
  taskId?: string
  dispatchId?: string | null
  focus?: FocusTarget
}

export interface LocatePayload {
  kind: 'swarm_member' | 'orch_item'
  swarmKey?: string
  memberName?: string
  runId?: string
  taskId?: string
  label?: string
}

export interface ObserverSnapshot {
  generatedAtMs: number
  warnings: string[]
  alerts: AlertItem[]
  swarms: SwarmSummary[]
  archivedSwarms: SwarmArchiveItem[]
  orchestrationRuns: OrchRunSummary[]
  archivedRuns: OrchArchiveItem[]
  recentMessages: OrchMessageView[]
  counts: {
    swarmWorking: number
    swarmTotal: number
    orchActive: number
    orchRunsActive: number
    alertsDanger: number
    alertsWarning: number
    alertsTotal: number
  }
  statusBar: StatusBarSummary
  source?: SnapshotSource
  anchor?: WorkspaceAnchor | null
  truncated: boolean
}

export interface TranscriptStepView {
  stepIndex: number
  timeMs: number | null
  kind: 'tool' | 'assistant' | 'system'
  title: string
  detail: string
}

export interface SwarmMemberDetail {
  swarmKey: string
  memberName: string
  conversationId: string
  status: SwarmMemberStatus
  model: string
  steps: TranscriptStepView[]
  warning?: string
}

export interface OrchDispatchDetail {
  dispatchId: string
  source: 'runtime' | 'archive' | 'none'
  lines: string[]
  truncated: boolean
  warning?: string
}

export type RadarSourceMode = 'auto' | 'remote' | 'local'

export interface RadarSettings {
  sourceMode: RadarSourceMode
  remoteApiUrl: string
  extraAgyRoots: string
  notifyOnAttention: boolean
  stallThresholdMin: number
  activeWindowHours: number
  pollIntervalSec: number
  enableRuntimeSocketProbe: boolean
}

declare module 'orca' {
  interface PluginRequests {
    'radar.snapshot': {
      input: { includeArchive?: boolean; forceRefresh?: boolean } | undefined
      output: ObserverSnapshot
    }
    'radar.swarmMemberDetail': {
      input: { swarmKey: string; memberName: string }
      output: SwarmMemberDetail
    }
    'radar.orchDispatchDetail': {
      input: { dispatchId: string }
      output: OrchDispatchDetail
    }
    'radar.focusTarget': {
      input: { workspacePath?: string; workspaceId?: string; terminalId?: string }
      output: { focused: boolean; reason?: string }
    }
  }

  interface PluginPanelEvents {
    'radar.updated': ObserverSnapshot
    'radar.locate': LocatePayload
  }
}
