import type { ObserverSnapshot, OrchItemView, OrchRunSummary, SwarmSummary } from '../protocol.ts'
import { buildOrchStages } from '../model/dag.ts'

export function firstSentence(text: string): string {
  return text.trim().split(/(?<=[.!?])\s+|\r?\n/u, 1)[0].trim()
}

export function liveSnapshot(
  previous: ObserverSnapshot | null | undefined,
  next: ObserverSnapshot,
  archiveOpen: boolean
): ObserverSnapshot {
  if (
    !archiveOpen ||
    !previous ||
    previous.source?.mode !== next.source?.mode ||
    previous.source?.endpoint !== next.source?.endpoint
  ) {
    return next
  }
  const runs = new Set([...next.archivedRuns, ...next.orchestrationRuns].map((run) => run.runId))
  const swarms = new Set([...next.archivedSwarms, ...next.swarms].map((swarm) => swarm.swarmKey))
  return {
    ...next,
    archivedRuns: [
      ...next.archivedRuns,
      ...previous.archivedRuns.filter((run) => !runs.has(run.runId))
    ],
    archivedSwarms: [
      ...next.archivedSwarms,
      ...previous.archivedSwarms.filter((swarm) => !swarms.has(swarm.swarmKey))
    ]
  }
}

function important(kind: string | null, text: string): boolean {
  return (
    /^(worker_done|escalation|decision(_gate)?|question|block(ed|er)?|result|conclusion|error|failure|summary|done|final)$/i.test(
      kind ?? ''
    ) ||
    /\b(results?|conclusion|confirmed|decisions?|escalat(?:e|ion)|blocked|blocker|failed|failure|error|passed|completed|done|needs\s+attention|attention\s+required)\b/i.test(
      text
    )
  )
}

export function collectSignals(snapshot: ObserverSnapshot) {
  const posts = snapshot.swarms.flatMap((swarm) =>
    swarm.recentPosts.map((post) => ({
      id: JSON.stringify([swarm.swarmKey, post.seq]),
      author: post.agent,
      source: `Board · ${swarm.title}`,
      headline: firstSentence(post.preview || post.text),
      body: post.text,
      time: post.timeMs,
      high: important(post.kind, post.text)
    }))
  )
  const mail = [
    ...snapshot.recentMessages,
    ...snapshot.orchestrationRuns.flatMap((run) => run.messages)
  ]
  const unique = new Map(mail.map((message) => [message.id, message]))
  const messages = [...unique.values()].map((message) => ({
    id: `mail:${message.id}`,
    author: message.from,
    source: `${message.type} -> ${message.to}`,
    headline: message.subject || firstSentence(message.preview),
    body: message.body || message.preview,
    time: message.createdAtMs,
    high: important(message.type, `${message.subject} ${message.body}`)
  }))
  return [...posts, ...messages].sort((first, second) => (second.time ?? 0) - (first.time ?? 0))
}

export function swarmSummary(swarm: SwarmSummary): string {
  const problem = swarm.members.find(
    (member) => member.status === 'ERROR' || member.status === 'STALLED'
  )
  if (problem) return `@${problem.name} · ${problem.status} · ${firstSentence(problem.latestUpdate)}`
  const post =
    swarm.recentPosts.find((entry) => important(entry.kind, entry.text)) ?? swarm.recentPosts[0]
  if (post) return `@${post.agent} · ${firstSentence(post.text)}`
  const latest = swarm.members.find(
    (member) => member.status === 'RUNNING' && member.latestUpdate !== 'No board post yet'
  )
  return firstSentence(latest?.latestUpdate || swarm.goalLine || 'No recent updates')
}

export function taskProblem(item: OrchItemView): boolean {
  if (isStopped(item)) return false
  return (
    item.status !== 'completed' &&
    Boolean(
      item.failure ||
        item.stalled ||
        item.status === 'failed' ||
        item.status === 'blocked' ||
        item.dispatchStatus === 'failed' ||
        item.dispatchStatus === 'circuit_broken'
    )
  )
}

export function isStopped(item: OrchItemView): boolean {
  return item.failure === 'stopped' && item.status !== 'failed'
}

export function taskProgress(item: OrchItemView): string {
  if (isStopped(item)) return 'Dispatch stopped'
  if (item.failure || item.note) return item.failure || item.note
  if (item.stalled) return 'No recent activity past stall threshold'
  return {
    completed: 'Completed',
    dispatched: 'Dispatched, awaiting progress update',
    failed: 'Dispatch failed',
    pending: 'Pending dispatch',
    ready: 'Ready',
    blocked: 'Task blocked'
  }[item.status]
}

export function runSummary(run: OrchRunSummary): string {
  const gate = run.gates.find((entry) => entry.status === 'pending')
  const task =
    run.items.find((item) => item.taskId === gate?.taskId) ??
    run.items.find(taskProblem) ??
    run.items.find((item) => item.status === 'dispatched') ??
    run.items.find((item) => item.status !== 'completed')
  if (!task) return gate?.question || `Completed ${run.counts.done} / ${run.counts.total}`
  const depth = buildOrchStages(run.items).depthById.get(task.taskId) ?? 0
  const progress = gate ? `Decision needed · ${gate.question}` : taskProgress(task)
  return `Stage ${depth + 1} · ${firstSentence(progress)}`
}
