import { createServer, type AddressInfo, type Server, type ServerResponse } from 'node:http'
import { afterEach, assert, describe, test } from 'orca/testing'
import type {
  ObserverSnapshot,
  OrchDispatchDetail,
  SwarmMemberDetail
} from '../protocol.ts'
import {
  connectRemoteEvents,
  fetchRemoteOrchDispatchDetail,
  fetchRemoteSnapshot,
  fetchRemoteSwarmMemberDetail,
  formatRemoteEndpointLabel,
  parseRemoteBaseUrls,
  type RemoteEventStream
} from './remote.ts'

const NOW = 1_796_728_900_000

const openServers: Server[] = []
const openStreams: RemoteEventStream[] = []

afterEach(async () => {
  while (openStreams.length > 0) {
    openStreams.pop()!.close()
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
      srv.closeAllConnections?.()
    })
  }
})

function sampleSnapshot(stepCount = 10, label = 'Swarm 1/1'): ObserverSnapshot {
  return {
    generatedAtMs: NOW,
    warnings: [],
    alerts: [],
    swarms: [
      {
        swarmKey: '/remote/agy::sw_1',
        swarmId: 'sw_1',
        title: 'Remote Swarm',
        goalLine: 'Verify remote HTTP + SSE client',
        appDataDir: '/remote/agy',
        createdAtMs: NOW - 600_000,
        lastActivityMs: NOW - 5_000,
        maxBoardSeq: 4,
        active: true,
        counts: { working: 1, waiting: 0, alert: 0, killed: 0, total: 1 },
        threads: [{ id: 't1', title: 'Track 1', goal: 'Remote', memberNames: ['alpha'] }],
        members: [
          {
            name: 'alpha',
            conversationId: 'cid_alpha',
            role: 'worker',
            addedBy: null,
            model: 'gemini-flash',
            rawModel: 'gemini-flash',
            status: 'RUNNING',
            lastActivityMs: NOW - 5_000,
            unreadLag: 0,
            lastReadSeq: 4,
            stepCount,
            latestUpdate: 'Streaming updates',
            threadId: 't1',
            workspacePath: '/workspace/alpha',
            focus: { workspacePath: '/workspace/alpha', label: 'alpha' }
          }
        ],
        recentPosts: [],
        mentionEdges: []
      }
    ],
    archivedSwarms: [],
    orchestrationRuns: [],
    archivedRuns: [],
    recentMessages: [],
    counts: {
      swarmWorking: 1,
      swarmTotal: 1,
      orchActive: 0,
      orchRunsActive: 0,
      alertsDanger: 0,
      alertsWarning: 0,
      alertsTotal: 0
    },
    statusBar: {
      text: label,
      tone: 'accent',
      tooltip: 'Swarm Radar active'
    },
    truncated: false
  }
}

async function startTestServer(
  handler: Parameters<typeof createServer>[0]
): Promise<{ server: Server; url: string; port: number }> {
  const server = createServer(handler)
  openServers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  return { server, url: `http://127.0.0.1:${addr.port}`, port: addr.port }
}

describe('remote API collector', () => {
  test('parses single and comma-separated URLs, strips trailing slashes, and rejects bad schemes', () => {
    const parsed = parseRemoteBaseUrls(
      ' http://127.0.0.1:8111/// , https://radar.example.com/sub/ , file:///etc/passwd , ftp://bad.host , javascript:alert(1) , http://127.0.0.1:8111 '
    )
    assert.deepEqual(parsed.urls, [
      'http://127.0.0.1:8111',
      'https://radar.example.com/sub'
    ])
    assert.equal(parsed.warnings.length, 3)
    assert.ok(parsed.warnings.some((w) => w.includes('file:///etc/passwd')))
    assert.ok(parsed.warnings.some((w) => w.includes('ftp://bad.host')))
    assert.ok(parsed.warnings.some((w) => w.includes('javascript:alert(1)')))

    assert.equal(formatRemoteEndpointLabel('http://127.0.0.1:8111'), '127.0.0.1:8111')
    assert.equal(formatRemoteEndpointLabel('https://radar.example.com/sub/'), 'radar.example.com/sub')
  })

  test('fetches snapshot, member detail, and dispatch detail over HTTP and supports fallback URLs', async () => {
    const seenUrls: string[] = []
    const healthy = await startTestServer((req, res) => {
      seenUrls.push(req.url ?? '')
      if (req.url?.startsWith('/api/snapshot')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(sampleSnapshot(12)))
        return
      }
      if (req.url?.startsWith('/api/swarm-member')) {
        const detail: SwarmMemberDetail = {
          swarmKey: '/remote/agy::sw_1',
          memberName: 'alpha',
          conversationId: 'cid_alpha',
          status: 'RUNNING',
          model: 'gemini-flash',
          steps: [{ stepIndex: 12, timeMs: NOW, kind: 'tool', title: 'run_command', detail: 'ok' }]
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(detail))
        return
      }
      if (req.url?.startsWith('/api/orch-dispatch')) {
        const detail: OrchDispatchDetail = {
          dispatchId: 'ctx_remote',
          source: 'archive',
          lines: ['remote line 1', 'remote line 2'],
          truncated: false
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(detail))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const failing = await startTestServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'temporary overload' }))
    })

    // Primary returns 503 + bad scheme ignored -> cleanly falls back to secondary healthy server
    const snapRes = await fetchRemoteSnapshot(
      `file:///nope, ${failing.url}/ , ${healthy.url}///`,
      { includeArchive: true, forceRefresh: true, timeoutMs: 2000 }
    )
    assert.equal(snapRes.ok, true)
    if (snapRes.ok) {
      assert.equal(snapRes.endpoint, healthy.url)
      assert.equal(snapRes.data.swarms[0].title, 'Remote Swarm')
      assert.equal(snapRes.warnings.length, 1)
    }
    assert.ok(seenUrls.some((u) => u === '/api/snapshot?includeArchive=1&forceRefresh=1'))

    const memberRes = await fetchRemoteSwarmMemberDetail(`${failing.url}, ${healthy.url}`, {
      swarmKey: '/remote/agy::sw_1',
      memberName: 'alpha'
    })
    assert.equal(memberRes.ok, true)
    if (memberRes.ok) {
      assert.equal(memberRes.data.steps[0].title, 'run_command')
    }

    const dispatchRes = await fetchRemoteOrchDispatchDetail(`${failing.url}, ${healthy.url}`, {
      dispatchId: 'ctx_remote'
    })
    assert.equal(dispatchRes.ok, true)
    if (dispatchRes.ok) {
      assert.deepEqual(dispatchRes.data.lines, ['remote line 1', 'remote line 2'])
    }
  })

  test('fails fast on bad-scheme-only URLs, offline endpoints, and server timeouts', async () => {
    const badRes = await fetchRemoteSnapshot('ftp://invalid.local/api')
    assert.equal(badRes.ok, false)
    if (!badRes.ok) {
      assert.ok(badRes.error.includes('http://'))
      assert.equal(badRes.warnings.length, 1)
    }

    // Hung server that never responds -> times out quickly within configured timeoutMs
    const hung = await startTestServer((_req, _res) => {
      // Intentionally never end response
    })
    const started = Date.now()
    const timeoutRes = await fetchRemoteSnapshot(hung.url, { timeoutMs: 300 })
    const elapsed = Date.now() - started
    assert.equal(timeoutRes.ok, false)
    if (!timeoutRes.ok) {
      assert.ok(timeoutRes.error.includes('Timed out'))
    }
    assert.ok(elapsed < 2000, `Expected fast timeout, took ${elapsed}ms`)

    // Closed port -> immediate ECONNREFUSED failure
    const closedSrv = await startTestServer((_req, res) => res.end())
    const closedUrl = closedSrv.url
    await new Promise<void>((resolve) => closedSrv.server.close(() => resolve()))
    const offlineRes = await fetchRemoteSnapshot(closedUrl, { timeoutMs: 1500 })
    assert.equal(offlineRes.ok, false)
  })

  test('streams SSE radar.updated frames, reconnects after drop, and stops cleanly on close()', async () => {
    let connectionCount = 0
    const activeResponses: ServerResponse[] = []

    const srv = await startTestServer((req, res) => {
      if (req.url !== '/api/events') {
        res.writeHead(404)
        res.end()
        return
      }
      connectionCount += 1
      activeResponses.push(res)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.write(': keepalive\n\n')
      if (connectionCount === 1) {
        res.write(`event: radar.updated\ndata: ${JSON.stringify(sampleSnapshot(11, 'Swarm 1/1'))}\n\n`)
        // Drop first connection to verify reconnect with backoff
        setTimeout(() => {
          res.end()
        }, 40)
      } else {
        res.write(`event: radar.updated\ndata: ${JSON.stringify(sampleSnapshot(22, 'Swarm 2/2'))}\n\n`)
      }
    })

    const received: ObserverSnapshot[] = []
    const errors: string[] = []

    await new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => {
        reject(new Error(`Timed out waiting for SSE reconnect; got ${received.length} events`))
      }, 3000)

      const stream = connectRemoteEvents(srv.url, {
        initialBackoffMs: 60,
        maxBackoffMs: 240,
        onSnapshot: (snap) => {
          received.push(snap)
          if (received.length >= 2) {
            clearTimeout(guard)
            stream.close()
            resolve()
          }
        },
        onError: (msg) => {
          errors.push(msg)
        }
      })
      openStreams.push(stream)
    })

    assert.equal(connectionCount, 2)
    assert.equal(received[0].swarms[0].members[0].stepCount, 11)
    assert.equal(received[1].swarms[0].members[0].stepCount, 22)
    assert.ok(errors.length >= 1)

    // Ensure no further events arrive after close()
    const countAfterClose = received.length
    for (const r of activeResponses) {
      if (!r.writableEnded && !r.destroyed) {
        try {
          r.write(`event: radar.updated\ndata: ${JSON.stringify(sampleSnapshot(99))}\n\n`)
          r.end()
        } catch {
          // ignore
        }
      }
    }
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(received.length, countAfterClose)
  })
})
