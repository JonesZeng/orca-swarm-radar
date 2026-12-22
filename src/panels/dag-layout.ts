import { buildOrchStages } from '../model/dag.ts'

export type DagLayoutMode = 'auto' | 'flow' | 'dag'
export type DagTone = 'accent' | 'neutral' | 'warning' | 'danger' | 'success'
export interface DagNodeInput {
  id: string
  label: string
  subtitle?: string
  status: string
  tone: DagTone
  modelBadge?: string
  metricPill?: string
  parentId: string | null
  deps?: string[]
  isRoot?: boolean
  thread?: { id: string; title: string }
}

export interface DagCrossEdgeInput {
  from: string
  to: string
  kind: 'hierarchy' | 'dep' | 'mention'
  weight?: number
}

export interface PositionedNode {
  id: string
  x: number
  y: number
  width: number
  height: number
  depth: number
  row: number
  input: DagNodeInput
}

interface DagLayoutOptions {
  graphKind: 'swarm' | 'orchestration'
  containerWidth: number
  mode: DagLayoutMode
  viewportWidth?: number
  heights?: ReadonlyMap<string, number>
}

export function resolveMode(mode: DagLayoutMode, viewportWidth: number): 'flow' | 'dag' {
  return mode === 'auto' ? (viewportWidth < 520 ? 'flow' : 'dag') : mode
}

export function drawerWidth(requested: number, viewportWidth: number): number {
  if (viewportWidth <= 560) return viewportWidth
  return Math.min(Math.floor(viewportWidth * 0.72), Math.max(280, Math.round(requested)))
}

function orderLayers(
  layers: string[][],
  parents: ReadonlyMap<string, string[]>,
  children: ReadonlyMap<string, string[]>
): void {
  const positions = new Map<string, number>()
  function indexLayer(layer: string[]): void {
    layer.forEach((id, index) => positions.set(id, (index + 0.5) / layer.length))
  }
  layers.forEach(indexLayer)
  for (const neighbors of [parents, children, parents]) {
    for (const layer of neighbors === parents ? layers : [...layers].reverse()) {
      const center = new Map<string, number>()
      for (const id of layer) {
        const linked = neighbors.get(id) ?? []
        center.set(id, linked.length
          ? linked.reduce((sum, peer) => sum + positions.get(peer)!, 0) / linked.length
          : positions.get(id)!)
      }
      layer.sort((first, second) => center.get(first)! - center.get(second)!)
      indexLayer(layer)
    }
  }
}

type Point = [number, number]

export function roundedPath(points: Point[], radius = 10): string {
  let path = `M${points[0].join(' ')}`
  for (let index = 1; index < points.length - 1; index++) {
    const [left, top] = points[index]
    function near([otherLeft, otherTop]: Point): string {
      const deltaX = otherLeft - left
      const deltaY = otherTop - top
      const distance = Math.min(radius, Math.hypot(deltaX, deltaY) / 2)
      return `${left + Math.sign(deltaX) * distance} ${top + Math.sign(deltaY) * distance}`
    }
    path += ` L${near(points[index - 1])} Q${left} ${top} ${near(points[index + 1])}`
  }
  return `${path} L${points[points.length - 1].join(' ')}`
}

function route(edge: DagCrossEdgeInput, source: PositionedNode, target: PositionedNode, width: number) {
  const mention = edge.kind === 'mention'
  const direction = source.row <= target.row ? 1 : -1
  const from = source.x + source.width / 2 + (mention ? 32 : 0)
  const to = target.x + target.width / 2 - (mention ? 32 : 0)
  const start = source.y + (direction > 0 ? source.height : 0)
  const end = target.y + (direction > 0 ? 0 : target.height)
  const gap = Math.abs(target.row - source.row)
  let points: Point[]
  let labelY: number
  if (!gap) {
    const track = source.y - (source.x < target.x ? 14 : 29)
    points = [[from, source.y], [from, track], [to, track], [to, target.y]]
    labelY = track
  } else if (gap === 1) {
    const track = (start + end) / 2 + (mention ? 9 * direction : 0)
    points = from === to ? [[from, start], [to, end]] :
      [[from, start], [from, track], [to, track], [to, end]]
    labelY = track
  } else {
    const margin = mention ? 9 : 17
    const rail = from + to > width ? width - margin : margin
    const exit = start + direction * (mention ? 13 : 22)
    const entry = end - direction * (mention ? 13 : 22)
    points = [[from, start], [from, exit], [rail, exit], [rail, entry], [to, entry], [to, end]]
    labelY = entry
  }
  return { ...edge, path: roundedPath(points), labelX: to, labelY }
}

export function computeAdaptiveDagLayout(
  nodes: readonly DagNodeInput[],
  crossEdges: readonly DagCrossEdgeInput[],
  options: DagLayoutOptions
) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const orchestration = options.graphKind === 'orchestration'
  const root = orchestration ? nodes.find(node => node.isRoot) : undefined
  const graph = buildOrchStages(nodes.map(node => {
    const deps = node.deps ?? []
    const hasParent = node.parentId && byId.has(node.parentId)
    const attach = root && node !== root && !hasParent && !deps.some(id => byId.has(id))
    return { taskId: node.id, parentTaskId: attach ? root.id : node.parentId, deps }
  }))
  const layers = graph.stages.map(stage => stage.items.map(item => item.taskId))
  orderLayers(layers, graph.parentsById, graph.childrenById)

  const resolvedMode = resolveMode(options.mode, options.viewportWidth ?? options.containerWidth)
  const flow = resolvedMode === 'flow'
  const width = Math.max(flow ? 1 : 290, Math.floor(options.containerWidth))
  const gap = 32
  const maxLayer = Math.max(1, ...graph.layerCounts)
  const capacity = Math.max(1, Math.floor((width - 56 + gap) / (214 + gap)))
  const columns = flow ? 1 : Math.min(4, capacity, maxLayer)
  const cardWidth = flow ? width - 24 : Math.min(columns === 1 ? 440 : 346,
    Math.floor((width - 56 - (columns - 1) * gap) / columns))
  const positioned: PositionedNode[] = []
  const stageBands: { label: string; y: number }[] = []
  const lanes = new Map<string, { id: string; title: string; nodes: DagNodeInput[] }>()
  const links: DagCrossEdgeInput[] = []
  let top = 22
  let row = 0
  layers.forEach((layer, depth) => {
    const stage = depth + (root ? 0 : 1)
    const title = stage ? `Stage ${stage}` : 'Run'
    if (orchestration && stage) {
      stageBands.push({ label: `${title} · ${layer.length}`, y: top - 12 })
      top += 30
    }
    for (let start = 0; start < layer.length; start += columns) {
      const group = layer.slice(start, start + columns)
      const height = Math.max(100, ...group.map(id => options.heights?.get(id) ?? 118))
      const left = Math.floor((width - group.length * (cardWidth + gap) + gap) / 2)
      group.forEach((id, column) => {
        const input = byId.get(id)!
        const thread = orchestration ? { id: `stage-${stage}`, title } :
          input.thread ?? { id: 'unassigned', title: 'Collaborators' }
        const lane = lanes.get(thread.id) ?? { ...thread, nodes: [] }
        lane.nodes.push(input)
        lanes.set(thread.id, lane)
        positioned.push({
          id, input, row, depth, x: left + column * (cardWidth + gap),
          y: top, width: cardWidth, height
        })
        for (const parent of graph.parentsById.get(id) ?? []) {
          const kind = orchestration && parent !== root?.id ? 'dep' : 'hierarchy'
          links.push({ from: parent, to: id, kind })
        }
      })
      top += height + 48
      row++
    }
  })
  const positions = new Map(positioned.map(node => [node.id, node]))
  const seen = new Set<string>()
  const edges = [...links, ...crossEdges].flatMap(edge => {
    const from = positions.get(edge.from)
    const to = positions.get(edge.to)
    const key = JSON.stringify([edge.kind, edge.from, edge.to])
    if (!from || !to || from === to || seen.has(key)) return []
    seen.add(key)
    return [route(edge, from, to, width)]
  })
  return {
    resolvedMode, width, height: top, columns, nodes: positioned, edges, stageBands,
    hasCycle: graph.hasCycle,
    lanes: [...lanes.values()].map(lane => ({
      ...lane, completed: orchestration && lane.nodes.every(node => node.status.toLowerCase() === 'completed')
    }))
  }
}

export type DagLayoutResult = ReturnType<typeof computeAdaptiveDagLayout>
