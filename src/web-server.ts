import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import {
  createServer,
  type AddressInfo,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectOrchestration,
  readOrchDispatchDetail,
  type RawOrchData
} from './collectors/orchestration.ts'
import {
  locateLocalRuntime,
  platformUserDataPath,
  type LocatedRuntime,
  type RuntimeMetadata
} from './collectors/runtime-client.ts'
import {
  collectSwarms,
  readSwarmMemberTranscript,
  type RawSwarmData
} from './collectors/swarm.ts'
import { distillSnapshot } from './model/distill.ts'
import { toStrictJson } from './model/json.ts'
import type {
  ObserverSnapshot,
  OrchDispatchDetail,
  SwarmMemberDetail
} from './protocol.ts'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 8111
export const DEFAULT_EXTRA_AGY_ROOTS = ''
export const DEFAULT_POLL_SEC = 3
export const DEFAULT_STALL_MIN = 10
export const DEFAULT_ACTIVE_HOURS = 24
export const DEFAULT_ENABLE_RUNTIME_SOCKET_PROBE = false
export const DEFAULT_KEEPALIVE_MS = 15_000

export function resolveDefaultUserDataDir(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
  home: string = homedir()
): string {
  return (
    env.SWARM_RADAR_USER_DATA_DIR ||
    env.ORCA_USER_DATA_DIR ||
    env.ORCA_USER_DATA_PATH ||
    platformUserDataPath({ env, platform, home })
  )
}

const STANDALONE_FOCUS_REASON =
  'Standalone web view is read-only; open Orca desktop to jump directly.'

export interface WebServerCollectorHooks {
  collectSwarms?: (opts: {
    userDataPath?: string | null
    extraAgyRoots?: string
    includeDefaultRoots?: boolean
  }) => Promise<{ swarms: RawSwarmData[]; warnings: string[] }>
  collectOrchestration?: (opts: {
    userDataPath?: string | null
    runtime?: RuntimeMetadata | null
    enableRuntimeSocketProbe?: boolean
  }) => Promise<RawOrchData>
  resolveRuntime?: (opts: {
    userDataPath?: string | null
    enableRuntimeSocketProbe: boolean
  }) => Promise<LocatedRuntime | null>
  readSwarmMemberTranscript?: typeof readSwarmMemberTranscript
  readOrchDispatchDetail?: typeof readOrchDispatchDetail
  now?: () => number
}

export interface SwarmRadarWebServerOptions {
  host?: string
  port?: number
  userDataPath?: string | null
  extraAgyRoots?: string
  pollIntervalSec?: number
  stallThresholdMin?: number
  activeWindowHours?: number
  enableRuntimeSocketProbe?: boolean
  includeDefaultRoots?: boolean
  pluginRootDir?: string
  distDir?: string
  hooks?: WebServerCollectorHooks
  disablePolling?: boolean
  keepaliveIntervalMs?: number
}

export interface SwarmRadarWebServer {
  readonly server: Server
  readonly host: string
  readonly port: number
  readonly url: string
  start(): Promise<{ host: string; port: number; url: string }>
  refresh(options?: {
    includeArchive?: boolean
    forceRefresh?: boolean
    broadcast?: boolean
  }): Promise<ObserverSnapshot>
  close(): Promise<void>
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) {
    return fallback
  }
  const rounded = Math.round(n)
  if (rounded < min || rounded > max) {
    return fallback
  }
  return rounded
}

function parsePort(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') {
    return fallback
  }
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    return fallback
  }
  return n
}

function parseBoolParam(raw: string | null): boolean {
  if (!raw) {
    return false
  }
  const lower = raw.trim().toLowerCase()
  return lower === '1' || lower === 'true' || lower === 'yes'
}

function readCliFlag(args: readonly string[], name: string): string | undefined {
  const eqPrefix = `${name}=`
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg.startsWith(eqPrefix)) {
      return arg.slice(eqPrefix.length)
    }
    if (arg === name && i + 1 < args.length) {
      return args[i + 1]
    }
  }
  return undefined
}

function readCliBoolFlag(args: readonly string[], name: string): boolean | undefined {
  const eqPrefix = `${name}=`
  const noFlag = name.startsWith('--') ? `--no-${name.slice(2)}` : ''
  let result: boolean | undefined
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === name) {
      result = true
    } else if (noFlag && arg === noFlag) {
      result = false
    } else if (arg.startsWith(eqPrefix)) {
      result = parseBoolParam(arg.slice(eqPrefix.length))
    }
  }
  return result
}

export function parseCliOptions(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env
): SwarmRadarWebServerOptions {
  const host = readCliFlag(argv, '--host') ?? env.SWARM_RADAR_HOST ?? DEFAULT_HOST
  const port = parsePort(
    readCliFlag(argv, '--port') ?? env.SWARM_RADAR_PORT,
    DEFAULT_PORT
  )
  const userDataPath =
    readCliFlag(argv, '--user-data') ??
    resolveDefaultUserDataDir(env)
  const extraAgyRoots =
    readCliFlag(argv, '--extra-agy-roots') ??
    env.SWARM_RADAR_EXTRA_AGY_ROOTS ??
    DEFAULT_EXTRA_AGY_ROOTS
  const pollIntervalSec = clampInt(
    readCliFlag(argv, '--poll-sec') ?? env.SWARM_RADAR_POLL_SEC,
    DEFAULT_POLL_SEC,
    1,
    60
  )
  const stallThresholdMin = clampInt(
    readCliFlag(argv, '--stall-min') ?? env.SWARM_RADAR_STALL_MIN,
    DEFAULT_STALL_MIN,
    1,
    240
  )
  const activeWindowHours = clampInt(
    readCliFlag(argv, '--active-hours') ?? env.SWARM_RADAR_ACTIVE_HOURS,
    DEFAULT_ACTIVE_HOURS,
    1,
    168
  )
  const cliRuntimeProbe = readCliBoolFlag(argv, '--enable-runtime-socket-probe')
  const enableRuntimeSocketProbe =
    cliRuntimeProbe !== undefined
      ? cliRuntimeProbe
      : parseBoolParam(env.SWARM_RADAR_ENABLE_RUNTIME_SOCKET_PROBE ?? null) ||
        DEFAULT_ENABLE_RUNTIME_SOCKET_PROBE

  return {
    host,
    port,
    userDataPath,
    extraAgyRoots,
    pollIntervalSec,
    stallThresholdMin,
    activeWindowHours,
    enableRuntimeSocketProbe
  }
}

function normalizeRelativeModuleSpecifier(specifier: string): string {
  if (specifier.endsWith('.ts') || specifier.endsWith('.tsx')) {
    return `${specifier.replace(/\.tsx?$/, '')}.js`
  }
  const lastSegment = specifier.slice(specifier.lastIndexOf('/') + 1)
  if (!lastSegment || lastSegment === '.' || lastSegment === '..') {
    return specifier
  }
  if (/\.(?:js|mjs|cjs|json|css|svg|png|wasm)$/i.test(lastSegment)) {
    return specifier
  }
  return `${specifier}.js`
}

export function rewriteRelativeTsImports(js: string): string {
  return js
    .replace(
      /(\b(?:from|import)\s*['"])(\.\.?\/[^'"]+)(['"])/g,
      (_match, prefix: string, spec: string, quote: string) =>
        `${prefix}${normalizeRelativeModuleSpecifier(spec)}${quote}`
    )
    .replace(
      /(\bimport\s*\(\s*['"])(\.\.?\/[^'"]+)(['"]\s*\))/g,
      (_match, prefix: string, spec: string, suffix: string) =>
        `${prefix}${normalizeRelativeModuleSpecifier(spec)}${suffix}`
    )
}

export function hasPathTraversal(rawPathname: string): boolean {
  if (!rawPathname) {
    return false
  }
  if (rawPathname.includes('\0') || rawPathname.includes('\\')) {
    return true
  }
  const lower = rawPathname.toLowerCase()
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c') || lower.includes('%00')) {
    return true
  }
  const segments = rawPathname.split('/')
  return segments.some((seg) => seg === '..' || seg === '.')
}

const STANDALONE_STYLE_BLOCK = `<style id="swarm-radar-standalone-theme">
      :root,
      html.dark {
        color-scheme: dark;
        --orca-background: #161916;
        --orca-foreground: #f5f3eb;
        --orca-card: #202420;
        --orca-border: #444c45;
        --orca-primary: #82d9c9;
        --orca-primary-foreground: #102520;
        --orca-muted-foreground: #bbbfb5;
        --orca-destructive: #ff9a95;
        --orca-warning: #ffc178;
        --orca-success: #88dcaa;
        --orca-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
        --orca-font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      }
      html.light {
        color-scheme: light;
        --orca-background: #f7f6f1;
        --orca-foreground: #1e2522;
        --orca-card: #ffffff;
        --orca-border: #d9ddd5;
        --orca-primary: #116861;
        --orca-primary-foreground: #ffffff;
        --orca-muted-foreground: #56615b;
        --orca-destructive: #b42727;
        --orca-warning: #984906;
        --orca-success: #136c39;
      }
      @media (min-width: 960px) {
        .node-title { font-size: 15px; }
        .node-desc { font-size: 14px; }
        #drawer-content { padding: 22px; }
      }
      #orca-standalone-toast {
        position: fixed;
        right: 16px;
        bottom: 16px;
        z-index: 9999;
        max-width: min(360px, 100vw - 32px);
        padding: 8px 12px;
        border-radius: var(--orca-radius, 6px);
        border: 1px solid var(--orca-border);
        background: var(--orca-card);
        color: var(--orca-foreground);
        font-size: 12px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        opacity: 0;
        pointer-events: none;
        transform: translateY(6px);
        transition: opacity 0.16s ease, transform 0.16s ease;
      }
      #orca-standalone-toast.visible {
        opacity: 1;
        transform: translateY(0);
      }
      a.action-btn {
        display: inline-flex;
        align-items: center;
        text-decoration: none;
      }
    </style>`

export function renderStandaloneMapHtml(rawHtml: string): string {
  let html = rawHtml

  if (html.includes('</head>')) {
    html = html.replace('</head>', `${STANDALONE_STYLE_BLOCK}\n    <link rel="icon" href="data:," />\n  </head>`)
  } else {
    html = `${STANDALONE_STYLE_BLOCK}\n${html}`
  }

  const desktopLink =
    '<a id="link-desktop-zip" class="action-btn" href="/download/swarm-radar.zip" download title="Download Desktop Plugin ZIP"><span class="long">Desktop Plugin </span>↓ ZIP</a>'
  const themeBtn =
    '<button id="btn-theme" class="action-btn" type="button" title="Toggle light/dark theme" aria-label="Toggle light/dark theme">Theme</button>'
  html = html.replace(
    /(<span class="spacer"><\/span>)/,
    `$1\n          ${themeBtn}\n          ${desktopLink}`
  )

  const scriptTagPattern = /<script\s+type=["']module["']\s+src=["']\.\/map\.(?:ts|js)["']\s*><\/script>/
  const replacementScripts =
    '<script src="/shim/orca-web-shim.js"></script>\n    <script type="module" src="/panels/map.js"></script>'
  if (scriptTagPattern.test(html)) {
    html = html.replace(scriptTagPattern, replacementScripts)
  } else if (html.includes('</body>')) {
    html = html.replace('</body>', `    ${replacementScripts}\n  </body>`)
  } else {
    html += `\n${replacementScripts}`
  }

  return html
}

export function buildOrcaWebShimJs(): string {
  return `(() => {
  'use strict';

  const STORAGE_KEY = 'swarm-radar-theme';
  const FOCUS_REASON = ${JSON.stringify(STANDALONE_FOCUS_REASON)};
  const themeListeners = new Set();
  const snapshotListeners = new Set();
  let eventSource = null;
  let toastTimer = null;
  let manualTheme = null;

  try {
    const saved = window.localStorage && window.localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      manualTheme = saved;
    }
  } catch {
    // Ignore storage restrictions
  }

  const mediaQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)')
      : null;

  function detectSystemTheme() {
    return mediaQuery && mediaQuery.matches ? 'light' : 'dark';
  }

  let currentTheme = manualTheme || detectSystemTheme();

  function updateThemeButton() {
    const btn = document.getElementById('btn-theme');
    if (!btn) return;
    btn.textContent = currentTheme === 'dark' ? '☀' : '☾';
    btn.title = currentTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  }

  function applyTheme(nextTheme, notify) {
    const normalized = nextTheme === 'light' ? 'light' : 'dark';
    currentTheme = normalized;
    const root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(normalized);
    root.style.colorScheme = normalized;
    updateThemeButton();
    if (notify) {
      const payload = { colorScheme: normalized };
      for (const fn of themeListeners) {
        try {
          fn(payload);
        } catch {
          // Ignore listener errors
        }
      }
    }
  }

  applyTheme(currentTheme, false);

  function bindThemeToggle() {
    updateThemeButton();
    const btn = document.getElementById('btn-theme');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
      const next = currentTheme === 'dark' ? 'light' : 'dark';
      manualTheme = next;
      try {
        window.localStorage && window.localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // Ignore storage restrictions
      }
      applyTheme(next, true);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindThemeToggle, { once: true });
  } else {
    bindThemeToggle();
  }

  if (mediaQuery) {
    const onMediaChange = () => {
      if (!manualTheme) {
        applyTheme(detectSystemTheme(), true);
      }
    };
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onMediaChange);
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(onMediaChange);
    }
  }

  function showToast(message) {
    let el = document.getElementById('orca-standalone-toast');
    if (!el && document.body) {
      el = document.createElement('div');
      el.id = 'orca-standalone-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    if (!el) return;
    el.textContent = message;
    el.classList.add('visible');
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(() => {
      toastTimer = null;
      el.classList.remove('visible');
    }, 3200);
  }

  async function fetchJson(url) {
    const res = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed.error === 'string'
          ? parsed.error
          : 'Request failed (' + res.status + ')';
      throw new Error(msg);
    }
    return parsed;
  }

  function ensureEventSource() {
    if (eventSource || typeof EventSource !== 'function') {
      return;
    }
    eventSource = new EventSource('/api/events');
    eventSource.addEventListener('radar.updated', (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        for (const fn of snapshotListeners) {
          try {
            fn(snap);
          } catch {
            // Ignore listener errors
          }
        }
      } catch {
        // Ignore malformed SSE payloads
      }
    });
  }

  function maybeCloseEventSource() {
    if (snapshotListeners.size === 0 && eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  window.orca = {
    api: { major: 1, minor: 0, standalone: true },
    locale: (typeof navigator !== 'undefined' && navigator.language) || 'en',
    on(event, fn) {
      if (event === 'theme' && typeof fn === 'function') {
        themeListeners.add(fn);
        return {
          dispose() {
            themeListeners.delete(fn);
          }
        };
      }
      return { dispose() {} };
    },
    plugin: {
      async request(method, input) {
        const params = input && typeof input === 'object' ? input : {};
        if (method === 'radar.snapshot') {
          const qs = new URLSearchParams();
          if (params.includeArchive) qs.set('includeArchive', '1');
          if (params.forceRefresh) qs.set('forceRefresh', '1');
          const suffix = qs.toString();
          return fetchJson('/api/snapshot' + (suffix ? '?' + suffix : ''));
        }
        if (method === 'radar.swarmMemberDetail') {
          const qs = new URLSearchParams();
          if (typeof params.swarmKey === 'string') qs.set('swarmKey', params.swarmKey);
          if (typeof params.memberName === 'string') qs.set('memberName', params.memberName);
          return fetchJson('/api/swarm-member?' + qs.toString());
        }
        if (method === 'radar.orchDispatchDetail') {
          const qs = new URLSearchParams();
          if (typeof params.dispatchId === 'string') qs.set('dispatchId', params.dispatchId);
          return fetchJson('/api/orch-dispatch?' + qs.toString());
        }
        if (method === 'radar.focusTarget') {
          showToast(FOCUS_REASON);
          return { focused: false, reason: FOCUS_REASON };
        }
        throw new Error('Unsupported standalone plugin request: ' + String(method));
      },
      on(event, fn) {
        if (event === 'radar.updated' && typeof fn === 'function') {
          snapshotListeners.add(fn);
          ensureEventSource();
          return {
            dispose() {
              snapshotListeners.delete(fn);
              maybeCloseEventSource();
            }
          };
        }
        return { dispose() {} };
      }
    }
  };
})();
`
}

function resolveAllowedClientTsPath(
  srcRoot: string,
  pathname: string
): { status: 200; filePath: string } | { status: 403 | 404; error: string } {
  let relWithoutLead = pathname.slice(1)
  try {
    relWithoutLead = decodeURIComponent(relWithoutLead)
  } catch {
    return { status: 403, error: 'Invalid path encoding' }
  }

  if (
    hasPathTraversal(relWithoutLead) ||
    relWithoutLead.includes('\\') ||
    relWithoutLead.includes('\0')
  ) {
    return { status: 403, error: 'Path traversal is not permitted' }
  }

  const isAllowedRoute =
    relWithoutLead.startsWith('panels/') ||
    relWithoutLead.startsWith('model/') ||
    relWithoutLead === 'protocol.js' ||
    relWithoutLead === 'protocol.ts' ||
    relWithoutLead === 'protocol'

  if (!isAllowedRoute) {
    return { status: 404, error: 'Not found' }
  }

  const lastSegment = relWithoutLead.slice(relWithoutLead.lastIndexOf('/') + 1)
  if (!lastSegment) {
    return { status: 404, error: 'Not found' }
  }

  let relTs: string
  if (relWithoutLead.endsWith('.js')) {
    relTs = `${relWithoutLead.slice(0, -3)}.ts`
  } else if (relWithoutLead.endsWith('.ts')) {
    relTs = relWithoutLead
  } else if (!lastSegment.includes('.')) {
    relTs = `${relWithoutLead}.ts`
  } else {
    return { status: 404, error: 'Not found' }
  }

  if (relTs.endsWith('.test.ts') || relTs.endsWith('.check.ts') || relTs.endsWith('.d.ts')) {
    return { status: 403, error: 'Access to test or declaration files is not permitted' }
  }

  const resolvedSrc = resolve(srcRoot)
  const candidate = resolve(resolvedSrc, relTs)
  if (!candidate.startsWith(`${resolvedSrc}${sep}`)) {
    return { status: 403, error: 'Path escapes source directory' }
  }

  if (!existsSync(candidate)) {
    return { status: 404, error: 'Module not found' }
  }

  try {
    const realSrc = realpathSync(resolvedSrc)
    const realFile = realpathSync(candidate)
    if (!realFile.startsWith(`${realSrc}${sep}`)) {
      return { status: 403, error: 'Resolved path escapes source directory' }
    }
    return { status: 200, filePath: realFile }
  } catch {
    return { status: 404, error: 'Module not found' }
  }
}

export async function compileClientTsModule(
  srcRoot: string,
  pathname: string
): Promise<{ status: 200; code: string } | { status: 403 | 404 | 500; error: string }> {
  const resolved = resolveAllowedClientTsPath(srcRoot, pathname)
  if (resolved.status !== 200) {
    return resolved
  }
  try {
    const source = await readFile(resolved.filePath, 'utf8')
    const stripped = stripTypeScriptTypes(source, { mode: 'strip' })
    const code = rewriteRelativeTsImports(stripped)
    return { status: 200, code }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { status: 500, error: `Failed to compile module: ${msg}` }
  }
}

function snapshotFingerprint(snapshot: ObserverSnapshot): string {
  return JSON.stringify({ ...snapshot, generatedAtMs: 0 })
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded || res.destroyed) {
    return
  }
  const payload = JSON.stringify(toStrictJson(body))
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    ...extraHeaders
  })
  res.end(payload)
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: string
): void {
  if (res.writableEnded || res.destroyed) {
    return
  }
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body, 'utf8')
  })
  res.end(body)
}

function sendBytes(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: Uint8Array,
  extraHeaders?: Record<string, string>
): void {
  if (res.writableEnded || res.destroyed) {
    return
  }
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': body.byteLength,
    ...extraHeaders
  })
  res.end(body)
}

function defaultPluginRootDir(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)))
}

async function readPluginVersion(pluginRootDir: string): Promise<string> {
  try {
    const raw = await readFile(join(pluginRootDir, 'orca-plugin.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // Fallback below
  }
  return '1.0.1'
}

export function createSwarmRadarWebServer(
  options: SwarmRadarWebServerOptions = {}
): SwarmRadarWebServer {
  const host = options.host ?? DEFAULT_HOST
  const requestedPort = parsePort(options.port, DEFAULT_PORT)
  const userDataPath =
    options.userDataPath !== undefined ? options.userDataPath : resolveDefaultUserDataDir()
  const extraAgyRoots = options.extraAgyRoots ?? DEFAULT_EXTRA_AGY_ROOTS
  const pollIntervalSec = clampInt(options.pollIntervalSec, DEFAULT_POLL_SEC, 1, 60)
  const stallThresholdMin = clampInt(options.stallThresholdMin, DEFAULT_STALL_MIN, 1, 240)
  const activeWindowHours = clampInt(options.activeWindowHours, DEFAULT_ACTIVE_HOURS, 1, 168)
  const enableRuntimeSocketProbe = options.enableRuntimeSocketProbe === true
  const includeDefaultRoots = options.includeDefaultRoots ?? true
  const keepaliveIntervalMs = Math.max(250, options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS)
  const pluginRootDir = resolve(options.pluginRootDir ?? defaultPluginRootDir())
  const distDir = resolve(options.distDir ?? join(pluginRootDir, 'dist'))
  const srcRootDir = join(pluginRootDir, 'src')
  const mapHtmlPath = join(srcRootDir, 'panels', 'map.html')
  const hooks = options.hooks

  const shimJs = buildOrcaWebShimJs()
  const version = readPluginVersion(pluginRootDir)
  const sseClients = new Set<ServerResponse>()

  let closed = false
  let boundHost = host
  let boundPort = requestedPort
  let latestSnapshot: ObserverSnapshot | null = null
  let latestSnapshotIncludesArchive = false
  let lastBroadcastFingerprint = ''
  let lastRawSwarms: RawSwarmData[] = []
  let inflightDefault: Promise<ObserverSnapshot> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null

  function broadcastSnapshot(snapshot: ObserverSnapshot): void {
    if (sseClients.size === 0) {
      return
    }
    const frame = `event: radar.updated\ndata: ${JSON.stringify(snapshot)}\n\n`
    for (const client of [...sseClients]) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client)
        continue
      }
      try {
        client.write(frame)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  function sendKeepalives(): void {
    for (const client of [...sseClients]) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client)
        continue
      }
      try {
        client.write(': keepalive\n\n')
      } catch {
        sseClients.delete(client)
      }
    }
  }

  async function resolveOptInRuntime(): Promise<RuntimeMetadata | null> {
    if (!enableRuntimeSocketProbe) {
      return null
    }
    const located = hooks?.resolveRuntime
      ? await hooks.resolveRuntime({ userDataPath, enableRuntimeSocketProbe: true })
      : await locateLocalRuntime({
          env: userDataPath ? { ...process.env, ORCA_USER_DATA_PATH: userDataPath } : process.env,
          matchPpidOnly: false
        })
    return located?.metadata ?? null
  }

  async function runRefresh(opts: {
    includeArchive?: boolean
    forceRefresh?: boolean
    broadcast?: boolean
  } = {}): Promise<ObserverSnapshot> {
    const includeArchive = Boolean(opts.includeArchive)

    if (!includeArchive && !opts.forceRefresh && inflightDefault) {
      return inflightDefault
    }

    const work = (async (): Promise<ObserverSnapshot> => {
      const runtimeMeta = enableRuntimeSocketProbe ? await resolveOptInRuntime() : null
      const [swarmRes, orchRes] = await Promise.all([
        hooks?.collectSwarms
          ? hooks.collectSwarms({
              userDataPath,
              extraAgyRoots,
              includeDefaultRoots
            })
          : collectSwarms({
              userDataPath,
              extraAgyRoots,
              includeDefaultRoots
            }),
        hooks?.collectOrchestration
          ? hooks.collectOrchestration({
              userDataPath,
              runtime: runtimeMeta,
              enableRuntimeSocketProbe
            })
          : collectOrchestration({
              userDataPath,
              runtime: runtimeMeta,
              enableRuntimeSocketProbe
            })
      ])

      lastRawSwarms = swarmRes.swarms

      const snapshot = toStrictJson(
        distillSnapshot({
          nowMs: hooks?.now ? hooks.now() : Date.now(),
          stallThresholdMin,
          activeWindowHours,
          includeArchive,
          swarms: swarmRes.swarms,
          orchestration: orchRes,
          workspaces: [],
          extraWarnings: swarmRes.warnings
        })
      )

      if (!includeArchive) {
        latestSnapshot = snapshot
        latestSnapshotIncludesArchive = false
        const fp = snapshotFingerprint(snapshot)
        const changed = fp !== lastBroadcastFingerprint
        if (changed) {
          lastBroadcastFingerprint = fp
          if (opts.broadcast !== false && !closed) {
            broadcastSnapshot(snapshot)
          }
        }
      } else if (!latestSnapshot) {
        latestSnapshot = snapshot
        latestSnapshotIncludesArchive = true
      }

      return snapshot
    })()

    if (!includeArchive) {
      inflightDefault = work
      try {
        return await work
      } finally {
        if (inflightDefault === work) {
          inflightDefault = null
        }
      }
    }

    return work
  }

  async function getSnapshotForRequest(opts: {
    includeArchive: boolean
    forceRefresh: boolean
  }): Promise<ObserverSnapshot> {
    if (
      !opts.forceRefresh &&
      latestSnapshot &&
      latestSnapshotIncludesArchive === opts.includeArchive
    ) {
      const nowMs = hooks?.now ? hooks.now() : Date.now()
      if (nowMs - latestSnapshot.generatedAtMs < 1000) {
        return toStrictJson(latestSnapshot)
      }
    }
    return runRefresh({
      includeArchive: opts.includeArchive,
      forceRefresh: opts.forceRefresh,
      broadcast: false
    })
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(
        res,
        405,
        { error: 'Method not allowed; Swarm Radar standalone server is read-only (GET only).' },
        { Allow: 'GET' }
      )
      return
    }

    const rawUrl = req.url ?? '/'
    const queryIdx = rawUrl.indexOf('?')
    const rawPathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx)

    if (hasPathTraversal(rawPathname)) {
      sendJson(res, 403, { error: 'Path traversal is not permitted.' })
      return
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl, 'http://localhost')
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.' })
      return
    }

    const pathname = parsedUrl.pathname

    // 1. Standalone HTML panel (single source of truth from src/panels/map.html)
    if (pathname === '/' || pathname === '/index.html') {
      try {
        const rawHtml = await readFile(mapHtmlPath, 'utf8')
        const html = renderStandaloneMapHtml(rawHtml)
        sendText(res, 200, 'text/html; charset=utf-8', html)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        sendJson(res, 500, { error: `Failed to read map panel HTML: ${msg}` })
      }
      return
    }

    // 2. window.orca browser shim
    if (pathname === '/shim/orca-web-shim.js') {
      sendText(res, 200, 'application/javascript; charset=utf-8', shimJs)
      return
    }

    // 3. On-the-fly stripped TypeScript modules under src/panels/ (and safe relative imports)
    if (
      pathname.startsWith('/panels/') ||
      pathname.startsWith('/model/') ||
      pathname === '/protocol.js'
    ) {
      const compiled = await compileClientTsModule(srcRootDir, pathname)
      if (compiled.status !== 200) {
        sendJson(res, compiled.status, { error: compiled.error })
        return
      }
      sendText(res, 200, 'application/javascript; charset=utf-8', compiled.code)
      return
    }

    // 4. Health check
    if (pathname === '/healthz') {
      const snap = latestSnapshot ?? (await runRefresh({ broadcast: false }))
      sendJson(res, 200, {
        ok: true,
        service: 'swarm-radar-web',
        version: await version,
        generatedAtMs: snap.generatedAtMs,
        statusBar: snap.statusBar,
        counts: snap.counts
      })
      return
    }

    // 5. Snapshot API
    if (pathname === '/api/snapshot') {
      const includeArchive = parseBoolParam(parsedUrl.searchParams.get('includeArchive'))
      const forceRefresh = parseBoolParam(parsedUrl.searchParams.get('forceRefresh'))
      const snap = await getSnapshotForRequest({ includeArchive, forceRefresh })
      sendJson(res, 200, snap)
      return
    }

    // 6. Lazy Swarm member transcript tail API
    if (pathname === '/api/swarm-member') {
      const swarmKey = parsedUrl.searchParams.get('swarmKey')?.trim() ?? ''
      const memberName = parsedUrl.searchParams.get('memberName')?.trim() ?? ''
      if (!swarmKey || !memberName) {
        sendJson(res, 400, {
          error: 'Missing required query parameters: swarmKey and memberName.'
        })
        return
      }

      if (!latestSnapshot) {
        await runRefresh({ broadcast: false })
      }
      const swarm = latestSnapshot?.swarms.find((s) => s.swarmKey === swarmKey)
      const rawSwarm = lastRawSwarms.find((s) => s.swarmKey === swarmKey)
      const member = swarm?.members.find((m) => m.name === memberName)

      if (!swarm || !member) {
        const missing: SwarmMemberDetail = {
          swarmKey,
          memberName,
          conversationId: '',
          status: 'IDLE',
          model: '—',
          steps: [],
          warning: `Member "${memberName}" was not found in the active swarm snapshot.`
        }
        sendJson(res, 200, missing)
        return
      }

      const appDataDir = rawSwarm?.appDataDir ?? swarm.appDataDir
      const reader = hooks?.readSwarmMemberTranscript ?? readSwarmMemberTranscript
      const resDetail = await reader(appDataDir, member.conversationId, 15)
      const detail: SwarmMemberDetail = {
        swarmKey: swarm.swarmKey,
        memberName: member.name,
        conversationId: member.conversationId,
        status: member.status,
        model: member.model,
        steps: resDetail.steps
      }
      if (resDetail.warning) {
        detail.warning = resDetail.warning
      }
      sendJson(res, 200, detail)
      return
    }

    // 7. Lazy Orchestration dispatch output tail API (read-only DB/archive by default; opt-in runtime socket probe when enabled)
    if (pathname === '/api/orch-dispatch') {
      const dispatchId = parsedUrl.searchParams.get('dispatchId')?.trim() ?? ''
      if (!dispatchId) {
        sendJson(res, 400, {
          error: 'Missing required query parameter: dispatchId.'
        })
        return
      }
      const runtimeMeta = enableRuntimeSocketProbe ? await resolveOptInRuntime() : null
      const reader = hooks?.readOrchDispatchDetail ?? readOrchDispatchDetail
      const detail: OrchDispatchDetail = await reader(dispatchId, {
        userDataPath,
        runtime: runtimeMeta,
        enableRuntimeSocketProbe
      })
      sendJson(res, 200, detail)
      return
    }

    // 8. Desktop plugin zip download endpoints
    if (pathname === '/download/swarm-radar.zip') {
      const zipPath = join(distDir, `swarm-radar-${await version}.zip`)
      if (!existsSync(zipPath)) {
        sendJson(res, 404, { error: 'Desktop plugin zip is not available yet.' })
        return
      }
      try {
        const bytes = await readFile(zipPath)
        sendBytes(res, 200, 'application/zip', bytes, {
          'Content-Disposition': `attachment; filename="swarm-radar-${await version}.zip"`
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        sendJson(res, 500, { error: `Failed to read desktop plugin zip: ${msg}` })
      }
      return
    }

    if (pathname === '/download/swarm-radar.zip.sha256') {
      const versionedSha = join(distDir, `swarm-radar-${await version}.zip.sha256`)
      const latestSha = join(distDir, 'swarm-radar-latest.zip.sha256')
      const shaPath = existsSync(versionedSha)
        ? versionedSha
        : existsSync(latestSha)
          ? latestSha
          : null
      if (!shaPath) {
        sendJson(res, 404, { error: 'Desktop plugin zip checksum is not available yet.' })
        return
      }
      try {
        const shaText = await readFile(shaPath, 'utf8')
        sendText(res, 200, 'text/plain; charset=utf-8', shaText)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        sendJson(res, 500, { error: `Failed to read desktop plugin checksum: ${msg}` })
      }
      return
    }

    // 9. Server-Sent Events stream
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff'
      })
      res.flushHeaders?.()

      if (closed) {
        res.end()
        return
      }

      sseClients.add(res)
      const cleanup = () => {
        sseClients.delete(res)
      }
      req.on('close', cleanup)
      res.on('close', cleanup)
      res.on('error', cleanup)

      try {
        const snap = latestSnapshot ?? (await runRefresh({ broadcast: false }))
        if (!res.writableEnded && !res.destroyed && sseClients.has(res)) {
          res.write(`event: radar.updated\ndata: ${JSON.stringify(snap)}\n\n`)
        }
      } catch {
        cleanup()
        if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
      }
      return
    }

    sendJson(res, 404, { error: `Route not found: ${pathname}` })
  }

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      sendJson(res, 500, { error: `Internal server error: ${msg}` })
    })
  })

  function startTimers(): void {
    if (!options.disablePolling && pollTimer === null) {
      const intervalMs = Math.max(1000, pollIntervalSec * 1000)
      pollTimer = setInterval(() => {
        if (!closed) {
          void runRefresh({ broadcast: true }).catch(() => {
            // Keep server alive on transient read errors
          })
        }
      }, intervalMs)
    }
    if (keepaliveTimer === null) {
      keepaliveTimer = setInterval(() => {
        if (!closed) {
          sendKeepalives()
        }
      }, keepaliveIntervalMs)
    }
  }

  function stopTimers(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer)
      keepaliveTimer = null
    }
  }

  const api: SwarmRadarWebServer = {
    server,
    get host() {
      return boundHost
    },
    get port() {
      return boundPort
    },
    get url() {
      const hostPart = boundHost.includes(':') ? `[${boundHost}]` : boundHost
      return `http://${hostPart}:${boundPort}`
    },
    async start() {
      closed = false
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (err: Error) => {
          server.off('error', onError)
          rejectListen(err)
        }
        server.once('error', onError)
        server.listen(requestedPort, host, () => {
          server.off('error', onError)
          const addr = server.address() as AddressInfo | string | null
          if (addr && typeof addr === 'object') {
            boundHost = addr.address === '::' ? '127.0.0.1' : addr.address
            boundPort = addr.port
          }
          resolveListen()
        })
      })
      startTimers()
      if (!options.disablePolling) {
        void runRefresh({ broadcast: false }).catch(() => {
          // Warm initial snapshot without failing startup
        })
      }
      return { host: boundHost, port: boundPort, url: api.url }
    },
    refresh(refreshOpts) {
      return runRefresh(refreshOpts)
    },
    async close() {
      closed = true
      stopTimers()
      for (const client of [...sseClients]) {
        sseClients.delete(client)
        try {
          client.end()
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
    }
  }

  return api
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (!entry) {
    return false
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)
  } catch {
    try {
      return resolve(fileURLToPath(import.meta.url)) === resolve(entry)
    } catch {
      return false
    }
  }
}

if (isMainModule()) {
  const cliOpts = parseCliOptions()
  const webServer = createSwarmRadarWebServer(cliOpts)

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    console.log(`[swarm-radar-web] Received ${signal}, shutting down cleanly...`)
    void webServer.close().finally(() => {
      process.exit(0)
    })
  }

  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))

  void webServer
    .start()
    .then(({ url }) => {
      console.log(
        `[swarm-radar-web] Listening on ${url} (read-only; userData=${cliOpts.userDataPath ?? 'none'}; runtimeSocketProbe=${cliOpts.enableRuntimeSocketProbe ? 'enabled' : 'disabled'})`
      )
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[swarm-radar-web] Failed to start: ${msg}`)
      process.exit(1)
    })
}
