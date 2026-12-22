import {
  atom, Badge, Box, Button, Callout, Card, CodeView, Collapsible, EmptyState,
  Heading, IconButton, List, ListItem, Markdown, plugin, read, RelativeTime, Row,
  Select, set, Skeleton, Stack, Switch, Tab, Tabs, Text, Toolbar,
  type OrcaNode, type PanelContext, type Tone
} from 'orca'
import type {
  AlertItem, FocusTarget, LocatePayload, ObserverSnapshot, OrchItemView,
  OrchRunSummary, SwarmMemberView, SwarmSummary, WorkspaceAnchor
} from '../protocol.ts'
import { collectSignals, liveSnapshot, runSummary, swarmSummary, taskProblem } from './insights.ts'

const snapshot = atom<ObserverSnapshot | null>(null)
const loading = atom(true)
const error = atom('')
const tab = atom('radar.tab', 'focus', { persist: 'plugin' })
const showArchive = atom(false)
const showAll = atom(false)
const author = atom('')
const notice = atom('')
const context = atom<{ id: string; text: string } | null>(null)
let contextRequest = 0

interface Target {
  id: string
  title: string
  detail: string
  focus?: FocusTarget
  member?: { swarmKey: string; memberName: string }
  dispatchId?: string | null
}

async function refresh(forceRefresh = false): Promise<void> {
  set(loading, true)
  set(error, '')
  try {
    set(snapshot, await plugin.request('radar.snapshot', {
      includeArchive: read(showArchive), forceRefresh
    }))
  } catch (reason) {
    set(error, String(reason))
  } finally {
    set(loading, false)
  }
}

function targetFromLocate(snap: ObserverSnapshot, loc: LocatePayload): Target | null {
  if (loc.kind === 'swarm_member' && loc.swarmKey && loc.memberName) {
    const swarm = snap.swarms.find((s) => s.swarmKey === loc.swarmKey)
    const member = swarm?.members.find((m) => m.name === loc.memberName)
    if (swarm && member) {
      return { ...memberTarget(swarm, member), id: swarm.swarmKey }
    }
  }
  if (loc.kind === 'orch_item' && loc.runId && loc.taskId) {
    const run = snap.orchestrationRuns.find((r) => r.runId === loc.runId)
    const item = run?.items.find((i) => i.taskId === loc.taskId)
    if (run && item) {
      return { ...taskTarget(run, item), id: run.runId }
    }
  }
  return null
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('radar.updated', (next) => {
    set(snapshot, liveSnapshot(read(snapshot), next, read(showArchive)))
    set(error, '')
    set(loading, false)
  }))
  ctx.subscriptions.push(plugin.on('radar.locate', (loc) => {
    const snap = read(snapshot)
    if (!snap) return
    set(tab, 'focus')
    const target = targetFromLocate(snap, loc)
    if (target) {
      void inspect(target, true)
    }
  }))
  void refresh()
}

async function focus(target: FocusTarget): Promise<void> {
  set(notice, '')
  try {
    const { label, ...address } = target
    const response = await plugin.request('radar.focusTarget', address)
    if (!response.focused) set(notice, response.reason || `Unable to locate ${label ?? 'workspace'}`)
  } catch (reason) {
    set(notice, String(reason))
  }
}

async function inspect(target: Target, forceOpen = false): Promise<void> {
  const request = ++contextRequest
  const id = target.id
  if (!forceOpen && read(context)?.id === id) {
    set(context, null)
    return
  }
  set(context, { id, text: 'Loading...' })
  let text = ''
  try {
    if (target.member) {
      const detail = await plugin.request('radar.swarmMemberDetail', target.member)
      text = detail.steps.slice(0, 3).map((step) => `#${step.stepIndex} ${step.title}\n${step.detail}`).join('\n') ||
        detail.warning || 'No recent steps'
    } else if (target.dispatchId) {
      const detail = await plugin.request('radar.orchDispatchDetail', { dispatchId: target.dispatchId })
      text = detail.lines.slice(-5).join('\n') || detail.warning || 'No output available'
    }
  } catch (reason) {
    text = String(reason)
  }
  if (request === contextRequest) set(context, { id, text })
}

function memberTarget(swarm: SwarmSummary, member: SwarmMemberView): Target {
  return {
    id: JSON.stringify([swarm.swarmKey, member.name]),
    title: `@${member.name}`,
    detail: member.latestUpdate,
    member: { swarmKey: swarm.swarmKey, memberName: member.name },
    focus: member.focus
  }
}

function taskTarget(run: OrchRunSummary, item: OrchItemView): Target {
  return {
    id: JSON.stringify([run.runId, item.taskId]),
    title: item.title,
    detail: item.failure || item.note || item.status,
    dispatchId: item.dispatchId,
    focus: item.focus
  }
}

function anchorTarget(anchor: WorkspaceAnchor): Target {
  return {
    id: `anchor:${anchor.kind}:${anchor.swarmKey ?? anchor.runId ?? ''}:${anchor.memberName ?? anchor.taskId ?? ''}`,
    title: anchor.label,
    detail: anchor.summary,
    ...(anchor.swarmKey && anchor.memberName
      ? { member: { swarmKey: anchor.swarmKey, memberName: anchor.memberName } }
      : {}),
    ...(anchor.dispatchId ? { dispatchId: anchor.dispatchId } : {}),
    focus: anchor.focus
  }
}

function actions(target: Target, label = 'Inspect'): OrcaNode {
  return (
    <Row gap="xs" align="center">
      {target.focus ? (
        <Button size="xs" variant="ghost" icon="link" onPress={() => focus(target.focus!)}>Focus</Button>
      ) : null}
      <Button key={`inspect:${target.id}`} size="xs" variant="outline" onPress={() => inspect(target)}>
        {read(context)?.id === target.id ? 'Close' : label}
      </Button>
    </Row>
  )
}

function details(target: Target): OrcaNode {
  const current = read(context)
  if (!current || current.id !== target.id) return null
  return (
    <Box background="muted" padding="sm" radius="sm" gap="xs">
      <Text size="sm" weight="semibold">{target.title}</Text>
      <Text size="sm">{target.detail}</Text>
      {current.text ? <CodeView code={current.text} label="Recent context" maxHeight="sm" wrap /> : null}
    </Box>
  )
}

function age(time: number | null): OrcaNode {
  return time === null ? null : <RelativeTime at={time} format="short" muted />
}

function anchorStrip(anchor: WorkspaceAnchor): OrcaNode {
  const target = anchorTarget(anchor)
  const scope = anchor.swarmTitle || anchor.runObjective || ''
  return (
    <Card key={target.id}>
      <Stack gap="xs">
        <Row align="center" gap="xs" justify="between">
          <Row align="center" gap="xs">
            <Badge tone="accent">Current workspace</Badge>
            <Badge tone={anchor.tone}>{anchor.status}</Badge>
          </Row>
          {actions(target, 'Inspect')}
        </Row>
        <Text size="sm" weight="semibold" truncate>
          {scope ? `${anchor.label} · ${scope}` : anchor.label}
        </Text>
        <Text size="xs" muted truncate>{anchor.summary}</Text>
        {details(target)}
      </Stack>
    </Card>
  )
}

function warningCard(alert: AlertItem, snap: ObserverSnapshot): OrcaNode {
  const run = snap.orchestrationRuns.find((entry) => entry.runId === alert.runId)
  const gate = run?.gates.find((entry) => entry.id === alert.gateId)
  const task = run?.items.find((item) =>
    gate
      ? item.taskId === gate.taskId
      : alert.dispatchId
        ? item.dispatchId === alert.dispatchId
        : alert.id === `orch:fail:${item.taskId}`
  )
  const swarm = snap.swarms.find((entry) => entry.swarmKey === alert.swarmKey)
  const member = swarm?.members.find((entry) => entry.name === alert.memberName)
  const target =
    task && run
      ? taskTarget(run, task)
      : member && swarm
        ? memberTarget(swarm, member)
        : { title: alert.title, detail: alert.detail, dispatchId: alert.dispatchId, focus: alert.focus }
  const detail = { ...target, id: alert.id, focus: target.focus ?? alert.focus }
  return (
    <Callout key={alert.id} tone={alert.severity} icon={gate ? 'flag' : 'warning'} title={alert.title}>
      <Stack gap="xs">
        <Text size="sm" weight="medium">{gate?.question || member?.latestUpdate || alert.detail}</Text>
        {gate?.options.map((option, index) => (
          <Row key={`${gate.id}:${index}`} gap="xs" align="start">
            <Badge>{String(index + 1)}</Badge><Text size="sm">{option}</Text>
          </Row>
        ))}
        <Text size="xs" muted truncate>
          {`${swarm?.title || run?.objective || alert.runId || alert.source} · `}{age(alert.atMs)}
        </Text>
        {actions(detail, 'View context')}
        {details(detail)}
      </Stack>
    </Callout>
  )
}

function decisions(snap: ObserverSnapshot): OrcaNode {
  const alerts = snap.alerts.filter((alert) => alert.kind !== 'member_killed' && alert.kind !== 'member_lag')
  const gates = new Set(alerts.map((alert) => alert.gateId))
  for (const run of snap.orchestrationRuns) {
    for (const gate of run.gates) {
      if (gate.status !== 'pending' || gates.has(gate.id)) continue
      alerts.push({
        id: `gate:${gate.id}`,
        kind: 'decision_gate',
        severity: 'danger',
        source: 'orchestration',
        title: 'Decision needed',
        detail: gate.question,
        gateId: gate.id,
        runId: run.runId,
        atMs: gate.createdAtMs
      })
    }
  }
  if (!alerts.length) return null
  alerts.sort((first, second) => Number(second.kind === 'decision_gate') - Number(first.kind === 'decision_gate'))
  return (
    <Stack gap="xs">
      <Heading level={3}>{`Needs attention · ${alerts.length}`}</Heading>
      {alerts.slice(0, 3).map((alert) => warningCard(alert, snap))}
      {alerts.length > 3 ? (
        <Collapsible title={`${alerts.length - 3} more alerts and decisions`}>
          {alerts.slice(3).map((alert) => warningCard(alert, snap))}
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function summaryCard(
  id: string, title: string, count: string, tone: Tone, time: number | null,
  summary: string, chips: { label: string; tone: Tone }[], target?: Target
): OrcaNode {
  const selected = target ? { ...target, id } : { id, title, detail: summary }
  return (
    <Card key={id}>
      <Stack gap="xs">
        <Row align="center" gap="xs">
          <Box grow shrink minWidth={0}><Text size="sm" weight="semibold" truncate>{title}</Text></Box>
          <Badge tone={tone}>{count}</Badge>{age(time)}
        </Row>
        <Text size="sm" truncate>{summary}</Text>
        <Row align="center" gap="xs" justify="between">
          <Box direction="row" gap="xs" shrink minWidth={0} align="center">
            {chips.slice(0, 2).map((chip, index) => (
              <Text key={`${id}:${index}`} size="xs" tone={chip.tone} truncate>
                <Badge tone={chip.tone}>{chip.label}</Badge>
              </Text>
            ))}
          </Box>
          {actions(selected)}
        </Row>
        {details(selected)}
      </Stack>
    </Card>
  )
}

function swarmCard(swarm: SwarmSummary): OrcaNode {
  const busy = swarm.members
    .filter((member) => ['ERROR', 'STALLED', 'RUNNING'].includes(member.status))
    .sort(
      (first, second) =>
        Number(first.status === 'RUNNING') - Number(second.status === 'RUNNING') ||
        (second.lastActivityMs ?? 0) - (first.lastActivityMs ?? 0)
    )
  const primary = busy[0] ?? swarm.members[0]
  const issues = busy.filter((member) => member.status !== 'RUNNING').length
  const target = primary && memberTarget(swarm, primary)
  if (target && !target.focus) target.focus = swarm.members.find((member) => member.focus)?.focus
  return summaryCard(
    swarm.swarmKey,
    swarm.title,
    `Swarm ${swarm.counts.working}/${swarm.counts.total}${issues ? ` · !${issues}` : ''}`,
    issues ? 'warning' : 'accent',
    swarm.lastActivityMs,
    swarmSummary(swarm),
    busy.map((member) => ({
      label: `@${member.name}`,
      tone: member.status === 'RUNNING' ? 'accent' : 'danger'
    })),
    target
  )
}

function runCard(run: OrchRunSummary): OrcaNode {
  const busy = run.items.filter((item) => taskProblem(item) || item.status === 'dispatched')
  const primary =
    run.items.find((item) => run.gates.some((gate) => gate.taskId === item.taskId)) ??
    busy[0] ??
    run.items[0]
  const target = primary && taskTarget(run, primary)
  if (target && !target.focus) target.focus = run.items.find((item) => item.focus)?.focus
  const issues = run.counts.failed + run.counts.blocked + run.counts.gates
  return summaryCard(
    run.runId,
    run.objective,
    `Run ✓ ${run.counts.done}/${run.counts.total}${issues ? ` · !${issues}` : ''}`,
    issues ? 'warning' : 'accent',
    run.updatedAtMs,
    runSummary(run),
    busy
      .filter((item) => item.assignee)
      .map((item) => ({
        label: item.assignee!,
        tone: taskProblem(item) ? 'danger' : 'accent'
      })),
    target
  )
}

function signals(snap: ObserverSnapshot): OrcaNode {
  const all = collectSignals(snap)
  const authors = [...new Set(all.map((signal) => signal.author).filter(Boolean))]
  const current = authors.includes(read(author)) ? read(author) : ''
  const visible = all.filter(
    (signal) => (read(showAll) || signal.high) && (!current || signal.author === current)
  )
  return (
    <Stack gap="xs">
      <Row gap="xs" justify="between" align="center">
        <Select
          label="Member"
          labelHidden
          value={current ? `@${current}` : 'all'}
          onChange={(value) => set(author, value === 'all' ? '' : value.slice(1))}
          options={[
            { value: 'all', label: 'All members' },
            ...authors.map((name) => ({ value: `@${name}`, label: name }))
          ]}
        />
        <Switch label="All messages" checked={read(showAll)} onChange={(value) => set(showAll, value)} />
      </Row>
      {!visible.length ? <EmptyState title="No matching signals" icon="check" /> : null}
      {visible.map((signal) => (
        <Collapsible key={signal.id} title={signal.headline} description={`@${signal.author} · ${signal.source}`}>
          <Stack gap="xs">{age(signal.time)}<Markdown content={signal.body} /></Stack>
        </Collapsible>
      ))}
    </Stack>
  )
}

function archive(snap: ObserverSnapshot): OrcaNode {
  return (
    <List label="Archive">
      {snap.archivedSwarms.map((swarm) => (
        <ListItem key={swarm.swarmKey} title={swarm.title} description={`${swarm.memberCount} members`} />
      ))}
      {snap.archivedRuns.map((run) => (
        <ListItem
          key={run.runId}
          title={run.objective}
          description={`✓ ${run.doneCount}/${run.totalCount} · ${run.failedCount} failed`}
        />
      ))}
    </List>
  )
}

export default function SwarmRadarOverview(): OrcaNode {
  const snap = read(snapshot)
  const view = read(tab) === 'signals' ? 'signals' : 'focus'
  return (
    <Stack gap="sm">
      <Toolbar label="Swarm Radar controls" gap="xs">
        <Badge tone={snap?.statusBar.tone}>{snap?.statusBar.text ?? 'Loading...'}</Badge>
        {snap?.source?.mode === 'remote' ? <Badge>Remote</Badge> : null}
        <Switch
          label="Show archive"
          checked={read(showArchive)}
          onChange={(checked) => {
            set(showArchive, checked)
            return refresh()
          }}
        />
        <IconButton icon="refresh" label="Refresh" size="xs" disabled={read(loading)} onPress={() => refresh(true)} />
      </Toolbar>
      {snap?.anchor ? anchorStrip(snap.anchor) : null}
      {read(notice) ? (
        <Callout tone="warning" title="Focus">
          <Text>{read(notice)}</Text>
          <Button size="xs" variant="ghost" onPress={() => set(notice, '')}>Dismiss</Button>
        </Callout>
      ) : null}
      {read(error) ? (
        <Callout tone="danger" title="Unable to load snapshot"><Text>{read(error)}</Text></Callout>
      ) : null}
      {!snap && read(loading) ? <Skeleton shape="text" lines={3} label="Loading Swarm Radar" /> : null}
      {snap ? (
        <Tabs label="Radar view" value={view} onChange={(next) => set(tab, next)}>
          <Tab value="focus" label="Focus" icon="activity">
            {view === 'focus' ? (
              <Stack gap="sm">
                {decisions(snap)}
                {!snap.swarms.length && !snap.orchestrationRuns.length ? (
                  <EmptyState icon="check" title="All quiet" description="No active swarms or orchestration runs" />
                ) : null}
                {snap.swarms.map(swarmCard)}
                {snap.orchestrationRuns.map(runCard)}
              </Stack>
            ) : null}
          </Tab>
          <Tab value="signals" label="Signals" icon="bell">{view === 'signals' ? signals(snap) : null}</Tab>
        </Tabs>
      ) : null}
      {snap && read(showArchive) ? archive(snap) : null}
      {snap?.truncated ? (
        <Text size="xs" tone="warning">Snapshot trimmed to stay within payload limits; some history omitted.</Text>
      ) : null}
      {snap?.warnings.length ? (
        <Callout tone="warning" title="Partial data unavailable">
          <Text size="xs">{snap.warnings.slice(0, 3).join('\n')}</Text>
        </Callout>
      ) : null}
    </Stack>
  )
}
