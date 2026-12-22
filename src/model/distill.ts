import { toStrictJson } from './json.ts'
import {
  normalizeCrossHostPath,
  pathCompareKey,
  resolveCrossHostWorkspaceId,
  type WorkspaceHint
} from './workspace.ts'
import type { RawOrchData, RawOrchDispatch, RawOrchTask } from '../collectors/orchestration.ts'
import type { RawSwarmData, RawSwarmMember } from '../collectors/swarm.ts'
import type {
  AlertItem,
  FocusTarget,
  ObserverSnapshot,
  OrchArchiveItem,
  OrchGateView,
  OrchItemView,
  OrchMessageView,
  OrchRunSummary,
  OrchTaskStatus,
  StatusBarSummary,
  SwarmArchiveItem,
  SwarmBoardPost,
  SwarmMemberStatus,
  SwarmMemberView,
  SwarmMentionEdge,
  SwarmSummary,
  SwarmThreadGroup
} from '../protocol.ts'

export { type WorkspaceHint }

export const SNAPSHOT_BUDGET_BYTES = 240 * 1024

export interface DistillInput {
  nowMs: number
  stallThresholdMin: number
  activeWindowHours: number
  includeArchive?: boolean
  swarms: RawSwarmData[]
  orchestration: RawOrchData
  workspaces?: WorkspaceHint[]
  extraWarnings?: string[]
}

export function shortenModelName(raw: string): string {
  if (!raw) {
    return '—'
  }
  let name = raw.trim()
  // Strip provider prefixes like `openai/` or `anthropic/`
  if (name.includes('/')) {
    name = name.slice(name.lastIndexOf('/') + 1)
  }
  // Remove context brackets like `[1m]` or suffixes like `-worker-agy`, `-agy`, date stamps `-20250929`
  name = name
    .replace(/\[[^\]]+\]/g, '')
    .replace(/-worker-agy$/i, '')
    .replace(/-agy$/i, '')
    .replace(/-\d{8}$/, '')
    .trim()
  return name.length > 26 ? `${name.slice(0, 25)}…` : name || '—'
}

export function shortenHandle(handle: string | null): string | null {
  if (!handle) {
    return null
  }
  const clean = handle
    .replace(/^orca_session_id:/, 'session:')
    .replace(/^structworker_/, 'worker:')
  return clean.length > 18 ? `${clean.slice(0, 14)}…` : clean
}

export function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) {
    return clean
  }
  return `${Array.from(clean).slice(0, Math.max(1, maxLen - 1)).join('')}…`
}

function twoLinePreview(text: string, maxLen = 170): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2)
  const joined = lines.join(' — ')
  return truncateText(joined, maxLen)
}

function resultSummary(raw: string | null | undefined): string {
  if (!raw?.trimStart().startsWith('{')) return raw || ''
  try {
    const report = JSON.parse(raw)
    for (const value of [report.subject, report.summary, report.message, report.error, report.body, report.outcome]) {
      if (typeof value === 'string' && value.trim()) return value
    }
    return ''
  } catch {
    return raw
  }
}

function matchWorkspaceForPaths(
  paths: readonly string[],
  workspaces: readonly WorkspaceHint[]
): FocusTarget | undefined {
  if (paths.length === 0) {
    return undefined
  }
  for (const p of paths) {
    const matchedId = resolveCrossHostWorkspaceId({ workspacePath: p }, workspaces)
    if (matchedId) {
      const ws = workspaces.find((w) => w.id === matchedId)
      if (ws) {
        return { workspaceId: ws.id, workspacePath: ws.path, label: ws.name }
      }
    }
    const normKey = pathCompareKey(p)
    const exact = workspaces.find((w) => pathCompareKey(w.path) === normKey)
    if (exact) {
      return { workspaceId: exact.id, workspacePath: exact.path, label: exact.name }
    }
  }
  const firstNorm = normalizeCrossHostPath(paths[0])
  return { workspacePath: firstNorm, label: firstNorm.split('/').pop() || firstNorm }
}

function resolveMemberStatus(
  member: RawSwarmMember,
  lastActivityMs: number | null,
  nowMs: number,
  stallThresholdMs: number
): SwarmMemberStatus {
  if (member.killed || member.summaryKilled) {
    return 'KILLED'
  }
  const summaryUpper = member.summaryStatus.toUpperCase()
  if (summaryUpper.includes('ERROR') || summaryUpper.includes('FAIL')) {
    return 'ERROR'
  }
  const isRunning =
    summaryUpper === 'CASCADE_RUN_STATUS_RUNNING' ||
    member.notFullyIdle ||
    (!member.summaryStatus &&
      (member.wakeMode === 'working' || member.phase.toUpperCase() === 'RUNNING'))
  if (isRunning) {
    if (lastActivityMs !== null && nowMs - lastActivityMs > stallThresholdMs) {
      return 'STALLED'
    }
    return 'RUNNING'
  }
  return 'IDLE'
}

function buildSwarmThreads(
  swarm: RawSwarmData,
  memberViews: readonly SwarmMemberView[]
): SwarmThreadGroup[] {
  const memberByName = new Map(memberViews.map((m) => [m.name, m]))
  const planThreads = swarm.plan?.threads ?? []

  if (planThreads.length > 0) {
    const ownerToThread = new Map<string, string>()
    const threadMap = new Map<string, SwarmThreadGroup>()

    for (const pt of planThreads) {
      threadMap.set(pt.id, {
        id: pt.id,
        title: pt.title,
        goal: pt.goal,
        memberNames: []
      })
      for (const taskLead of pt.tasks) {
        ownerToThread.set(taskLead, pt.id)
      }
    }

    const resolveThreadId = (name: string, depth = 0): string | null => {
      if (depth > 8) {
        return null
      }
      const direct = ownerToThread.get(name)
      if (direct) {
        return direct
      }
      const m = memberByName.get(name)
      if (m?.addedBy) {
        const parentThread = resolveThreadId(m.addedBy, depth + 1)
        if (parentThread) {
          ownerToThread.set(name, parentThread)
          return parentThread
        }
      }
      return null
    }

    const unassigned: string[] = []
    for (const m of memberViews) {
      const tid = resolveThreadId(m.name)
      if (tid) {
        m.threadId = tid
        threadMap.get(tid)?.memberNames.push(m.name)
      } else {
        unassigned.push(m.name)
      }
    }

    const groups: SwarmThreadGroup[] = []
    if (unassigned.length > 0) {
      groups.push({
        id: '_coordination',
        title: 'Coordination',
        goal: swarm.plan?.goalLine || '',
        memberNames: unassigned
      })
    }
    for (const group of threadMap.values()) {
      if (group.memberNames.length > 0) {
        groups.push(group)
      }
    }
    return groups
  }

  // Fallback: group by `added_by` hierarchy
  const byParent = new Map<string, string[]>()
  for (const m of memberViews) {
    const parent = m.addedBy || 'root'
    const list = byParent.get(parent) ?? []
    list.push(m.name)
    byParent.set(parent, list)
  }

  return [...byParent.entries()].map(([parent, names]) => ({
    id: `by:${parent}`,
    title: parent === 'root' ? 'Coordinators & Root' : `Under @${parent}`,
    goal: '',
    memberNames: names
  }))
}

function normalizeTaskStatus(raw: string): OrchTaskStatus {
  switch (raw) {
    case 'pending':
    case 'ready':
    case 'dispatched':
    case 'completed':
    case 'failed':
    case 'blocked':
      return raw
    default:
      return 'pending'
  }
}

function maxTimestamp(...values: (number | null | undefined)[]): number | null {
  let best: number | null = null
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      if (best === null || v > best) {
        best = v
      }
    }
  }
  return best
}

function buildStatusBar(counts: ObserverSnapshot['counts']): StatusBarSummary {
  const parts: string[] = []
  if (counts.swarmTotal > 0) {
    parts.push(`Swarm ${counts.swarmWorking}/${counts.swarmTotal}`)
  }
  if (counts.orchActive > 0 || counts.orchRunsActive > 0) {
    parts.push(`Orch ${counts.orchActive}`)
  }
  if (counts.alertsTotal > 0) {
    parts.push(`!${counts.alertsTotal}`)
  }

  const text = parts.length > 0 ? parts.join(' · ') : 'Radar quiet'
  const tone: StatusBarSummary['tone'] =
    counts.alertsDanger > 0
      ? 'danger'
      : counts.alertsWarning > 0
        ? 'warning'
        : counts.swarmWorking > 0 || counts.orchActive > 0
          ? 'accent'
          : 'neutral'

  const tooltip =
    parts.length > 0
      ? `Swarm Radar: ${counts.swarmWorking} running / ${counts.swarmTotal} swarm members, ${counts.orchActive} active orchestration items (${counts.orchRunsActive} runs), ${counts.alertsDanger} critical & ${counts.alertsWarning} warning alerts. Click to refresh.`
      : 'Swarm Radar: no active swarms, orchestration runs, or alerts. Click to refresh.'

  return { text, tone, tooltip }
}

export function snapshotUtf8Bytes(value: unknown): number {
  const str = JSON.stringify(value) ?? ''
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(str, 'utf8')
  }
  return new TextEncoder().encode(str).length
}

/**
 * Deterministically trims a snapshot so its UTF-8 JSON payload stays strictly
 * below `maxBytes` (default 240 KiB, safely under Orca's 512 KiB IPC limit).
 * Preserves active decision gates, alerts, active swarms/runs structure, and
 * the current-workspace anchor before trimming older posts, archives, and previews.
 */
export function enforceSnapshotBudget(
  input: ObserverSnapshot,
  maxBytes = SNAPSHOT_BUDGET_BYTES
): ObserverSnapshot {
  const snapshot = toStrictJson(input)
  if (snapshotUtf8Bytes(snapshot) < maxBytes) {
    return snapshot
  }

  snapshot.truncated = true
  const anchoredSwarmKey = snapshot.anchor?.swarmKey
  const anchoredRunId = snapshot.anchor?.runId
  const anchoredMemberName = snapshot.anchor?.memberName
  const anchoredTaskId = snapshot.anchor?.taskId

  // Pass 1: drop completed orchestration tasks (except gate-referenced or anchored ones)
  for (const run of snapshot.orchestrationRuns) {
    run.items = run.items.filter(
      (item) =>
        item.status !== 'completed' ||
        item.taskId === anchoredTaskId ||
        run.gates.some((gate) => gate.taskId === item.taskId)
    )
  }
  if (snapshotUtf8Bytes(snapshot) < maxBytes) return snapshot

  // Pass 2: trim long text bodies on board posts & messages
  for (const s of snapshot.swarms) {
    for (const p of s.recentPosts) {
      p.text = truncateText(p.text, 480)
      p.preview = truncateText(p.preview, 140)
    }
  }
  for (const r of snapshot.orchestrationRuns) {
    for (const m of r.messages) {
      m.body = truncateText(m.body, 360)
      m.preview = truncateText(m.preview, 140)
    }
  }
  for (const m of snapshot.recentMessages) {
    m.body = truncateText(m.body, 360)
    m.preview = truncateText(m.preview, 140)
  }
  if (snapshotUtf8Bytes(snapshot) < maxBytes) return snapshot

  // Pass 3: progressively trim archive items, older board posts, and older messages
  snapshot.archivedRuns = snapshot.archivedRuns.slice(0, 15).map((r) => ({
    ...r,
    objective: truncateText(r.objective, 90)
  }))
  snapshot.archivedSwarms = snapshot.archivedSwarms.slice(0, 15).map((s) => ({
    ...s,
    title: truncateText(s.title, 80),
    goalLine: truncateText(s.goalLine, 90)
  }))
  snapshot.recentMessages = snapshot.recentMessages.slice(0, 10)
  for (const r of snapshot.orchestrationRuns) {
    r.messages = r.messages.slice(0, 4)
  }
  for (const s of snapshot.swarms) {
    s.recentPosts = s.recentPosts.slice(0, 3).map((p) => ({
      ...p,
      text: truncateText(p.text, 220),
      preview: truncateText(p.preview, 120)
    }))
  }
  if (snapshotUtf8Bytes(snapshot) < maxBytes) return snapshot

  // Pass 4: drop archive lists, older board posts/messages, and shorten non-critical previews
  snapshot.archivedRuns = []
  snapshot.archivedSwarms = []
  snapshot.recentMessages = snapshot.recentMessages.slice(0, 5).map((m) => ({
    ...m,
    body: truncateText(m.body, 140),
    preview: truncateText(m.preview, 100)
  }))
  for (const s of snapshot.swarms) {
    s.recentPosts = s.recentPosts.slice(0, 1).map((p) => ({
      ...p,
      text: truncateText(p.text, 140),
      preview: truncateText(p.preview, 100)
    }))
    s.mentionEdges = s.mentionEdges.slice(0, 20)
    for (const m of s.members) {
      m.latestUpdate = truncateText(m.latestUpdate, 90)
    }
  }
  for (const r of snapshot.orchestrationRuns) {
    r.messages = r.messages.slice(0, 2).map((m) => ({
      ...m,
      body: truncateText(m.body, 140),
      preview: truncateText(m.preview, 100)
    }))
    for (const item of r.items) {
      item.title = truncateText(item.title, 120)
      item.note = truncateText(item.note, 140)
      if (item.failure) item.failure = truncateText(item.failure, 160)
    }
  }
  if (snapshotUtf8Bytes(snapshot) < maxBytes) return snapshot

  // Pass 5: clear remaining messages/posts/edges and trim non-gate items & warning alerts
  snapshot.recentMessages = []
  for (const s of snapshot.swarms) {
    s.recentPosts = []
    s.mentionEdges = []
    s.goalLine = truncateText(s.goalLine, 80)
  }
  for (const r of snapshot.orchestrationRuns) {
    r.messages = []
    const gateTasks = new Set(r.gates.map((g) => g.taskId))
    const prioritized = r.items.filter(
      (item) =>
        item.taskId === anchoredTaskId ||
        gateTasks.has(item.taskId) ||
        item.status === 'failed' ||
        item.status === 'blocked' ||
        item.stalled
    )
    const rest = r.items.filter((item) => !prioritized.includes(item))
    r.items = [...prioritized, ...rest].slice(0, 24)
  }
  if (snapshot.alerts.length > 40) {
    const gates = snapshot.alerts.filter((a) => a.kind === 'decision_gate')
    const others = snapshot.alerts.filter((a) => a.kind !== 'decision_gate')
    snapshot.alerts = [...gates, ...others.slice(0, Math.max(0, 40 - gates.length))]
  }
  if (snapshotUtf8Bytes(snapshot) < maxBytes) return snapshot

  // Pass 6 (hard floor): deterministically shrink large swarm member lists, alerts,
  // and oldest non-anchored runs/swarms until strictly below maxBytes.
  for (const s of snapshot.swarms) {
    if (s.members.length > 16) {
      const keep = s.members.filter(
        (m) =>
          m.name === anchoredMemberName ||
          m.role === 'coordinator' ||
          m.status === 'ERROR' ||
          m.status === 'STALLED' ||
          m.status === 'RUNNING'
      )
      const rest = s.members.filter((m) => !keep.includes(m))
      s.members = [...keep, ...rest].slice(0, 16)
    }
    s.threads = s.threads.slice(0, 4)
  }
  for (const r of snapshot.orchestrationRuns) {
    const gateTasks = new Set(r.gates.map((g) => g.taskId))
    if (r.items.length > 10) {
      const keep = r.items.filter(
        (it) => it.taskId === anchoredTaskId || gateTasks.has(it.taskId) || it.status === 'failed'
      )
      const rest = r.items.filter((it) => !keep.includes(it))
      r.items = [...keep, ...rest].slice(0, 10)
    }
  }
  if (snapshotUtf8Bytes(snapshot) < maxBytes) return snapshot

  // Drop oldest non-anchored swarms/runs while preserving active decision gates & anchor
  while (snapshotUtf8Bytes(snapshot) >= maxBytes && snapshot.swarms.length > 1) {
    const dropIdx = [...snapshot.swarms]
      .reverse()
      .findIndex((s) => s.swarmKey !== anchoredSwarmKey)
    if (dropIdx === -1) break
    snapshot.swarms.splice(snapshot.swarms.length - 1 - dropIdx, 1)
  }
  while (snapshotUtf8Bytes(snapshot) >= maxBytes && snapshot.orchestrationRuns.length > 1) {
    const dropIdx = [...snapshot.orchestrationRuns]
      .reverse()
      .findIndex((r) => r.runId !== anchoredRunId && r.gates.length === 0)
    if (dropIdx === -1) break
    snapshot.orchestrationRuns.splice(snapshot.orchestrationRuns.length - 1 - dropIdx, 1)
  }
  while (snapshotUtf8Bytes(snapshot) >= maxBytes && snapshot.alerts.length > 10) {
    const dropIdx = [...snapshot.alerts]
      .reverse()
      .findIndex((a) => a.kind !== 'decision_gate')
    if (dropIdx === -1) break
    snapshot.alerts.splice(snapshot.alerts.length - 1 - dropIdx, 1)
  }
  if (snapshotUtf8Bytes(snapshot) >= maxBytes) {
    for (const a of snapshot.alerts) {
      a.title = truncateText(a.title, 70)
      a.detail = truncateText(a.detail, 90)
    }
    for (const r of snapshot.orchestrationRuns) {
      r.items = r.items.slice(0, 4)
    }
    for (const s of snapshot.swarms) {
      s.members = s.members.slice(0, 6)
    }
    snapshot.warnings = snapshot.warnings.slice(0, 3).map((w) => truncateText(w, 100))
  }

  return snapshot
}

function computeMemberUnreadLag(
  member: RawSwarmMember,
  status: SwarmMemberStatus,
  raw: RawSwarmData
): { unreadLag: number; lastRelevantSeq: number } {
  if (status === 'KILLED') {
    return { unreadLag: 0, lastRelevantSeq: member.lastReadSeq || 0 }
  }
  const lastRead = member.lastReadSeq || 0
  const memberLower = member.name.toLowerCase()
  const mentionsOnly = member.wakeMode.toLowerCase() === 'mentions' && member.role !== 'coordinator'

  if (mentionsOnly) {
    // Members parked with `wake_mode: "mentions"` only wake when explicitly @mentioned or @all.
    // Unrelated chatter on other tracks must not trigger false unread-lag warnings.
    let count = 0
    let lastMentionSeq = lastRead
    for (const entry of raw.boardEntries) {
      if (entry.seq <= lastRead || entry.agent.toLowerCase() === memberLower) {
        continue
      }
      const isAll = /(?:^|[\s(`[])@all\b/i.test(entry.text)
      if (isAll || entry.mentions.includes(memberLower)) {
        count += 1
        if (entry.seq > lastMentionSeq) {
          lastMentionSeq = entry.seq
        }
      }
    }
    return { unreadLag: count, lastRelevantSeq: lastMentionSeq }
  }

  // Non-mentions members (`working`, `anything`, `all`, coordinator) track all board updates.
  if (raw.boardEntries.length > 0) {
    let count = 0
    let maxOtherSeq = lastRead
    for (const entry of raw.boardEntries) {
      if (entry.seq > lastRead && entry.agent.toLowerCase() !== memberLower) {
        count += 1
        if (entry.seq > maxOtherSeq) {
          maxOtherSeq = entry.seq
        }
      }
    }
    // If board.jsonl was tail-sliced and maxBoardSeq is ahead of our tail entries, preserve delta.
    const rawDelta = Math.max(0, raw.maxBoardSeq - lastRead)
    const unreadLag = Math.max(count, rawDelta > 0 && count === 0 && maxOtherSeq === lastRead ? 0 : count)
    return { unreadLag, lastRelevantSeq: Math.max(maxOtherSeq, lastRead) }
  }

  return {
    unreadLag: Math.max(0, raw.maxBoardSeq - lastRead),
    lastRelevantSeq: raw.maxBoardSeq
  }
}

export function distillSnapshot(input: DistillInput): ObserverSnapshot {
  const nowMs = input.nowMs
  const stallThresholdMs = Math.max(1, input.stallThresholdMin) * 60_000
  const activeWindowMs = Math.max(1, input.activeWindowHours) * 3_600_000
  const workspaces = input.workspaces ?? []
  const warnings = [
    ...(input.extraWarnings ?? []),
    ...input.orchestration.warnings
  ]

  const alerts: AlertItem[] = []
  const activeSwarms: SwarmSummary[] = []
  const archivedSwarms: SwarmArchiveItem[] = []

  // --- 1. Distill AGY /swarm ---
  for (const raw of input.swarms) {
    const latestPostByAgent = new Map<string, { seq: number; timeMs: number | null; text: string }>()
    const edgeMap = new Map<string, SwarmMentionEdge>()
    const memberNames = new Map(raw.members.map(member => [member.name.toLowerCase(), member.name]))

    for (const entry of raw.boardEntries) {
      const prev = latestPostByAgent.get(entry.agent)
      if (!prev || entry.seq >= prev.seq) {
        latestPostByAgent.set(entry.agent, {
          seq: entry.seq,
          timeMs: entry.timeMs,
          text: entry.text
        })
      }
      for (const mention of entry.mentions) {
        const target = memberNames.get(mention.toLowerCase()) ?? mention
        if (target === entry.agent) {
          continue
        }
        const key = `${entry.agent}->${target}`
        const existing = edgeMap.get(key)
        if (existing) {
          existing.count += 1
          existing.lastSeq = Math.max(existing.lastSeq, entry.seq)
        } else {
          edgeMap.set(key, { from: entry.agent, to: target, count: 1, lastSeq: entry.seq })
        }
      }
    }

    const memberViews: SwarmMemberView[] = raw.members.map((m) => {
      const latestPost = latestPostByAgent.get(m.name)
      const lastActivityMs = maxTimestamp(m.lastModifiedMs, latestPost?.timeMs)
      const status = resolveMemberStatus(m, lastActivityMs, nowMs, stallThresholdMs)
      const { unreadLag } = computeMemberUnreadLag(m, status, raw)
      const planTask = raw.plan?.tasks[m.name] ?? ''
      const latestUpdate = latestPost
        ? truncateText(latestPost.text, 120)
        : planTask
          ? truncateText(planTask, 120)
          : m.summaryTitle
            ? truncateText(m.summaryTitle, 120)
            : 'No board post yet'
      const focus = matchWorkspaceForPaths(m.workspacePaths, workspaces)

      const view: SwarmMemberView = {
        name: m.name,
        conversationId: m.conversationId,
        role: m.role,
        addedBy: m.addedBy,
        model: shortenModelName(m.model),
        rawModel: m.model,
        status,
        lastActivityMs,
        unreadLag,
        lastReadSeq: m.lastReadSeq,
        stepCount: m.stepCount,
        latestUpdate,
        threadId: null,
        workspacePath: m.workspacePaths[0] ?? null
      }
      if (focus) {
        view.focus = focus
      }
      return view
    })

    // Sort members: coordinator first, then by status priority (ERROR/STALLED/RUNNING/IDLE/KILLED), then name
    const statusOrder: Record<SwarmMemberStatus, number> = {
      ERROR: 0,
      STALLED: 1,
      RUNNING: 2,
      IDLE: 3,
      KILLED: 4
    }
    memberViews.sort((a, b) => {
      if (a.role === 'coordinator' && b.role !== 'coordinator') return -1
      if (b.role === 'coordinator' && a.role !== 'coordinator') return 1
      if (statusOrder[a.status] !== statusOrder[b.status]) {
        return statusOrder[a.status] - statusOrder[b.status]
      }
      return a.name.localeCompare(b.name)
    })

    const lastBoardTime = raw.boardEntries.reduce<number | null>(
      (acc, e) => maxTimestamp(acc, e.timeMs),
      null
    )
    const lastMemberTime = memberViews.reduce<number | null>(
      (acc, m) => maxTimestamp(acc, m.lastActivityMs),
      null
    )
    const swarmLastActivityMs = maxTimestamp(
      lastMemberTime,
      lastBoardTime,
      raw.dirMtimeMs,
      raw.createdAtMs
    )
    const hasRunning = memberViews.some((m) => m.status === 'RUNNING')
    const isActive =
      hasRunning ||
      (swarmLastActivityMs !== null && nowMs - swarmLastActivityMs <= activeWindowMs)

    if (!isActive) {
      archivedSwarms.push({
        swarmKey: raw.swarmKey,
        swarmId: raw.swarmId,
        title: raw.title,
        goalLine: truncateText(raw.plan?.goalLine || raw.plan?.goalTitle || '', 120),
        lastActivityMs: swarmLastActivityMs,
        memberCount: memberViews.length,
        maxBoardSeq: raw.maxBoardSeq
      })
      continue
    }

    const threads = buildSwarmThreads(raw, memberViews)
    let working = 0
    let waiting = 0
    let alertCount = 0
    let killed = 0

    for (const m of memberViews) {
      if (m.status === 'RUNNING') working += 1
      else if (m.status === 'IDLE') waiting += 1
      else if (m.status === 'KILLED') killed += 1

      if (m.status === 'ERROR') {
        alertCount += 1
        const alert: AlertItem = {
          id: `swarm:err:${raw.swarmId}:${m.name}`,
          severity: 'danger',
          source: 'swarm',
          kind: 'member_error',
          title: `@${m.name} errored`,
          detail: `${raw.title} — conversation reported error status`,
          atMs: m.lastActivityMs,
          swarmKey: raw.swarmKey,
          memberName: m.name
        }
        if (m.focus) alert.focus = m.focus
        alerts.push(alert)
      } else if (m.status === 'STALLED') {
        alertCount += 1
        const mins = m.lastActivityMs ? Math.round((nowMs - m.lastActivityMs) / 60_000) : input.stallThresholdMin
        const alert: AlertItem = {
          id: `swarm:stall:${raw.swarmId}:${m.name}`,
          severity: 'warning',
          source: 'swarm',
          kind: 'member_stalled',
          title: `@${m.name} stalled (${mins}m)`,
          detail: `${raw.title} — RUNNING with no activity for ${mins}m`,
          atMs: m.lastActivityMs,
          swarmKey: raw.swarmKey,
          memberName: m.name
        }
        if (m.focus) alert.focus = m.focus
        alerts.push(alert)
      } else if (m.status === 'KILLED') {
        alertCount += 1
        const alert: AlertItem = {
          id: `swarm:killed:${raw.swarmId}:${m.name}`,
          severity: 'warning',
          source: 'swarm',
          kind: 'member_killed',
          title: `@${m.name} killed`,
          detail: `${raw.title} — member is terminated`,
          atMs: m.lastActivityMs,
          swarmKey: raw.swarmKey,
          memberName: m.name
        }
        if (m.focus) alert.focus = m.focus
        alerts.push(alert)
      }

      if (m.unreadLag > 0 && m.status !== 'KILLED') {
        if (m.status !== 'ERROR' && m.status !== 'STALLED') {
          alertCount += 1
        }
        const alert: AlertItem = {
          id: `swarm:lag:${raw.swarmId}:${m.name}`,
          severity: 'warning',
          source: 'swarm',
          kind: 'member_lag',
          title: `@${m.name} unread lag +${m.unreadLag}`,
          detail: `${raw.title} — read #${m.lastReadSeq} of #${raw.maxBoardSeq}`,
          atMs: m.lastActivityMs ?? lastBoardTime,
          swarmKey: raw.swarmKey,
          memberName: m.name
        }
        if (m.focus) alert.focus = m.focus
        alerts.push(alert)
      }
    }

    const recentPosts: SwarmBoardPost[] = raw.boardEntries
      .slice(-5)
      .reverse()
      .map((e) => ({
        seq: e.seq,
        agent: e.agent,
        timeMs: e.timeMs,
        preview: twoLinePreview(e.text),
        text: e.text.length > 2400 ? `${e.text.slice(0, 2399)}…` : e.text,
        mentions: e.mentions,
        kind: e.kind
      }))

    const memberNameSet = new Set(memberViews.map((m) => m.name))
    const mentionEdges = [...edgeMap.values()]
      .filter((e) => memberNameSet.has(e.from) && memberNameSet.has(e.to))
      .sort((a, b) => b.count - a.count)
      .slice(0, 60)

    activeSwarms.push({
      swarmKey: raw.swarmKey,
      swarmId: raw.swarmId,
      title: raw.title,
      goalLine: truncateText(raw.plan?.goalLine || raw.plan?.goalTitle || '', 150),
      appDataDir: raw.appDataDir,
      createdAtMs: raw.createdAtMs,
      lastActivityMs: swarmLastActivityMs,
      maxBoardSeq: raw.maxBoardSeq,
      active: true,
      counts: {
        working,
        waiting,
        alert: alertCount,
        killed,
        total: memberViews.length
      },
      threads,
      members: memberViews,
      recentPosts,
      mentionEdges
    })
  }

  activeSwarms.sort((a, b) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0))
  archivedSwarms.sort((a, b) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0))

  // --- 2. Distill Orca Orchestration ---
  const orch = input.orchestration
  const tasksByRun = new Map<string, RawOrchTask[]>()
  for (const t of orch.tasks) {
    const list = tasksByRun.get(t.runId) ?? []
    list.push(t)
    tasksByRun.set(t.runId, list)
  }

  const latestDispatchByTask = new Map<string, RawOrchDispatch>()
  const dispatchesByRun = new Map<string, RawOrchDispatch[]>()
  for (const d of orch.dispatches) {
    const rList = dispatchesByRun.get(d.runId) ?? []
    rList.push(d)
    dispatchesByRun.set(d.runId, rList)

    const existing = latestDispatchByTask.get(d.taskId)
    const dTime = maxTimestamp(d.dispatchedAtMs, d.createdAtMs) ?? 0
    const eTime = existing ? maxTimestamp(existing.dispatchedAtMs, existing.createdAtMs) ?? 0 : -1
    if (!existing || dTime >= eTime) {
      latestDispatchByTask.set(d.taskId, d)
    }
  }

  const gatesByRun = new Map<string, OrchGateView[]>()
  for (const g of orch.gates) {
    const gv: OrchGateView = {
      id: g.id,
      runId: g.runId,
      taskId: g.taskId,
      question: truncateText(g.question, 220),
      options: g.options,
      status: g.status,
      createdAtMs: g.createdAtMs
    }
    const list = gatesByRun.get(g.runId) ?? []
    list.push(gv)
    gatesByRun.set(g.runId, list)

    if (g.status === 'pending') {
      alerts.push({
        id: `orch:gate:${g.id}`,
        severity: 'danger',
        source: 'orchestration',
        kind: 'decision_gate',
        title: `Decision gate awaiting answer`,
        detail: truncateText(g.question, 160),
        atMs: g.createdAtMs,
        runId: g.runId,
        gateId: g.id
      })
    }
  }

  const messagesByRun = new Map<string, OrchMessageView[]>()
  const recentMessages: OrchMessageView[] = []
  for (const m of orch.messages) {
    const mv: OrchMessageView = {
      id: m.id,
      runId: m.runId,
      type: m.type,
      priority: m.priority,
      from: shortenHandle(m.fromHandle) || m.fromHandle,
      to: shortenHandle(m.toHandle) || m.toHandle,
      subject: truncateText(m.subject || `(${m.type})`, 120),
      preview: twoLinePreview(m.body || m.subject, 160),
      body: m.body.length > 2000 ? `${m.body.slice(0, 1999)}…` : m.body,
      createdAtMs: m.createdAtMs
    }
    const list = messagesByRun.get(m.runId) ?? []
    if (list.length < 6) {
      list.push(mv)
      messagesByRun.set(m.runId, list)
    }
    if (recentMessages.length < 15) {
      recentMessages.push(mv)
    }
  }

  const activeRuns: OrchRunSummary[] = []
  const archivedRuns: OrchArchiveItem[] = []
  const workspaceById = new Map(workspaces.map((w) => [w.id, w]))

  for (const run of orch.runs) {
    const runTasks = tasksByRun.get(run.id) ?? []
    const runGates = (gatesByRun.get(run.id) ?? []).filter((g) => g.status === 'pending')
    const runDispatches = dispatchesByRun.get(run.id) ?? []

    let activeCount = 0
    let blockedCount = 0
    let failedCount = 0
    let doneCount = 0
    let runLatestMs = run.updatedAtMs ?? run.createdAtMs
    let hasRecentOrLivePendingWork = false

    for (const d of runDispatches) {
      runLatestMs = maxTimestamp(
        runLatestMs,
        d.progressUpdatedAtMs,
        d.presenceUpdatedAtMs,
        d.workerUpdatedAtMs,
        d.dispatchedAtMs,
        d.completedAtMs
      )
    }
    for (const t of runTasks) {
      runLatestMs = maxTimestamp(runLatestMs, t.completedAtMs, t.createdAtMs)
      const st = normalizeTaskStatus(t.status)
      if (st === 'completed') {
        doneCount += 1
        continue
      }
      if (st === 'blocked') blockedCount += 1
      else if (st === 'failed') failedCount += 1
      else activeCount += 1

      const d = latestDispatchByTask.get(t.id)
      const itemTs = maxTimestamp(
        d?.progressUpdatedAtMs,
        d?.presenceUpdatedAtMs,
        d?.workerUpdatedAtMs,
        d?.lastHeartbeatAtMs,
        d?.dispatchedAtMs,
        t.createdAtMs
      )
      if (itemTs !== null && nowMs - itemTs <= activeWindowMs) {
        hasRecentOrLivePendingWork = true
      }
    }

    const isActiveRun = runGates.length > 0 || hasRecentOrLivePendingWork

    if (!isActiveRun) {
      archivedRuns.push({
        runId: run.id,
        objective: truncateText(run.objective, 120),
        updatedAtMs: runLatestMs,
        doneCount,
        failedCount,
        totalCount: runTasks.length
      })
      continue
    }

    const items: OrchItemView[] = []
    for (const t of runTasks) {
      const status = normalizeTaskStatus(t.status)
      const completed = status === 'completed'
      const d = latestDispatchByTask.get(t.id)
      const updatedAtMs = maxTimestamp(
        t.completedAtMs,
        d?.completedAtMs,
        d?.progressUpdatedAtMs,
        d?.presenceUpdatedAtMs,
        d?.workerUpdatedAtMs,
        d?.lastHeartbeatAtMs,
        d?.dispatchedAtMs,
        t.createdAtMs
      )
      const startedAtMs = d?.dispatchedAtMs ?? d?.createdAtMs ?? t.createdAtMs
      const endMs = t.completedAtMs ?? d?.completedAtMs ?? (completed ? null : nowMs)
      const durationSec =
        startedAtMs !== null && endMs !== null ? Math.max(0, Math.round((endMs - startedAtMs) / 1000)) : null

      const failure = completed ? null : (
        resultSummary(d?.lastFailure) ||
        resultSummary(d?.workerLastError) ||
        (d?.status === 'circuit_broken' ? 'circuit_broken' : null) ||
        (d?.dockState === 'failed' ? resultSummary(d.dockReason) || 'provider failed' : null) ||
        (d?.status === 'failed' || d?.workerState === 'failed' ? resultSummary(d.terminationReason) || 'Dispatch failed' : null)
      )

      const isWorking =
        d?.presence === 'working' ||
        (status === 'dispatched' && d?.status === 'dispatched' && d?.presence !== 'resting' && d?.presence !== 'gone')
      const activityRef = maxTimestamp(
        d?.progressUpdatedAtMs,
        d?.presenceUpdatedAtMs,
        d?.lastHeartbeatAtMs,
        d?.dispatchedAtMs
      )
      const stalled = Boolean(
        !completed && isWorking && activityRef !== null && nowMs - activityRef > stallThresholdMs
      )

      const result = resultSummary(t.result)
      const note = truncateText((completed && result) || resultSummary(d?.progressNote) || failure || result, 400)

      let focus: FocusTarget | undefined
      if (d?.worktreeId || d?.agentTerminalHandle) {
        const ws = d.worktreeId ? workspaceById.get(d.worktreeId) : undefined
        const built: FocusTarget = {
          label: ws?.name || d.worktreeId || 'terminal'
        }
        if (d.worktreeId) built.workspaceId = d.worktreeId
        if (ws?.path) built.workspacePath = ws.path
        if (d.agentTerminalHandle) built.terminalId = d.agentTerminalHandle
        focus = built
      }

      const itemView: OrchItemView = {
        taskId: t.id,
        dispatchId: d?.id ?? null,
        parentTaskId: t.parentId,
        deps: t.deps,
        title: truncateText(t.title, 180),
        status,
        dispatchStatus: d?.status ?? null,
        presence: d?.presence ?? null,
        stalled,
        model: d?.dockModel ? shortenModelName(d.dockModel) : null,
        assignee: shortenHandle(d?.assigneeHandle ?? null),
        note,
        failure: failure ? truncateText(failure, 400) : null,
        startedAtMs,
        updatedAtMs,
        durationSec,
        depth: d?.depth ?? 1
      }
      if (focus) {
        itemView.focus = focus
      }
      items.push(itemView)
      if (completed) continue

      const itemWithinWindow = updatedAtMs !== null && nowMs - updatedAtMs <= activeWindowMs
      const intentionallyStopped =
        failure === 'stopped' && status !== 'failed' && d?.terminationReason !== 'error'
      const isFailedDispatch =
        status === 'failed' ||
        d?.status === 'failed' ||
        d?.status === 'circuit_broken' ||
        d?.workerState === 'failed'

      if (isFailedDispatch && itemWithinWindow && !intentionallyStopped) {
        const alert: AlertItem = {
          id: `orch:fail:${d?.id ?? t.id}`,
          severity: 'danger',
          source: 'orchestration',
          kind: 'dispatch_failed',
          title: `Dispatch failed: ${truncateText(t.title, 60)}`,
          detail: itemView.failure || `Run: ${truncateText(run.objective, 80)}`,
          atMs: updatedAtMs,
          runId: run.id
        }
        if (d?.id) alert.dispatchId = d.id
        if (focus) alert.focus = focus
        alerts.push(alert)
      } else if (stalled && itemWithinWindow) {
        const mins = activityRef ? Math.round((nowMs - activityRef) / 60_000) : input.stallThresholdMin
        const alert: AlertItem = {
          id: `orch:stall:${d?.id ?? t.id}`,
          severity: 'warning',
          source: 'orchestration',
          kind: 'worker_stalled',
          title: `Worker stalled (${mins}m): ${truncateText(t.title, 56)}`,
          detail: note || `No progress update for ${mins}m`,
          atMs: activityRef,
          runId: run.id
        }
        if (d?.id) alert.dispatchId = d.id
        if (focus) alert.focus = focus
        alerts.push(alert)
      }
    }

    // Order active items: failed -> blocked -> stalled -> dispatched -> ready -> pending
    const itemPriority = (item: OrchItemView): number => {
      if (item.status === 'completed') return 6
      if (item.status === 'failed' || item.failure) return 0
      if (item.status === 'blocked') return 1
      if (item.stalled) return 2
      if (item.status === 'dispatched') return 3
      if (item.status === 'ready') return 4
      return 5
    }
    items.sort((a, b) => {
      const pa = itemPriority(a)
      const pb = itemPriority(b)
      if (pa !== pb) return pa - pb
      return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)
    })

    activeRuns.push({
      runId: run.id,
      objective: truncateText(run.objective, 140),
      updatedAtMs: runLatestMs,
      active: true,
      counts: {
        active: activeCount,
        blocked: blockedCount,
        failed: failedCount,
        done: doneCount,
        gates: runGates.length,
        total: runTasks.length
      },
      items,
      gates: runGates,
      messages: messagesByRun.get(run.id) ?? []
    })
  }

  // Recent non-command provider failures within the active window (capped so they don't flood the strip).
  // `kind === 'command'` entries are ordinary failed shell commands from unrelated chats, not worker dispatches.
  let recentPfCount = 0
  for (const pf of orch.providerFailures) {
    if (recentPfCount >= 5) {
      break
    }
    if (pf.kind === 'command') {
      continue
    }
    if (pf.changedAtMs !== null && nowMs - pf.changedAtMs <= activeWindowMs) {
      recentPfCount += 1
      alerts.push({
        id: `orch:pf:${pf.id}`,
        severity: 'warning',
        source: 'orchestration',
        kind: 'provider_failure',
        title: `Provider error: ${truncateText(pf.title, 60)}`,
        detail: truncateText(pf.reason || 'failed', 120),
        atMs: pf.changedAtMs
      })
    }
  }

  activeRuns.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
  archivedRuns.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))

  // Deduplicate & sort alerts: danger before warning, then newest first
  const seenAlerts = new Set<string>()
  const dedupAlerts = alerts.filter((a) => {
    if (seenAlerts.has(a.id)) {
      return false
    }
    seenAlerts.add(a.id)
    return true
  })
  dedupAlerts.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'danger' ? -1 : 1
    }
    return (b.atMs ?? 0) - (a.atMs ?? 0)
  })

  const swarmWorking = activeSwarms.reduce((sum, s) => sum + s.counts.working, 0)
  const swarmTotal = activeSwarms.reduce((sum, s) => sum + s.counts.total, 0)
  const orchActive = activeRuns.reduce(
    (sum, r) => sum + r.counts.active + r.counts.blocked + r.counts.gates,
    0
  )
  const alertsDanger = dedupAlerts.filter((a) => a.severity === 'danger').length
  const alertsWarning = dedupAlerts.filter((a) => a.severity === 'warning').length

  const counts: ObserverSnapshot['counts'] = {
    swarmWorking,
    swarmTotal,
    orchActive,
    orchRunsActive: activeRuns.length,
    alertsDanger,
    alertsWarning,
    alertsTotal: dedupAlerts.length
  }

  const snapshot: ObserverSnapshot = {
    generatedAtMs: nowMs,
    warnings: [...new Set(warnings)].slice(0, 10),
    alerts: dedupAlerts,
    swarms: activeSwarms,
    archivedSwarms: input.includeArchive ? archivedSwarms : archivedSwarms.slice(0, 25),
    orchestrationRuns: activeRuns,
    archivedRuns: input.includeArchive ? archivedRuns : archivedRuns.slice(0, 25),
    recentMessages,
    counts,
    statusBar: buildStatusBar(counts),
    truncated: false
  }

  return enforceSnapshotBudget(snapshot)
}
