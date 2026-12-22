#!/usr/bin/env node
/**
 * Headless Chromium multi-viewport & dual-theme UI audit for Swarm Radar.
 *
 * Tests both the Swarm Map HTML panel (`src/panels/map.html`) and standalone
 * HTTP+SSE web view (`src/web-server.ts`) across:
 *   - 360x800 (narrow sidebar)
 *   - 640x860 (wide sidebar)
 *   - 1100x820 (desktop)
 * in both Orca light and dark `--orca-*` themes.
 *
 * Asserts 0 console errors, 0 page errors, 0 horizontal overflow, and readable contrast.
 *
 * Optional env vars:
 *   CHROME_PATH           Path to Chromium/Chrome executable
 *   PLAYWRIGHT_CORE_PATH  Path to playwright-core or playwright ESM entrypoint
 *   AUDIT_SCREENSHOTS_DIR Directory to save verification PNG screenshots
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSwarmRadarWebServer } from '../src/web-server.ts'

const root = resolve(fileURLToPath(new URL('../', import.meta.url)))
const screenshotsDir = process.env.AUDIT_SCREENSHOTS_DIR
  ? resolve(process.env.AUDIT_SCREENSHOTS_DIR)
  : null
if (screenshotsDir) {
  mkdirSync(screenshotsDir, { recursive: true })
}

const VIEWPORTS = [
  { name: 'narrow-360', width: 360, height: 800 },
  { name: 'wide-640', width: 640, height: 860 },
  { name: 'desktop-1100', width: 1100, height: 820 }
]

const ORCA_THEMES = {
  light: {
    '--orca-background': '#f7f6f1',
    '--orca-foreground': '#1e2522',
    '--orca-card': '#ffffff',
    '--orca-border': '#d9ddd5',
    '--orca-primary': '#116861',
    '--orca-primary-foreground': '#ffffff',
    '--orca-muted-foreground': '#56615b',
    '--orca-destructive': '#b42727',
    '--orca-warning': '#984906',
    '--orca-success': '#136c39',
    '--orca-font-sans': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    '--orca-font-mono': 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    '--orca-radius': '6px'
  },
  dark: {
    '--orca-background': '#161916',
    '--orca-foreground': '#f5f3eb',
    '--orca-card': '#202420',
    '--orca-border': '#444c45',
    '--orca-primary': '#82d9c9',
    '--orca-primary-foreground': '#102520',
    '--orca-muted-foreground': '#bbbfb5',
    '--orca-destructive': '#ff9a95',
    '--orca-warning': '#ffc178',
    '--orca-success': '#88dcaa',
    '--orca-font-sans': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    '--orca-font-mono': 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    '--orca-radius': '6px'
  }
}

function buildAuditFixture() {
  const now = Date.now()
  return {
    generatedAtMs: now,
    warnings: [],
    alerts: [
      {
        id: 'orch:gate:gate_1',
        severity: 'danger',
        source: 'orchestration',
        kind: 'decision_gate',
        title: 'Decision gate awaiting answer',
        detail: 'Approve enabling adaptive connection pooling as the default?',
        atMs: now - 180_000,
        runId: 'run_rel_1',
        gateId: 'gate_1'
      },
      {
        id: 'swarm:stall:sw_1x8:w2-t3',
        severity: 'warning',
        source: 'swarm',
        kind: 'member_stalled',
        title: '@w2-t3 stalled (14m)',
        detail: 'Release v2.0 Parallel 1x8 — RUNNING with no activity for 14m',
        atMs: now - 14 * 60_000,
        swarmKey: '/demo/agy::sw_1x8',
        memberName: 'w2-t3'
      }
    ],
    swarms: [
      {
        swarmKey: '/demo/agy::sw_1x8',
        swarmId: 'sw_1x8',
        title: 'Release v2.0 Parallel 1x8',
        goalLine: 'Ship 8 parallel service upgrades with full contract test verification.',
        appDataDir: '/demo/agy',
        createdAtMs: now - 5_400_000,
        lastActivityMs: now - 15_000,
        maxBoardSeq: 28,
        active: true,
        counts: { working: 7, waiting: 3, alert: 1, killed: 1, total: 12 },
        threads: [
          {
            id: 'wave2',
            title: 'Parallel Tracks',
            goal: '8 parallel worker tracks + 2 sub-helpers',
            memberNames: [
              'coordinator', 'w2-t1a', 'w2-t1b', 'w2-t1c', 'w2-t2a',
              'w2-t2b', 'w2-t3', 'w2-t4a', 'w2-t4b', 'w2-t1a-bench', 'w2-t2a-verify', 'w1-retired'
            ]
          }
        ],
        members: [
          { name: 'coordinator', conversationId: 'cid_0', role: 'coordinator', addedBy: null, model: 'claude-opus-4-1', rawModel: 'anthropic/claude-opus-4-1', status: 'RUNNING', lastActivityMs: now - 15_000, unreadLag: 0, lastReadSeq: 28, stepCount: 64, latestUpdate: 'Synthesizing 8 worker tracks and gating integration checks.', threadId: 'wave2', workspacePath: '/workspace/platform-monorepo', focus: { workspaceId: 'ws_mono', workspacePath: '/workspace/platform-monorepo', label: 'platform-monorepo' } },
          { name: 'w2-t1a', conversationId: 'cid_1', role: 'worker', addedBy: 'coordinator', model: 'claude-sonnet-4-5', rawModel: 'anthropic/claude-sonnet-4-5', status: 'RUNNING', lastActivityMs: now - 20_000, unreadLag: 0, lastReadSeq: 28, stepCount: 24, latestUpdate: 'Auth middleware refactor ready for load microbench.', threadId: 'wave2', workspacePath: '/workspace/platform-monorepo' },
          { name: 'w2-t1b', conversationId: 'cid_2', role: 'worker', addedBy: 'coordinator', model: 'claude-sonnet-4-5', rawModel: 'anthropic/claude-sonnet-4-5', status: 'RUNNING', lastActivityMs: now - 35_000, unreadLag: 0, lastReadSeq: 28, stepCount: 18, latestUpdate: 'Tuning distributed lock lease renewal thresholds.', threadId: 'wave2', workspacePath: '/workspace/cache-engine' },
          { name: 'w2-t1c', conversationId: 'cid_3', role: 'worker', addedBy: 'coordinator', model: 'gemini-flash', rawModel: 'gemini-flash-worker-agy', status: 'RUNNING', lastActivityMs: now - 28_000, unreadLag: 0, lastReadSeq: 28, stepCount: 31, latestUpdate: 'Verifying OpenAPI schema snapshot parity across 4 services.', threadId: 'wave2', workspacePath: '/workspace/platform-monorepo' },
          { name: 'w2-t2a', conversationId: 'cid_4', role: 'worker', addedBy: 'coordinator', model: 'claude-sonnet-4-5', rawModel: 'anthropic/claude-sonnet-4-5', status: 'RUNNING', lastActivityMs: now - 40_000, unreadLag: 0, lastReadSeq: 28, stepCount: 22, latestUpdate: 'Streaming JSON parser reduced memory allocations by 18%.', threadId: 'wave2', workspacePath: '/workspace/parser-core' },
          { name: 'w2-t2b', conversationId: 'cid_5', role: 'worker', addedBy: 'coordinator', model: 'gemini-flash', rawModel: 'gemini-flash-worker-agy', status: 'IDLE', lastActivityMs: now - 110_000, unreadLag: 0, lastReadSeq: 28, stepCount: 15, latestUpdate: 'Idle awaiting w2-t2a parser release artifact.', threadId: 'wave2', workspacePath: null },
          { name: 'w2-t3', conversationId: 'cid_6', role: 'worker', addedBy: 'coordinator', model: 'gemini-flash', rawModel: 'gemini-flash-worker-agy', status: 'STALLED', lastActivityMs: now - 14 * 60_000, unreadLag: 3, lastReadSeq: 25, stepCount: 29, latestUpdate: 'Waiting on staging Prometheus throughput counters.', threadId: 'wave2', workspacePath: null },
          { name: 'w2-t4a', conversationId: 'cid_7', role: 'worker', addedBy: 'coordinator', model: 'claude-opus-4-1', rawModel: 'anthropic/claude-opus-4-1', status: 'RUNNING', lastActivityMs: now - 22_000, unreadLag: 0, lastReadSeq: 28, stepCount: 17, latestUpdate: 'Zero-downtime migration script dry-run in progress.', threadId: 'wave2', workspacePath: null },
          { name: 'w2-t4b', conversationId: 'cid_8', role: 'worker', addedBy: 'coordinator', model: 'gemini-flash', rawModel: 'gemini-flash-worker-agy', status: 'IDLE', lastActivityMs: now - 150_000, unreadLag: 0, lastReadSeq: 28, stepCount: 12, latestUpdate: 'Prepared baseline flamegraph comparison report.', threadId: 'wave2', workspacePath: null },
          { name: 'w2-t1a-bench', conversationId: 'cid_9', role: 'worker', addedBy: 'w2-t1a', model: 'gemini-flash', rawModel: 'gemini-flash-worker-agy', status: 'RUNNING', lastActivityMs: now - 18_000, unreadLag: 0, lastReadSeq: 28, stepCount: 9, latestUpdate: 'Running 20-second warmup load test on worker pool.', threadId: 'wave2', workspacePath: null },
          { name: 'w2-t2a-verify', conversationId: 'cid_10', role: 'worker', addedBy: 'w2-t2a', model: 'gemini-flash', rawModel: 'gemini-flash-worker-agy', status: 'IDLE', lastActivityMs: now - 85_000, unreadLag: 0, lastReadSeq: 28, stepCount: 7, latestUpdate: 'Fuzz corpus diff check passed (0 mismatches).', threadId: 'wave2', workspacePath: null },
          { name: 'w1-retired', conversationId: 'cid_11', role: 'worker', addedBy: 'coordinator', model: 'gemini-flash', rawModel: 'gemini-flash-worker-agy', status: 'KILLED', lastActivityMs: now - 2_400_000, unreadLag: 0, lastReadSeq: 12, stepCount: 20, latestUpdate: 'Wave 1 worker retired after baseline handoff.', threadId: 'wave2', workspacePath: null }
        ],
        recentPosts: [
          { seq: 28, agent: 'w2-t1a', timeMs: now - 20_000, preview: '@coordinator Auth middleware passed 142 unit tests.', text: '@coordinator Auth middleware passed 142 unit tests with zero regressions.', mentions: ['coordinator'], kind: 'result' }
        ],
        mentionEdges: [
          { from: 'w2-t1a', to: 'coordinator', count: 4, lastSeq: 28 },
          { from: 'w2-t1a', to: 'w2-t1c', count: 2, lastSeq: 27 },
          { from: 'w2-t2a', to: 'coordinator', count: 3, lastSeq: 26 },
          { from: 'w2-t4a', to: 'w2-t1b', count: 2, lastSeq: 24 }
        ]
      }
    ],
    archivedSwarms: [],
    orchestrationRuns: [
      {
        runId: 'run_rel_1',
        objective: 'Ship v2.4 connection pool + verification suite',
        updatedAtMs: now - 30_000,
        active: true,
        counts: { active: 2, blocked: 1, failed: 0, done: 2, gates: 1, total: 5 },
        items: [
          { taskId: 't_spec', dispatchId: 'ctx_0', parentTaskId: null, deps: [], title: 'Draft pool sizing contract', status: 'completed', dispatchStatus: 'completed', presence: 'resting', stalled: false, model: 'claude-sonnet-4-5', assignee: 'worker:spec', note: 'Approved pool limits and backoff curves.', failure: null, startedAtMs: now - 900_000, updatedAtMs: now - 600_000, durationSec: 300, depth: 1 },
          { taskId: 't_impl', dispatchId: 'ctx_1', parentTaskId: null, deps: ['t_spec'], title: 'Implement adaptive connection pool', status: 'completed', dispatchStatus: 'completed', presence: 'resting', stalled: false, model: 'claude-opus-4-1', assignee: 'worker:core', note: 'Merged pool implementation with 98% branch coverage.', failure: null, startedAtMs: now - 600_000, updatedAtMs: now - 240_000, durationSec: 360, depth: 1 },
          { taskId: 't_verify', dispatchId: 'ctx_2', parentTaskId: null, deps: ['t_impl'], title: 'Verify integration parity across staging workloads', status: 'dispatched', dispatchStatus: 'dispatched', presence: 'working', stalled: false, model: 'claude-opus-4-1', assignee: 'worker:verify', note: '4/4 HTTP suites passed; running long-lived streaming suite.', failure: null, startedAtMs: now - 240_000, updatedAtMs: now - 30_000, durationSec: 210, depth: 1, focus: { workspaceId: 'ws_api', terminalId: 'term_1', label: 'api-gateway' } },
          { taskId: 't_bench', dispatchId: 'ctx_3', parentTaskId: null, deps: ['t_impl'], title: 'Benchmark tail latency under 5k RPS load', status: 'dispatched', dispatchStatus: 'dispatched', presence: 'working', stalled: false, model: 'gemini-flash', assignee: 'worker:bench', note: 'p99 dropped from 47.8ms to 31.4ms across 10m soak.', failure: null, startedAtMs: now - 220_000, updatedAtMs: now - 40_000, durationSec: 180, depth: 1 },
          { taskId: 't_rollout', dispatchId: 'ctx_4', parentTaskId: null, deps: ['t_verify', 't_bench'], title: 'Enable adaptive pool flag as default', status: 'blocked', dispatchStatus: 'dispatched', presence: 'resting', stalled: false, model: 'claude-sonnet-4-5', assignee: 'worker:rel', note: 'Waiting on owner sign-off for default rollout.', failure: null, startedAtMs: now - 180_000, updatedAtMs: now - 180_000, durationSec: 180, depth: 1, focus: { workspaceId: 'ws_api', label: 'api-gateway' } }
        ],
        gates: [
          {
            id: 'gate_1',
            runId: 'run_rel_1',
            taskId: 't_rollout',
            question: 'Approve enabling adaptive connection pooling as the default?',
            options: ['Approve for v2.4 default', 'Ship behind opt-in flag first'],
            status: 'pending',
            createdAtMs: now - 180_000
          }
        ],
        messages: []
      }
    ],
    archivedRuns: [],
    recentMessages: [],
    counts: {
      swarmWorking: 7,
      swarmTotal: 12,
      orchActive: 3,
      orchRunsActive: 1,
      alertsDanger: 1,
      alertsWarning: 1,
      alertsTotal: 2
    },
    statusBar: {
      text: 'Swarm 7/12 · Orch 3 · !2',
      tone: 'danger',
      tooltip: 'Swarm Radar: 7 running / 12 swarm members, 3 active orchestration items, 2 alerts.'
    },
    anchor: {
      kind: 'swarm_member',
      label: '@coordinator',
      status: 'RUNNING',
      tone: 'accent',
      summary: 'Synthesizing 8 worker tracks and gating integration checks.',
      workspaceId: 'ws_mono',
      workspaceName: 'platform-monorepo',
      workspacePath: '/workspace/platform-monorepo',
      matchedBy: 'workspace_id',
      swarmKey: '/demo/agy::sw_1x8',
      swarmTitle: 'Release v2.0 Parallel 1x8',
      memberName: 'coordinator',
      focus: { workspaceId: 'ws_mono', workspacePath: '/workspace/platform-monorepo', label: 'platform-monorepo' }
    },
    truncated: false
  }
}

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    'playwright-core',
    'playwright'
  ].filter(Boolean)

  for (const candidate of candidates) {
    try {
      const target =
        candidate.startsWith('/') || candidate.startsWith('.')
          ? candidate.endsWith('.mjs') || candidate.endsWith('.js')
            ? candidate
            : join(candidate, 'index.mjs')
          : candidate
      const mod = await import(target)
      if (mod?.chromium) return mod.chromium
    } catch {
      // Try next candidate
    }
  }
  return null
}

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return undefined
}

const chromium = await loadPlaywright()
if (!chromium) {
  console.error('Playwright is not installed. Set PLAYWRIGHT_CORE_PATH or install playwright-core to run audit-ui.mjs.')
  process.exit(1)
}

const executablePath = findChromeExecutable()
const fixture = buildAuditFixture()

const server = createSwarmRadarWebServer({
  host: '127.0.0.1',
  port: 0,
  pluginRootDir: root,
  disablePolling: true,
  hooks: {
    now: () => fixture.generatedAtMs,
    collectSwarms: async () => ({ swarms: [], warnings: [] }),
    collectOrchestration: async () => ({
      runs: [],
      tasks: [],
      dispatches: [],
      gates: [],
      providerFailures: [],
      messages: [],
      warnings: [],
      runtimeConnected: false
    })
  }
})

let browser
try {
  const { url } = await server.start()
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-gpu']
  })

  const receipt = {
    ok: false,
    auditedAt: new Date().toISOString(),
    viewports: [],
    consoleErrors: [],
    pageErrors: [],
    checks: []
  }

  for (const theme of ['light', 'dark']) {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } })
      const page = await context.newPage()

      const consoleErrors = []
      const pageErrors = []
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text())
      })
      page.on('pageerror', (err) => pageErrors.push(String(err)))

      await page.route('**/api/snapshot*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(fixture)
        })
      })
      await page.route('**/api/swarm-member*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({
            swarmKey: fixture.swarms[0].swarmKey,
            memberName: 'coordinator',
            conversationId: 'cid_0',
            status: 'RUNNING',
            model: 'claude-opus-4-1',
            steps: [
              {
                stepIndex: 64,
                timeMs: fixture.generatedAtMs - 15_000,
                kind: 'tool',
                title: 'run_command',
                detail: 'CommandLine=npm test'
              }
            ]
          })
        })
      })
      await page.route('**/api/events', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: ': keepalive\n\n'
        })
      })

      await page.addInitScript(
        ({ tokens, scheme }) => {
          try {
            window.localStorage.setItem('swarm-radar-theme', scheme)
          } catch {}
          window.addEventListener('DOMContentLoaded', () => {
            document.documentElement.classList.remove('light', 'dark')
            document.documentElement.classList.add(scheme)
            for (const [k, v] of Object.entries(tokens)) {
              document.documentElement.style.setProperty(k, v)
            }
          })
        },
        { tokens: ORCA_THEMES[theme], scheme: theme }
      )

      await page.goto(url, { waitUntil: 'networkidle' })
      await page.waitForSelector('.node-card', { timeout: 5000 })

      const metrics = await page.evaluate(() => {
        function parseRgb(str) {
          const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
        }
        function luminance([r, g, b]) {
          const [rs, gs, bs] = [r, g, b].map((v) => {
            const c = v / 255
            return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
          })
          return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs
        }
        function contrast(fg, bg) {
          const l1 = luminance(fg)
          const l2 = luminance(bg)
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        }

        const bodyStyle = getComputedStyle(document.body)
        const card = document.querySelector('.node-card')
        const cardStyle = card ? getComputedStyle(card) : null
        const title = document.querySelector('.node-title')
        const titleStyle = title ? getComputedStyle(title) : null
        const desc = document.querySelector('.node-desc')
        const descStyle = desc ? getComputedStyle(desc) : null
        const anchorBar = document.getElementById('anchor-bar')
        const header = document.querySelector('header')

        const docOverflow = document.documentElement.scrollWidth - window.innerWidth
        const headerOverflow = header ? header.scrollWidth - header.clientWidth : 0
        const bodyContrast = contrast(parseRgb(bodyStyle.color), parseRgb(bodyStyle.backgroundColor))
        const titleContrast =
          titleStyle && cardStyle
            ? contrast(parseRgb(titleStyle.color), parseRgb(cardStyle.backgroundColor))
            : 0
        const descContrast =
          descStyle && cardStyle
            ? contrast(parseRgb(descStyle.color), parseRgb(cardStyle.backgroundColor))
            : 0

        return {
          docOverflow,
          headerOverflow,
          nodeCount: document.querySelectorAll('.node-card').length,
          mode: document.getElementById('graph-host')?.dataset.mode,
          anchorVisible: Boolean(anchorBar && !anchorBar.hidden),
          bodyContrast: Number(bodyContrast.toFixed(2)),
          titleContrast: Number(titleContrast.toFixed(2)),
          descContrast: Number(descContrast.toFixed(2))
        }
      })

      assert.equal(
        consoleErrors.length,
        0,
        `Console errors at ${theme}/${vp.name}: ${consoleErrors.join('; ')}`
      )
      assert.equal(
        pageErrors.length,
        0,
        `Page errors at ${theme}/${vp.name}: ${pageErrors.join('; ')}`
      )
      assert.ok(
        metrics.docOverflow <= 1,
        `Horizontal overflow ${metrics.docOverflow}px at ${theme}/${vp.name}`
      )
      assert.ok(
        metrics.nodeCount >= 11,
        `Expected >= 11 nodes rendered at ${theme}/${vp.name}`
      )
      assert.equal(
        metrics.anchorVisible,
        true,
        `Expected workspace anchor bar visible at ${theme}/${vp.name}`
      )
      assert.ok(
        metrics.bodyContrast >= 4.5,
        `Body contrast ${metrics.bodyContrast} < 4.5 at ${theme}/${vp.name}`
      )
      assert.ok(
        metrics.titleContrast >= 4.5,
        `Title contrast ${metrics.titleContrast} < 4.5 at ${theme}/${vp.name}`
      )
      assert.ok(
        metrics.descContrast >= 4.5,
        `Description contrast ${metrics.descContrast} < 4.5 at ${theme}/${vp.name}`
      )

      // Verify anchor Inspect opens summary drawer & logs tab loads cleanly
      await page.click('#btn-anchor-inspect')
      await page.waitForSelector('#detail-drawer:not([hidden])', { timeout: 3000 })
      await page.click('#logs-tab')
      await page.waitForFunction(
        () => document.getElementById('drawer-content')?.textContent?.includes('run_command'),
        { timeout: 3000 }
      )
      await page.click('#drawer-close')

      // Verify Orchestration tab renders cleanly with 0 overflow
      await page.click('#tab-orch')
      await page.waitForSelector('.node-card', { timeout: 3000 })
      const orchOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      )
      assert.ok(
        orchOverflow <= 1,
        `Orchestration horizontal overflow ${orchOverflow}px at ${theme}/${vp.name}`
      )

      if (screenshotsDir) {
        await page.click('#tab-swarm')
        await page.waitForSelector('.node-card', { timeout: 3000 })
        const shotPath = join(screenshotsDir, `audit-${theme}-${vp.name}.png`)
        await page.screenshot({ path: shotPath })
      }

      assert.equal(consoleErrors.length, 0)
      assert.equal(pageErrors.length, 0)
      receipt.viewports.push({ theme, viewport: vp.name, ...metrics })
      receipt.checks.push(
        `PASS ${theme}/${vp.name} (${metrics.mode}, contrast ${metrics.titleContrast}:1, overflow ${metrics.docOverflow}px)`
      )
      await context.close()
    }
  }

  receipt.ok = true
  if (screenshotsDir) {
    writeFileSync(join(screenshotsDir, 'audit-receipt.json'), JSON.stringify(receipt, null, 2))
  }
  console.log(JSON.stringify(receipt, null, 2))
} finally {
  await browser?.close()
  await server.close()
}
