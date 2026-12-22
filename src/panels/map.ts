import type { FocusTarget, LocatePayload, ObserverSnapshot } from '../protocol.ts'
import { liveSnapshot } from './insights.ts'
import {
  computeAdaptiveDagLayout, drawerWidth, resolveMode,
  type DagCrossEdgeInput, type DagLayoutMode, type DagLayoutResult
} from './dag-layout'
import {
  cardHtml, escapeHtml, logsHtml, runNodes, summaryHtml, swarmNodes,
  type DrawerTab, type Logs, type MapNode
} from './map-view.ts'

const element = (id: string) => document.getElementById(id)!
const host = element('graph-host')
const entity = element('entity-select') as HTMLSelectElement
const drawer = element('detail-drawer')
const divider = element('drawer-resizer')
const content = element('drawer-content')
const minimap = element('minimap')
const archive = element('btn-archive')
const retired = element('btn-toggle-retired')
const anchorBar = element('anchor-bar')
const anchorText = element('anchor-text')
const anchorStatus = element('anchor-status')
const anchorInspectBtn = element('btn-anchor-inspect')
const anchorFocusBtn = element('btn-anchor-focus')
const widthKey = 'swarm-radar-drawer-width'
const expanded = new Map<string, boolean>()
const chosen = { swarm: '', orch: '' }
let snapshot: ObserverSnapshot | undefined
let view: 'swarm' | 'orch' = 'swarm'
let mode: DagLayoutMode = 'auto'
let showRetired = false
let showArchive = false
let nodes: MapNode[] = []
let mentions: DagCrossEdgeInput[] = []
let layout: DagLayoutResult | undefined
let selected = ''
let tab: DrawerTab = 'summary'
let logs: Logs = ''
let logRequest = 0
let lastDrawerHtml = ''
let filtered = false
let preferredWidth = 390
let zoom = 1
let toastTimer = 0
let renderedEntity = ''

function notify(message: string): void {
  const notice = element('notice')
  notice.textContent = message
  notice.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { notice.hidden = true }, 3600)
}

async function focus(target: FocusTarget): Promise<void> {
  try {
    const { label, ...address } = target
    const result = await orca.plugin.request('radar.focusTarget', address)
    if (!result.focused && orca.storage) notify(result.reason || `Unable to locate ${label ?? 'workspace'}`)
  } catch (reason) {
    notify(String(reason))
  }
}

function setWidth(value: number, save = false): void {
  const width = drawerWidth(value, innerWidth)
  drawer.style.width = `${width}px`
  divider.setAttribute('aria-valuenow', String(width))
  divider.setAttribute('aria-valuemin', '280')
  divider.setAttribute('aria-valuemax', String(Math.floor(innerWidth * 0.72)))
  if (!save || innerWidth <= 560) return
  preferredWidth = width
  if (orca.storage) void orca.storage.set(widthKey, width).catch(() => {})
  else {
    try { localStorage.setItem(widthKey, String(width)) } catch {}
  }
}

async function restoreWidth(): Promise<void> {
  try {
    const saved = Number(orca.storage ? await orca.storage.get(widthKey) : localStorage.getItem(widthKey))
    if (Number.isFinite(saved) && saved >= 280) preferredWidth = saved
  } catch {}
  setWidth(preferredWidth)
}

function drag(handle: HTMLElement, event: PointerEvent, move: (pointer: PointerEvent) => void, finish?: () => void): void {
  if (event.button !== 0 || !event.isPrimary) return
  event.preventDefault()
  handle.setPointerCapture(event.pointerId)
  handle.onpointermove = (pointer) => {
    if (pointer.pointerId === event.pointerId) move(pointer)
  }
  handle.onlostpointercapture = () => {
    handle.onpointermove = handle.onlostpointercapture = null
    finish?.()
  }
}

divider.onpointerdown = (event) => {
  if (event.button || !event.isPrimary) return
  const origin = event.clientX + drawer.offsetWidth
  document.body.classList.add('resizing')
  drag(divider, event, (pointer) => setWidth(origin - pointer.clientX), () => {
    document.body.classList.remove('resizing')
    setWidth(drawer.offsetWidth, true)
    render(true)
  })
}
divider.onkeydown = (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  event.preventDefault()
  setWidth(drawer.offsetWidth + (event.key === 'ArrowLeft' ? 24 : -24), true)
  render(true)
}

function selectedNode(): MapNode | undefined {
  return nodes.find((node) => node.id === selected)
}

function renderDrawer(reset = false): void {
  const node = selectedNode()
  drawer.hidden = !node
  divider.hidden = !node || innerWidth <= 560
  const overlay = Boolean(node && innerWidth <= 560)
  document.querySelector('header')!.inert = overlay
  anchorBar.inert = overlay
  host.parentElement!.inert = overlay
  if (!node) {
    content.replaceChildren()
    return
  }
  setWidth(preferredWidth)
  element('drawer-title').textContent = node.label
  element('summary-tab').setAttribute('aria-selected', String(tab === 'summary'))
  element('logs-tab').setAttribute('aria-selected', String(tab === 'logs'))
  content.setAttribute('aria-labelledby', `${tab}-tab`)
  const scroll = reset ? 0 : content.scrollTop
  const open = new Set<string>()
  if (!reset) {
    content.querySelectorAll<HTMLDetailsElement>('details[open]').forEach((section) => open.add(section.dataset.section!))
  }
  const html = tab === 'summary' ? summaryHtml(node, nodes, layout?.edges ?? []) : logsHtml(node, logs, filtered)
  if (reset || html !== lastDrawerHtml) {
    content.innerHTML = html
    content.querySelectorAll<HTMLDetailsElement>('details').forEach((section) => {
      section.open = open.has(section.dataset.section!)
    })
    content.scrollTop = scroll
    lastDrawerHtml = html
  }
}

async function loadLogs(node: MapNode): Promise<void> {
  const request = ++logRequest
  logs = 'Loading...'
  renderDrawer()
  let result: Logs
  try {
    result = node.member
      ? await orca.plugin.request('radar.swarmMemberDetail', node.member)
      : node.dispatchId
        ? await orca.plugin.request('radar.orchDispatchDetail', { dispatchId: node.dispatchId })
        : 'No worker output available'
  } catch (reason) {
    result = String(reason)
  }
  if (request !== logRequest || selected !== node.id || tab !== 'logs') return
  logs = result
  renderDrawer()
}

function chooseNode(id: string): void {
  selected = id
  tab = 'summary'
  filtered = false
  logRequest++
  renderDrawer(true)
  draw(true)
  if (id && innerWidth <= 560) element('drawer-close').focus()
}

function locateTarget(loc: LocatePayload): void {
  if (!snapshot) return
  if (loc.kind === 'swarm_member' && loc.swarmKey && loc.memberName) {
    view = 'swarm'
    chosen.swarm = loc.swarmKey
    render()
    chooseNode(loc.memberName)
  } else if (loc.kind === 'orch_item' && loc.runId && loc.taskId) {
    view = 'orch'
    chosen.orch = loc.runId
    render()
    chooseNode(loc.taskId)
  }
}

anchorInspectBtn.onclick = () => {
  const anchor = snapshot?.anchor
  if (!anchor) return
  locateTarget({
    kind: anchor.kind,
    swarmKey: anchor.swarmKey,
    memberName: anchor.memberName,
    runId: anchor.runId,
    taskId: anchor.taskId,
    label: anchor.label
  })
}

anchorFocusBtn.onclick = () => {
  const target = snapshot?.anchor?.focus
  if (target) void focus(target)
}

element('drawer-close').onclick = () => chooseNode('')
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && selected) chooseNode('')
})
element('summary-tab').onclick = () => {
  if (tab === 'summary') return
  tab = 'summary'
  logRequest++
  renderDrawer(true)
}
element('logs-tab').onclick = () => {
  const node = selectedNode()
  if (!node || tab === 'logs') return
  tab = 'logs'
  void loadLogs(node)
}
content.onclick = (event) => {
  const button = (event.target as Element).closest('button')
  if (!button) return
  if (button.dataset.peer) chooseNode(button.dataset.peer)
  if (button.id === 'filter-logs') {
    filtered = !filtered
    renderDrawer()
  }
  const target = selectedNode()?.focus
  if (button.id === 'drawer-focus' && target) void focus(target)
}

function updateMinimap(): void {
  if (minimap.hidden || !layout) return
  const viewport = minimap.querySelector('.view')!
  const canvas = element('dag-canvas')
  const area = host.getBoundingClientRect()
  const bounds = canvas.getBoundingClientRect()
  viewport.setAttribute('x', String(Math.max(0, (area.left - bounds.left) / zoom)))
  viewport.setAttribute('y', String(Math.max(0, (area.top - bounds.top) / zoom)))
  viewport.setAttribute('width', String(Math.min(layout.width, host.clientWidth / zoom)))
  viewport.setAttribute('height', String(Math.min(layout.height, host.clientHeight / zoom)))
}

function seek(pointer: PointerEvent): void {
  if (!layout) return
  const box = minimap.querySelector('svg')!.getBoundingClientRect()
  const horizontal = (pointer.clientX - box.left) / box.width
  const vertical = (pointer.clientY - box.top) / box.height
  host.scrollTo(
    horizontal * layout.width * zoom - host.clientWidth / 2,
    vertical * layout.height * zoom - host.clientHeight / 2
  )
}

minimap.onpointerdown = (event) => {
  seek(event)
  drag(minimap, event, seek)
}
minimap.onclick = (event) => {
  if (event.detail === 0) host.scrollTo(0, host.scrollHeight / 2 - host.clientHeight / 2)
}
host.onscroll = updateMinimap
host.onpointerdown = (event) => {
  if (
    host.dataset.mode !== 'dag' ||
    event.pointerType !== 'mouse' ||
    event.button ||
    (event.target as Element).closest('.node-card')
  ) {
    return
  }
  const left = event.clientX + host.scrollLeft
  const top = event.clientY + host.scrollTop
  host.classList.add('panning')
  drag(
    host,
    event,
    (move) => host.scrollTo(left - move.clientX, top - move.clientY),
    () => host.classList.remove('panning')
  )
}

function applyZoom(value: number, center = true): void {
  const canvas = element('dag-canvas')
  if (!canvas || !layout) return
  const next = Math.max(0.05, Math.min(2, value))
  const ratio = next / zoom
  const left = (host.scrollLeft + host.clientWidth / 2) * ratio - host.clientWidth / 2
  const top = (host.scrollTop + host.clientHeight / 2) * ratio - host.clientHeight / 2
  zoom = next
  canvas.style.zoom = String(zoom)
  element('zoom-reset').textContent = `${Math.round(zoom * 100)}%`
  if (center) host.scrollTo(left, top)
  updateMinimap()
}
element('zoom-in').onclick = () => applyZoom(zoom + 0.1)
element('zoom-out').onclick = () => applyZoom(zoom - 0.1)
element('zoom-reset').onclick = () => applyZoom(1)
element('zoom-fit').onclick = () => {
  if (!layout) return
  applyZoom(Math.min(1, host.clientWidth / layout.width, host.clientHeight / layout.height), false)
  host.scrollTo(0, 0)
}

function edgeHtml(graph: DagLayoutResult): string {
  const arrows = ['edge', 'brand']
    .map(
      (color) =>
        `<marker id="arrow-${color}" markerWidth="6" markerHeight="6"
    refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill="var(--${color})"/></marker>`
    )
    .join('')
  const paths = graph.edges
    .map(
      (edge, index) =>
        `<path class="edge edge-${edge.kind}" data-edge="${index}" d="${edge.path}"/>`
    )
    .join('')
  const counts = graph.edges
    .map((edge, index) =>
      edge.kind !== 'mention'
        ? ''
        : `<g class="edge-label" data-edge="${index}" transform="translate(${edge.labelX} ${edge.labelY})">
      <rect x="-17" y="-9" width="34" height="18" rx="9"/>
      <text text-anchor="middle" y="4">${Number(edge.weight ?? 1)}×</text></g>`
    )
    .join('')
  return `<svg class="edges" width="${graph.width}" height="${graph.height}" aria-hidden="true">
    <defs>${arrows}</defs>${paths}${counts}</svg>`
}

function spotlight(id: string): void {
  if (!layout || layout.resolvedMode !== 'dag') return
  const related = new Set([id])
  host.classList.toggle('spotlight', Boolean(id))
  host.querySelectorAll<SVGElement>('[data-edge]').forEach((path) => {
    const edge = layout!.edges[Number(path.dataset.edge)]
    const active = edge.from === id || edge.to === id
    if (active) {
      related.add(edge.from)
      related.add(edge.to)
    }
    path.classList.toggle('active', active)
    if (path.tagName === 'path') {
      path.setAttribute(
        'marker-end',
        `url(#arrow-${active || edge.kind === 'mention' ? 'brand' : 'edge'})`
      )
    }
  })
  host.querySelectorAll<HTMLElement>('.node-card').forEach((card) => {
    const peer = card.dataset.nodeId!
    card.classList.toggle('dimmed', Boolean(id && !related.has(peer)))
    card.classList.toggle('related', Boolean(id && related.has(peer)))
  })
}

function drawGraph(graph: DagLayoutResult): void {
  host.innerHTML = '<div id="dag-canvas"></div>'
  const canvas = element('dag-canvas')
  canvas.style.width = `${graph.width}px`
  const byId = new Map(nodes.map((node) => [node.id, node]))
  canvas.innerHTML = graph.nodes.map((box) => cardHtml(byId.get(box.id)!)).join('')
  const cards = Array.from(canvas.querySelectorAll<HTMLElement>('.node-card'))
  cards.forEach((card, index) => {
    card.style.width = `${graph.nodes[index].width}px`
  })
  const heights = new Map(cards.map((card) => [card.dataset.nodeId!, card.offsetHeight + 1]))
  layout = computeAdaptiveDagLayout(nodes, mentions, { ...layoutOptions(), heights })
  const measured = layout
  canvas.style.height = `${measured.height}px`
  cards.forEach((card, index) => {
    const box = measured.nodes[index]
    card.style.left = `${box.x}px`
    card.style.top = `${box.y}px`
    card.style.height = `${box.height}px`
    card.onmouseenter = () => spotlight(box.id)
    card.onmouseleave = () => spotlight(selected)
    card.addEventListener('focusin', () => spotlight(box.id))
    card.addEventListener('focusout', () => spotlight(selected))
  })
  const bands = measured.stageBands
    .map((band) => `<div class="stage-label" style="top:${band.y}px">${band.label}</div>`)
    .join('')
  canvas.insertAdjacentHTML('afterbegin', bands + edgeHtml(measured))
  const tiles = measured.nodes
    .map(
      (box) =>
        `<rect class="${box.input.tone}" x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}"
      rx="12" fill="var(--tone)" opacity="${selected && selected !== box.id ? 0.45 : 0.85}"/>`
    )
    .join('')
  minimap.innerHTML = `<svg viewBox="0 0 ${measured.width} ${measured.height}" preserveAspectRatio="none">
    ${tiles}<rect class="view"/></svg>`
  minimap.hidden = false
  applyZoom(zoom, false)
  spotlight(selected)
}

function drawFlow(graph: DagLayoutResult): void {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const lanes = graph.lanes.map((lane) => {
    const key = JSON.stringify([renderedEntity, lane.id])
    const open = expanded.get(key) ?? !lane.completed
    const title = lane.completed
      ? `✓ ${lane.title} · ${lane.nodes.length} completed`
      : `${lane.title} · ${lane.nodes.length}`
    return `<details class="lane${lane.completed ? ' completed' : ''}" data-key="${escapeHtml(key)}" ${open ? 'open' : ''}>
      <summary>${escapeHtml(title)}</summary>
      ${lane.nodes.map((node) => cardHtml(byId.get(node.id)!)).join('')}</details>`
  })
  host.innerHTML = `<div id="node-flow">${lanes.join('')}</div>`
  host.querySelectorAll<HTMLDetailsElement>('.lane').forEach((lane) => {
    lane.querySelector('summary')!.onclick = () => expanded.set(lane.dataset.key!, !lane.open)
  })
}

function layoutOptions() {
  return {
    graphKind: view === 'swarm' ? ('swarm' as const) : ('orchestration' as const),
    mode,
    containerWidth: host.clientWidth,
    viewportWidth: innerWidth
  }
}

function draw(reveal = false): void {
  if (!nodes.length) return
  const left = host.scrollLeft
  const top = host.scrollTop
  layout = computeAdaptiveDagLayout(nodes, mentions, layoutOptions())
  const flow = layout.resolvedMode === 'flow'
  host.dataset.mode = layout.resolvedMode
  host.classList.remove('spotlight')
  element('zoom').hidden = flow
  minimap.hidden = true
  if (flow) drawFlow(layout)
  else drawGraph(layout)
  const card = Array.from(host.querySelectorAll<HTMLElement>('.node-card')).find(
    (entry) => entry.dataset.nodeId === selected
  )
  card?.classList.add('selected')
  host.scrollTo(left, top)
  if (reveal && card) {
    const lane = card.closest('details')
    if (lane) {
      lane.open = true
      expanded.set(lane.dataset.key!, true)
    }
    card.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  updateMinimap()
}

host.onclick = (event) => {
  const target = event.target as Element
  const id = target.closest<HTMLElement>('.node-card')?.dataset.nodeId
  if (!id) return
  if (target.closest('[data-action="focus"]')) {
    const address = nodes.find((node) => node.id === id)?.focus
    if (address) void focus(address)
  } else chooseNode(id)
}

function renderAnchorBar(snap: ObserverSnapshot): void {
  const anchor = snap.anchor
  anchorBar.hidden = !anchor
  if (!anchor) return
  const scope = anchor.swarmTitle || anchor.runObjective || ''
  anchorText.textContent = scope ? `${anchor.label} · ${scope}` : anchor.label
  anchorText.title = anchor.summary
  anchorStatus.textContent = anchor.status
  anchorStatus.className = `pill status ${anchor.tone}`
  anchorFocusBtn.hidden = !anchor.focus || !orca.storage
}

function render(reveal = false): void {
  if (!snapshot || document.hidden || document.body.classList.contains('resizing')) return
  const snap = snapshot
  renderAnchorBar(snap)

  const swarmView = view === 'swarm'
  const active = swarmView
    ? snap.swarms.map((swarm) => ({ id: swarm.swarmKey, label: swarm.title }))
    : snap.orchestrationRuns.map((run) => ({ id: run.runId, label: run.objective }))
  const history = swarmView
    ? snap.archivedSwarms.map((swarm) => ({
        id: swarm.swarmKey,
        label: swarm.title,
        summary: `${swarm.memberCount} members · Board #${swarm.maxBoardSeq}`
      }))
    : snap.archivedRuns.map((run) => ({
        id: run.runId,
        label: run.objective,
        summary: `✓ ${run.doneCount}/${run.totalCount} · ${run.failedCount} failed`
      }))
  const options = showArchive ? [...active, ...history] : active
  const id = options.some((entry) => entry.id === chosen[view]) ? chosen[view] : options[0]?.id ?? ''
  const key = JSON.stringify([view, id])
  if (key !== renderedEntity) {
    selected = ''
    tab = 'summary'
    logRequest++
    zoom = 1
    host.scrollTo(0, 0)
    renderedEntity = key
  }
  chosen[view] = id
  element('tab-swarm').setAttribute('aria-selected', String(swarmView))
  element('tab-orch').setAttribute('aria-selected', String(!swarmView))
  const remote = element('source-pill')
  remote.hidden = snap.source?.mode !== 'remote'
  remote.title = snap.source?.endpoint ?? ''
  const status = element('status-pill')
  status.title = [snap.statusBar.tooltip, ...snap.warnings].join('\n')
  status.className = `pill ${snap.statusBar.tone}`
  status.textContent = snap.truncated
    ? 'Trimmed'
    : innerWidth < 760
      ? snap.alerts.length
        ? `!${snap.alerts.length}`
        : snap.warnings.length
          ? 'Warn'
          : 'Live'
      : snap.statusBar.text
  const label = (entry: { label: string }, index: number) =>
    `${index >= active.length ? 'Archive · ' : ''}${entry.label}`
  const sameOptions =
    entity.options.length === options.length &&
    options.every(
      (entry, index) =>
        entity.options[index].value === entry.id &&
        entity.options[index].textContent === label(entry, index)
    )
  if (!sameOptions) {
    entity.replaceChildren(...options.map((entry, index) => new Option(label(entry, index), entry.id)))
  }
  entity.value = id
  entity.disabled = !options.length
  entity.title = options.find((entry) => entry.id === id)?.label ?? ''
  archive.hidden = !history.length
  archive.setAttribute('aria-pressed', String(showArchive))
  const swarm = swarmView ? snap.swarms.find((entry) => entry.swarmKey === id) : undefined
  const run = !swarmView ? snap.orchestrationRuns.find((entry) => entry.runId === id) : undefined
  const count = swarm?.counts.killed ?? 0
  retired.hidden = !count
  retired.textContent = `Retired (${count})`
  retired.setAttribute('aria-pressed', String(showRetired))
  nodes = swarm ? swarmNodes(swarm, showRetired) : run ? runNodes(run) : []
  mentions = swarm?.mentionEdges.map((edge) => ({ ...edge, weight: edge.count, kind: 'mention' })) ?? []
  if (selected && !selectedNode()) {
    selected = ''
    logRequest++
  }
  renderDrawer()
  host.dataset.mode = resolveMode(mode, innerWidth)
  if (nodes.length) {
    draw(reveal)
    renderDrawer()
  } else {
    layout = undefined
    minimap.hidden = element('zoom').hidden = true
    const archived = history.find((entry) => entry.id === id)
    host.innerHTML = archived
      ? `<article class="archive"><span class="pill">Archive</span><h2>${escapeHtml(archived.label)}</h2><p>${escapeHtml(archived.summary)}</p></article>`
      : `<div class="empty">${escapeHtml(snap.warnings[0] || (swarmView ? 'No active swarms' : 'No active orchestration runs'))}</div>`
  }
}

function applySnapshot(next: ObserverSnapshot): void {
  if (
    snapshot &&
    (snapshot.source?.mode !== next.source?.mode || snapshot.source?.endpoint !== next.source?.endpoint)
  ) {
    renderedEntity = ''
  }
  if (!snapshot && !next.swarms.length && next.orchestrationRuns.length) view = 'orch'
  const previousDispatch = selectedNode()?.dispatchId
  snapshot = next
  render()
  const node = selectedNode()
  if (node && tab === 'logs' && previousDispatch !== node.dispatchId) void loadLogs(node)
}

async function refresh(forceRefresh = false): Promise<void> {
  const button = element('btn-refresh') as HTMLButtonElement
  button.disabled = true
  try {
    const next = await orca.plugin.request('radar.snapshot', { includeArchive: showArchive, forceRefresh })
    applySnapshot(next)
    const node = selectedNode()
    if (forceRefresh && node && tab === 'logs') void loadLogs(node)
  } catch (reason) {
    element('status-pill').textContent = 'Offline'
    notify(String(reason))
  } finally {
    button.disabled = false
  }
}

element('tab-swarm').onclick = () => {
  view = 'swarm'
  render()
}
element('tab-orch').onclick = () => {
  view = 'orch'
  render()
}
entity.onchange = () => {
  chosen[view] = entity.value
  render()
}
element('btn-refresh').onclick = () => void refresh(true)
retired.onclick = () => {
  showRetired = !showRetired
  render(true)
}
archive.onclick = () => {
  showArchive = !showArchive
  render()
  if (showArchive) void refresh()
}
document.querySelectorAll<HTMLButtonElement>('[data-layout]').forEach((button) => {
  button.onclick = () => {
    mode = button.dataset.layout as DagLayoutMode
    document
      .querySelectorAll('[data-layout]')
      .forEach((entry) => entry.setAttribute('aria-pressed', String(entry === button)))
    zoom = 1
    render(true)
  }
})
let frame = 0
function resize(): void {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(() => render(true))
}
window.addEventListener('resize', resize)
document.addEventListener('visibilitychange', resize)
document.fonts.ready.then(resize)
orca.on('theme', resize)
orca.plugin.on('radar.updated', (next) => applySnapshot(liveSnapshot(snapshot, next, showArchive)))
orca.plugin.on('radar.locate', (loc) => locateTarget(loc))
void restoreWidth()
void refresh()
