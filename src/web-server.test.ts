import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, describe, test } from 'orca/testing'
import type { RawOrchData } from './collectors/orchestration.ts'
import type { RawSwarmData } from './collectors/swarm.ts'
import { findNonJsonPaths } from './model/json.ts'
import {
  createSwarmRadarWebServer,
  parseCliOptions,
  rewriteRelativeTsImports,
  type SwarmRadarWebServer
} from './web-server.ts'

const NOW = 1_796_728_900_000

let activeServer: SwarmRadarWebServer | undefined
const tempDirs: string[] = []

afterEach(async () => {
  if (activeServer) {
    await activeServer.close()
    activeServer = undefined
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function sampleSwarm(stepCount = 8, updateText = 'Running checks now'): RawSwarmData {
  return {
    swarmKey: '/tmp/agy::sw_web',
    swarmId: 'sw_web',
    swarmDir: '/tmp/agy/brain/sw_web/.system_generated/swarm',
    appDataDir: '/tmp/agy',
    title: 'Web Test Swarm',
    createdAtMs: NOW - 600_000,
    dirMtimeMs: NOW - 10_000,
    maxBoardSeq: 3,
    plan: {
      goalTitle: 'Web Test Swarm',
      goalLine: 'Verify standalone HTTP+SSE view',
      tasks: { alpha: 'Serve map' },
      threads: [{ id: 't1', title: 'Track 1', goal: 'Serve map', tasks: ['alpha'] }]
    },
    members: [
      {
        name: 'alpha',
        conversationId: 'cid_alpha',
        role: 'worker',
        addedBy: null,
        desiredState: 'RUNNING',
        desiredModel: 'gemini-flash-worker-agy',
        appliedModel: 'gemini-flash-worker-agy',
        model: 'gemini-flash-worker-agy',
        phase: 'RUNNING',
        wakeMode: 'working',
        waitSince: 3,
        lastReadSeq: 3,
        lastNudgedSeq: 3,
        killed: false,
        summaryStatus: 'CASCADE_RUN_STATUS_RUNNING',
        summaryTitle: '',
        stepCount,
        notFullyIdle: true,
        summaryKilled: false,
        lastModifiedMs: NOW - 5_000,
        workspacePaths: ['/repo/alpha']
      }
    ],
    boardEntries: [
      {
        seq: 3,
        agent: 'alpha',
        text: updateText,
        timeMs: NOW - 5_000,
        kind: null,
        mentions: []
      }
    ]
  }
}

function emptyOrch(): RawOrchData {
  return {
    runs: [],
    tasks: [],
    dispatches: [],
    gates: [],
    providerFailures: [],
    messages: [],
    warnings: [],
    runtimeConnected: false
  }
}

function rawHttpGet(
  host: string,
  port: number,
  path: string,
  method = 'GET'
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ host, port, path, method }, (res) => {
      let body = ''
      res.setEncoding?.('utf8')
      res.on('data', (chunk) => {
        body += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
      })
      res.on('end', () => {
        resolveReq({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body
        })
      })
      res.on('error', rejectReq)
    })
    req.on('error', rejectReq)
    req.end()
  })
}

function checkEsmSyntax(jsCode: string, fileName: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-radar-syntax-'))
  tempDirs.push(dir)
  const filePath = join(dir, fileName)
  writeFileSync(filePath, jsCode, 'utf8')
  return new Promise((resolveCheck, rejectCheck) => {
    execFile(
      process.execPath,
      ['--check', filePath],
      { timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
      (err, _stdout, stderr) => {
        if (err) {
          rejectCheck(new Error(`JS syntax check failed for ${fileName}: ${stderr || err.message}`))
          return
        }
        resolveCheck()
      }
    )
  })
}

describe('swarm-radar standalone web server', () => {
  test('serves /, /panels/map.js, /shim/orca-web-shim.js, /healthz, and read-only JSON APIs', async () => {
    activeServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      disablePolling: true,
      hooks: {
        now: () => NOW,
        collectSwarms: async () => ({ swarms: [sampleSwarm()], warnings: [] }),
        collectOrchestration: async () => emptyOrch(),
        readSwarmMemberTranscript: async () => ({
          steps: [
            { stepIndex: 8, timeMs: NOW - 5_000, kind: 'tool', title: 'read_file', detail: 'Path=/repo/a' }
          ]
        }),
        readOrchDispatchDetail: async (dispatchId) => ({
          dispatchId,
          source: 'archive',
          lines: ['PASS 12/12'],
          truncated: false
        })
      }
    })

    const { host, port } = await activeServer.start()
    assert.ok(port > 0)

    // 1. GET /
    const rootRes = await rawHttpGet(host, port, '/')
    assert.equal(rootRes.statusCode, 200)
    assert.ok(String(rootRes.headers['content-type']).includes('text/html'))
    assert.equal(rootRes.headers['cache-control'], 'no-store')
    assert.ok(rootRes.body.includes('--orca-background:'))
    assert.ok(rootRes.body.includes('html.light'))
    assert.ok(rootRes.body.includes('html.dark'))
    assert.ok(rootRes.body.includes('id="btn-theme"'))
    assert.ok(rootRes.body.includes('id="drawer-resizer"'))
    assert.ok(rootRes.body.includes('id="minimap"'))
    assert.ok(rootRes.body.includes('id="link-desktop-zip"'))
    assert.ok(rootRes.body.includes('/download/swarm-radar.zip'))
    // Native Orca panel HTML must never contain the standalone zip download link
    const rawMapHtml = readFileSync(join(process.cwd(), 'src', 'panels', 'map.html'), 'utf8')
    assert.ok(!rawMapHtml.includes('link-desktop-zip'))
    assert.ok(!rawMapHtml.includes('/download/swarm-radar.zip'))
    assert.ok(rootRes.body.includes('<script src="/shim/orca-web-shim.js"></script>'))
    assert.ok(rootRes.body.includes('<script type="module" src="/panels/map.js"></script>'))
    assert.ok(!rootRes.body.includes('./map.ts'))

    // 2. GET /panels/map.js & /panels/dag-layout.js (valid ESM, zero TS syntax leftovers, extensionless import rewritten)
    const mapJsRes = await rawHttpGet(host, port, '/panels/map.js')
    assert.equal(mapJsRes.statusCode, 200)
    assert.ok(String(mapJsRes.headers['content-type']).includes('application/javascript'))
    assert.equal(mapJsRes.headers['cache-control'], 'no-store')
    assert.ok(!mapJsRes.body.includes('import type'))
    assert.ok(!mapJsRes.body.includes('interface PanelState'))
    assert.ok(
      mapJsRes.body.includes(`'./dag-layout.js'`) || mapJsRes.body.includes(`"./dag-layout.js"`),
      'Expected extensionless ./dag-layout import in map.ts to be rewritten to ./dag-layout.js'
    )
    await checkEsmSyntax(mapJsRes.body, 'map.mjs')

    const layoutJsRes = await rawHttpGet(host, port, '/panels/dag-layout.js')
    assert.equal(layoutJsRes.statusCode, 200)
    assert.ok(String(layoutJsRes.headers['content-type']).includes('application/javascript'))
    assert.equal(layoutJsRes.headers['cache-control'], 'no-store')
    assert.ok(!layoutJsRes.body.includes('interface DagLayoutResult'))
    assert.ok(layoutJsRes.body.includes('computeAdaptiveDagLayout'))
    await checkEsmSyntax(layoutJsRes.body, 'dag-layout.mjs')

    const layoutExtlessRes = await rawHttpGet(host, port, '/panels/dag-layout')
    assert.equal(layoutExtlessRes.statusCode, 200)
    assert.ok(layoutExtlessRes.body.includes('computeAdaptiveDagLayout'))

    // 3. GET /shim/orca-web-shim.js (valid JS implementing window.orca contract)
    const shimRes = await rawHttpGet(host, port, '/shim/orca-web-shim.js')
    assert.equal(shimRes.statusCode, 200)
    assert.ok(String(shimRes.headers['content-type']).includes('application/javascript'))
    assert.equal(shimRes.headers['cache-control'], 'no-store')
    assert.ok(shimRes.body.includes('window.orca'))
    assert.ok(shimRes.body.includes('/api/events'))
    assert.ok(shimRes.body.includes('Standalone web view is read-only'))
    await checkEsmSyntax(shimRes.body, 'shim.js')

    // 4. GET /healthz
    const healthRes = await rawHttpGet(host, port, '/healthz')
    assert.equal(healthRes.statusCode, 200)
    assert.equal(healthRes.headers['cache-control'], 'no-store')
    const health = JSON.parse(healthRes.body) as {
      ok: boolean
      service: string
      version: string
      generatedAtMs: number
      statusBar: { text: string }
      counts: { swarmWorking: number }
    }
    assert.equal(health.ok, true)
    assert.equal(health.service, 'swarm-radar-web')
    assert.equal(health.version, '1.0.1')
    assert.equal(health.generatedAtMs, NOW)
    assert.equal(health.statusBar.text, 'Swarm 1/1')
    assert.equal(health.counts.swarmWorking, 1)

    // 5. GET /api/snapshot
    const snapRes = await rawHttpGet(host, port, '/api/snapshot?forceRefresh=1')
    assert.equal(snapRes.statusCode, 200)
    assert.equal(snapRes.headers['cache-control'], 'no-store')
    const snap = JSON.parse(snapRes.body) as { swarms: { title: string }[]; statusBar: { text: string } }
    assert.deepEqual(findNonJsonPaths(snap), [])
    assert.equal(snap.swarms.length, 1)
    assert.equal(snap.swarms[0].title, 'Web Test Swarm')

    // 6. GET /api/swarm-member (400 on missing params, 200 with steps on valid params)
    const badMember = await rawHttpGet(host, port, '/api/swarm-member?swarmKey=onlyone')
    assert.equal(badMember.statusCode, 400)

    const memberRes = await rawHttpGet(
      host,
      port,
      `/api/swarm-member?swarmKey=${encodeURIComponent('/tmp/agy::sw_web')}&memberName=alpha`
    )
    assert.equal(memberRes.statusCode, 200)
    const memberDetail = JSON.parse(memberRes.body) as {
      memberName: string
      steps: { title: string }[]
    }
    assert.deepEqual(findNonJsonPaths(memberDetail), [])
    assert.equal(memberDetail.memberName, 'alpha')
    assert.equal(memberDetail.steps[0].title, 'read_file')

    // 7. GET /api/orch-dispatch (400 on missing param, 200 with lines on valid param)
    const badDispatch = await rawHttpGet(host, port, '/api/orch-dispatch')
    assert.equal(badDispatch.statusCode, 400)

    const dispatchRes = await rawHttpGet(host, port, '/api/orch-dispatch?dispatchId=ctx_42')
    assert.equal(dispatchRes.statusCode, 200)
    const dispatchDetail = JSON.parse(dispatchRes.body) as {
      dispatchId: string
      source: string
      lines: string[]
    }
    assert.deepEqual(findNonJsonPaths(dispatchDetail), [])
    assert.equal(dispatchDetail.dispatchId, 'ctx_42')
    assert.equal(dispatchDetail.source, 'archive')
    assert.deepEqual(dispatchDetail.lines, ['PASS 12/12'])
  })

  test('streams initial snapshot, change updates, and keepalive comments over SSE /api/events', async () => {
    let currentStep = 8
    let currentText = 'Initial state'
    let clock = NOW

    activeServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      disablePolling: true,
      keepaliveIntervalMs: 300,
      hooks: {
        now: () => clock,
        collectSwarms: async () => ({
          swarms: [sampleSwarm(currentStep, currentText)],
          warnings: []
        }),
        collectOrchestration: async () => emptyOrch()
      }
    })

    const { host, port } = await activeServer.start()

    const sseResult = await new Promise<{
      statusCode: number
      headers: Record<string, string | string[] | undefined>
      events: { statusBar: { text: string }; swarms: { members: { stepCount: number }[] }[] }[]
      sawKeepalive: boolean
    }>((resolveSse, rejectSse) => {
      let buffer = ''
      let sawKeepalive = false
      let triggeredUpdate = false
      const events: { statusBar: { text: string }; swarms: { members: { stepCount: number }[] }[] }[] = []

      const timeout = setTimeout(() => {
        req.destroy()
        rejectSse(new Error(`Timed out waiting for SSE frames; got ${events.length} events, keepalive=${sawKeepalive}`))
      }, 4000)

      const req = httpRequest({ host, port, path: '/api/events', method: 'GET' }, (res) => {
        res.setEncoding?.('utf8')
        res.on('data', (chunk) => {
          buffer += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
          if (buffer.includes(': keepalive\n\n')) {
            sawKeepalive = true
          }
          const parts = buffer.split('\n\n')
          buffer = parts.pop() ?? ''
          for (const frame of parts) {
            if (frame.startsWith(': keepalive')) {
              sawKeepalive = true
              continue
            }
            const lines = frame.split('\n')
            const eventLine = lines.find((l) => l.startsWith('event: '))
            const dataLine = lines.find((l) => l.startsWith('data: '))
            if (eventLine === 'event: radar.updated' && dataLine) {
              events.push(JSON.parse(dataLine.slice('data: '.length)))
            }
          }

          if (events.length === 1 && !triggeredUpdate) {
            triggeredUpdate = true
            currentStep = 14
            currentText = 'Updated step 14'
            clock += 2000
            void activeServer?.refresh({ forceRefresh: true, broadcast: true })
          }

          if (events.length >= 2 && sawKeepalive) {
            clearTimeout(timeout)
            res.destroy()
            req.destroy()
            resolveSse({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              events,
              sawKeepalive
            })
          }
        })
        res.on('error', () => {
          // Ignore expected destroy close
        })
      })
      req.on('error', () => {
        // Ignore expected destroy close
      })
      req.end()
    })

    assert.equal(sseResult.statusCode, 200)
    assert.ok(String(sseResult.headers['content-type']).includes('text/event-stream'))
    assert.equal(sseResult.headers['cache-control'], 'no-store')
    assert.equal(sseResult.headers['x-accel-buffering'], 'no')
    assert.equal(sseResult.sawKeepalive, true)
    assert.equal(sseResult.events[0].swarms[0].members[0].stepCount, 8)
    assert.equal(sseResult.events[1].swarms[0].members[0].stepCount, 14)
  })

  test('enforces GET-only (405 on POST/PUT/DELETE) and rejects path traversal attempts', async () => {
    activeServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      disablePolling: true,
      hooks: {
        now: () => NOW,
        collectSwarms: async () => ({ swarms: [], warnings: [] }),
        collectOrchestration: async () => emptyOrch()
      }
    })

    const { host, port } = await activeServer.start()

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await rawHttpGet(host, port, '/api/snapshot', method)
      assert.equal(res.statusCode, 405, `Expected 405 for ${method}`)
      assert.equal(res.headers.allow, 'GET')
      assert.equal(res.headers['cache-control'], 'no-store')
    }

    const traversalPaths = [
      '/panels/../worker.js',
      '/panels/%2e%2e/worker.js',
      '/panels/..%2f..%2fetc/passwd',
      '/panels/..%5cworker.js',
      '/panels/overview.test.js'
    ]
    for (const badPath of traversalPaths) {
      const res = await rawHttpGet(host, port, badPath)
      assert.equal(res.statusCode, 403, `Expected 403 for ${badPath}, got ${res.statusCode}`)
    }

    const serverFileRes = await rawHttpGet(host, port, '/web-server.js')
    assert.equal(serverFileRes.statusCode, 404)
  })

  test('parses CLI flags / env vars and rewrites relative .ts ESM specifiers', () => {
    const parsed = parseCliOptions(
      ['--host', '0.0.0.0', '--port=8222', '--user-data', '/custom/ud'],
      {
        SWARM_RADAR_HOST: '127.0.0.1',
        SWARM_RADAR_PORT: '9000',
        SWARM_RADAR_EXTRA_AGY_ROOTS: '/extra/agy',
        SWARM_RADAR_POLL_SEC: '5',
        SWARM_RADAR_STALL_MIN: '15',
        SWARM_RADAR_ACTIVE_HOURS: '48'
      }
    )
    assert.equal(parsed.host, '0.0.0.0')
    assert.equal(parsed.port, 8222)
    assert.equal(parsed.userDataPath, '/custom/ud')
    assert.equal(parsed.extraAgyRoots, '/extra/agy')
    assert.equal(parsed.pollIntervalSec, 5)
    assert.equal(parsed.stallThresholdMin, 15)
    assert.equal(parsed.activeWindowHours, 48)
    assert.equal(parsed.enableRuntimeSocketProbe, false)

    const parsedCliProbe = parseCliOptions(['--enable-runtime-socket-probe'], {})
    assert.equal(parsedCliProbe.enableRuntimeSocketProbe, true)

    const parsedEnvProbe = parseCliOptions([], { SWARM_RADAR_ENABLE_RUNTIME_SOCKET_PROBE: '1' })
    assert.equal(parsedEnvProbe.enableRuntimeSocketProbe, true)

    const parsedNoProbe = parseCliOptions(['--no-enable-runtime-socket-probe'], {
      SWARM_RADAR_ENABLE_RUNTIME_SOCKET_PROBE: '1'
    })
    assert.equal(parsedNoProbe.enableRuntimeSocketProbe, false)

    const rewritten = rewriteRelativeTsImports(
      `import { a } from './helper.ts';\nimport { layout } from './dag-layout';\nexport { b } from "../model/json.ts";\nexport { c } from "../model/dag";\nimport { d } from './already.js';\nconst p = import('./lazy');`
    )
    assert.ok(rewritten.includes(`from './helper.js'`))
    assert.ok(rewritten.includes(`from './dag-layout.js'`))
    assert.ok(rewritten.includes(`from "../model/json.js"`))
    assert.ok(rewritten.includes(`from "../model/dag.js"`))
    assert.ok(rewritten.includes(`from './already.js'`))
    assert.ok(rewritten.includes(`import('./lazy.js')`))
  })

  test('serves /download/swarm-radar.zip and .sha256 when built and returns 404 when missing', async () => {
    const distDir = mkdtempSync(join(tmpdir(), 'swarm-radar-dist-'))
    tempDirs.push(distDir)

    activeServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      distDir,
      disablePolling: true,
      hooks: {
        now: () => NOW,
        collectSwarms: async () => ({ swarms: [], warnings: [] }),
        collectOrchestration: async () => emptyOrch()
      }
    })

    const { host, port } = await activeServer.start()

    // Missing -> 404
    const missingZip = await rawHttpGet(host, port, '/download/swarm-radar.zip')
    assert.equal(missingZip.statusCode, 404)
    const missingSha = await rawHttpGet(host, port, '/download/swarm-radar.zip.sha256')
    assert.equal(missingSha.statusCode, 404)

    // Present -> 200 with zip headers and checksum
    writeFileSync(join(distDir, 'swarm-radar-latest.zip'), 'stale', 'utf8')
    writeFileSync(join(distDir, 'swarm-radar-1.0.1.zip'), 'PK\x03\x04fakezipdata', 'utf8')
    writeFileSync(
      join(distDir, 'swarm-radar-1.0.1.zip.sha256'),
      'deadbeef  swarm-radar-1.0.1.zip\n',
      'utf8'
    )

    const zipRes = await rawHttpGet(host, port, '/download/swarm-radar.zip')
    assert.equal(zipRes.statusCode, 200)
    assert.equal(zipRes.headers['content-type'], 'application/zip')
    assert.equal(
      zipRes.headers['content-disposition'],
      'attachment; filename="swarm-radar-1.0.1.zip"'
    )
    assert.equal(zipRes.body, 'PK\x03\x04fakezipdata')

    const shaRes = await rawHttpGet(host, port, '/download/swarm-radar.zip.sha256')
    assert.equal(shaRes.statusCode, 200)
    assert.ok(String(shaRes.headers['content-type']).includes('text/plain'))
    assert.equal(shaRes.body, 'deadbeef  swarm-radar-1.0.1.zip\n')
  })

  test('disables runtime socket probe by default and only resolves runtime when opted in', async () => {
    let resolveCount = 0
    const orchSeen: { enable: boolean; hasRuntime: boolean }[] = []
    const detailSeen: { enable: boolean; hasRuntime: boolean }[] = []

    const fakeLocated = {
      userDataPath: '/tmp/ud',
      metadata: {
        runtimeId: 'rt-web',
        pid: 99,
        endpoint: '/tmp/orca.sock',
        authToken: 'web-token'
      }
    }

    // 1. Default (disabled)
    activeServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      disablePolling: true,
      hooks: {
        now: () => NOW,
        resolveRuntime: async () => {
          resolveCount += 1
          return fakeLocated
        },
        collectSwarms: async () => ({ swarms: [], warnings: [] }),
        collectOrchestration: async (opts) => {
          orchSeen.push({
            enable: Boolean(opts.enableRuntimeSocketProbe),
            hasRuntime: Boolean(opts.runtime)
          })
          return emptyOrch()
        },
        readOrchDispatchDetail: async (dispatchId, opts) => {
          detailSeen.push({
            enable: Boolean(opts?.enableRuntimeSocketProbe),
            hasRuntime: Boolean(opts?.runtime)
          })
          return { dispatchId, source: 'archive', lines: ['DB'], truncated: false }
        }
      }
    })
    const off = await activeServer.start()
    await rawHttpGet(off.host, off.port, '/api/snapshot?forceRefresh=1')
    await rawHttpGet(off.host, off.port, '/api/orch-dispatch?dispatchId=ctx_1')
    assert.equal(resolveCount, 0)
    assert.deepEqual(orchSeen, [{ enable: false, hasRuntime: false }])
    assert.deepEqual(detailSeen, [{ enable: false, hasRuntime: false }])
    await activeServer.close()
    activeServer = undefined

    // 2. Opt-in (enabled)
    activeServer = createSwarmRadarWebServer({
      host: '127.0.0.1',
      port: 0,
      disablePolling: true,
      enableRuntimeSocketProbe: true,
      hooks: {
        now: () => NOW,
        resolveRuntime: async () => {
          resolveCount += 1
          return fakeLocated
        },
        collectSwarms: async () => ({ swarms: [], warnings: [] }),
        collectOrchestration: async (opts) => {
          orchSeen.push({
            enable: Boolean(opts.enableRuntimeSocketProbe),
            hasRuntime: Boolean(opts.runtime)
          })
          return emptyOrch()
        },
        readOrchDispatchDetail: async (dispatchId, opts) => {
          detailSeen.push({
            enable: Boolean(opts?.enableRuntimeSocketProbe),
            hasRuntime: Boolean(opts?.runtime)
          })
          return { dispatchId, source: 'runtime', lines: ['LIVE'], truncated: false }
        }
      }
    })
    const on = await activeServer.start()
    await rawHttpGet(on.host, on.port, '/api/snapshot?forceRefresh=1')
    await rawHttpGet(on.host, on.port, '/api/orch-dispatch?dispatchId=ctx_1')
    assert.equal(resolveCount, 2)
    assert.deepEqual(orchSeen[orchSeen.length - 1], { enable: true, hasRuntime: true })
    assert.deepEqual(detailSeen[detailSeen.length - 1], { enable: true, hasRuntime: true })
  })
})
