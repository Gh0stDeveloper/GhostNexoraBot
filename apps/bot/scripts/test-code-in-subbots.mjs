import test from 'node:test'
import assert from 'node:assert/strict'
import { commands } from '../dist/commands/index.js'
import { termuxLiteCommands } from '../dist/commands/termux-lite.js'
import { codeCommands } from '../dist/commands/code.js'

// Réplica exacta del filtro allowlist de subbot-worker.ts (worker aislado,
// perfil estándar del VPS) y subbot-worker-termux.ts (perfil termux-lite).
// NO se tocan esos filtros: el mecanismo diseñado es el flag
// subbotOwnerAllowed, que ya usan otros comandos owner (relay, getmsg...).
const blockedNamesIsolated = new Set([
  'llm', 'minillm', 'localai', 'corpus', 'llmcorpus',
  'subbot', 'jadibot', 'serbot', 'subbots', 'subbotlist', 'jadibots',
  'adminpanel', 'dashboard',
])
const blockedNamesTermux = new Set([
  'subbot', 'jadibot', 'serbot', 'subbots', 'subbotlist', 'jadibots',
  'adminpanel', 'dashboard',
])
function allowlist(blockedNames) {
  return (command) =>
    !blockedNames.has(command.name.toLowerCase()) &&
    command.category !== 'subbots' &&
    !command.ownerOnly &&
    (command.category !== 'owner' || command.subbotOwnerAllowed === true)
}

function mockCtx(overrides = {}) {
  const replies = []
  const ctx = {
    isOwner: false,
    isBotStaff: false,
    isSubbotOwner: true,
    prefix: '.',
    chatId: '5210000000000@s.whatsapp.net',
    sender: '5210000000000@s.whatsapp.net',
    message: {
      key: { remoteJid: '5210000000000@s.whatsapp.net', fromMe: false, id: 'TEST1' },
      message: { conversation: '.code return 1 + 1' },
    },
    socket: { sendMessage: async () => ({ key: { id: 'SENT' } }) },
    reply: async (text) => { replies.push(text); return undefined },
    ...overrides,
  }
  return { ctx, replies }
}

test('.code lleva subbotOwnerAllowed y pasa el allowlist de AMBOS workers', () => {
  const def = codeCommands.find((c) => c.name === 'code')
  assert.ok(def, '.code no está en codeCommands')
  assert.equal(def.category, 'owner')
  assert.equal(def.staffOnly, true)
  assert.equal(def.subbotOwnerAllowed, true, '.code debe llevar subbotOwnerAllowed: true')

  for (const [label, list, blocked] of [
    ['aislado (subbot-worker)', commands, blockedNamesIsolated],
    ['termux-lite', termuxLiteCommands, blockedNamesTermux],
  ]) {
    const found = list.find((c) => c.name === 'code')
    assert.ok(found, `.code no está en la lista ${label}`)
    assert.equal(found.subbotOwnerAllowed, true, `.code sin flag en la lista ${label}`)
    assert.ok(allowlist(blocked)(found), `.code no pasa el allowlist del worker ${label}`)
  }
})

test('el handler acepta al dueño del sub-bot: .code return 1 + 1 responde 2', async () => {
  const { ctx, replies } = mockCtx({ isSubbotOwner: true })
  const handler = codeCommands.find((c) => c.name === 'code').handler
  await handler(ctx)
  assert.equal(replies.length, 1, 'el handler debe responder exactamente una vez')
  const body = replies[0]
  assert.ok(!body.includes('Solo el dueño del bot'), `el handler rechazó al dueño del sub-bot: ${body}`)
  assert.match(body, /(^|\n)2(\n|$)/, `la respuesta debe llevar el resultado 2: ${body}`)
})

test('el handler sigue cerrando la puerta a quien no es dueño, staff ni dueño de sub-bot', async () => {
  const { ctx } = mockCtx({ isSubbotOwner: false, isOwner: false, isBotStaff: false })
  const handler = codeCommands.find((c) => c.name === 'code').handler
  await assert.rejects(
    () => handler(ctx),
    /Solo el dueño del bot, sus administradores y el dueño de un sub-bot/,
  )
})
