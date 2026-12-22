import { assert, describe, test } from 'orca/testing'
import { activeMixedSnapshot } from './overview.check.ts'
import { cardHtml, logsHtml, runNodes, summaryHtml, swarmNodes } from './map-view.ts'

describe('Map cards and drawer', () => {
  test('gates and jumps belong to the summary while output and the tool filter belong to logs', () => {
    const nodes = runNodes(activeMixedSnapshot.orchestrationRuns[0])
    const task = nodes[1]
    const summary = summaryHtml(task, nodes, [{ from: nodes[0].id, to: task.id, kind: 'dep' }])
    assert.ok(summary.includes('<ol><li>Approve</li><li>Hold</li></ol>'))
    assert.ok(summary.includes('data-peer=') && summary.includes('drawer-focus'))
    assert.ok(!summary.includes('Worker Output') && !summary.includes('<pre>'))
    const logs = logsHtml(
      task,
      {
        dispatchId: 'output',
        source: 'archive',
        lines: ['ordinary event', 'error <bad>'],
        truncated: false
      },
      true
    )
    assert.ok(logs.includes('Worker Output') && logs.includes('error &lt;bad&gt;'))
    assert.ok(!logs.includes('ordinary event') && !logs.includes('<ol>') && !logs.includes(' open'))
  })

  test('thread cards preserve rich text and escape HTML markup, with separate closed logs', () => {
    const nodes = swarmNodes(activeMixedSnapshot.swarms[0], false)
    const node = nodes.find((entry) => entry.id === 'bench-worker')!
    const text = 'Adaptive pool passed 4/4 parity suites with -8.4ms p99 delta & <em>report</em>.'
    const card = cardHtml({ ...node, subtitle: text })
    assert.ok(card.includes('-8.4ms p99 delta &amp; &lt;em&gt;report&lt;/em&gt;.'))
    assert.ok(!card.includes('<em>') && !card.includes('<text'))
    assert.ok(node.thread?.title)
    assert.ok(!summaryHtml(node, nodes, []).includes('Board Posts'))
    const logs = logsHtml(
      node,
      {
        ...node.member!,
        conversationId: 'member',
        status: 'IDLE',
        model: 'test',
        steps: [
          { stepIndex: 1, timeMs: null, kind: 'tool', title: 'read', detail: 'keep' },
          { stepIndex: 2, timeMs: null, kind: 'assistant', title: 'plan', detail: 'skip' }
        ]
      },
      true
    )
    assert.ok(logs.includes('Board Posts') && logs.includes('Transcript') && logs.includes('keep'))
    assert.ok(!logs.includes('skip') && !logs.includes(' open'))
  })
})
