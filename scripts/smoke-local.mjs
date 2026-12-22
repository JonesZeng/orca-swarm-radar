#!/usr/bin/env node
/**
 * Read-only local smoke test against this host's actual AGY /swarm directories
 * and Orca orchestration.db. Makes zero writes anywhere.
 */
import { homedir } from 'node:os'
import { collectOrchestration } from '../src/collectors/orchestration.ts'
import { platformUserDataPath } from '../src/collectors/runtime-client.ts'
import { collectSwarms } from '../src/collectors/swarm.ts'
import { distillSnapshot, snapshotUtf8Bytes } from '../src/model/distill.ts'

const userDataPath =
  process.env.SWARM_RADAR_USER_DATA_DIR ||
  process.env.ORCA_USER_DATA_PATH ||
  process.env.ORCA_USER_DATA_DIR ||
  platformUserDataPath({ env: process.env, platform: process.platform, home: homedir() })

const extraAgyRoots =
  process.env.SWARM_RADAR_EXTRA_AGY_ROOTS || process.env.EXTRA_AGY_ROOTS || ''

const [swarmRes, orchRes] = await Promise.all([
  collectSwarms({ userDataPath, extraAgyRoots }),
  collectOrchestration({ userDataPath })
])

const snapshot = distillSnapshot({
  nowMs: Date.now(),
  stallThresholdMin: 10,
  activeWindowHours: 24,
  includeArchive: true,
  swarms: swarmRes.swarms,
  orchestration: orchRes,
  extraWarnings: swarmRes.warnings
})

const jsonBytes = snapshotUtf8Bytes(snapshot)
const totalSwarmMembers = swarmRes.swarms.reduce((acc, s) => acc + s.members.length, 0)
const totalBoardPosts = swarmRes.swarms.reduce((acc, s) => acc + s.boardEntries.length, 0)

const summary = {
  userDataPath,
  swarmsDiscovered: swarmRes.swarms.length,
  activeSwarms: snapshot.swarms.length,
  archivedSwarms: snapshot.archivedSwarms.length,
  swarmMembersParsed: totalSwarmMembers,
  boardPostsParsed: totalBoardPosts,
  orchRunsTotal: orchRes.runs.length,
  orchRunsActive: snapshot.orchestrationRuns.length,
  orchRunsArchived: snapshot.archivedRuns.length,
  orchTasksParsed: orchRes.tasks.length,
  orchDispatchesParsed: orchRes.dispatches.length,
  orchGatesParsed: orchRes.gates.length,
  alertsTotal: snapshot.alerts.length,
  alertsDanger: snapshot.counts.alertsDanger,
  alertsWarning: snapshot.counts.alertsWarning,
  warnings: snapshot.warnings,
  statusBar: snapshot.statusBar,
  snapshotBytes: jsonBytes,
  snapshotKiB: Number((jsonBytes / 1024).toFixed(2)),
  truncated: snapshot.truncated
}

console.log(JSON.stringify(summary, null, 2))
