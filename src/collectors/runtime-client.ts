import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

const METADATA_FILE = 'orca-runtime.json'
const ANCESTOR_LIMIT = 4
const MAX_FRAME_BYTES = 16 * 1024 * 1024

export const READ_ONLY_RUNTIME_METHODS = new Set([
  'status.get',
  'orchestration.runList',
  'orchestration.runShow',
  'orchestration.taskList',
  'orchestration.gateList',
  'orchestration.workerList',
  'orchestration.workerRead'
])

export interface RuntimeMetadata {
  runtimeId: string
  pid: number | null
  endpoint: string
  authToken: string
}

export interface LocatedRuntime {
  userDataPath: string
  metadata: RuntimeMetadata
}

export interface RuntimeResponse {
  ok: boolean
  result?: unknown
  error?: { code: string; message: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pathsFor(platform: string) {
  return platform === 'win32' ? win32 : posix
}

export function userDataDirFlag(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg.startsWith('--user-data-dir=')) {
      return arg.slice('--user-data-dir='.length) || null
    }
    if (arg === '--user-data-dir' && args[i + 1]) {
      return args[i + 1]
    }
  }
  return null
}

export function platformUserDataPath(options: {
  env: Record<string, string | undefined>
  platform: string
  home: string
}): string {
  const path = pathsFor(options.platform)
  if (options.platform === 'darwin') {
    return path.join(options.home, 'Library', 'Application Support', 'orca')
  }
  if (options.platform === 'win32') {
    return path.join(
      options.env.APPDATA || path.join(options.env.USERPROFILE || options.home, 'AppData', 'Roaming'),
      'orca'
    )
  }
  return path.join(options.env.XDG_CONFIG_HOME || path.join(options.home, '.config'), 'orca')
}

export function userDataCandidates(options: {
  pluginDir?: string
  env: Record<string, string | undefined>
  platform: string
  home: string
  parentArgs?: readonly string[]
}): string[] {
  const path = pathsFor(options.platform)
  const candidates: string[] = []
  let dir = options.pluginDir
  for (let depth = 0; depth < ANCESTOR_LIMIT && dir; depth += 1) {
    candidates.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) {
      break
    }
    dir = parent
  }
  if (options.env.ORCA_USER_DATA_PATH) {
    candidates.push(options.env.ORCA_USER_DATA_PATH)
  }
  if (options.env.ORCA_USER_DATA_DIR) {
    candidates.push(options.env.ORCA_USER_DATA_DIR)
  }
  const flagged = userDataDirFlag(options.parentArgs ?? [])
  if (flagged) {
    candidates.push(flagged)
  }
  candidates.push(platformUserDataPath(options))
  return [...new Set(candidates)]
}

export function parseRuntimeMetadata(raw: string, platform: string): RuntimeMetadata | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(value)) {
    return null
  }
  const kind = platform === 'win32' ? 'named-pipe' : 'unix'
  const transports = Array.isArray(value.transports) ? value.transports : []
  const transport = transports.find(
    (entry): entry is { kind: string; endpoint: string } =>
      isRecord(entry) &&
      entry.kind === kind &&
      typeof entry.endpoint === 'string' &&
      entry.endpoint.length > 0
  )
  if (
    !transport ||
    typeof value.authToken !== 'string' ||
    !value.authToken ||
    typeof value.runtimeId !== 'string' ||
    !value.runtimeId
  ) {
    return null
  }
  return {
    runtimeId: value.runtimeId,
    pid: typeof value.pid === 'number' && Number.isInteger(value.pid) ? value.pid : null,
    endpoint: transport.endpoint,
    authToken: value.authToken
  }
}

async function readParentArgs(
  ppid: number,
  platform: string,
  read: (p: string) => Promise<string>
): Promise<string[]> {
  if (platform !== 'linux' || !ppid) {
    return []
  }
  try {
    const raw = await read(`/proc/${ppid}/cmdline`)
    return raw.split('\0').filter(Boolean)
  } catch {
    return []
  }
}

/**
 * Discovers the owning Orca runtime metadata by matching parent PID first,
 * or explicitly matching ORCA_USER_DATA_PATH when invoked in read-only tools.
 */
export async function locateLocalRuntime(options: {
  pluginDir?: string
  env?: Record<string, string | undefined>
  platform?: string
  home?: string
  ppid?: number
  matchPpidOnly?: boolean
  read?: (p: string) => Promise<string>
} = {}): Promise<LocatedRuntime | null> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const ppid = options.ppid ?? process.ppid
  const read = options.read ?? ((p: string) => readFile(p, 'utf8'))
  const matchPpidOnly = options.matchPpidOnly ?? true

  const path = pathsFor(platform)
  const parentArgs = await readParentArgs(ppid, platform, read)
  const candidates = userDataCandidates({
    pluginDir: options.pluginDir,
    env,
    platform,
    home,
    parentArgs
  })

  let matchedByPpid: LocatedRuntime | null = null
  let fallbackCandidate: LocatedRuntime | null = null

  for (const userDataPath of candidates) {
    let metadata: RuntimeMetadata | null
    try {
      metadata = parseRuntimeMetadata(await read(path.join(userDataPath, METADATA_FILE)), platform)
    } catch {
      continue
    }
    if (!metadata) {
      continue
    }
    if (Number.isInteger(ppid) && ppid > 0 && metadata.pid === ppid) {
      if (matchedByPpid && matchedByPpid.metadata.runtimeId !== metadata.runtimeId) {
        return null
      }
      matchedByPpid ??= { userDataPath, metadata }
    } else if (!matchPpidOnly && !fallbackCandidate) {
      fallbackCandidate = { userDataPath, metadata }
    }
  }

  return matchedByPpid ?? (matchPpidOnly ? null : fallbackCandidate)
}

/**
 * Resolves the best Orca userDataPath for read-only DB and agy-sessions discovery.
 *
 * When `enableRuntimeSocketProbe` is `false` (the default), this function NEVER reads
 * `orca-runtime.json` or `authToken` and always returns `runtime: null`.
 * Only when `enableRuntimeSocketProbe` is explicitly `true` does it probe `orca-runtime.json`
 * for the local read-only runtime socket endpoint.
 */
export async function resolveOrcaUserDataPath(options: {
  pluginDir?: string
  env?: Record<string, string | undefined>
  platform?: string
  home?: string
  ppid?: number
  enableRuntimeSocketProbe?: boolean
  read?: (p: string) => Promise<string>
  exists?: (p: string) => boolean
} = {}): Promise<{ userDataPath: string | null; runtime: LocatedRuntime | null }> {
  const enableProbe = options.enableRuntimeSocketProbe === true
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const ppid = options.ppid ?? process.ppid
  const read = options.read ?? ((p: string) => readFile(p, 'utf8'))
  const exists = options.exists ?? existsSync
  const path = pathsFor(platform)

  if (enableProbe) {
    const runtime = await locateLocalRuntime({
      ...options,
      env,
      platform,
      home,
      ppid,
      read,
      matchPpidOnly: true
    })
    if (runtime) {
      return { userDataPath: runtime.userDataPath, runtime }
    }
    if (env.ORCA_USER_DATA_PATH) {
      return { userDataPath: env.ORCA_USER_DATA_PATH, runtime: null }
    }
    if (env.ORCA_USER_DATA_DIR) {
      return { userDataPath: env.ORCA_USER_DATA_DIR, runtime: null }
    }
    const fallback = await locateLocalRuntime({
      ...options,
      env,
      platform,
      home,
      ppid,
      read,
      matchPpidOnly: false
    })
    if (fallback) {
      return { userDataPath: fallback.userDataPath, runtime: null }
    }
    return {
      userDataPath: platformUserDataPath({ env, platform, home }),
      runtime: null
    }
  }

  // Default (enableRuntimeSocketProbe === false):
  // Never read orca-runtime.json or authToken; resolve userDataPath solely for read-only DB/swarm files.
  if (env.ORCA_USER_DATA_PATH) {
    return { userDataPath: env.ORCA_USER_DATA_PATH, runtime: null }
  }
  if (env.ORCA_USER_DATA_DIR) {
    return { userDataPath: env.ORCA_USER_DATA_DIR, runtime: null }
  }
  const parentArgs = await readParentArgs(ppid, platform, read)
  const flagged = userDataDirFlag(parentArgs)
  if (flagged) {
    return { userDataPath: flagged, runtime: null }
  }
  const candidates = userDataCandidates({
    pluginDir: options.pluginDir,
    env,
    platform,
    home,
    parentArgs
  })
  for (const candidate of candidates) {
    if (
      exists(path.join(candidate, 'orchestration.db')) ||
      exists(path.join(candidate, 'agy-sessions')) ||
      exists(path.join(candidate, 'antigravity-acp'))
    ) {
      return { userDataPath: candidate, runtime: null }
    }
  }
  return {
    userDataPath: platformUserDataPath({ env, platform, home }),
    runtime: null
  }
}

/**
 * Executes a single read-only request over Orca's local JSON-line runtime socket.
 */
export function callRuntimeReadOnly(
  metadata: RuntimeMetadata,
  options: {
    method: string
    params?: Record<string, unknown>
    timeoutMs?: number
    signal?: AbortSignal
    connect?: (endpoint: string) => Socket
  }
): Promise<RuntimeResponse> {
  if (!READ_ONLY_RUNTIME_METHODS.has(options.method)) {
    return Promise.resolve({
      ok: false,
      error: { code: 'not_permitted', message: `Method ${options.method} is not read-only.` }
    })
  }

  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 5000, 30_000))
  const connect = options.connect ?? createConnection

  return new Promise((resolve) => {
    const id = randomUUID()
    let settled = false
    let socket: Socket | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let buffered = ''
    let bufferedBytes = 0

    const finish = (response: RuntimeResponse) => {
      if (settled) {
        return
      }
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      options.signal?.removeEventListener('abort', onAbort)
      socket?.destroy()
      resolve(response)
    }

    const onAbort = () =>
      finish({ ok: false, error: { code: 'cancelled', message: 'Runtime request cancelled.' } })

    if (options.signal?.aborted) {
      onAbort()
      return
    }

    let payload: string
    try {
      payload = `${JSON.stringify({
        id,
        authToken: metadata.authToken,
        method: options.method,
        params: options.params
      })}\n`
    } catch {
      finish({ ok: false, error: { code: 'invalid_params', message: 'Unserializable params.' } })
      return
    }

    timer = setTimeout(
      () => finish({ ok: false, error: { code: 'timeout', message: 'Orca runtime timed out.' } }),
      timeoutMs
    )
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      socket = connect(metadata.endpoint)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      finish({ ok: false, error: { code: 'unavailable', message: msg } })
      return
    }

    socket.setEncoding('utf8')
    socket.on('connect', () => {
      if (settled) {
        return
      }
      try {
        socket?.write(payload)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        finish({ ok: false, error: { code: 'unavailable', message: msg } })
      }
    })
    socket.on('error', (err) =>
      finish({ ok: false, error: { code: 'unavailable', message: err.message || 'Socket error' } })
    )
    socket.on('close', () =>
      finish({ ok: false, error: { code: 'unavailable', message: 'Runtime closed connection.' } })
    )
    socket.on('data', (chunk) => {
      if (settled) {
        return
      }
      const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
      buffered += text
      bufferedBytes += Buffer.byteLength(text)
      if (bufferedBytes > MAX_FRAME_BYTES) {
        finish({ ok: false, error: { code: 'too_large', message: 'Runtime answer exceeded limit.' } })
        return
      }
      let nl = buffered.indexOf('\n')
      while (nl !== -1 && !settled) {
        const line = buffered.slice(0, nl).trim()
        buffered = buffered.slice(nl + 1)
        bufferedBytes = Buffer.byteLength(buffered)
        nl = buffered.indexOf('\n')
        if (!line) {
          continue
        }
        let frame: unknown
        try {
          frame = JSON.parse(line)
        } catch {
          finish({ ok: false, error: { code: 'action_failed', message: 'Invalid JSON frame.' } })
          return
        }
        if (isRecord(frame) && frame._keepalive === true) {
          continue
        }
        if (!isRecord(frame) || frame.id !== id || typeof frame.ok !== 'boolean') {
          continue
        }
        const metaRuntimeId = isRecord(frame._meta) ? frame._meta.runtimeId : undefined
        if (typeof metaRuntimeId === 'string' && metaRuntimeId !== metadata.runtimeId) {
          finish({
            ok: false,
            error: { code: 'unavailable', message: 'Orca runtime restarted during request.' }
          })
          return
        }
        if (frame.ok) {
          finish({ ok: true, result: frame.result })
          return
        }
        const errObj = isRecord(frame.error) ? frame.error : {}
        finish({
          ok: false,
          error: {
            code: typeof errObj.code === 'string' ? errObj.code : 'action_failed',
            message: typeof errObj.message === 'string' ? errObj.message : 'Runtime request failed.'
          }
        })
      }
    })
  })
}
