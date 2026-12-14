#!/usr/bin/env node
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const root = mkdtempSync(path.join(os.tmpdir(), 'ghost-nexora-runtime-perms-'))
const user = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim()
const group = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim()

function mode(file) {
  return statSync(file).mode & 0o777
}

try {
  const botDist = path.join(root, 'apps', 'bot', 'dist', 'commands')
  const botAssets = path.join(root, 'apps', 'bot', 'assets', 'waifus')
  const webCache = path.join(root, 'apps', 'web', '.next', 'cache')
  const modules = path.join(root, 'node_modules', 'demo')
  const whisper = path.join(root, 'venv-whisper', 'bin')

  for (const dir of [botDist, botAssets, webCache, modules, whisper]) mkdirSync(dir, { recursive: true })

  const files = [
    path.join(botDist, 'group-inactivity-v18.js'),
    path.join(botAssets, 'waifu.jpg'),
    path.join(webCache, 'cache.bin'),
    path.join(modules, 'index.js'),
    path.join(whisper, 'python'),
  ]

  for (const file of files) {
    writeFileSync(file, 'runtime')
    chmodSync(file, 0o600)
  }

  for (const dir of [root, path.join(root, 'apps'), path.join(root, 'apps', 'bot'), path.join(root, 'apps', 'web'), botDist, botAssets, webCache, modules, whisper]) {
    chmodSync(dir, 0o700)
  }

  // Regression 2026-12-14: root checkout under UMask=0077 left source and
  // workspace manifests 0600; ghostbot crash-looped on apps/web/package.json.
  const webManifest = path.join(root, 'apps', 'web', 'package.json')
  const botSource = path.join(root, 'apps', 'bot', 'src', 'index.ts')
  const rootManifest = path.join(root, 'package.json')
  const secretKey = path.join(root, 'private.key')
  mkdirSync(path.dirname(botSource), { recursive: true })
  for (const file of [webManifest, botSource, rootManifest, secretKey]) {
    writeFileSync(file, '{}')
    chmodSync(file, 0o600)
  }

  const envFile = path.join(root, '.env')
  writeFileSync(envFile, 'SECRET=test\n')
  chmodSync(envFile, 0o600)

  execFileSync('bash', ['scripts/normalize-runtime-permissions.sh'], {
    cwd: process.cwd(),
    env: { ...process.env, INSTALL_DIR: root, SERVICE_USER: user, SERVICE_GROUP: group },
    stdio: 'inherit',
  })

  const botFile = files[0]
  assert.ok((mode(botFile) & 0o040) !== 0, 'compiled bot JS must be group-readable')
  assert.ok((mode(botDist) & 0o010) !== 0, 'compiled bot directories must be traversable by service group')
  assert.ok((mode(path.join(root, 'node_modules', 'demo', 'index.js')) & 0o040) !== 0, 'node_modules must be group-readable')
  assert.ok((mode(path.join(root, 'venv-whisper', 'bin', 'python')) & 0o040) !== 0, 'Whisper venv must be group-readable')
  assert.ok((mode(webManifest) & 0o040) !== 0, 'apps/web/package.json must be group-readable')
  assert.ok((mode(botSource) & 0o040) !== 0, 'bot source must be group-readable')
  assert.ok((mode(rootManifest) & 0o040) !== 0, 'root package.json must be group-readable')
  assert.equal(mode(secretKey), 0o600, 'secret files must stay 0600')
  assert.equal(mode(envFile), 0o640, '.env must remain 0640')

  // umask must be set BEFORE git touches the checkout, in every update route.
  const repoRoot = process.cwd()
  const update = readFileSync(path.join(repoRoot, 'scripts', 'update.sh'), 'utf8')
  assert.ok(update.indexOf('umask 0022') < update.indexOf('git fetch'), 'update.sh umask before git fetch')
  const runner = readFileSync(path.join(repoRoot, 'scripts', 'update-request-runner.sh'), 'utf8')
  assert.ok(runner.indexOf('umask 0022') < runner.indexOf('exec env'), 'runner umask before exec')
  const release = readFileSync(path.join(repoRoot, 'scripts', 'release-update.sh'), 'utf8')
  assert.ok(release.indexOf('umask 0022') < release.indexOf('git reset --hard "${TARGET_SHA}"'), 'release-update umask before reset')
  assert.equal(readFileSync(envFile, 'utf8'), 'SECRET=test\n', '.env contents must remain untouched')

  console.log(JSON.stringify({
    ok: true,
    botMode: mode(botFile).toString(8),
    envMode: mode(envFile).toString(8),
    serviceUser: user,
    serviceGroup: group,
  }, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true })
}
