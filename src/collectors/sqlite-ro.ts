import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

export interface SqliteQueryResult {
  rows: Record<string, unknown>[]
  warning?: string
}

type NodeSqliteModule = typeof import('node:sqlite')

let cachedNodeSqlite: NodeSqliteModule | null | undefined

async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (cachedNodeSqlite !== undefined) {
    return cachedNodeSqlite
  }
  try {
    // Dynamic specifier avoids static resolution errors on Node 20/22 runtimes lacking node:sqlite.
    const specifier = 'node:sqlite'
    const mod = (await import(specifier)) as NodeSqliteModule
    if (typeof mod?.DatabaseSync === 'function') {
      cachedNodeSqlite = mod
      return mod
    }
  } catch {
    // Fall through to CLI/python fallback.
  }
  cachedNodeSqlite = null
  return null
}

function runSubprocess(
  command: string,
  args: readonly string[],
  timeoutMs = 3000
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          reject(err)
          return
        }
        resolve({ stdout, stderr })
      }
    )
  })
}

async function queryViaPython(
  dbPath: string,
  sql: string,
  params: readonly unknown[]
): Promise<Record<string, unknown>[]> {
  const py = [
    'import json, pathlib, sqlite3, sys',
    'db, sql, raw_params = sys.argv[1], sys.argv[2], sys.argv[3]',
    'params = json.loads(raw_params)',
    'uri = pathlib.Path(db).resolve().as_uri() + "?mode=ro"',
    'con = sqlite3.connect(uri, uri=True, timeout=1.5)',
    'con.row_factory = sqlite3.Row',
    'try:',
    '  rows = [dict(r) for r in con.execute(sql, params).fetchall()]',
    '  print(json.dumps(rows, default=str))',
    'finally:',
    '  con.close()'
  ].join('\n')
  const pyCmd = process.platform === 'win32' ? 'python' : 'python3'
  const { stdout } = await runSubprocess(pyCmd, ['-c', py, dbPath, sql, JSON.stringify(params)])
  const parsed = JSON.parse(stdout || '[]')
  return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : []
}

async function queryViaSqlite3Cli(
  dbPath: string,
  sql: string
): Promise<Record<string, unknown>[]> {
  const { stdout } = await runSubprocess('sqlite3', ['-readonly', '-json', dbPath, sql])
  const trimmed = stdout.trim()
  if (!trimmed) {
    return []
  }
  const parsed = JSON.parse(trimmed)
  return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : []
}

/**
 * Executes a read-only SQLite query against `dbPath`.
 * Never opens a database read-write; tolerates missing or locked databases cleanly.
 */
export async function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  params: readonly unknown[] = []
): Promise<SqliteQueryResult> {
  if (!dbPath || !existsSync(dbPath)) {
    return { rows: [] }
  }

  const nodeSqlite = await loadNodeSqlite()
  if (nodeSqlite) {
    let db: InstanceType<NodeSqliteModule['DatabaseSync']> | null = null
    try {
      db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true })
      try {
        db.exec('PRAGMA busy_timeout = 1500')
      } catch {
        // Some read-only snapshots ignore PRAGMA busy_timeout; safe to continue.
      }
      const stmt = db.prepare(sql)
      const rows = stmt.all(...params)
      return { rows }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // If DatabaseSync failed due to read-only WAL/shm permissions or runtime quirk, try python3 read-only fallback.
      if (/readonly|unable to open|locked|busy/i.test(msg)) {
        try {
          const rows = await queryViaPython(dbPath, sql, params)
          return { rows }
        } catch {
          return { rows: [], warning: `SQLite read skipped (${dbPath}): ${msg}` }
        }
      }
      return { rows: [], warning: `SQLite query failed (${dbPath}): ${msg}` }
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close errors
      }
    }
  }

  // Fallback path when node:sqlite is unavailable.
  if (params.length === 0) {
    try {
      const rows = await queryViaSqlite3Cli(dbPath, sql)
      return { rows }
    } catch {
      // Fall through to python3
    }
  }

  try {
    const rows = await queryViaPython(dbPath, sql, params)
    return { rows }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { rows: [], warning: `SQLite fallback failed (${dbPath}): ${msg}` }
  }
}

/**
 * Batch multiple read-only queries over a single read-only SQLite connection when `node:sqlite` is available.
 */
export async function querySqliteBatchReadOnly(
  dbPath: string,
  queries: readonly { key: string; sql: string; params?: readonly unknown[]; optional?: boolean }[]
): Promise<{ results: Record<string, Record<string, unknown>[]>; warnings: string[] }> {
  const results: Record<string, Record<string, unknown>[]> = {}
  const warnings: string[] = []
  for (const q of queries) {
    results[q.key] = []
  }
  if (!dbPath || !existsSync(dbPath)) {
    return { results, warnings }
  }

  const nodeSqlite = await loadNodeSqlite()
  if (nodeSqlite) {
    let db: InstanceType<NodeSqliteModule['DatabaseSync']> | null = null
    try {
      db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true })
      try {
        db.exec('PRAGMA busy_timeout = 1500')
      } catch {
        // ignore
      }
      for (const q of queries) {
        try {
          const stmt = db.prepare(q.sql)
          results[q.key] = stmt.all(...(q.params ?? []))
        } catch (err) {
          if (!q.optional) {
            const msg = err instanceof Error ? err.message : String(err)
            warnings.push(`SQLite query "${q.key}" failed: ${msg}`)
          }
        }
      }
      return { results, warnings }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Fallback per query via python3 if opening failed
      for (const q of queries) {
        const res = await querySqliteReadOnly(dbPath, q.sql, q.params ?? [])
        results[q.key] = res.rows
        if (res.warning && !q.optional) {
          warnings.push(res.warning)
        }
      }
      if (warnings.length === 0) {
        warnings.push(`SQLite open fallback (${dbPath}): ${msg}`)
      }
      return { results, warnings }
    } finally {
      try {
        db?.close()
      } catch {
        // ignore
      }
    }
  }

  for (const q of queries) {
    const res = await querySqliteReadOnly(dbPath, q.sql, q.params ?? [])
    results[q.key] = res.rows
    if (res.warning && !q.optional) {
      warnings.push(res.warning)
    }
  }
  return { results, warnings }
}
