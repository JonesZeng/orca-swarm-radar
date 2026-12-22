import { buildSwarmDagTree, compactModelBadge } from '../model/dag.ts'
import type {
  FocusTarget, OrchDispatchDetail, OrchGateView, OrchRunSummary, SwarmBoardPost, SwarmMemberDetail, SwarmSummary
} from '../protocol.ts'
import type { DagCrossEdgeInput, DagNodeInput, DagTone } from './dag-layout.ts'
import { firstSentence, isStopped, runSummary, taskProblem, taskProgress } from './insights.ts'

export interface MapNode extends DagNodeInput {
  focus?: FocusTarget
  model?: string
  metrics: string[]
  gates?: OrchGateView[]
  posts?: SwarmBoardPost[]
  member?: { swarmKey: string; memberName: string }
  dispatchId?: string | null
  note?: string
}

export type Logs = SwarmMemberDetail | OrchDispatchDetail | string
export type DrawerTab = 'summary' | 'logs'

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function age(time: number | null): string {
  return time === null ? '' : `${duration(Math.max(0, Math.floor((Date.now() - time) / 1000)))} ago`
}

export function swarmNodes(swarm: SwarmSummary, showRetired: boolean): MapNode[] {
  const tree = buildSwarmDagTree(swarm.members, swarm.mentionEdges, { includeKilled: showRetired })
  const threads = new Map(
    swarm.threads.flatMap((thread) => thread.memberNames.map((name) => [name, thread] as const))
  )
  return tree.orderedNodes.map(({ member, parentId }) => {
    const tone: DagTone =
      member.status === 'ERROR'
        ? 'danger'
        : member.status === 'STALLED' || member.unreadLag
          ? 'warning'
          : member.status === 'RUNNING'
            ? 'accent'
            : 'neutral'
    const posts = swarm.recentPosts.filter((post) => post.agent === member.name)
    return {
      id: member.name,
      label: `@${member.name}`,
      parentId,
      thread: threads.get(member.name),
      status: member.status,
      tone,
      modelBadge: compactModelBadge(member.model, member.rawModel),
      model: member.rawModel || member.model,
      subtitle: posts[0]?.text || member.latestUpdate || swarm.goalLine,
      metrics: [
        member.unreadLag ? `+${member.unreadLag} lag` : `${member.stepCount} steps`,
        age(member.lastActivityMs),
        member.unreadLag ? `${member.stepCount} steps` : ''
      ].filter(Boolean),
      focus: member.focus,
      posts,
      member: { swarmKey: swarm.swarmKey, memberName: member.name }
    }
  })
}

export function runNodes(run: OrchRunSummary): MapNode[] {
  const gates = run.gates.filter((gate) => gate.status === 'pending')
  const issues = run.counts.failed || run.items.some((item) => item.failure && !isStopped(item))
  const root: MapNode = {
    id: `__run__:${run.runId}`,
    label: run.objective,
    parentId: null,
    isRoot: true,
    subtitle: runSummary(run),
    status: issues
      ? 'ISSUES'
      : gates.length
        ? 'DECISION'
        : run.counts.active
          ? 'RUNNING'
          : run.counts.blocked
            ? 'BLOCKED'
            : 'IDLE',
    tone: issues
      ? 'danger'
      : gates.length
        ? 'warning'
        : run.counts.active
          ? 'accent'
          : run.counts.blocked
            ? 'warning'
            : 'neutral',
    metrics: [`✓ ${run.counts.done}/${run.counts.total}`, age(run.updatedAtMs)].filter(Boolean),
    gates: gates.filter((gate) => !run.items.some((item) => item.taskId === gate.taskId))
  }
  return [
    root,
    ...run.items.map((item): MapNode => {
      const pending = gates.filter((gate) => gate.taskId === item.taskId)
      const failed =
        item.status === 'failed' ||
        item.failure ||
        item.dispatchStatus === 'failed' ||
        item.dispatchStatus === 'circuit_broken'
      const status = isStopped(item)
        ? 'STOPPED'
        : failed
          ? 'FAILED'
          : pending.length
            ? 'DECISION'
            : item.stalled
              ? 'STALLED'
              : item.status.toUpperCase()
      const tone = isStopped(item)
        ? 'neutral'
        : failed
          ? 'danger'
          : pending.length || taskProblem(item)
            ? 'warning'
            : item.status === 'completed'
              ? 'success'
              : item.status === 'dispatched'
                ? 'accent'
                : 'neutral'
      const progress = !failed && pending.length ? pending[0].question : taskProgress(item)
      return {
        id: item.taskId,
        label: item.title,
        parentId: item.parentTaskId,
        deps: item.deps,
        status,
        tone,
        gates: pending,
        dispatchId: item.dispatchId,
        focus: item.focus,
        model: item.model || undefined,
        modelBadge: item.model ? compactModelBadge(item.model) : undefined,
        subtitle: progress,
        note: item.note !== progress && !isStopped(item) ? item.note : undefined,
        metrics: [
          item.durationSec === null ? '' : duration(item.durationSec),
          item.deps.length ? `${item.deps.length} ${item.deps.length === 1 ? 'dep' : 'deps'}` : '',
          age(item.updatedAtMs),
          item.assignee || ''
        ].filter(Boolean)
      }
    })
  ]
}

export function cardHtml(node: MapNode): string {
  const label = escapeHtml(node.label)
  const progress = escapeHtml(firstSentence(node.subtitle || 'No recent updates'))
  return `<article class="node-card ${node.tone}" data-node-id="${escapeHtml(node.id)}" title="${escapeHtml(node.subtitle || '')}">
    <div class="node-head">
      <button class="node-title" data-action="inspect">${label}</button>
      <span class="badges">
        ${node.modelBadge && node.modelBadge !== '—' ? `<span class="model">${escapeHtml(node.modelBadge)}</span>` : ''}
        <span class="pill status">${escapeHtml(node.status)}</span>
      </span>
    </div>
    <div class="node-desc">${progress}</div>
    <footer>${escapeHtml(node.metrics.slice(0, 2).join('  ·  '))}
      ${node.focus ? `<button class="quick-focus" data-action="focus" title="Focus workspace or terminal" aria-label="Focus ${label}">↗</button>` : ''}
    </footer>
  </article>`
}

function gateHtml(gate: OrchGateView): string {
  return `<section class="decision">
    <h3>Decision Needed</h3><strong>${escapeHtml(gate.question)}</strong>
    <ol>${gate.options.map((option) => `<li>${escapeHtml(option)}</li>`).join('')}</ol>
  </section>`
}

export function summaryHtml(node: MapNode, nodes: MapNode[], edges: DagCrossEdgeInput[]): string {
  const byId = new Map(nodes.map((entry) => [entry.id, entry.label]))
  const peers = edges.flatMap((edge) => {
    const outgoing = edge.from === node.id
    if (!outgoing && edge.to !== node.id) return []
    const id = outgoing ? edge.to : edge.from
    const label = byId.get(id)
    if (!label) return []
    const count = edge.kind === 'mention' ? ` · ${edge.weight ?? 1}×` : ''
    return [`<button class="peer" data-peer="${escapeHtml(id)}">${outgoing ? '→' : '←'} ${escapeHtml(label)}${count}</button>`]
  })
  const heading =
    node.tone === 'danger'
      ? node.isRoot
        ? 'Run Summary'
        : 'Failure Details'
      : node.tone === 'warning'
        ? 'Current Blocker'
        : 'Latest Update'
  const gates = node.gates ?? []
  const progress =
    node.subtitle === gates[0]?.question ? node.note || 'Awaiting decision before continuing' : node.subtitle
  return `<div class="facts ${node.tone}">
      <span class="pill status">${escapeHtml(node.status)}</span>
      ${[node.model, ...node.metrics].map((value) => (value ? `<span class="pill">${escapeHtml(value)}</span>` : '')).join('')}
    </div>
    ${node.focus ? '<button class="primary" id="drawer-focus">↗ Focus Workspace / Terminal</button>' : ''}
    ${progress ? `<section class="progress ${node.tone}"><h3>${heading}</h3><p>${escapeHtml(progress)}</p></section>` : ''}
    ${gates.map(gateHtml).join('')}
    ${node.note && node.note !== progress ? `<h3>Recent Note</h3><p>${escapeHtml(node.note)}</p>` : ''}
    ${peers.length ? `<h3>Connected Peers</h3><div class="peers">${peers.join('')}</div>` : ''}`
}

const toolOrError = /\b(?:tools?|tool_call|command|exec|error|failed|failure|fatal|exception|timeout|panic|traceback)\b/i

export function logsHtml(node: MapNode, logs: Logs, filtered: boolean): string {
  const posts = node.posts?.filter((post) => !filtered || toolOrError.test(`${post.kind} ${post.text}`))
  const board = posts
    ? `<details data-section="posts"><summary>Board Posts · ${posts.length}</summary>
    ${posts.map((post) => `<p>#${post.seq}  ${escapeHtml(post.text)}</p>`).join('') || 'No matching entries'}</details>`
    : ''
  let text: string
  if (typeof logs === 'string') text = logs
  else if ('steps' in logs) {
    text =
      logs.steps
        .filter((step) => !filtered || step.kind === 'tool' || toolOrError.test(`${step.title} ${step.detail}`))
        .map((step) => `#${step.stepIndex}  ${step.title}\n${step.detail}`)
        .join('\n\n') ||
      logs.warning ||
      ''
  } else {
    text =
      logs.lines
        .filter((line) => !filtered || toolOrError.test(line))
        .slice(-25)
        .join('\n') ||
      logs.warning ||
      ''
  }
  return `<button id="filter-logs" aria-pressed="${filtered}">Tools & Errors Only</button>
    ${board}<details data-section="tail"><summary>${node.member ? 'Transcript' : 'Worker Output'}</summary>
      <pre>${escapeHtml(text || 'No matching entries')}</pre></details>`
}
