import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.cwd()
const temp = mkdtempSync(path.join(os.tmpdir(), 'ghostnexora-command-collision-'))

const snippet = `
  const { SharedCommandEngine, collectCommandCollisions } = await import('./apps/bot/dist/core/shared-command-engine.js');
  const a = { name: 'alpha', aliases: ['shared'], handler: async () => {} };
  const b = { name: 'beta', aliases: ['shared'], handler: async () => {} };
  const synthetic = collectCommandCollisions([a, b]);
  if (synthetic.length !== 1 || synthetic[0].token !== 'shared' || synthetic[0].winner !== 'beta') {
    throw new Error('synthetic collision not reported: ' + JSON.stringify(synthetic));
  }
  if (new SharedCommandEngine([a, b]).resolve('shared') !== b) throw new Error('last registration must win');

  const { commands } = await import('./apps/bot/dist/commands/index.js');
  const { termuxLiteCommands } = await import('./apps/bot/dist-termux/commands/termux-lite.js');
  const check = (list, label) => {
    const engine = new SharedCommandEngine(list);
    const route = (token) => engine.resolve(token)?.name;
    if (route('loan') !== 'loan' || route('prestamo') !== 'loan') throw new Error(label + ' .loan must route to loan center, got ' + route('loan'));
    if (route('adultmode') !== 'adultmode') throw new Error(label + ' .adultmode must be group toggle');
    if (route('adultglobal') !== 'adultglobal') throw new Error(label + ' .adultglobal must be global toggle');
    if (route('antispam') !== 'antispam') throw new Error(label + ' .antispam missing');
    const collisions = collectCommandCollisions(list);
    const bad = collisions.filter((c) => ['loan', 'prestamo', 'adultmode', 'adultglobal', 'antispam'].includes(c.token));
    if (bad.length) throw new Error(label + ' cleaned tokens still collide: ' + JSON.stringify(bad));
    return collisions.length;
  };
  const mainCollisions = check(commands, 'main');
  const termuxCollisions = check(termuxLiteCommands, 'termux');
  const engine = new SharedCommandEngine(commands);
  for (const token of ['apk', 'apkdl', 'apkinfo', 'officialapkdl', 'officialapkinfo', 'happymodinfo']) {
    if (!engine.resolve(token)) throw new Error('main .' + token + ' missing');
  }
  console.log(JSON.stringify({ mainCollisions, termuxCollisions }));
`

try {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', snippet], {
    cwd: root,
    env: {
      ...process.env,
      NEXORA_RUNTIME_PROFILE: 'full',
      WEB_ENABLED: 'false',
      OLLAMA_ENABLED: 'false',
      DATA_DIR: path.join(temp, 'data'),
      SESSION_DIR: path.join(temp, 'session'),
    },
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    console.error(result.stdout)
    console.error(result.stderr)
    throw new Error(`command collision smoke failed (${result.status})`)
  }
  console.log(`[command-collision] ${result.stdout.trim().split('\n').at(-1)}`)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
