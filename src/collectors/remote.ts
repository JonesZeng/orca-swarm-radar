import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { URL, URLSearchParams } from 'node:url'
import type {
  ObserverSnapshot,
  OrchDispatchDetail,
  SwarmMemberDetail
} from '../protocol.ts'

export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 4_000
export const DEFAULT_DETAIL_TIMEOUT_MS = 6_000
export const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 6_000
export const DEFAULT_SSE_INITIAL_BACKOFF_MS = 2_000
export const DEFAULT_SSE_MAX_BACKOFF_MS = 30_000

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024

export type RemoteFetchResult<T> =
  | { ok: true; data: T; endpoint: string; warnings: string[] }
  | { ok: false; error: string; warnings: string[] }

export interface RemoteEventStream {
  readonly endpoint: string | null
  close(): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isObserverSnapshot(value: unknown): value is ObserverSnapshot {
  return (
    isRecord(value) &&
    typeof value.generatedAtMs === 'number' &&
    Array.isArray(value.swarms) &&
    Array.isArray(value.orchestrationRuns) &&
    Array.isArray(value.alerts) &&
    Array.isArray(value.warnings) &&
    isRecord(value.statusBar) &&
    typeof value.statusBar.text === 'string' &&
    isRecord(value.counts)
  )
}

function isSwarmMemberDetail(value: unknown): value is SwarmMemberDetail {
  return (
    isRecord(value) &&
    typeof value.swarmKey === 'string' &&
    typeof value.memberName === 'string' &&
    Array.isArray(value.steps)
  )
}

function isOrchDispatchDetail(value: unknown): value is OrchDispatchDetail {
  return (
    isRecord(value) &&
    typeof value.dispatchId === 'string' &&
    typeof value.source === 'string' &&
    Array.isArray(value.lines)
  )
}

/**
 * Parses a single URL or comma-separated fallback URL list.
 * Allows only `http:` and `https:` schemes; trims whitespace and trailing slashes.
 */
export function parseRemoteBaseUrls(
  input: string | readonly string[]
): { urls: string[]; warnings: string[] } {
  const rawList = Array.isArray(input)
    ? input.flatMap((item) => (typeof item === 'string' ? item.split(',') : []))
    : typeof input === 'string'
      ? input.split(',')
      : []

  const urls: string[] = []
  const seen = new Set<string>()
  const warnings: string[] = []

  for (const part of rawList) {
    const trimmed = part.trim()
    if (!trimmed) {
      continue
    }

    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      warnings.push(`Ignored invalid remote API URL "${trimmed}".`)
      continue
    }

    const scheme = parsed.protocol.toLowerCase()
    if (scheme !== 'http:' && scheme !== 'https:') {
      warnings.push(
        `Ignored remote API URL "${trimmed}": only http:// and https:// schemes are supported.`
      )
      continue
    }

    if (!parsed.hostname) {
      warnings.push(`Ignored remote API URL "${trimmed}": missing hostname.`)
      continue
    }

    // Normalize: drop query/hash and strip trailing slashes on pathname.
    parsed.search = ''
    parsed.hash = ''
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    const normalized = `${parsed.origin}${cleanPath}`
    if (!seen.has(normalized)) {
      seen.add(normalized)
      urls.push(normalized)
    }
  }

  return { urls, warnings }
}

/** Compact host/path label for UI badges (e.g. `127.0.0.1:8111`). */
export function formatRemoteEndpointLabel(endpoint: string): string {
  try {
    const parsed = new URL(endpoint)
    const path = parsed.pathname.replace(/\/+$/, '')
    return path ? `${parsed.host}${path}` : parsed.host
  } catch {
    return endpoint.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  }
}

function buildEndpointUrl(
  baseUrl: string,
  apiPath: string,
  params?: URLSearchParams
): URL {
  const url = new URL(baseUrl)
  const basePath = url.pathname.replace(/\/+$/, '')
  url.pathname = `${basePath}${apiPath}`
  if (params) {
    url.search = params.toString()
  } else {
    url.search = ''
  }
  url.hash = ''
  return url
}

function pickRequester(url: URL): typeof httpRequest {
  return url.protocol === 'https:' ? httpsRequest : httpRequest
}

function httpGetJson(
  url: URL,
  options: { timeoutMs: number; signal?: AbortSignal }
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const timeoutMs = Math.max(200, Math.min(options.timeoutMs, 30_000))

  return new Promise((resolve) => {
    let settled = false
    let req: ClientRequest | null = null
    let activeRes: IncomingMessage | null = null
    let wallTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: { ok: true; data: unknown } | { ok: false; error: string }) => {
      if (settled) {
        return
      }
      settled = true
      if (wallTimer !== null) {
        clearTimeout(wallTimer)
        wallTimer = null
      }
      options.signal?.removeEventListener('abort', onAbort)
      if (!result.ok) {
        try {
          activeRes?.destroy()
        } catch {
          // ignore
        }
        try {
          req?.destroy()
        } catch {
          // ignore
        }
      }
      resolve(result)
    }

    const onAbort = () => finish({ ok: false, error: 'Request cancelled.' })

    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    wallTimer = setTimeout(() => {
      finish({ ok: false, error: `Timed out after ${timeoutMs}ms` })
    }, timeoutMs)

    const requester = pickRequester(url)
    try {
      req = requester(
        url,
        {
          method: 'GET',
          agent: false,
          headers: {
            Accept: 'application/json',
            'Cache-Control': 'no-cache',
            Connection: 'close'
          }
        },
        (res) => {
          activeRes = res
          const status = res.statusCode ?? 0
          let body = ''
          let byteCount = 0

          res.setEncoding?.('utf8')
          res.on('data', (chunk) => {
            if (settled) {
              return
            }
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
            byteCount += Buffer.byteLength(text, 'utf8')
            if (byteCount > MAX_RESPONSE_BYTES) {
              finish({ ok: false, error: 'Remote response exceeded 2 MiB limit.' })
              return
            }
            body += text
          })

          res.on('end', () => {
            if (settled) {
              return
            }
            let parsed: unknown = null
            if (body.trim()) {
              try {
                parsed = JSON.parse(body)
              } catch {
                if (status >= 200 && status < 300) {
                  finish({ ok: false, error: 'Invalid JSON response from remote server.' })
                  return
                }
              }
            }
            if (status < 200 || status >= 300) {
              const serverErr =
                isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : ''
              finish({
                ok: false,
                error: serverErr ? `HTTP ${status}: ${serverErr}` : `HTTP ${status}`
              })
              return
            }
            finish({ ok: true, data: parsed })
          })

          res.on('error', (err) => {
            finish({ ok: false, error: err.message || 'Response stream error' })
          })
        }
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      finish({ ok: false, error: msg })
      return
    }

    req.setTimeout(timeoutMs, () => {
      finish({ ok: false, error: `Timed out after ${timeoutMs}ms` })
    })
    req.on('error', (err) => {
      finish({ ok: false, error: err.message || 'Connection error' })
    })
    req.end()
  })
}

async function fetchWithFallback<T>(
  baseUrls: string | readonly string[],
  apiPath: string,
  params: URLSearchParams | undefined,
  options: { timeoutMs: number; signal?: AbortSignal },
  validate: (value: unknown) => value is T,
  invalidLabel: string
): Promise<RemoteFetchResult<T>> {
  const { urls, warnings } = parseRemoteBaseUrls(baseUrls)
  if (urls.length === 0) {
    return {
      ok: false,
      error:
        warnings.length > 0
          ? warnings[0]
          : 'No valid remote API URL configured (expected http:// or https://).',
      warnings
    }
  }

  const errors: string[] = []
  for (const baseUrl of urls) {
    if (options.signal?.aborted) {
      return { ok: false, error: 'Request cancelled.', warnings }
    }
    const targetUrl = buildEndpointUrl(baseUrl, apiPath, params)
    const res = await httpGetJson(targetUrl, options)
    if (!res.ok) {
      errors.push(`${formatRemoteEndpointLabel(baseUrl)}: ${res.error}`)
      continue
    }
    if (!validate(res.data)) {
      errors.push(`${formatRemoteEndpointLabel(baseUrl)}: Unexpected ${invalidLabel} payload.`)
      continue
    }
    return {
      ok: true,
      data: res.data,
      endpoint: baseUrl,
      warnings
    }
  }

  return {
    ok: false,
    error: errors.join('; ') || 'Remote API unreachable.',
    warnings
  }
}

export async function fetchRemoteSnapshot(
  baseUrls: string | readonly string[],
  options: {
    includeArchive?: boolean
    forceRefresh?: boolean
    timeoutMs?: number
    signal?: AbortSignal
  } = {}
): Promise<RemoteFetchResult<ObserverSnapshot>> {
  const qs = new URLSearchParams()
  if (options.includeArchive) {
    qs.set('includeArchive', '1')
  }
  if (options.forceRefresh) {
    qs.set('forceRefresh', '1')
  }
  const hasParams = Boolean(options.includeArchive || options.forceRefresh)
  return fetchWithFallback(
    baseUrls,
    '/api/snapshot',
    hasParams ? qs : undefined,
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS,
      signal: options.signal
    },
    isObserverSnapshot,
    'snapshot'
  )
}

export async function fetchRemoteSwarmMemberDetail(
  baseUrls: string | readonly string[],
  options: {
    swarmKey: string
    memberName: string
    timeoutMs?: number
    signal?: AbortSignal
  }
): Promise<RemoteFetchResult<SwarmMemberDetail>> {
  const qs = new URLSearchParams()
  qs.set('swarmKey', options.swarmKey)
  qs.set('memberName', options.memberName)
  return fetchWithFallback(
    baseUrls,
    '/api/swarm-member',
    qs,
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_DETAIL_TIMEOUT_MS,
      signal: options.signal
    },
    isSwarmMemberDetail,
    'swarm member detail'
  )
}

export async function fetchRemoteOrchDispatchDetail(
  baseUrls: string | readonly string[],
  options: {
    dispatchId: string
    timeoutMs?: number
    signal?: AbortSignal
  }
): Promise<RemoteFetchResult<OrchDispatchDetail>> {
  const qs = new URLSearchParams()
  qs.set('dispatchId', options.dispatchId)
  return fetchWithFallback(
    baseUrls,
    '/api/orch-dispatch',
    qs,
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_DETAIL_TIMEOUT_MS,
      signal: options.signal
    },
    isOrchDispatchDetail,
    'orchestration dispatch detail'
  )
}

function dispatchSseFrame(
  rawFrame: string,
  endpoint: string,
  onSnapshot: (snapshot: ObserverSnapshot, endpoint: string) => void
): void {
  const lines = rawFrame.split('\n')
  let eventName = ''
  const dataLines: string[] = []

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue
    }
    const colonIdx = line.indexOf(':')
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
    if (value.startsWith(' ')) {
      value = value.slice(1)
    }
    if (field === 'event') {
      eventName = value.trim()
    } else if (field === 'data') {
      dataLines.push(value)
    }
  }

  if (eventName !== 'radar.updated' || dataLines.length === 0) {
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(dataLines.join('\n'))
  } catch {
    return
  }

  if (isObserverSnapshot(parsed)) {
    try {
      onSnapshot(parsed, endpoint)
    } catch {
      // Isolate listener exceptions from the SSE stream loop
    }
  }
}

/**
 * Lightweight SSE client over `node:http` / `node:https` `GET /api/events`.
 * Parses `event: radar.updated` + `data: ...` frames and reconnects with bounded
 * exponential backoff (2s -> 30s by default).
 */
export function connectRemoteEvents(
  baseUrl: string,
  options: {
    onSnapshot: (snapshot: ObserverSnapshot, endpoint: string) => void
    onError?: (message: string, endpoint: string) => void
    initialBackoffMs?: number
    maxBackoffMs?: number
    connectTimeoutMs?: number
  }
): RemoteEventStream {
  const { urls, warnings } = parseRemoteBaseUrls(baseUrl)
  if (urls.length === 0) {
    const err = warnings[0] || 'Invalid remote SSE URL.'
    try {
      options.onError?.(err, baseUrl)
    } catch {
      // ignore
    }
    return { endpoint: null, close() {} }
  }

  const endpoint = urls[0]
  const eventsUrl = buildEndpointUrl(endpoint, '/api/events')
  const initialBackoffMs = Math.max(50, options.initialBackoffMs ?? DEFAULT_SSE_INITIAL_BACKOFF_MS)
  const maxBackoffMs = Math.max(initialBackoffMs, options.maxBackoffMs ?? DEFAULT_SSE_MAX_BACKOFF_MS)
  const connectTimeoutMs = Math.max(200, options.connectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS)

  let closed = false
  let backoffMs = initialBackoffMs
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let activeReq: ClientRequest | null = null
  let activeRes: IncomingMessage | null = null

  const clearTimers = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (connectTimer !== null) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
  }

  const destroyActive = () => {
    const res = activeRes
    const req = activeReq
    activeRes = null
    activeReq = null
    try {
      res?.destroy()
    } catch {
      // ignore
    }
    try {
      req?.destroy()
    } catch {
      // ignore
    }
  }

  const scheduleReconnect = (reason: string) => {
    if (closed) {
      return
    }
    clearTimers()
    destroyActive()
    try {
      options.onError?.(reason, endpoint)
    } catch {
      // ignore
    }
    if (closed) {
      return
    }
    const delay = backoffMs
    backoffMs = Math.min(maxBackoffMs, backoffMs * 2)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!closed) {
        connectOnce()
      }
    }, delay)
  }

  const connectOnce = () => {
    if (closed) {
      return
    }
    let attemptDone = false
    const failAttempt = (reason: string) => {
      if (attemptDone || closed) {
        return
      }
      attemptDone = true
      scheduleReconnect(reason)
    }

    connectTimer = setTimeout(() => {
      connectTimer = null
      failAttempt(`SSE connect timed out after ${connectTimeoutMs}ms`)
    }, connectTimeoutMs)

    const requester = pickRequester(eventsUrl)
    let req: ClientRequest
    try {
      req = requester(
        eventsUrl,
        {
          method: 'GET',
          agent: false,
          headers: {
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          }
        },
        (res) => {
          if (connectTimer !== null) {
            clearTimeout(connectTimer)
            connectTimer = null
          }
          if (closed || attemptDone) {
            res.destroy()
            return
          }
          activeRes = res
          const status = res.statusCode ?? 0
          if (status !== 200) {
            failAttempt(`SSE endpoint returned HTTP ${status}`)
            return
          }

          // Connected cleanly: reset exponential backoff for future disconnects
          backoffMs = initialBackoffMs

          let buffer = ''
          res.setEncoding?.('utf8')
          res.on('data', (chunk) => {
            if (closed || attemptDone) {
              return
            }
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)
            buffer += text.replace(/\r\n/g, '\n')
            if (Buffer.byteLength(buffer, 'utf8') > MAX_SSE_BUFFER_BYTES) {
              failAttempt('SSE frame exceeded 2 MiB buffer limit.')
              return
            }
            const frames = buffer.split('\n\n')
            buffer = frames.pop() ?? ''
            for (const frame of frames) {
              if (closed || attemptDone) {
                return
              }
              if (frame.trim()) {
                dispatchSseFrame(frame, endpoint, options.onSnapshot)
              }
            }
          })

          res.on('end', () => {
            failAttempt('SSE stream closed by remote server.')
          })
          res.on('close', () => {
            failAttempt('SSE connection closed.')
          })
          res.on('error', (err) => {
            failAttempt(err.message || 'SSE stream error')
          })
        }
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      failAttempt(msg)
      return
    }

    activeReq = req
    req.on('error', (err) => {
      failAttempt(err.message || 'SSE connection error')
    })
    req.end()
  }

  connectOnce()

  return {
    endpoint,
    close() {
      if (closed) {
        return
      }
      closed = true
      clearTimers()
      destroyActive()
    }
  }
}
