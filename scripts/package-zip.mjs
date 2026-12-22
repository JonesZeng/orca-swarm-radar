#!/usr/bin/env node
/**
 * Packages a clean, minimal Orca Desktop-installable `.zip` archive of Swarm Radar
 * with zero external npm dependencies.
 *
 * Output:
 *   dist/swarm-radar-<version>.zip
 *   dist/swarm-radar-<version>.zip.sha256
 *   dist/swarm-radar-latest.zip
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const pluginRoot = resolve(__dirname, '..')
const distDir = join(pluginRoot, 'dist')

const manifestPath = join(pluginRoot, 'orca-plugin.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const pluginId = typeof manifest.id === 'string' && manifest.id ? manifest.id : 'swarm-radar'
const version = typeof manifest.version === 'string' && manifest.version ? manifest.version : '0.0.0'

const EXCLUDED_DIRS = new Set(['.git', '.orca', 'node_modules', 'dist', 'scripts'])

function isExcludedRelativePath(relPosix) {
  if (
    relPosix === 'src/web-server.ts' ||
    relPosix.endsWith('.test.ts') ||
    relPosix.endsWith('.test.tsx') ||
    relPosix.endsWith('.check.ts') ||
    relPosix.endsWith('.log') ||
    relPosix.endsWith('.DS_Store')
  ) {
    return true
  }
  return false
}

function collectRuntimeSrcFiles(srcDir, out) {
  const entries = readdirSync(srcDir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) {
      continue
    }
    const fullPath = join(srcDir, entry.name)
    const relPosix = relative(pluginRoot, fullPath).replace(/\\/g, '/')
    if (entry.isDirectory()) {
      collectRuntimeSrcFiles(fullPath, out)
    } else if (entry.isFile() && !isExcludedRelativePath(relPosix)) {
      out.push(relPosix)
    }
  }
}

const topLevelFiles = ['orca-plugin.json', 'tsconfig.json', 'README.md', 'LICENSE'].filter((name) =>
  existsSync(join(pluginRoot, name))
)

const srcFiles = []
collectRuntimeSrcFiles(join(pluginRoot, 'src'), srcFiles)
if (existsSync(join(pluginRoot, 'media'))) {
  collectRuntimeSrcFiles(join(pluginRoot, 'media'), srcFiles)
}

const includedFiles = [...topLevelFiles, ...srcFiles].sort((a, b) => a.localeCompare(b))

mkdirSync(distDir, { recursive: true })

const zipFileName = `${pluginId}-${version}.zip`
const zipPath = join(distDir, zipFileName)
const shaPath = join(distDir, `${zipFileName}.sha256`)
const latestPath = join(distDir, `${pluginId}-latest.zip`)

if (existsSync(zipPath)) {
  rmSync(zipPath, { force: true })
}

function buildZipWithPython(rootDir, folderName, relFiles, outZip) {
  const pyScript = [
    'import json, os, sys, zipfile',
    'root_dir, folder_name, out_zip, files_json = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]',
    'rel_files = json.loads(files_json)',
    'with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:',
    '  for rel in rel_files:',
    '    src = os.path.join(root_dir, rel)',
    '    arc = f"{folder_name}/{rel}"',
    '    zf.write(src, arc)',
  ].join('\n')

  execFileSync('python3', ['-c', pyScript, rootDir, folderName, outZip, JSON.stringify(relFiles)], {
    stdio: 'pipe'
  })
}

function buildZipWithCli(rootDir, folderName, relFiles, outZip) {
  const parentDir = dirname(rootDir)
  const dirBase = relative(parentDir, rootDir)
  if (dirBase !== folderName) {
    throw new Error(`Expected plugin directory basename "${folderName}", got "${dirBase}"`)
  }
  const prefixed = relFiles.map((rel) => `${folderName}/${rel}`)
  execFileSync('zip', ['-9', '-q', outZip, ...prefixed], {
    cwd: parentDir,
    stdio: 'pipe'
  })
}

try {
  buildZipWithPython(pluginRoot, pluginId, includedFiles, zipPath)
} catch {
  buildZipWithCli(pluginRoot, pluginId, includedFiles, zipPath)
}

const zipBytes = readFileSync(zipPath)
const sha256 = createHash('sha256').update(zipBytes).digest('hex')
writeFileSync(shaPath, `${sha256}  ${zipFileName}\n`, 'utf8')
copyFileSync(zipPath, latestPath)

const stats = statSync(zipPath)
console.log(
  JSON.stringify(
    {
      ok: true,
      id: pluginId,
      version,
      zipPath,
      sha256Path: shaPath,
      latestPath,
      sizeBytes: stats.size,
      sha256,
      fileCount: includedFiles.length,
      files: includedFiles.map((f) => `${pluginId}/${f}`)
    },
    null,
    2
  )
)
