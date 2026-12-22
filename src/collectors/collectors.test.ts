import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, describe, test } from 'orca/testing'
import { collectOrchestration, readOrchDispatchDetail } from './orchestration.ts'
import {
  collectSwarms,
  discoverSwarmDirs,
  parseExtraAgyRoots,
  readSwarmMemberTranscript
} from './swarm.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-radar-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('collectors', () => {
  test('collectSwarms & readSwarmMemberTranscript read fixture swarm files and SQLite summaries', async () => {
    const root = makeTempDir()
    const appDir = join(root, 'agy-app')
    const swarmId = 'sw-fixture-01'
    const leadCid = 'cid-lead-01'
    const swarmDir = join(appDir, 'brain', swarmId, '.system_generated', 'swarm')
    const subagentsDir = join(appDir, 'brain', swarmId, '.system_generated', 'subagents')
    const logsDir = join(appDir, 'brain', leadCid, '.system_generated', 'logs')

    mkdirSync(swarmDir, { recursive: true })
    mkdirSync(subagentsDir, { recursive: true })
    mkdirSync(logsDir, { recursive: true })

    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'local',
        swarm_id: swarmId,
        created_at: '2026-12-08T10:00:00Z'
      })
    )
    writeFileSync(
      join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'Fixture Swarm', line: 'Verify collector end-to-end' },
        tasks: { 'lead-1': 'Run fixture check' },
        threads: [{ id: 't1', title: 'Track 1', goal: 'Verify', tasks: ['lead-1'] }]
      })
    )
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Fixture Swarm',
        members: {
          coordinator: {
            conversation_id: swarmId,
            role: 'coordinator',
            desired_state: 'RUNNING',
            applied_model: 'gemini-flash-worker-agy',
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 2,
            killed: false
          },
          'lead-1': {
            conversation_id: leadCid,
            role: 'worker',
            added_by: 'coordinator',
            desired_state: 'RUNNING',
            applied_model: 'gemini-flash-worker-agy',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 1,
            killed: false
          }
        }
      })
    )
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: '@lead-1 Start task', time: '2026-12-08 18:05:00' }),
        'not-valid-json-line',
        JSON.stringify({ seq: 2, agent: 'lead-1', text: '@coordinator Done phase 1', time: '2026-12-08 18:06:00' })
      ].join('\n')
    )
    writeFileSync(
      join(subagentsDir, `${leadCid}.json`),
      JSON.stringify({
        conversationId: leadCid,
        workspaceUris: ['file:///repo/fixture-ws']
      })
    )
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T10:05:30Z',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'pytest -q' } }]
        }),
        JSON.stringify({
          step_index: 11,
          type: 'GENERIC',
          created_at: '2026-12-08T10:05:45Z',
          content: 'Created At: 2026-12-08\nAll 12 tests passed.'
        })
      ].join('\n')
    )

    const db = new DatabaseSync(join(appDir, 'conversation_summaries.db'))
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        status TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT
      );
      INSERT INTO conversation_summaries VALUES
        ('${swarmId}', 'Root title', 30, 'CASCADE_RUN_STATUS_RUNNING', '', '', 0, 1, 0, '2026-12-08 10:06:10.123456+00:00', '[]'),
        ('${leadCid}', '', 15, 'CASCADE_RUN_STATUS_IDLE', 'lead-1', '${swarmId}', 1, 0, 0, '2026-12-08 10:06:00.000000+00:00', '[]');
    `)
    db.close()

    const res = await collectSwarms({
      extraAgyRoots: appDir,
      includeDefaultRoots: false
    })

    assert.equal(res.warnings.length, 0)
    assert.equal(res.swarms.length, 1)
    const sw = res.swarms[0]
    assert.equal(sw.title, 'Fixture Swarm')
    assert.equal(sw.maxBoardSeq, 2)
    assert.equal(sw.boardEntries.length, 2)
    assert.equal(sw.members.length, 2)
    const lead = sw.members.find((m) => m.name === 'lead-1')
    assert.ok(lead)
    assert.equal(lead.stepCount, 15)
    assert.deepEqual(lead.workspacePaths, ['/repo/fixture-ws'])

    const transcript = await readSwarmMemberTranscript(appDir, leadCid, 10)
    assert.equal(transcript.warning, undefined)
    assert.equal(transcript.steps.length, 2)
    assert.equal(transcript.steps[0].stepIndex, 11)
    assert.equal(transcript.steps[1].kind, 'tool')
    assert.equal(transcript.steps[1].title, 'run_command')
  })

  test('collectOrchestration & readOrchDispatchDetail read fixture orchestration.db read-only', async () => {
    const root = makeTempDir()
    const dbPath = join(root, 'orchestration.db')

    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT, coordinator_handle TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT, parent_id TEXT, task_title TEXT, display_name TEXT, spec TEXT, status TEXT, deps TEXT, result TEXT, created_at TEXT, completed_at TEXT);
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, assignee_handle TEXT, assignee_pane_key TEXT, creator_dispatch_id TEXT, status TEXT, failure_count INTEGER, last_failure TEXT, termination_reason TEXT, depth INTEGER, dispatched_at TEXT, completed_at TEXT, created_at TEXT, last_heartbeat_at TEXT, progress_note TEXT, progress_updated_at TEXT);
      CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, state TEXT, stage TEXT, worktree_id TEXT, agent_terminal_handle TEXT, last_error TEXT, updated_at TEXT);
      CREATE TABLE worker_presence (dispatch_id TEXT PRIMARY KEY, presence TEXT, updated_at TEXT);
      CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, state TEXT, changed_at INTEGER, model TEXT, reason TEXT);
      CREATE TABLE worker_dock_provider_failures (id TEXT PRIMARY KEY, source TEXT, changed_at INTEGER, entry TEXT);
      CREATE TABLE decision_gates (id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, question TEXT, options TEXT, status TEXT, resolution TEXT, created_at TEXT);
      CREATE TABLE messages (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, run_id TEXT, from_handle TEXT, to_handle TEXT, subject TEXT, body TEXT, type TEXT, priority TEXT, created_at TEXT);
      CREATE TABLE worker_terminal_archives (dispatch_id TEXT PRIMARY KEY, resource_id TEXT, kind TEXT, content TEXT, created_at TEXT);

      INSERT INTO runs VALUES ('run_1', 'Build Swarm Radar', 'coord_1', '2026-12-08 10:00:00', '2026-12-08 11:00:00');
      INSERT INTO tasks VALUES ('task_1', 'run_1', NULL, 'Implement worker', NULL, 'spec', 'dispatched', '[]', NULL, '2026-12-08 10:05:00', NULL);
      INSERT INTO dispatch_contexts VALUES ('ctx_1', 'run_1', 'task_1', 'structworker_1', NULL, NULL, 'dispatched', 0, NULL, NULL, 1, '2026-12-08 10:06:00', NULL, '2026-12-08 10:05:00', '2026-12-08 10:59:00', 'Writing tests', '2026-12-08T10:59:00Z');
      INSERT INTO worker_dispatches VALUES ('ctx_1', 'ready', 'running', 'ws_radar', 'term_radar', NULL, '2026-12-08 10:59:00');
      INSERT INTO worker_presence VALUES ('ctx_1', 'working', '2026-12-08 10:59:00');
      INSERT INTO worker_dock_facts VALUES ('ctx_1', 'ready', 1796728800000, 'gemini-4-neon-high', NULL);
      INSERT INTO decision_gates VALUES ('gate_1', 'run_1', 'task_1', 'Ship v0.1?', '["Yes","Wait"]', 'pending', NULL, '2026-12-08 10:58:00');
      INSERT INTO messages (id, run_id, from_handle, to_handle, subject, body, type, priority, created_at)
        VALUES ('msg_1', 'run_1', 'structworker_1', 'coord_1', 'Tests green', 'All tests pass', 'handoff', 'normal', '2026-12-08 10:59:30');
      INSERT INTO worker_terminal_archives VALUES ('ctx_1', 'wtr_1', 'terminal_tail', 'line 1\nline 2\nPASS\n', '2026-12-08 11:00:00');
    `)
    db.close()

    const orch = await collectOrchestration({ dbPath })
    assert.equal(orch.warnings.length, 0)
    assert.equal(orch.runs.length, 1)
    assert.equal(orch.tasks.length, 1)
    assert.equal(orch.dispatches.length, 1)
    assert.equal(orch.dispatches[0].progressNote, 'Writing tests')
    assert.equal(orch.dispatches[0].worktreeId, 'ws_radar')
    assert.equal(orch.gates.length, 1)
    assert.equal(orch.messages.length, 1)

    const detail = await readOrchDispatchDetail('ctx_1', { dbPath })
    assert.equal(detail.source, 'archive')
    assert.deepEqual(detail.lines, ['line 1', 'line 2', 'PASS'])
  })

  test('tolerates missing directories and missing orchestration.db without throwing', async () => {
    const sw = await collectSwarms({
      extraAgyRoots: '/nonexistent/swarm-radar-missing-dir',
      includeDefaultRoots: false
    })
    assert.deepEqual(sw.swarms, [])

    const orch = await collectOrchestration({ dbPath: '/nonexistent/orchestration.db' })
    assert.deepEqual(orch.runs, [])
  })

  test('discovers swarms across agy-sessions, antigravity-acp, ~/.gemini roots, and comma/newline extraAgyRoots', async () => {
    const root = makeTempDir()
    const fakeHome = join(root, 'home')
    const userData = join(root, 'user-data')

    const makeSwarm = (base: string, id: string) => {
      const dir = join(base, 'brain', id, '.system_generated', 'swarm')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'swarm.json'), JSON.stringify({ swarm_id: id }))
      return dir
    }

    const d1 = makeSwarm(join(userData, 'agy-sessions', 'sess-1'), 'sw-session')
    const d2 = makeSwarm(join(userData, 'antigravity-acp', 'acp-1'), 'sw-acp')
    const d3 = makeSwarm(join(fakeHome, '.gemini', 'antigravity-cli'), 'sw-cli')
    const d4 = makeSwarm(join(fakeHome, '.gemini', 'antigravity'), 'sw-desktop')
    const extraA = join(root, 'extra-a')
    const extraB = join(root, 'extra-b')
    const d5 = makeSwarm(extraA, 'sw-extra-a')
    const d6 = makeSwarm(extraB, 'sw-extra-b')

    const discovered = await discoverSwarmDirs({
      userDataPath: userData,
      homeDir: fakeHome,
      extraAgyRoots: `${extraA}, ${join(extraB, 'brain')}\n~/custom-missing`,
      platform: 'linux',
      env: {},
      includeDefaultRoots: true
    })

    for (const expected of [d1, d2, d3, d4, d5, d6]) {
      assert.ok(discovered.includes(expected), `Expected ${expected} in discovered roots`)
    }

    const parsedRoots = parseExtraAgyRoots('~/one, /two\n~\\three', fakeHome)
    assert.equal(parsedRoots.length, 3)
    assert.equal(parsedRoots[0], join(fakeHome, 'one'))
    assert.equal(parsedRoots[1], '/two')
    assert.equal(parsedRoots[2], join(fakeHome, 'three'))
  })
})
