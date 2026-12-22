import type {
  OrchItemView,
  SwarmMemberView,
  SwarmMentionEdge
} from '../protocol.ts'

export interface SwarmDagTreeNode {
  member: SwarmMemberView
  depth: number
  parentId: string | null
  children: SwarmDagTreeNode[]
  outgoingMentions: SwarmMentionEdge[]
  incomingMentions: SwarmMentionEdge[]
}

export interface SwarmDagTree {
  roots: SwarmDagTreeNode[]
  nodesByName: Map<string, SwarmDagTreeNode>
  orderedNodes: SwarmDagTreeNode[]
  maxDepth: number
  layerCounts: number[]
  retiredCount: number
  retiredMembers: SwarmMemberView[]
}

type TaskLinks = Pick<OrchItemView, 'taskId' | 'parentTaskId' | 'deps'>

export interface OrchDagStage<Task extends TaskLinks = OrchItemView> {
  stageIndex: number
  items: Task[]
  depStages: number[]
}

export interface OrchDagGraph<Task extends TaskLinks = OrchItemView> {
  stages: OrchDagStage<Task>[]
  depthById: Map<string, number>
  parentsById: Map<string, string[]>
  childrenById: Map<string, string[]>
  maxDepth: number
  layerCounts: number[]
  hasCycle: boolean
}

/**
 * Formats a raw or shortened model identifier into a compact, high-signal badge
 * so upgraded models (e.g. `neon-xhigh`, `neon-high`, `opus`, `flash`) stand out
 * clearly inside narrow DAG cards.
 */
export function compactModelBadge(model: string, rawModel?: string): string {
  const source = (rawModel && rawModel.trim()) || (model && model.trim()) || ''
  if (!source || source === '—' || source === '-') {
    return '—'
  }

  let clean = source.trim()
  if (clean.includes('/')) {
    clean = clean.slice(clean.lastIndexOf('/') + 1)
  }
  clean = clean
    .replace(/\[[^\]]+\]/g, '')
    .replace(/-worker-agy$/i, '')
    .replace(/-agy$/i, '')
    .replace(/-\d{8}$/, '')
    .trim()

  const lower = clean.toLowerCase()

  if (lower.includes('neon')) {
    if (lower.includes('xhigh') || lower.includes('extra-high')) return 'neon-xhigh'
    if (lower.includes('high')) return 'neon-high'
    if (lower.includes('medium') || lower.includes('med')) return 'neon-med'
    if (lower.includes('low')) return 'neon-low'
    return 'neon'
  }

  if (lower.includes('flash')) {
    if (lower.includes('lite')) return 'flash-lite'
    return 'flash'
  }

  if (lower.includes('opus')) {
    const ver = lower.match(/opus[\s_-]*(\d+(?:\.\d+)?)/)
    return ver ? `opus-${ver[1]}` : 'opus'
  }

  if (lower.includes('sonnet')) {
    const ver = lower.match(/sonnet[\s_-]*(\d+(?:\.\d+)?)/)
    return ver ? `sonnet-${ver[1]}` : 'sonnet'
  }

  if (lower.includes('haiku')) {
    return 'haiku'
  }

  if (lower.includes('codex')) {
    return 'codex'
  }

  if (/^gemini(?:-[\d.]+)?-pro\b/.test(lower)) {
    return 'gemini-pro'
  }

  const normalized = clean.replace(/\s+/g, '-')
  return normalized.length > 14 ? `${normalized.slice(0, 13)}…` : normalized
}

/**
 * Builds a cycle-safe Swarm hierarchy tree from `addedBy` relationships and attaches
 * per-node `@mention` edges. Optionally hides `KILLED` members while re-attaching any
 * active children to their nearest surviving ancestor so no active worker is lost.
 */
export function buildSwarmDagTree(
  members: readonly SwarmMemberView[],
  mentionEdges: readonly SwarmMentionEdge[],
  options: { includeKilled?: boolean } = {}
): SwarmDagTree {
  const includeKilled = options.includeKilled ?? true
  const allByName = new Map(members.map((m) => [m.name, m]))

  const retiredMembers = members.filter((m) => m.status === 'KILLED')
  const visibleMembers = includeKilled
    ? [...members]
    : members.filter((m) => m.status !== 'KILLED')

  // If every member is killed and caller asked to hide killed, fall back to showing all
  // so the graph doesn't look falsely empty.
  const effectiveMembers = visibleMembers.length > 0 ? visibleMembers : [...members]
  const visibleByName = new Map(effectiveMembers.map((m) => [m.name, m]))

  // Resolve effective parent for each visible member (skipping hidden killed intermediaries)
  const effectiveParent = new Map<string, string | null>()
  for (const m of effectiveMembers) {
    let cursor = m.addedBy
    const seen = new Set<string>([m.name])
    let resolved: string | null = null
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      if (visibleByName.has(cursor)) {
        resolved = cursor
        break
      }
      const hiddenParent = allByName.get(cursor)
      cursor = hiddenParent?.addedBy ?? null
    }
    effectiveParent.set(m.name, resolved)
  }

  const childrenMap = new Map<string, SwarmMemberView[]>()
  const rootCandidates: SwarmMemberView[] = []

  for (const m of effectiveMembers) {
    const pid = effectiveParent.get(m.name) ?? null
    if (pid && visibleByName.has(pid) && pid !== m.name) {
      const list = childrenMap.get(pid) ?? []
      list.push(m)
      childrenMap.set(pid, list)
    } else {
      rootCandidates.push(m)
    }
  }

  // Prefer coordinator first among roots
  rootCandidates.sort((a, b) => {
    const aCoord = a.role === 'coordinator' || a.name === 'coordinator' ? 0 : 1
    const bCoord = b.role === 'coordinator' || b.name === 'coordinator' ? 0 : 1
    if (aCoord !== bCoord) return aCoord - bCoord
    return 0
  })

  if (rootCandidates.length === 0 && effectiveMembers.length > 0) {
    rootCandidates.push(effectiveMembers[0])
  }

  // Index mention edges among visible members
  const outgoingByName = new Map<string, SwarmMentionEdge[]>()
  const incomingByName = new Map<string, SwarmMentionEdge[]>()
  for (const edge of mentionEdges) {
    if (!visibleByName.has(edge.from) || !visibleByName.has(edge.to) || edge.from === edge.to) {
      continue
    }
    const outList = outgoingByName.get(edge.from) ?? []
    outList.push(edge)
    outgoingByName.set(edge.from, outList)

    const inList = incomingByName.get(edge.to) ?? []
    inList.push(edge)
    incomingByName.set(edge.to, inList)
  }

  const nodesByName = new Map<string, SwarmDagTreeNode>()
  const orderedNodes: SwarmDagTreeNode[] = []
  const visited = new Set<string>()
  const layerCounts: number[] = []
  let maxDepth = 0

  function buildNode(
    member: SwarmMemberView,
    depth: number,
    parentId: string | null
  ): SwarmDagTreeNode {
    visited.add(member.name)
    maxDepth = Math.max(maxDepth, depth)
    layerCounts[depth] = (layerCounts[depth] ?? 0) + 1

    const node: SwarmDagTreeNode = {
      member,
      depth,
      parentId,
      children: [],
      outgoingMentions: outgoingByName.get(member.name) ?? [],
      incomingMentions: incomingByName.get(member.name) ?? []
    }
    nodesByName.set(member.name, node)
    orderedNodes.push(node)

    for (const child of childrenMap.get(member.name) ?? []) {
      if (!visited.has(child.name)) {
        node.children.push(buildNode(child, depth + 1, member.name))
      }
    }
    return node
  }

  const roots: SwarmDagTreeNode[] = []
  for (const r of rootCandidates) {
    if (!visited.has(r.name)) {
      roots.push(buildNode(r, 0, null))
    }
  }

  // Attach any disconnected cycle members safely under primary root (or as root)
  for (const m of effectiveMembers) {
    if (!visited.has(m.name)) {
      if (roots.length > 0) {
        roots[0].children.push(buildNode(m, 1, roots[0].member.name))
      } else {
        roots.push(buildNode(m, 0, null))
      }
    }
  }

  return {
    roots,
    nodesByName,
    orderedNodes,
    maxDepth,
    layerCounts,
    retiredCount: retiredMembers.length,
    retiredMembers
  }
}

/**
 * Computes cycle-safe topological stages for Orchestration tasks from `parentTaskId`
 * and `deps` relationships.
 */
export function buildOrchStages<Task extends TaskLinks>(items: readonly Task[]): OrchDagGraph<Task> {
  const byId = new Map(items.map((item) => [item.taskId, item]))
  const parentsById = new Map<string, string[]>()
  const childrenById = new Map<string, string[]>()

  for (const item of items) {
    const parents: string[] = []
    if (item.parentTaskId && byId.has(item.parentTaskId) && item.parentTaskId !== item.taskId) {
      parents.push(item.parentTaskId)
    }
    for (const dep of item.deps) {
      if (byId.has(dep) && dep !== item.taskId && !parents.includes(dep)) {
        parents.push(dep)
      }
    }
    parentsById.set(item.taskId, parents)
    for (const p of parents) {
      const list = childrenById.get(p) ?? []
      list.push(item.taskId)
      childrenById.set(p, list)
    }
  }

  const depthById = new Map<string, number>()
  const visiting = new Set<string>()
  let hasCycle = false

  function computeDepth(id: string): number {
    const cached = depthById.get(id)
    if (cached !== undefined) {
      return cached
    }
    if (visiting.has(id)) {
      hasCycle = true
      return 0
    }
    visiting.add(id)
    const parents = parentsById.get(id) ?? []
    let depth = 0
    for (const p of parents) {
      if (visiting.has(p)) {
        hasCycle = true
        continue
      }
      depth = Math.max(depth, computeDepth(p) + 1)
    }
    visiting.delete(id)
    depthById.set(id, depth)
    return depth
  }

  for (const item of items) {
    computeDepth(item.taskId)
  }

  const stageItems = new Map<number, Task[]>()
  let maxDepth = 0
  for (const item of items) {
    const d = depthById.get(item.taskId) ?? 0
    maxDepth = Math.max(maxDepth, d)
    const list = stageItems.get(d) ?? []
    list.push(item)
    stageItems.set(d, list)
  }

  const stageKeys = [...stageItems.keys()].sort((a, b) => a - b)
  const stages: OrchDagStage<Task>[] = stageKeys.map((stageIndex) => {
    const list = stageItems.get(stageIndex) ?? []
    const depStageSet = new Set<number>()
    for (const item of list) {
      for (const p of parentsById.get(item.taskId) ?? []) {
        const pd = depthById.get(p)
        if (pd !== undefined && pd < stageIndex) {
          depStageSet.add(pd)
        }
      }
    }
    return {
      stageIndex,
      items: list,
      depStages: [...depStageSet].sort((a, b) => a - b)
    }
  })

  const layerCounts: number[] = []
  for (const stage of stages) {
    layerCounts[stage.stageIndex] = stage.items.length
  }

  return {
    stages,
    depthById,
    parentsById,
    childrenById,
    maxDepth,
    layerCounts,
    hasCycle
  }
}
