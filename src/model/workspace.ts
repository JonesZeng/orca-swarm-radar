// Pure cross-platform workspace matching, current-workspace anchoring,
// and attention-triage ordering helpers for Swarm Radar.

import type {
  AlertItem,
  AnchorMatchKind,
  FocusTarget,
  ObserverSnapshot,
  OrchItemView,
  OrchRunSummary,
  SwarmMemberView,
  SwarmSummary,
  WorkspaceAnchor
} from '../protocol.ts'

export interface WorkspaceHint {
  id: string
  name: string
  path: string
  branch?: string | null
  hostId?: string | null
}

export interface WorkspaceContextPayload {
  workspaceId?: string | null
  branch?: string | null
  displayName?: string | null
  path?: string | null
  workspacePath?: string | null
  terminals?: readonly { id: string; title?: string }[]
}

export interface AttentionTarget {
  id: string
  tier: 0 | 1 | 2 // 0 = pending decision gate, 1 = failure/error, 2 = stall
  kind: AlertItem['kind']
  title: string
  detail: string
  atMs: number | null
  swarmKey?: string
  memberName?: string
  runId?: string
  taskId?: string
  dispatchId?: string | null
  gateId?: string
  focus?: FocusTarget
}

/** Normalize a POSIX or Windows path for stable cross-platform comparisons. */
export function normalizeCrossHostPath(input: string): string {
  let p = String(input || '').trim()
  if (!p) return ''
  p = p.replace(/\\/g, '/')
  const isUnc = p.startsWith('//')
  p = p.replace(/\/{2,}/g, '/')
  if (isUnc) p = `/${p}`
  if (p.length > 1 && p.endsWith('/')) {
    p = p.replace(/\/+$/g, '')
    if (/^[A-Za-z]:$/.test(p)) p += '/'
    if (!p) p = '/'
  }
  return p
}

export function pathCompareKey(input: string): string {
  const norm = normalizeCrossHostPath(input)
  return /^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm
}

function isAbsoluteCrossPlatformPath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)
}

/** Extract the normalized path suffix from cross-host IDs like `runtime:dev::/repo/app` or `ssh:box::C:/work`. */
export function extractWorkspaceIdPathSuffix(id: string | null | undefined): string | null {
  const raw = String(id || '').trim()
  const sepIdx = raw.lastIndexOf('::')
  if (sepIdx === -1) return null
  const suffix = raw.slice(sepIdx + 2).trim()
  if (!suffix || !isAbsoluteCrossPlatformPath(suffix)) return null
  return normalizeCrossHostPath(suffix)
}

function pathPrefixMatchLen(candidatePath: string, containerPath: string): number {
  const candKey = pathCompareKey(candidatePath)
  const contKey = pathCompareKey(containerPath)
  if (!candKey || !contKey) return -1
  if (candKey === contKey) return contKey.length
  const prefix = contKey === '/' ? '/' : `${contKey}/`
  return candKey.startsWith(prefix) ? contKey.length : -1
}

function findLongestPrefixWorkspace(
  targetPath: string,
  workspaces: readonly WorkspaceHint[]
): WorkspaceHint | undefined {
  let best: WorkspaceHint | undefined
  let bestLen = -1
  for (const w of workspaces) {
    const wPath = normalizeCrossHostPath(w.path)
    if (!wPath) continue
    const matchLen = pathPrefixMatchLen(targetPath, wPath)
    if (matchLen > bestLen && pathCompareKey(targetPath) !== pathCompareKey(wPath)) {
      best = w
      bestLen = matchLen
    }
  }
  return best
}

/**
 * Matches a focus target against Orca's cross-host `workspace.list` rows
 * (`local`, `runtime:...`, `ssh:...`) by exact workspaceId, `::<path>` suffix,
 * normalized path, or longest-prefix containment.
 */
export function resolveCrossHostWorkspaceId(
  input: { workspaceId?: string; workspacePath?: string },
  workspaces: readonly WorkspaceHint[]
): string | undefined {
  if (input.workspaceId) {
    const exactId = workspaces.find((w) => w.id === input.workspaceId)
    if (exactId) return exactId.id
  }

  const idSuffix = input.workspaceId ? extractWorkspaceIdPathSuffix(input.workspaceId) : null
  if (idSuffix) {
    const suffixKey = pathCompareKey(idSuffix)
    const exactSuffix = workspaces.find((w) => {
      const wSuffix = extractWorkspaceIdPathSuffix(w.id)
      const wPath = normalizeCrossHostPath(w.path)
      return (
        (wSuffix !== null && pathCompareKey(wSuffix) === suffixKey) ||
        (wPath.length > 0 && pathCompareKey(wPath) === suffixKey)
      )
    })
    if (exactSuffix) return exactSuffix.id
    const prefixSuffix = findLongestPrefixWorkspace(idSuffix, workspaces)
    if (prefixSuffix) return prefixSuffix.id
  }

  if (input.workspacePath) {
    const normPath = normalizeCrossHostPath(input.workspacePath)
    const targetKey = pathCompareKey(normPath)
    if (targetKey) {
      const exactPath = workspaces.find((w) => {
        const wPath = normalizeCrossHostPath(w.path)
        const wSuffix = extractWorkspaceIdPathSuffix(w.id)
        return (
          (wPath.length > 0 && pathCompareKey(wPath) === targetKey) ||
          (wSuffix !== null && pathCompareKey(wSuffix) === targetKey)
        )
      })
      if (exactPath) return exactPath.id
      const prefixPath = findLongestPrefixWorkspace(normPath, workspaces)
      if (prefixPath) return prefixPath.id
    }
  }

  return undefined
}

interface CandidateMatch {
  score: number
  tieRank: number
  matchedBy: AnchorMatchKind
  anchor: WorkspaceAnchor
}

function scoreTargetAgainstCurrentWorkspace(
  target: { workspaceId?: string | null; workspacePath?: string | null; terminalId?: string | null },
  current: {
    workspaceIds: ReadonlySet<string>
    workspacePathKeys: readonly string[]
    workspacePaths: readonly string[]
    terminalIds: ReadonlySet<string>
  }
): { score: number; matchedBy: AnchorMatchKind } | null {
  let bestScore = 0
  let matchedBy: AnchorMatchKind = 'path_prefix'

  if (target.workspaceId && current.workspaceIds.has(target.workspaceId)) {
    bestScore = 130
    matchedBy = 'workspace_id'
  }

  if (target.terminalId && current.terminalIds.has(target.terminalId) && bestScore < 126) {
    bestScore = 126
    matchedBy = 'terminal_id'
  }

  const candidatePaths: string[] = []
  if (target.workspacePath) {
    const norm = normalizeCrossHostPath(target.workspacePath)
    if (norm) candidatePaths.push(norm)
  }
  if (target.workspaceId) {
    const suffix = extractWorkspaceIdPathSuffix(target.workspaceId)
    if (suffix && !candidatePaths.includes(suffix)) candidatePaths.push(suffix)
  }

  for (const candPath of candidatePaths) {
    const candKey = pathCompareKey(candPath)
    if (!candKey) continue

    if (current.workspacePathKeys.includes(candKey)) {
      if (bestScore < 120) {
        bestScore = 120
        matchedBy = 'path_exact'
      }
      continue
    }

    for (const curPath of current.workspacePaths) {
      // Target is inside current workspace (e.g. sub-package or nested directory)
      const insideCurrent = pathPrefixMatchLen(candPath, curPath)
      if (insideCurrent > 0) {
        const score = 90 + Math.min(20, Math.floor(insideCurrent / 8))
        if (score > bestScore) {
          bestScore = score
          matchedBy = 'path_prefix'
        }
      }
      // Current workspace is inside target's repo/worktree directory
      const currentInsideTarget = pathPrefixMatchLen(curPath, candPath)
      if (currentInsideTarget > 0) {
        const score = 75 + Math.min(14, Math.floor(currentInsideTarget / 8))
        if (score > bestScore) {
          bestScore = score
          matchedBy = 'path_prefix'
        }
      }
    }
  }

  return bestScore > 0 ? { score: bestScore, matchedBy } : null
}

function swarmMemberTieRank(member: SwarmMemberView): number {
  switch (member.status) {
    case 'ERROR':
      return 60
    case 'STALLED':
      return 55
    case 'RUNNING':
      return member.role === 'coordinator' ? 44 : 48
    case 'IDLE':
      return member.role === 'coordinator' ? 24 : 28
    case 'KILLED':
      return 5
  }
}

function swarmMemberTone(member: SwarmMemberView): WorkspaceAnchor['tone'] {
  if (member.status === 'ERROR') return 'danger'
  if (member.status === 'STALLED' || member.unreadLag > 0) return 'warning'
  if (member.status === 'RUNNING') return 'accent'
  return 'neutral'
}

function orchItemTieRank(item: OrchItemView, hasPendingGate: boolean): number {
  if (hasPendingGate) return 70
  if (item.status === 'failed' || (item.failure && item.failure !== 'stopped')) return 62
  if (item.stalled) return 56
  if (item.status === 'blocked') return 50
  if (item.status === 'dispatched') return 46
  if (item.status === 'ready') return 30
  if (item.status === 'pending') return 20
  return 10
}

function orchItemTone(item: OrchItemView, hasPendingGate: boolean): WorkspaceAnchor['tone'] {
  if (item.status === 'failed' || (item.failure && item.failure !== 'stopped')) return 'danger'
  if (hasPendingGate || item.stalled || item.status === 'blocked') return 'warning'
  if (item.status === 'dispatched') return 'accent'
  if (item.status === 'completed') return 'success'
  return 'neutral'
}

function orchItemStatusLabel(item: OrchItemView, hasPendingGate: boolean): string {
  if (item.failure === 'stopped' && item.status !== 'failed') return 'STOPPED'
  if (item.status === 'failed' || item.failure) return 'FAILED'
  if (hasPendingGate) return 'NEEDS DECISION'
  if (item.stalled) return 'STALLED'
  return item.status.toUpperCase()
}

/**
 * Matches the currently focused Orca workspace against active Swarm members and
 * Orchestration workers by exact workspaceId, terminalId, `::<path>` suffix,
 * normalized path, or longest-prefix match.
 */
export function resolveWorkspaceAnchor(
  snapshot: Pick<ObserverSnapshot, 'swarms' | 'orchestrationRuns'>,
  workspaces: readonly WorkspaceHint[],
  context: WorkspaceContextPayload | null
): WorkspaceAnchor | null {
  if (!context) return null

  const matchedRowId = resolveCrossHostWorkspaceId(
    {
      workspaceId: context.workspaceId ?? undefined,
      workspacePath: context.path ?? context.workspacePath ?? undefined
    },
    workspaces
  )
  const matchedRow = matchedRowId ? workspaces.find((w) => w.id === matchedRowId) : undefined

  const workspaceIds = new Set<string>()
  if (context.workspaceId) workspaceIds.add(context.workspaceId)
  if (matchedRow?.id) workspaceIds.add(matchedRow.id)

  const workspacePaths: string[] = []
  const addPath = (raw: string | null | undefined) => {
    if (!raw) return
    const norm = normalizeCrossHostPath(raw)
    if (norm && !workspacePaths.includes(norm)) workspacePaths.push(norm)
  }
  addPath(context.path)
  addPath(context.workspacePath)
  addPath(matchedRow?.path)
  if (context.workspaceId) addPath(extractWorkspaceIdPathSuffix(context.workspaceId))
  if (matchedRow?.id) addPath(extractWorkspaceIdPathSuffix(matchedRow.id))

  const workspacePathKeys = workspacePaths.map(pathCompareKey).filter(Boolean)
  const terminalIds = new Set<string>(
    (context.terminals ?? []).map((t) => t.id).filter((id): id is string => Boolean(id))
  )

  if (workspaceIds.size === 0 && workspacePathKeys.length === 0 && terminalIds.size === 0) {
    return null
  }

  const current = { workspaceIds, workspacePathKeys, workspacePaths, terminalIds }
  let best: CandidateMatch | null = null

  const consider = (cand: CandidateMatch) => {
    if (
      !best ||
      cand.score > best.score ||
      (cand.score === best.score && cand.tieRank > best.tieRank)
    ) {
      best = cand
    }
  }

  const resolvedWsId = matchedRow?.id ?? context.workspaceId ?? undefined
  const resolvedWsName = matchedRow?.name ?? context.displayName ?? undefined
  const resolvedWsPath = matchedRow?.path ?? workspacePaths[0] ?? undefined

  for (const swarm of snapshot.swarms) {
    for (const member of swarm.members) {
      if (member.status === 'KILLED') continue
      const match = scoreTargetAgainstCurrentWorkspace(
        {
          workspaceId: member.focus?.workspaceId,
          workspacePath: member.focus?.workspacePath ?? member.workspacePath,
          terminalId: member.focus?.terminalId
        },
        current
      )
      if (!match) continue
      const focus: FocusTarget = member.focus
        ? { ...member.focus }
        : {
            ...(resolvedWsId ? { workspaceId: resolvedWsId } : {}),
            ...(member.workspacePath ? { workspacePath: member.workspacePath } : {}),
            label: resolvedWsName || member.name
          }
      consider({
        score: match.score,
        tieRank: swarmMemberTieRank(member),
        matchedBy: match.matchedBy,
        anchor: {
          kind: 'swarm_member',
          label: `@${member.name}`,
          status: member.status,
          tone: swarmMemberTone(member),
          summary: member.latestUpdate || swarm.goalLine || swarm.title,
          ...(resolvedWsId ? { workspaceId: resolvedWsId } : {}),
          ...(resolvedWsName ? { workspaceName: resolvedWsName } : {}),
          ...(resolvedWsPath ? { workspacePath: resolvedWsPath } : {}),
          matchedBy: match.matchedBy,
          swarmKey: swarm.swarmKey,
          swarmTitle: swarm.title,
          memberName: member.name,
          focus
        }
      })
    }
  }

  for (const run of snapshot.orchestrationRuns) {
    const pendingGateTaskIds = new Set(
      run.gates.filter((g) => g.status === 'pending').map((g) => g.taskId)
    )
    for (const item of run.items) {
      const match = scoreTargetAgainstCurrentWorkspace(
        {
          workspaceId: item.focus?.workspaceId,
          workspacePath: item.focus?.workspacePath,
          terminalId: item.focus?.terminalId
        },
        current
      )
      if (!match) continue
      const hasPendingGate = pendingGateTaskIds.has(item.taskId)
      const gateQuestion = hasPendingGate
        ? run.gates.find((g) => g.status === 'pending' && g.taskId === item.taskId)?.question
        : undefined
      const focus: FocusTarget = item.focus
        ? { ...item.focus }
        : {
            ...(resolvedWsId ? { workspaceId: resolvedWsId } : {}),
            ...(resolvedWsPath ? { workspacePath: resolvedWsPath } : {}),
            label: resolvedWsName || item.title
          }
      consider({
        score: match.score,
        tieRank: orchItemTieRank(item, hasPendingGate),
        matchedBy: match.matchedBy,
        anchor: {
          kind: 'orch_item',
          label: item.title,
          status: orchItemStatusLabel(item, hasPendingGate),
          tone: orchItemTone(item, hasPendingGate),
          summary: gateQuestion || item.failure || item.note || run.objective,
          ...(resolvedWsId ? { workspaceId: resolvedWsId } : {}),
          ...(resolvedWsName ? { workspaceName: resolvedWsName } : {}),
          ...(resolvedWsPath ? { workspacePath: resolvedWsPath } : {}),
          matchedBy: match.matchedBy,
          runId: run.runId,
          runObjective: run.objective,
          taskId: item.taskId,
          dispatchId: item.dispatchId,
          focus
        }
      })
    }
  }

  return best ? (best as CandidateMatch).anchor : null
}

function resolveAlertFocusAndIds(
  alert: AlertItem,
  snapshot: ObserverSnapshot
): {
  taskId?: string
  dispatchId?: string | null
  focus?: FocusTarget
} {
  let taskId: string | undefined
  let dispatchId: string | null | undefined = alert.dispatchId
  let focus = alert.focus

  if (alert.source === 'orchestration' && alert.runId) {
    const run = snapshot.orchestrationRuns.find((r) => r.runId === alert.runId)
    if (run) {
      const gate = alert.gateId ? run.gates.find((g) => g.id === alert.gateId) : undefined
      const item = run.items.find((it) =>
        gate
          ? it.taskId === gate.taskId
          : alert.dispatchId
            ? it.dispatchId === alert.dispatchId
            : alert.id === `orch:fail:${it.taskId}` || alert.id === `orch:stall:${it.taskId}`
      )
      if (item) {
        taskId = item.taskId
        dispatchId = item.dispatchId
        focus = focus ?? item.focus
      }
      if (!focus) {
        focus = run.items.find((it) => it.focus)?.focus
      }
    }
  } else if (alert.source === 'swarm' && alert.swarmKey) {
    const swarm = snapshot.swarms.find((s) => s.swarmKey === alert.swarmKey)
    const member = swarm?.members.find((m) => m.name === alert.memberName)
    if (member?.focus && !focus) {
      focus = member.focus
    }
    if (!focus && swarm) {
      focus = swarm.members.find((m) => m.focus)?.focus
    }
  }

  return { taskId, dispatchId, focus }
}

/**
 * Builds the deterministic attention triage queue in priority order:
 *   0: pending decision gates
 *   1: failures / errors
 *   2: stalled active workers / members
 */
export function collectAttentionQueue(snapshot: ObserverSnapshot): AttentionTarget[] {
  const items: AttentionTarget[] = []
  const seenIds = new Set<string>()
  const seenGateIds = new Set<string>()

  const pushTarget = (target: AttentionTarget) => {
    if (seenIds.has(target.id)) return
    seenIds.add(target.id)
    if (target.gateId) seenGateIds.add(target.gateId)
    items.push(target)
  }

  for (const alert of snapshot.alerts) {
    let tier: 0 | 1 | 2 | null = null
    if (alert.kind === 'decision_gate') {
      tier = 0
    } else if (
      alert.kind === 'dispatch_failed' ||
      alert.kind === 'member_error' ||
      alert.kind === 'provider_failure'
    ) {
      tier = 1
    } else if (alert.kind === 'worker_stalled' || alert.kind === 'member_stalled') {
      tier = 2
    }
    if (tier === null) continue

    const extra = resolveAlertFocusAndIds(alert, snapshot)
    pushTarget({
      id: alert.id,
      tier,
      kind: alert.kind,
      title: alert.title,
      detail: alert.detail,
      atMs: alert.atMs,
      ...(alert.swarmKey ? { swarmKey: alert.swarmKey } : {}),
      ...(alert.memberName ? { memberName: alert.memberName } : {}),
      ...(alert.runId ? { runId: alert.runId } : {}),
      ...(extra.taskId ? { taskId: extra.taskId } : {}),
      ...(extra.dispatchId !== undefined ? { dispatchId: extra.dispatchId } : {}),
      ...(alert.gateId ? { gateId: alert.gateId } : {}),
      ...(extra.focus ? { focus: extra.focus } : {})
    })
  }

  // Include any pending decision gates whose alert might have been omitted or trimmed
  for (const run of snapshot.orchestrationRuns) {
    for (const gate of run.gates) {
      if (gate.status !== 'pending' || seenGateIds.has(gate.id)) continue
      const task = run.items.find((it) => it.taskId === gate.taskId)
      const focus = task?.focus ?? run.items.find((it) => it.focus)?.focus
      pushTarget({
        id: `orch:gate:${gate.id}`,
        tier: 0,
        kind: 'decision_gate',
        title: 'Decision gate awaiting answer',
        detail: gate.question,
        atMs: gate.createdAtMs,
        runId: run.runId,
        taskId: gate.taskId,
        dispatchId: task?.dispatchId ?? null,
        gateId: gate.id,
        ...(focus ? { focus } : {})
      })
    }
  }

  items.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    const timeDiff = (b.atMs ?? 0) - (a.atMs ?? 0)
    if (timeDiff !== 0) return timeDiff
    return a.id.localeCompare(b.id)
  })

  return items
}
