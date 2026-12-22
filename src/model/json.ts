/**
 * Strict JSON sanitizer and validator for Orca's plugin IPC bridge.
 *
 * Orca rejects panel handler return values and panel posts that contain
 * `undefined` own properties, `NaN`, `Infinity`, `BigInt`, `Date`, functions,
 * symbols, or non-plain object instances.
 */

function sanitizeValue(value: unknown): unknown {
  if (value === null) {
    return null
  }
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') {
    return value
  }
  if (kind === 'number') {
    return Number.isFinite(value as number) ? value : null
  }
  if (kind === 'bigint') {
    const n = Number(value)
    return Number.isSafeInteger(n) ? n : String(value)
  }
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol') {
    return undefined
  }
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? value.toISOString() : null
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      const clean = sanitizeValue(item)
      out.push(clean === undefined ? null : clean)
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const clean = sanitizeValue(entry)
    if (clean !== undefined) {
      out[key] = clean
    }
  }
  return out
}

/** Recursively converts any value into a strict plain JSON value safe for Orca's IPC bridge. */
export function toStrictJson<T>(value: T): T {
  const clean = sanitizeValue(value)
  return (clean === undefined ? null : clean) as T
}

/**
 * Inspects a value recursively and returns paths of any non-JSON elements
 * (`undefined` properties, non-finite numbers, `bigint`, non-plain prototypes, etc.).
 */
export function findNonJsonPaths(value: unknown, path = '$', out: string[] = []): string[] {
  if (value === null) {
    return out
  }
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') {
    return out
  }
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) {
      out.push(`${path} (${String(value)})`)
    }
    return out
  }
  if (kind === 'undefined' || kind === 'bigint' || kind === 'function' || kind === 'symbol') {
    out.push(`${path} (${kind})`)
    return out
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      findNonJsonPaths(value[i], `${path}[${i}]`, out)
    }
    return out
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    const name = (proto as { constructor?: { name?: string } })?.constructor?.name ?? 'unknown'
    out.push(`${path} (non-plain:${name})`)
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    findNonJsonPaths(entry, `${path}.${key}`, out)
  }
  return out
}
