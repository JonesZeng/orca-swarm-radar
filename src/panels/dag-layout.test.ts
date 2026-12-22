import { assert, describe, test } from 'orca/testing'
import { buildOrchStages, buildSwarmDagTree, compactModelBadge } from '../model/dag.ts'
import type { OrchItemView, SwarmMemberView } from '../protocol.ts'
import {
  drawerWidth,
  resolveMode,
  computeAdaptiveDagLayout,
  type DagCrossEdgeInput,
  type DagNodeInput,
  type PositionedNode
} from './dag-layout.ts'

function assertNoOverlaps(nodes: readonly PositionedNode[]): void {
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i]
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j]
      const overlapX = a.x < b.x + b.width && a.x + a.width > b.x
      const overlapY = a.y < b.y + b.height && a.y + a.height > b.y
      assert.equal(
        overlapX && overlapY,
        false,
        `Nodes "${a.id}" (${a.x},${a.y},${a.width}x${a.height}) and "${b.id}" (${b.x},${b.y},${b.width}x${b.height}) overlap`
      )
    }
  }
}

function makeSwarmNodes(workerCount: number, helpersPerWorker = 0): DagNodeInput[] {
  const nodes: DagNodeInput[] = [
    {
      id: 'coordinator',
      label: '@coordinator',
      subtitle: 'Coordinating tracks and parity verification.',
      status: 'RUNNING',
      tone: 'accent',
      modelBadge: 'neon-xhigh',
      parentId: null,
      isRoot: true
    }
  ]

  for (let i = 1; i <= workerCount; i += 1) {
    const wid = `worker-${i}`
    nodes.push({
      id: wid,
      label: `@${wid}`,
      subtitle: `Track ${i} active kernel profiling`,
      status: i === 2 ? 'STALLED' : i === 5 ? 'IDLE' : 'RUNNING',
      tone: i === 2 ? 'warning' : i === 5 ? 'neutral' : 'accent',
      modelBadge: i % 3 === 0 ? 'neon-high' : 'flash',
      metricPill: i === 3 ? '+2 lag' : undefined,
      parentId: 'coordinator'
    })

    for (let h = 1; h <= helpersPerWorker; h += 1) {
      nodes.push({
        id: `${wid}-h${h}`,
        label: `@${wid}-h${h}`,
        subtitle: `Sub-helper ${h} under ${wid}`,
        status: 'RUNNING',
        tone: 'accent',
        modelBadge: 'flash',
        parentId: wid
      })
    }
  }

  return nodes
}

describe('adaptive card layout', () => {
  test('1x8 Swarm at 360px resolves to a single flow and retains all relationships', () => {
    const nodes = makeSwarmNodes(8)
    const mentions: DagCrossEdgeInput[] = [
      { from: 'worker-1', to: 'coordinator', kind: 'mention', weight: 4 },
      { from: 'worker-3', to: 'worker-6', kind: 'mention', weight: 2 }
    ]

    const layout = computeAdaptiveDagLayout(nodes, mentions, {
      graphKind: 'swarm',
      containerWidth: 360,
      mode: 'auto'
    })

    assert.equal(layout.resolvedMode, 'flow')
    assert.equal(layout.columns, 1)
    assert.equal(layout.nodes.length, 9)
    assert.ok(layout.nodes.every(node => node.width >= 220))
    assertNoOverlaps(layout.nodes)

    const coord = layout.nodes.find((n) => n.id === 'coordinator')!
    const w1 = layout.nodes.find((n) => n.id === 'worker-1')!
    assert.equal(w1.x, coord.x)
    assert.ok(w1.y > coord.y + coord.height)

    // Hierarchy edges + cross-mention edges exist
    assert.equal(layout.edges.filter((e) => e.kind === 'hierarchy').length, 8)
    assert.equal(layout.edges.filter((e) => e.kind === 'mention').length, 2)
  })

  test('1x8 two-layer Swarm at 620px resolves to 2-column grid with >=200px cards and zero overlap', () => {
    const nodes = makeSwarmNodes(8)
    const layout = computeAdaptiveDagLayout(nodes, [], {
      graphKind: 'swarm',
      containerWidth: 620,
      mode: 'auto'
    })

    assert.equal(layout.resolvedMode, 'dag')
    assert.equal(layout.columns, 2)
    assert.equal(layout.nodes.length, 9)
    assert.ok(layout.nodes.every(node => node.width >= 200))
    assertNoOverlaps(layout.nodes)
    assert.equal(layout.edges.filter((e) => e.kind === 'hierarchy').length, 8)
  })

  test('1x8 Swarm at 1280px fills four readable columns', () => {
    const nodes = makeSwarmNodes(8)
    const layout = computeAdaptiveDagLayout(nodes, [], {
      graphKind: 'swarm',
      containerWidth: 1280,
      mode: 'auto'
    })

    assert.equal(layout.resolvedMode, 'dag')
    assert.equal(layout.columns, 4)
    assert.equal(layout.nodes.length, 9)
    assert.ok(layout.nodes.every(node => node.width >= 200))
    assertNoOverlaps(layout.nodes)
  })

  test('1x3 Swarm at 900px shares one row below the coordinator', () => {
    const nodes = makeSwarmNodes(3)
    const layout = computeAdaptiveDagLayout(nodes, [], {
      graphKind: 'swarm',
      containerWidth: 900,
      mode: 'auto'
    })

    assert.equal(layout.resolvedMode, 'dag')
    assert.equal(layout.nodes.length, 4)
    assert.ok(layout.nodes.every(node => node.width >= 200))
    assertNoOverlaps(layout.nodes)

    // All 3 workers share the same Y row below coordinator
    const coord = layout.nodes.find((n) => n.id === 'coordinator')!
    const workers = layout.nodes.filter((n) => n.id !== 'coordinator')
    assert.ok(workers.every((w) => w.y === workers[0].y && w.y > coord.y + coord.height))
  })

  test('multi-layer 1x4x2 Swarm respects measured card heights and parent order', () => {
    const nodes = makeSwarmNodes(4, 2) // 1 coord + 4 leads + 8 helpers = 13 nodes

    for (const width of [360, 680, 1080]) {
      const layout = computeAdaptiveDagLayout(nodes, [], {
        graphKind: 'swarm',
        containerWidth: width,
        mode: 'auto',
        heights: new Map([['worker-1', 240], ['worker-4-h1', 320]])
      })

      assert.equal(layout.nodes.length, 13)
      assert.ok(layout.nodes.find(node => node.id === 'worker-1')!.height >= 240)
      assert.ok(layout.nodes.find(node => node.id === 'worker-4-h1')!.height >= 320)
      assertNoOverlaps(layout.nodes)

      for (const edge of layout.edges) {
        const parent = layout.nodes.find(node => node.id === edge.from)!
        const child = layout.nodes.find(node => node.id === edge.to)!
        assert.ok(child.y > parent.y + parent.height)
        assert.ok(!edge.path.includes('C') && !edge.path.includes('NaN'))
      }
    }
  })

  test('auto switches at 520px and manual modes override the viewport', () => {
    assert.equal(resolveMode('auto', 519), 'flow')
    assert.equal(resolveMode('auto', 520), 'dag')
    assert.equal(resolveMode('flow', 1280), 'flow')
    const nodes = makeSwarmNodes(8)
    for (const mode of ['flow', 'dag'] as const) {
      const layout = computeAdaptiveDagLayout(nodes, [], {
        graphKind: 'swarm',
        containerWidth: 360,
        mode
      })
      assert.equal(layout.resolvedMode, mode)
      assert.ok(layout.nodes.every(node => node.width >= 200))
      assertNoOverlaps(layout.nodes)
    }
  })

  test('drawer width clamps at both bounds and becomes full width through 560px', () => {
    assert.equal(drawerWidth(900, 360), 360)
    assert.equal(drawerWidth(300, 560), 560)
    assert.equal(drawerWidth(100, 561), 280)
    assert.equal(drawerWidth(456, 1280), 456)
    assert.equal(drawerWidth(2000, 1280), 921)
  })

  test('barycenter sorts inverted siblings without changing input or losing long dependencies', () => {
    const nodes = ['left', 'right', 'right-child', 'left-child', 'final'].map((id, index) => ({
      id, label: id, status: 'ready', tone: 'neutral' as const, parentId: null,
      deps: [[], [], ['right'], ['left'], ['left', 'right-child', 'left-child']][index]
    }))
    const layout = computeAdaptiveDagLayout(nodes, [], {
      graphKind: 'orchestration', containerWidth: 1000, mode: 'auto'
    })
    const position = (id: string) => layout.nodes.find(node => node.id === id)!.x
    assert.ok((position('left') - position('right')) * (position('left-child') - position('right-child')) > 0)
    assert.equal(nodes[2].id, 'right-child')
    assert.equal(layout.edges.length, 5)
    assert.ok(layout.edges.every(edge => edge.kind === 'dep'))
    const long = layout.edges.find(edge => edge.from === 'left' && edge.to === 'final')!
    assert.ok(long.path.includes('Q') && !long.path.includes('C'))
  })

  test('a mention can share a pair with a parent link and reverse direction independently', () => {
    const nodes = makeSwarmNodes(2)
    const layout = computeAdaptiveDagLayout(nodes, [
      { from: 'coordinator', to: 'worker-1', kind: 'mention', weight: 2 },
      { from: 'worker-1', to: 'coordinator', kind: 'mention', weight: 1 },
      { from: 'worker-1', to: 'missing', kind: 'mention' }
    ], { graphKind: 'swarm', mode: 'dag', containerWidth: 900 })
    assert.equal(layout.edges.length, 4)
    assert.equal(new Set(layout.edges.map(edge => edge.path)).size, 4)
  })

  test('Orchestration multi-stage deps DAG computes topological stages and handles cycles safely', () => {
    const orchNodes: DagNodeInput[] = [
      { id: 'run_root', label: 'Ship v0.3.0', status: 'ACTIVE', tone: 'accent', parentId: null, isRoot: true },
      { id: 't1', label: 'Build layout', status: 'completed', tone: 'success', parentId: null, deps: [] },
      { id: 't2', label: 'Wire map panel', status: 'dispatched', tone: 'accent', parentId: null, deps: ['t1'] },
      { id: 't3', label: 'Wire overview panel', status: 'dispatched', tone: 'accent', parentId: null, deps: ['t1'] },
      { id: 't4', label: 'Run e2e verify', status: 'blocked', tone: 'warning', parentId: null, deps: ['t2', 't3'] }
    ]

    const narrowLayout = computeAdaptiveDagLayout(orchNodes, [], {
      graphKind: 'orchestration',
      containerWidth: 380,
      mode: 'auto'
    })
    assert.equal(narrowLayout.resolvedMode, 'flow')
    assert.deepEqual(narrowLayout.lanes.map(lane => lane.completed), [false, true, false, false])
    assert.equal(narrowLayout.hasCycle, false)
    assert.equal(narrowLayout.stageBands.length, 3)
    assertNoOverlaps(narrowLayout.nodes)

    const depthOf = (id: string) => narrowLayout.nodes.find((n) => n.id === id)!.depth
    assert.equal(depthOf('run_root'), 0)
    assert.equal(depthOf('t1'), 1)
    assert.equal(depthOf('t2'), 2)
    assert.equal(depthOf('t3'), 2)
    assert.equal(depthOf('t4'), 3)

    const wideLayout = computeAdaptiveDagLayout(orchNodes, [], {
      graphKind: 'orchestration',
      containerWidth: 900,
      mode: 'auto'
    })
    assert.equal(wideLayout.resolvedMode, 'dag')
    assertNoOverlaps(wideLayout.nodes)

    // Cycle safety: A -> B -> A must terminate cleanly and flag hasCycle
    const cyclicNodes: DagNodeInput[] = [
      { id: 'run_root', label: 'Cycle Test', status: 'ACTIVE', tone: 'accent', parentId: null, isRoot: true },
      { id: 'a', label: 'Task A', status: 'blocked', tone: 'warning', parentId: null, deps: ['b'] },
      { id: 'b', label: 'Task B', status: 'blocked', tone: 'warning', parentId: null, deps: ['a'] }
    ]
    const cyclicLayout = computeAdaptiveDagLayout(cyclicNodes, [], {
      graphKind: 'orchestration',
      containerWidth: 420,
      mode: 'auto'
    })
    assert.equal(cyclicLayout.hasCycle, true)
    assert.equal(cyclicLayout.nodes.length, 3)
    assertNoOverlaps(cyclicLayout.nodes)
  })

  test('shared model helpers format compact model badges, re-parent killed intermediaries, and stage orch tasks', () => {
    assert.equal(compactModelBadge('gemini-4-neon', 'gemini-4-neon-xhigh'), 'neon-xhigh')
    assert.equal(compactModelBadge('gemini-4-neon', 'gemini-4-neon-high'), 'neon-high')
    assert.equal(compactModelBadge('gemini-flash', 'gemini-flash-worker-agy'), 'flash')
    assert.equal(compactModelBadge('Opus 5.5'), 'opus-5.5')

    const members: SwarmMemberView[] = [
      {
        name: 'coordinator',
        conversationId: 'c0',
        role: 'coordinator',
        addedBy: null,
        model: 'gemini-4-neon',
        rawModel: 'gemini-4-neon-xhigh',
        status: 'RUNNING',
        lastActivityMs: 1000,
        unreadLag: 0,
        lastReadSeq: 5,
        stepCount: 10,
        latestUpdate: 'Lead',
        threadId: null,
        workspacePath: null
      },
      {
        name: 'old-lead',
        conversationId: 'c1',
        role: 'worker',
        addedBy: 'coordinator',
        model: 'gemini-flash',
        rawModel: 'gemini-flash-worker-agy',
        status: 'KILLED',
        lastActivityMs: 900,
        unreadLag: 0,
        lastReadSeq: 2,
        stepCount: 5,
        latestUpdate: 'Retired',
        threadId: null,
        workspacePath: null
      },
      {
        name: 'active-sub',
        conversationId: 'c2',
        role: 'worker',
        addedBy: 'old-lead',
        model: 'gemini-flash',
        rawModel: 'gemini-flash-worker-agy',
        status: 'RUNNING',
        lastActivityMs: 1000,
        unreadLag: 0,
        lastReadSeq: 5,
        stepCount: 7,
        latestUpdate: 'Still working',
        threadId: null,
        workspacePath: null
      }
    ]

    const activeTree = buildSwarmDagTree(members, [], { includeKilled: false })
    assert.equal(activeTree.retiredCount, 1)
    assert.equal(activeTree.orderedNodes.length, 2)
    assert.equal(activeTree.nodesByName.get('active-sub')?.parentId, 'coordinator')

    const items: OrchItemView[] = [
      {
        taskId: 't1',
        dispatchId: null,
        parentTaskId: null,
        deps: [],
        title: 'Stage 0',
        status: 'completed',
        dispatchStatus: null,
        presence: null,
        stalled: false,
        model: null,
        assignee: null,
        note: '',
        failure: null,
        startedAtMs: null,
        updatedAtMs: null,
        durationSec: null,
        depth: 1
      },
      {
        taskId: 't2',
        dispatchId: null,
        parentTaskId: null,
        deps: ['t1'],
        title: 'Stage 1',
        status: 'dispatched',
        dispatchStatus: 'dispatched',
        presence: 'working',
        stalled: false,
        model: 'Opus 5.5',
        assignee: null,
        note: 'Working',
        failure: null,
        startedAtMs: null,
        updatedAtMs: null,
        durationSec: null,
        depth: 2
      }
    ]

    const staged = buildOrchStages(items)
    assert.equal(staged.hasCycle, false)
    assert.equal(staged.stages.length, 2)
    assert.deepEqual(staged.stages[1].depStages, [0])
  })
})
