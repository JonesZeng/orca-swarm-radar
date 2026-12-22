import { existsSync } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { TranscriptStepView } from '../protocol.ts'
import { platformUserDataPath } from './runtime-client.ts'
import { querySqliteReadOnly } from './sqlite-ro.ts'

const TRANSCRIPT_TAIL_BYTES = 64 * 1024
const BOARD_READ_LIMIT_BYTES = 512 * 1024

export interface RawSwarmPlanThread {
  id: string
  title: string
  goal: string
  tasks: string[]
}

export interface RawSwarmPlan {
  goalTitle: string
  goalLine: string
  tasks: Record<string, string>
  threads: RawSwarmPlanThread[]
}

export interface RawSwarmMember {
  name: string
  conversationId: string
  role: string
  addedBy: string | null
  desiredState: string
  desiredModel: string
  appliedModel: string
  model: string
  phase: string
  wakeMode: string
  waitSince: number | null
  lastReadSeq: number
  lastNudgedSeq: number
  killed: boolean
  summaryStatus: string
  summaryTitle: string
  stepCount: number
  notFullyIdle: boolean
  summaryKilled: boolean
  lastModifiedMs: number | null
  workspacePaths: string[]
}

export interface RawSwarmBoardEntry {
  seq: number
  agent: string
  text: string
  timeMs: number | null
  kind: string | null
  mentions: string[]
}

export interface RawSwarmData {
  swarmKey: string
  swarmId: string
  swarmDir: string
  appDataDir: string
  title: string
  createdAtMs: number | null
  dirMtimeMs: number | null
  plan: RawSwarmPlan | null
  members: RawSwarmMember[]
  boardEntries: RawSwarmBoardEntry[]
  maxBoardSeq: number
}

export interface SwarmCollectResult {
  swarms: RawSwarmData[]
  warnings: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (Number.isFinite(n)) {
      return n
    }
  }
  return fallback
}

function asBool(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    return value !== 0
  }
  if (typeof value === 'string') {
    return value === '1' || value.toLowerCase() === 'true'
  }
  return false
}

/**
 * Parses timestamps from swarm.json (ISO UTC), conversation_summaries.db (nanosecond + offset),
 * and board.jsonl (local `YYYY-MM-DD HH:MM:SS` or ISO).
 */
export function parseFlexibleTimestamp(
  raw: unknown,
  assumeUtcWhenBare = false
): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  // Normalize space separator and clamp sub-millisecond digits (e.g. `.755268236+00:00`)
  let normalized = trimmed.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1')
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)
  if (!hasZone && assumeUtcWhenBare) {
    normalized += 'Z'
  }
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) ? parsed : null
}

function uriToPath(uri: string): string | null {
  const trimmed = uri.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed.startsWith('file://')) {
    let raw = trimmed.slice('file://'.length)
    try {
      raw = decodeURIComponent(raw)
    } catch {
      // Keep raw string if URI contains malformed percent escapes
    }
    // Windows file URIs look like file:///C:/Users/... -> C:/Users/...
    if (/^\/[A-Za-z]:[\\/]/.test(raw)) {
      return raw.slice(1).replace(/\\/g, '/')
    }
    return raw.replace(/\\/g, '/')
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed.replace(/\\/g, '/')
  }
  return null
}

export function extractMentions(text: string): string[] {
  const found = new Set<string>()
  const regex = /(?:^|[\s(`[])@([a-z0-9][a-z0-9_-]{0,31})\b/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const name = match[1].toLowerCase()
    if (name !== 'all') {
      found.add(name)
    }
  }
  return [...found]
}

async function listSubdirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name))
  } catch {
    return []
  }
}

async function discoverSwarmDirsUnderBrainDir(brainDir: string): Promise<string[]> {
  const convDirs = await listSubdirs(brainDir)
  const found: string[] = []
  for (const convDir of convDirs) {
    const swarmDir = join(convDir, '.system_generated', 'swarm')
    if (existsSync(join(swarmDir, 'members.json')) || existsSync(join(swarmDir, 'swarm.json'))) {
      found.push(resolve(swarmDir))
    }
  }
  return found
}

async function discoverSwarmDirsUnderAppData(appDataDir: string): Promise<string[]> {
  if (!appDataDir) return []
  if (basename(appDataDir).toLowerCase() === 'brain') {
    return discoverSwarmDirsUnderBrainDir(appDataDir)
  }
  return discoverSwarmDirsUnderBrainDir(join(appDataDir, 'brain'))
}

function expandHomePrefix(rawPath: string, home: string): string {
  if (rawPath === '~') return home
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(home, rawPath.slice(2))
  }
  return rawPath
}

export function parseExtraAgyRoots(raw: string | undefined, homeDir?: string): string[] {
  if (!raw) return []
  const home = homeDir ?? homedir()
  const out: string[] = []
  const seen = new Set<string>()
  for (const token of raw.split(/\r?\n|,/)) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const expanded = expandHomePrefix(trimmed, home)
    if (!seen.has(expanded)) {
      seen.add(expanded)
      out.push(expanded)
    }
  }
  return out
}

export async function discoverSwarmDirs(options: {
  userDataPath?: string | null
  extraAgyRoots?: string
  homeDir?: string
  platform?: string
  env?: Record<string, string | undefined>
  includeDefaultRoots?: boolean
}): Promise<string[]> {
  const dirs = new Set<string>()
  const includeDefaults = options.includeDefaultRoots ?? true
  const home = options.homeDir ?? homedir()
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env

  // 1. Orca isolated agy-sessions and antigravity-acp roots under resolved userDataPath
  const userDataCandidates = new Set<string>()
  if (options.userDataPath) {
    userDataCandidates.add(options.userDataPath)
  }
  if (includeDefaults) {
    if (env.ORCA_USER_DATA_PATH) {
      userDataCandidates.add(env.ORCA_USER_DATA_PATH)
    }
    if (env.ORCA_USER_DATA_DIR) {
      userDataCandidates.add(env.ORCA_USER_DATA_DIR)
    }
    const defaultUserData = platformUserDataPath({ env, platform, home })
    if (defaultUserData) {
      userDataCandidates.add(defaultUserData)
    }
  }

  for (const ud of userDataCandidates) {
    for (const containerName of ['agy-sessions', 'antigravity-acp']) {
      const containerDir = join(ud, containerName)
      for (const sd of await discoverSwarmDirsUnderAppData(containerDir)) {
        dirs.add(sd)
      }
      const sessionAppDirs = await listSubdirs(containerDir)
      for (const appDir of sessionAppDirs) {
        if (basename(appDir).toLowerCase() === 'brain') {
          continue
        }
        for (const sd of await discoverSwarmDirsUnderAppData(appDir)) {
          dirs.add(sd)
        }
      }
    }
  }

  // 2. Standard standalone AGY CLI and desktop roots (~/.gemini/antigravity-cli & ~/.gemini/antigravity)
  if (includeDefaults) {
    const standardRoots = [
      join(home, '.gemini', 'antigravity-cli'),
      join(home, '.gemini', 'antigravity')
    ]
    for (const root of standardRoots) {
      for (const sd of await discoverSwarmDirsUnderAppData(root)) {
        dirs.add(sd)
      }
    }
  }

  // 3. Extra user-configured roots (newline- or comma-separated; supports direct brain/, appDataDir, or parent dir)
  const extraRoots = parseExtraAgyRoots(options.extraAgyRoots, home)
  for (const expanded of extraRoots) {
    for (const sd of await discoverSwarmDirsUnderAppData(expanded)) {
      dirs.add(sd)
    }
    if (basename(expanded).toLowerCase() === 'brain') {
      continue
    }
    const subDirs = await listSubdirs(expanded)
    for (const sub of subDirs) {
      if (basename(sub).toLowerCase() === 'brain') {
        continue
      }
      for (const sd of await discoverSwarmDirsUnderAppData(sub)) {
        dirs.add(sd)
      }
    }
  }

  return [...dirs]
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

async function readTailText(filePath: string, maxBytes: number): Promise<{ text: string; sliced: boolean }> {
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    const size = info.size
    if (size === 0) {
      return { text: '', sliced: false }
    }
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const buf = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buf, 0, length, start)
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, bytesRead))
    return { text, sliced: start > 0 }
  } finally {
    await handle.close()
  }
}

async function readBoardEntries(boardPath: string): Promise<{
  entries: RawSwarmBoardEntry[]
  maxSeq: number
  mtimeMs: number | null
}> {
  if (!existsSync(boardPath)) {
    return { entries: [], maxSeq: 0, mtimeMs: null }
  }
  let mtimeMs: number | null = null
  try {
    const st = await stat(boardPath)
    mtimeMs = st.mtimeMs
  } catch {
    return { entries: [], maxSeq: 0, mtimeMs: null }
  }

  const { text, sliced } = await readTailText(boardPath, BOARD_READ_LIMIT_BYTES)
  const lines = text.split(/\r?\n/)
  const startIndex = sliced ? 1 : 0
  const entries: RawSwarmBoardEntry[] = []
  let maxSeq = 0

  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed)) {
      continue
    }
    const seq = asNumber(parsed.seq, 0)
    const agent = asString(parsed.agent, 'unknown')
    const body = asString(parsed.text, '')
    const timeMs = parseFlexibleTimestamp(parsed.time, false)
    const kind = typeof parsed.kind === 'string' ? parsed.kind : null
    if (seq > maxSeq) {
      maxSeq = seq
    }
    entries.push({
      seq,
      agent,
      text: body,
      timeMs,
      kind,
      mentions: extractMentions(body)
    })
  }

  return { entries, maxSeq, mtimeMs }
}

function parsePlan(raw: Record<string, unknown> | null): RawSwarmPlan | null {
  if (!raw) {
    return null
  }
  const goal = isRecord(raw.goal) ? raw.goal : {}
  const goalTitle = asString(goal.title, '')
  const goalLine = asString(goal.line, '')
  const tasks: Record<string, string> = {}
  if (isRecord(raw.tasks)) {
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (typeof v === 'string') {
        tasks[k] = v
      }
    }
  }
  const threads: RawSwarmPlanThread[] = []
  if (Array.isArray(raw.threads)) {
    for (const entry of raw.threads) {
      if (!isRecord(entry)) {
        continue
      }
      const id = asString(entry.id, '')
      if (!id) {
        continue
      }
      threads.push({
        id,
        title: asString(entry.title, id),
        goal: asString(entry.goal, ''),
        tasks: Array.isArray(entry.tasks)
          ? entry.tasks.filter((t): t is string => typeof t === 'string')
          : []
      })
    }
  }
  return { goalTitle, goalLine, tasks, threads }
}

async function readSubagentWorkspaces(
  swarmConvDir: string,
  conversationId: string
): Promise<string[]> {
  const filePath = join(swarmConvDir, '.system_generated', 'subagents', `${conversationId}.json`)
  const data = await readJsonSafe(filePath)
  if (!data || !Array.isArray(data.workspaceUris)) {
    return []
  }
  const paths: string[] = []
  for (const uri of data.workspaceUris) {
    if (typeof uri === 'string') {
      const p = uriToPath(uri)
      if (p) {
        paths.push(p)
      }
    }
  }
  return paths
}

function parseWorkspaceUrisColumn(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed
        .filter((x): x is string => typeof x === 'string')
        .map(uriToPath)
        .filter((x): x is string => Boolean(x))
    }
  } catch {
    // Some versions store comma-separated URIs
    return raw
      .split(',')
      .map((s) => uriToPath(s))
      .filter((x): x is string => Boolean(x))
  }
  return []
}

async function collectSingleSwarm(swarmDir: string, warnings: string[]): Promise<RawSwarmData | null> {
  const swarmConvDir = dirname(dirname(swarmDir))
  const appDataDir = dirname(dirname(swarmConvDir))

  const [swarmJson, planJson, membersJson, board] = await Promise.all([
    readJsonSafe(join(swarmDir, 'swarm.json')),
    readJsonSafe(join(swarmDir, 'plan.json')),
    readJsonSafe(join(swarmDir, 'members.json')),
    readBoardEntries(join(swarmDir, 'board.jsonl'))
  ])

  if (!swarmJson && !membersJson) {
    return null
  }

  const swarmId = asString(swarmJson?.swarm_id, swarmConvDir.split(/[\\/]/).pop() || 'unknown')
  const plan = parsePlan(planJson)
  const title =
    asString(membersJson?.title, '') || plan?.goalTitle || `Swarm ${swarmId.slice(0, 8)}`
  const createdAtMs = parseFlexibleTimestamp(swarmJson?.created_at, true)

  let dirMtimeMs = board.mtimeMs
  for (const file of ['members.json', 'plan.json', 'swarm.json']) {
    try {
      const st = await stat(join(swarmDir, file))
      if (dirMtimeMs === null || st.mtimeMs > dirMtimeMs) {
        dirMtimeMs = st.mtimeMs
      }
    } catch {
      // ignore missing optional files
    }
  }

  const rawMembersObj = isRecord(membersJson?.members) ? membersJson.members : {}
  const memberEntries = Object.entries(rawMembersObj).filter(([, v]) => isRecord(v)) as [
    string,
    Record<string, unknown>
  ][]

  const cids = memberEntries
    .map(([, v]) => asString(v.conversation_id, ''))
    .filter(Boolean)

  // Query conversation_summaries.db in one read-only SQL call per swarm
  const summaryByCid = new Map<string, Record<string, unknown>>()
  if (cids.length > 0) {
    const dbPath = join(appDataDir, 'conversation_summaries.db')
    const placeholders = cids.map(() => '?').join(', ')
    const q = await querySqliteReadOnly(
      dbPath,
      `SELECT conversation_id, title, step_count, status, agent_name, parent_conversation_id,
              nesting_depth, not_fully_idle, killed, last_modified_time, workspace_uris
         FROM conversation_summaries
        WHERE conversation_id IN (${placeholders})`,
      cids
    )
    if (q.warning) {
      warnings.push(q.warning)
    }
    for (const row of q.rows) {
      const cid = asString(row.conversation_id, '')
      if (cid) {
        summaryByCid.set(cid, row)
      }
    }
  }

  const members: RawSwarmMember[] = []
  for (const [name, meta] of memberEntries) {
    const conversationId = asString(meta.conversation_id, '')
    const summary = conversationId ? summaryByCid.get(conversationId) : undefined
    const subagentPaths = conversationId
      ? await readSubagentWorkspaces(swarmConvDir, conversationId)
      : []
    const summaryPaths = summary ? parseWorkspaceUrisColumn(summary.workspace_uris) : []
    const workspacePaths = [...new Set([...subagentPaths, ...summaryPaths])]

    members.push({
      name,
      conversationId,
      role: asString(meta.role, 'worker'),
      addedBy: typeof meta.added_by === 'string' && meta.added_by ? meta.added_by : null,
      desiredState: asString(meta.desired_state, ''),
      desiredModel: asString(meta.desired_model, ''),
      appliedModel: asString(meta.applied_model, ''),
      model: asString(meta.applied_model, '') || asString(meta.model, '') || asString(meta.desired_model, ''),
      phase: asString(meta.phase, ''),
      wakeMode: asString(meta.wake_mode, ''),
      waitSince: meta.wait_since !== undefined && meta.wait_since !== null ? asNumber(meta.wait_since, 0) : null,
      lastReadSeq: asNumber(meta.last_read_seq, 0),
      lastNudgedSeq: asNumber(meta.last_nudged_seq, 0),
      killed: asBool(meta.killed),
      summaryStatus: asString(summary?.status, ''),
      summaryTitle: asString(summary?.title, ''),
      stepCount: asNumber(summary?.step_count, 0),
      notFullyIdle: asBool(summary?.not_fully_idle),
      summaryKilled: asBool(summary?.killed),
      lastModifiedMs: parseFlexibleTimestamp(summary?.last_modified_time, true),
      workspacePaths
    })
  }

  return {
    swarmKey: `${appDataDir}::${swarmId}`,
    swarmId,
    swarmDir,
    appDataDir,
    title,
    createdAtMs,
    dirMtimeMs,
    plan,
    members,
    boardEntries: board.entries,
    maxBoardSeq: board.maxSeq
  }
}

export async function collectSwarms(options: {
  userDataPath?: string | null
  extraAgyRoots?: string
  homeDir?: string
  includeDefaultRoots?: boolean
} = {}): Promise<SwarmCollectResult> {
  const warnings: string[] = []
  const swarmDirs = await discoverSwarmDirs(options)
  const swarms: RawSwarmData[] = []

  for (const dir of swarmDirs) {
    try {
      const data = await collectSingleSwarm(dir, warnings)
      if (data) {
        swarms.push(data)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      warnings.push(`Failed to inspect swarm (${dir}): ${msg}`)
    }
  }

  return { swarms, warnings }
}

function summarizeArgs(args: unknown): string {
  if (!isRecord(args)) {
    return ''
  }
  const parts: string[] = []
  for (const [k, v] of Object.entries(args)) {
    if (parts.length >= 3) {
      break
    }
    if (typeof v === 'string') {
      const clipped = v.replace(/\s+/g, ' ').trim().slice(0, 72)
      parts.push(`${k}=${clipped}`)
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${k}=${String(v)}`)
    }
  }
  return parts.join(', ')
}

/**
 * Lazy bounded reader for the tail of a swarm member's `transcript.jsonl`.
 * Never preloaded into snapshots; reads at most 64 KiB from the tail.
 */
export async function readSwarmMemberTranscript(
  appDataDir: string,
  conversationId: string,
  maxSteps = 15
): Promise<{ steps: TranscriptStepView[]; warning?: string }> {
  if (!appDataDir || !conversationId) {
    return { steps: [], warning: 'Missing conversation path for transcript.' }
  }
  const transcriptPath = join(
    appDataDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  )
  if (!existsSync(transcriptPath)) {
    return { steps: [], warning: 'Transcript log not found for this member yet.' }
  }

  try {
    const { text, sliced } = await readTailText(transcriptPath, TRANSCRIPT_TAIL_BYTES)
    const lines = text.split(/\r?\n/)
    const startIdx = sliced ? 1 : 0
    const parsedSteps: TranscriptStepView[] = []

    for (let i = startIdx; i < lines.length; i += 1) {
      const line = lines[i].trim()
      if (!line) {
        continue
      }
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(entry)) {
        continue
      }
      const stepIndex = asNumber(entry.step_index, i)
      const timeMs = parseFlexibleTimestamp(entry.created_at, true)
      const type = asString(entry.type, '')
      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : []

      if (toolCalls.length > 0) {
        for (const tc of toolCalls) {
          if (!isRecord(tc)) {
            continue
          }
          const name = asString(tc.name, 'tool')
          const detail = summarizeArgs(tc.args)
          parsedSteps.push({
            stepIndex,
            timeMs,
            kind: 'tool',
            title: name,
            detail: detail || '(no args)'
          })
        }
        continue
      }

      const content = asString(entry.content, '').trim()
      if (content) {
        // Strip leading `Created At:` / `Completed At:` boilerplate lines
        const cleanLines = content
          .split(/\r?\n/)
          .filter((l) => !/^(Created At|Completed At):/.test(l.trim()))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (!cleanLines) {
          continue
        }
        parsedSteps.push({
          stepIndex,
          timeMs,
          kind: type === 'PLANNER_RESPONSE' ? 'assistant' : 'system',
          title: type === 'PLANNER_RESPONSE' ? 'Response' : type || 'Step',
          detail: cleanLines.length > 180 ? `${cleanLines.slice(0, 179)}…` : cleanLines
        })
      }
    }

    return { steps: parsedSteps.slice(-maxSteps).reverse() }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { steps: [], warning: `Unable to read transcript: ${msg}` }
  }
}
