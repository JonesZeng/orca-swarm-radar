import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { OrchDispatchDetail } from '../protocol.ts'
import { callRuntimeReadOnly, type RuntimeMetadata } from './runtime-client.ts'
import { querySqliteBatchReadOnly, querySqliteReadOnly } from './sqlite-ro.ts'
import { parseFlexibleTimestamp } from './swarm.ts'

export interface RawOrchRun {
  id: string
  objective: string
  coordinatorHandle: string | null
  createdAtMs: number | null
  updatedAtMs: number | null
}

export interface RawOrchTask {
  id: string
  runId: string
  parentId: string | null
  title: string
  spec: string
  status: string
  deps: string[]
  result: string | null
  createdAtMs: number | null
  completedAtMs: number | null
}

export interface RawOrchDispatch {
  id: string
  runId: string
  taskId: string
  assigneeHandle: string | null
  assigneePaneKey: string | null
  creatorDispatchId: string | null
  status: string
  failureCount: number
  lastFailure: string | null
  terminationReason: string | null
  depth: number
  dispatchedAtMs: number | null
  completedAtMs: number | null
  createdAtMs: number | null
  lastHeartbeatAtMs: number | null
  progressNote: string | null
  progressUpdatedAtMs: number | null
  workerState: string | null
  worktreeId: string | null
  agentTerminalHandle: string | null
  workerLastError: string | null
  workerUpdatedAtMs: number | null
  presence: string | null
  presenceUpdatedAtMs: number | null
  dockState: string | null
  dockModel: string | null
  dockReason: string | null
  dockChangedAtMs: number | null
}

export interface RawOrchGate {
  id: string
  runId: string
  taskId: string
  question: string
  options: string[]
  status: string
  resolution: string | null
  createdAtMs: number | null
}

export interface RawOrchProviderFailure {
  id: string
  source: string
  kind: string
  title: string
  reason: string
  changedAtMs: number | null
}

export interface RawOrchMessage {
  id: string
  runId: string
  fromHandle: string
  toHandle: string
  subject: string
  body: string
  type: string
  priority: string
  createdAtMs: number | null
}

export interface RawOrchData {
  runs: RawOrchRun[]
  tasks: RawOrchTask[]
  dispatches: RawOrchDispatch[]
  gates: RawOrchGate[]
  providerFailures: RawOrchProviderFailure[]
  messages: RawOrchMessage[]
  warnings: string[]
  runtimeConnected: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asNum(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (Number.isFinite(n)) {
      return n
    }
  }
  return fallback
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string')
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string')
    }
  } catch {
    // ignore malformed json
  }
  return []
}

function firstLine(text: string, maxLen = 100): string {
  const clean = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^#+\s*/, ''))
    .find(Boolean)
  if (!clean) {
    return ''
  }
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

export async function collectOrchestration(options: {
  userDataPath?: string | null
  dbPath?: string | null
  runtime?: RuntimeMetadata | null
  enableRuntimeSocketProbe?: boolean
  signal?: AbortSignal
} = {}): Promise<RawOrchData> {
  const warnings: string[] = []
  let runtimeConnected = false

  const dbPath =
    options.dbPath ?? (options.userDataPath ? join(options.userDataPath, 'orchestration.db') : null)

  // Optional opt-in live runtime probe for freshest gate / worker list when explicitly enabled
  const runtimeGates = new Map<string, RawOrchGate>()
  const runtimeWorkerByDispatch = new Map<string, Record<string, unknown>>()
  const runtime = options.enableRuntimeSocketProbe === true ? options.runtime : null
  if (runtime) {
    try {
      const [gateRes, workerRes] = await Promise.all([
        callRuntimeReadOnly(runtime, {
          method: 'orchestration.gateList',
          params: {},
          timeoutMs: 2500,
          signal: options.signal
        }),
        callRuntimeReadOnly(runtime, {
          method: 'orchestration.workerList',
          params: {},
          timeoutMs: 2500,
          signal: options.signal
        })
      ])
      if (gateRes.ok && isRecord(gateRes.result) && Array.isArray(gateRes.result.gates)) {
        runtimeConnected = true
        for (const g of gateRes.result.gates) {
          if (!isRecord(g) || typeof g.id !== 'string') {
            continue
          }
          runtimeGates.set(g.id, {
            id: g.id,
            runId: asStr(g.run_id ?? g.runId, 'run_legacy_local'),
            taskId: asStr(g.task_id ?? g.taskId, ''),
            question: asStr(g.question, ''),
            options: parseJsonStringArray(g.options),
            status: asStr(g.status, 'pending'),
            resolution: asNullableStr(g.resolution),
            createdAtMs: parseFlexibleTimestamp(g.created_at ?? g.createdAt, true)
          })
        }
      }
      if (workerRes.ok && isRecord(workerRes.result)) {
        runtimeConnected = true
        const list = Array.isArray(workerRes.result.workers)
          ? workerRes.result.workers
          : Array.isArray(workerRes.result.dispatches)
            ? workerRes.result.dispatches
            : []
        for (const w of list) {
          if (isRecord(w)) {
            const did = asStr(w.dispatch_id ?? w.dispatchId ?? w.id, '')
            if (did) {
              runtimeWorkerByDispatch.set(did, w)
            }
          }
        }
      }
    } catch {
      // Non-fatal: fall back cleanly to read-only SQLite
    }
  }

  if (!dbPath || !existsSync(dbPath)) {
    return {
      runs: [],
      tasks: [],
      dispatches: [],
      gates: [...runtimeGates.values()],
      providerFailures: [],
      messages: [],
      warnings: dbPath ? [] : warnings,
      runtimeConnected
    }
  }

  const batch = await querySqliteBatchReadOnly(dbPath, [
    {
      key: 'runs',
      sql: `SELECT id, objective, coordinator_handle, created_at, updated_at
              FROM runs
             ORDER BY updated_at DESC
             LIMIT 120`
    },
    {
      key: 'tasks',
      sql: `SELECT id, run_id, parent_id, task_title, display_name, spec, status, deps, result, created_at, completed_at
              FROM tasks
             ORDER BY created_at DESC
             LIMIT 1500`
    },
    {
      key: 'dispatches',
      sql: `SELECT id, run_id, task_id, assignee_handle, assignee_pane_key, creator_dispatch_id,
                   status, failure_count, last_failure, termination_reason, depth,
                   dispatched_at, completed_at, created_at, last_heartbeat_at,
                   progress_note, progress_updated_at
              FROM dispatch_contexts
             ORDER BY created_at DESC
             LIMIT 1500`
    },
    {
      key: 'worker_dispatches',
      sql: `SELECT dispatch_id, state, stage, worktree_id, agent_terminal_handle, last_error, updated_at
              FROM worker_dispatches`,
      optional: true
    },
    {
      key: 'worker_presence',
      sql: `SELECT dispatch_id, presence, updated_at FROM worker_presence`,
      optional: true
    },
    {
      key: 'worker_dock_facts',
      sql: `SELECT dispatch_id, state, changed_at, model, reason FROM worker_dock_facts`,
      optional: true
    },
    {
      key: 'provider_failures',
      sql: `SELECT id, source, changed_at, entry
              FROM worker_dock_provider_failures
             ORDER BY changed_at DESC
             LIMIT 30`,
      optional: true
    },
    {
      key: 'gates',
      sql: `SELECT id, run_id, task_id, question, options, status, resolution, created_at
              FROM decision_gates
             ORDER BY created_at DESC
             LIMIT 100`,
      optional: true
    },
    {
      key: 'messages',
      sql: `SELECT id, run_id, from_handle, to_handle, subject, body, type, priority, created_at
              FROM messages
             WHERE type IN ('handoff', 'question', 'escalation', 'decision_gate', 'worker_done')
             ORDER BY sequence DESC
             LIMIT 40`,
      optional: true
    }
  ])

  warnings.push(...batch.warnings)

  const workerDispatchMap = new Map<string, Record<string, unknown>>()
  for (const row of batch.results.worker_dispatches) {
    const id = asStr(row.dispatch_id, '')
    if (id) {
      workerDispatchMap.set(id, row)
    }
  }

  const presenceMap = new Map<string, Record<string, unknown>>()
  for (const row of batch.results.worker_presence) {
    const id = asStr(row.dispatch_id, '')
    if (id) {
      presenceMap.set(id, row)
    }
  }

  const dockMap = new Map<string, Record<string, unknown>>()
  for (const row of batch.results.worker_dock_facts) {
    const id = asStr(row.dispatch_id, '')
    if (id) {
      dockMap.set(id, row)
    }
  }

  const runs: RawOrchRun[] = batch.results.runs.map((r) => ({
    id: asStr(r.id, ''),
    objective: asStr(r.objective, '(untitled run)'),
    coordinatorHandle: asNullableStr(r.coordinator_handle),
    createdAtMs: parseFlexibleTimestamp(r.created_at, true),
    updatedAtMs: parseFlexibleTimestamp(r.updated_at, true)
  }))

  const tasks: RawOrchTask[] = batch.results.tasks.map((t) => {
    const spec = asStr(t.spec, '')
    const title =
      asStr(t.task_title, '') || asStr(t.display_name, '') || firstLine(spec) || asStr(t.id, '')
    return {
      id: asStr(t.id, ''),
      runId: asStr(t.run_id, 'run_legacy_local'),
      parentId: asNullableStr(t.parent_id),
      title,
      spec,
      status: asStr(t.status, 'pending'),
      deps: parseJsonStringArray(t.deps),
      result: asNullableStr(t.result),
      createdAtMs: parseFlexibleTimestamp(t.created_at, true),
      completedAtMs: parseFlexibleTimestamp(t.completed_at, true)
    }
  })

  const dispatches: RawOrchDispatch[] = batch.results.dispatches.map((d) => {
    const id = asStr(d.id, '')
    const wd = workerDispatchMap.get(id)
    const wp = presenceMap.get(id)
    const df = dockMap.get(id)
    const rw = runtimeWorkerByDispatch.get(id)

    return {
      id,
      runId: asStr(d.run_id, 'run_legacy_local'),
      taskId: asStr(d.task_id, ''),
      assigneeHandle: asNullableStr(d.assignee_handle),
      assigneePaneKey: asNullableStr(d.assignee_pane_key),
      creatorDispatchId: asNullableStr(d.creator_dispatch_id),
      status: asStr(d.status, 'pending'),
      failureCount: asNum(d.failure_count, 0),
      lastFailure: asNullableStr(d.last_failure),
      terminationReason: asNullableStr(d.termination_reason),
      depth: asNum(d.depth, 1),
      dispatchedAtMs: parseFlexibleTimestamp(d.dispatched_at, true),
      completedAtMs: parseFlexibleTimestamp(d.completed_at, true),
      createdAtMs: parseFlexibleTimestamp(d.created_at, true),
      lastHeartbeatAtMs: parseFlexibleTimestamp(d.last_heartbeat_at, true),
      progressNote: asNullableStr(d.progress_note),
      progressUpdatedAtMs: parseFlexibleTimestamp(d.progress_updated_at, true),
      workerState: asNullableStr(rw?.state ?? wd?.state),
      worktreeId: asNullableStr(rw?.worktreeId ?? rw?.worktree_id ?? wd?.worktree_id),
      agentTerminalHandle: asNullableStr(
        rw?.terminalHandle ?? rw?.agent_terminal_handle ?? wd?.agent_terminal_handle
      ),
      workerLastError: asNullableStr(rw?.lastError ?? wd?.last_error),
      workerUpdatedAtMs: parseFlexibleTimestamp(wd?.updated_at, true),
      presence: asNullableStr(wp?.presence),
      presenceUpdatedAtMs: parseFlexibleTimestamp(wp?.updated_at, true),
      dockState: asNullableStr(df?.state),
      dockModel: asNullableStr(df?.model),
      dockReason: asNullableStr(df?.reason),
      dockChangedAtMs: parseFlexibleTimestamp(df?.changed_at, true)
    }
  })

  // Merge DB gates with live runtime gates
  for (const g of batch.results.gates) {
    const id = asStr(g.id, '')
    if (!id || runtimeGates.has(id)) {
      continue
    }
    runtimeGates.set(id, {
      id,
      runId: asStr(g.run_id, 'run_legacy_local'),
      taskId: asStr(g.task_id, ''),
      question: asStr(g.question, ''),
      options: parseJsonStringArray(g.options),
      status: asStr(g.status, 'pending'),
      resolution: asNullableStr(g.resolution),
      createdAtMs: parseFlexibleTimestamp(g.created_at, true)
    })
  }

  const providerFailures: RawOrchProviderFailure[] = []
  for (const pf of batch.results.provider_failures) {
    const id = asStr(pf.id, '')
    const source = asStr(pf.source, '')
    const changedAtMs = parseFlexibleTimestamp(pf.changed_at, true)
    let kind = ''
    let title = 'Provider failure'
    let reason = ''
    const rawEntry = asStr(pf.entry, '')
    if (rawEntry) {
      try {
        const parsed: unknown = JSON.parse(rawEntry)
        if (isRecord(parsed)) {
          kind = asStr(parsed.kind, '')
          title = asStr(parsed.title, '') || asStr(parsed.name, '') || title
          reason = asStr(parsed.reason, '') || asStr(parsed.state, 'failed')
        }
      } catch {
        reason = rawEntry.slice(0, 140)
      }
    }
    providerFailures.push({ id, source, kind, title, reason, changedAtMs })
  }

  const messages: RawOrchMessage[] = batch.results.messages.map((m) => ({
    id: asStr(m.id, ''),
    runId: asStr(m.run_id, 'run_legacy_local'),
    fromHandle: asStr(m.from_handle, ''),
    toHandle: asStr(m.to_handle, ''),
    subject: asStr(m.subject, ''),
    body: asStr(m.body, ''),
    type: asStr(m.type, 'status'),
    priority: asStr(m.priority, 'normal'),
    createdAtMs: parseFlexibleTimestamp(m.created_at, true)
  }))

  return {
    runs,
    tasks,
    dispatches,
    gates: [...runtimeGates.values()],
    providerFailures,
    messages,
    warnings,
    runtimeConnected
  }
}

function extractLinesFromWorkerRead(result: unknown, maxLines = 60): {
  lines: string[]
  truncated: boolean
} {
  if (!isRecord(result)) {
    return { lines: [], truncated: false }
  }
  const lines: string[] = []
  let truncated = false

  if (isRecord(result.terminal) && Array.isArray(result.terminal.tail)) {
    truncated = Boolean(result.terminal.truncated)
    for (const ln of result.terminal.tail) {
      if (typeof ln === 'string' && ln.trim()) {
        lines.push(ln.slice(0, 300))
      }
    }
  }

  if (lines.length === 0 && isRecord(result.transcript) && Array.isArray(result.transcript.messages)) {
    truncated = Boolean(result.transcript.limited)
    for (const msg of result.transcript.messages) {
      if (!isRecord(msg)) {
        continue
      }
      const role = asStr(msg.role, 'agent')
      const blocks = Array.isArray(msg.blocks) ? msg.blocks : []
      for (const b of blocks) {
        if (isRecord(b) && typeof b.text === 'string' && b.text.trim()) {
          lines.push(`[${role}] ${b.text.replace(/\s+/g, ' ').trim().slice(0, 260)}`)
        }
      }
    }
  }

  if (lines.length === 0 && Array.isArray(result.lines)) {
    for (const ln of result.lines) {
      if (typeof ln === 'string') {
        lines.push(ln.slice(0, 300))
      }
    }
  }

  return {
    lines: lines.slice(-maxLines),
    truncated: truncated || lines.length > maxLines
  }
}

function extractLinesFromArchive(kind: string, content: string, maxLines = 60): {
  lines: string[]
  truncated: boolean
} {
  if (kind === 'structured_journal') {
    try {
      const parsed: unknown = JSON.parse(content)
      if (isRecord(parsed)) {
        const lines: string[] = []
        if (Array.isArray(parsed.messages)) {
          for (const msg of parsed.messages) {
            if (!isRecord(msg)) {
              continue
            }
            const role = asStr(msg.role, 'agent')
            if (typeof msg.text === 'string' && msg.text.trim()) {
              lines.push(`[${role}] ${msg.text.replace(/\s+/g, ' ').trim().slice(0, 260)}`)
            } else if (Array.isArray(msg.blocks)) {
              for (const b of msg.blocks) {
                if (isRecord(b) && typeof b.text === 'string' && b.text.trim()) {
                  lines.push(`[${role}] ${b.text.replace(/\s+/g, ' ').trim().slice(0, 260)}`)
                }
              }
            }
          }
        }
        if (lines.length === 0 && Array.isArray(parsed.warnings)) {
          for (const w of parsed.warnings) {
            if (typeof w === 'string' && w.trim()) {
              lines.push(w.slice(0, 260))
            }
          }
        }
        return {
          lines: lines.slice(-maxLines),
          truncated: Boolean(parsed.limited) || lines.length > maxLines
        }
      }
    } catch {
      // Fall back to line split
    }
  }

  const allLines = content
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0)
  return {
    lines: allLines.slice(-maxLines).map((l) => l.slice(0, 300)),
    truncated: allLines.length > maxLines
  }
}

/**
 * Lazy detail reader for an Orchestration dispatch:
 * - When `enableRuntimeSocketProbe === true` and `runtime` is provided, tries live read-only
 *   `orchestration.workerRead` first.
 * - Otherwise (the default), skips the runtime socket completely and reads `worker_terminal_archives`
 *   or falls back cleanly to read-only `orchestration.db` progress/result/note summary lines.
 */
export async function readOrchDispatchDetail(
  dispatchId: string,
  options: {
    userDataPath?: string | null
    dbPath?: string | null
    runtime?: RuntimeMetadata | null
    enableRuntimeSocketProbe?: boolean
    signal?: AbortSignal
  } = {}
): Promise<OrchDispatchDetail> {
  if (!dispatchId) {
    return {
      dispatchId: '',
      source: 'none',
      lines: [],
      truncated: false,
      warning: 'No dispatch ID provided.'
    }
  }

  const probeEnabled = options.enableRuntimeSocketProbe === true
  if (probeEnabled && options.runtime) {
    const res = await callRuntimeReadOnly(options.runtime, {
      method: 'orchestration.workerRead',
      params: { dispatch: dispatchId },
      timeoutMs: 4000,
      signal: options.signal
    })
    if (res.ok && res.result) {
      const extracted = extractLinesFromWorkerRead(res.result)
      if (extracted.lines.length > 0) {
        return {
          dispatchId,
          source: 'runtime',
          lines: extracted.lines,
          truncated: extracted.truncated
        }
      }
    }
  }

  const dbPath =
    options.dbPath ?? (options.userDataPath ? join(options.userDataPath, 'orchestration.db') : null)
  if (dbPath && existsSync(dbPath)) {
    const q = await querySqliteReadOnly(
      dbPath,
      `SELECT kind, content FROM worker_terminal_archives WHERE dispatch_id = ? LIMIT 1`,
      [dispatchId]
    )
    if (q.rows.length > 0) {
      const kind = asStr(q.rows[0].kind, 'terminal_tail')
      const content = asStr(q.rows[0].content, '')
      const extracted = extractLinesFromArchive(kind, content)
      if (extracted.lines.length > 0) {
        return {
          dispatchId,
          source: 'archive',
          lines: extracted.lines,
          truncated: extracted.truncated
        }
      }
    }

    // Fall back cleanly to read-only DB progress/result/note fields without touching the runtime socket
    const fallbackBatch = await querySqliteBatchReadOnly(dbPath, [
      {
        key: 'dispatch',
        sql: `SELECT d.status, d.progress_note, d.last_failure, d.termination_reason, t.result AS task_result
                FROM dispatch_contexts d
           LEFT JOIN tasks t ON t.id = d.task_id
               WHERE d.id = ?
               LIMIT 1`,
        params: [dispatchId],
        optional: true
      },
      {
        key: 'worker',
        sql: `SELECT state, last_error
                FROM worker_dispatches
               WHERE dispatch_id = ?
               LIMIT 1`,
        params: [dispatchId],
        optional: true
      }
    ])

    const dRow = fallbackBatch.results.dispatch[0]
    const wRow = fallbackBatch.results.worker[0]
    if (dRow || wRow) {
      const lines: string[] = []
      const status = asNullableStr(dRow?.status)
      const workerState = asNullableStr(wRow?.state)
      const progressNote = asNullableStr(dRow?.progress_note)
      const lastFailure = asNullableStr(dRow?.last_failure)
      const workerLastError = asNullableStr(wRow?.last_error)
      const terminationReason = asNullableStr(dRow?.termination_reason)
      const taskResult = asNullableStr(dRow?.task_result)

      if (status || workerState) {
        const stateParts = [status ? `dispatch=${status}` : '', workerState ? `worker=${workerState}` : ''].filter(Boolean)
        lines.push(`Status: ${stateParts.join(' · ')}`)
      }
      if (progressNote) {
        for (const ln of progressNote.split(/\r?\n/).filter((l) => l.trim().length > 0)) {
          lines.push(`Progress: ${ln.slice(0, 280)}`)
        }
      }
      if (lastFailure) {
        lines.push(`Failure: ${lastFailure.slice(0, 280)}`)
      }
      if (workerLastError && workerLastError !== lastFailure) {
        lines.push(`Worker error: ${workerLastError.slice(0, 280)}`)
      }
      if (terminationReason) {
        lines.push(`Termination: ${terminationReason.slice(0, 280)}`)
      }
      if (taskResult) {
        const resLines = taskResult
          .split(/\r?\n/)
          .map((l) => l.trimEnd())
          .filter((l) => l.length > 0)
        for (let i = 0; i < resLines.length; i += 1) {
          lines.push(`${i === 0 ? 'Result: ' : '  '}${resLines[i].slice(0, 280)}`)
        }
      }

      if (lines.length > 0) {
        const probeNote = !probeEnabled
          ? 'Showing read-only orchestration.db summary (live runtime socket probe is disabled by default; enable "enableRuntimeSocketProbe" in settings for live worker terminal logs).'
          : undefined
        return {
          dispatchId,
          source: 'archive',
          lines: lines.slice(-60),
          truncated: lines.length > 60,
          ...(probeNote ? { warning: probeNote } : {})
        }
      }
    }
  }

  return {
    dispatchId,
    source: 'none',
    lines: [],
    truncated: false,
    warning: probeEnabled
      ? 'No live output or terminal archive available for this dispatch yet.'
      : 'No terminal archive or orchestration.db summary available for this dispatch yet. Enable the opt-in "enableRuntimeSocketProbe" setting for live worker terminal logs.'
  }
}
