import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Contener todo el estado que los servicios crean al importarse y apuntar el
// registro de reclamos a una base de control compartida temporal, igual que
// el bot principal y los sub-bots comparten la suya en producción.
const testRoot = mkdtempSync(join(tmpdir(), 'message-claims-test-'))
process.env.DATA_DIR = join(testRoot, 'data')
process.env.SESSION_DIR = join(testRoot, 'session')
process.env.NEXORA_GLOBAL_CONTROL_DB = join(testRoot, 'control.sqlite')
process.env.OWNER_NUMBERS = '5215500000001'
process.env.PREFIX = '.'
process.env.AUTO_REACT = 'true'
process.env.LOG_LEVEL = 'fatal'

const { CommandRouter } = await import('../dist/core/router.js')
const { settings } = await import('../dist/core/settings.js')
const { MessageClaimStore, claimGroupMessage } = await import('../dist/services/message-claims.js')
const { groupControlsV9, handleAntiViewOnce } = await import('../dist/services/group-controls-v9.js')
const { handleParticipantUpdateV2, moderateIncomingV2 } = await import('../dist/services/moderation-v2.js')
const { handleKickSticker } = await import('../dist/services/human-stickers.js')
const { maybeHumanInteraction } = await import('../dist/services/human-behavior-v8.js')
const { economy } = await import('../dist/services/economy.js')
const { allowPrivateChat } = await import('../dist/services/private-chat-policy.js')

const senderJid = '5215500000099@s.whatsapp.net'
const targetJid = '5215500000088@s.whatsapp.net'
const mainJid = '5215500000002@s.whatsapp.net'
const subbotJid = '5215500000003@s.whatsapp.net'
let groupSequence = 0
const nextGroup = () => `120363000000${String(++groupSequence).padStart(4, '0')}@g.us`

function fakeSocket(botJid, participants) {
  const socket = {
    sent: [],
    relayed: [],
    removed: [],
    authState: { creds: { me: { id: botJid } } },
    user: { id: botJid },
    async sendMessage(chatId, content, options) {
      socket.sent.push({ chatId, content, options })
      return { key: { id: `sent-${socket.sent.length}`, remoteJid: chatId, fromMe: true } }
    },
    async relayMessage(chatId, content, options) {
      socket.relayed.push({ chatId, content, options })
      return options?.messageId
    },
    async groupMetadata() {
      return {
        subject: 'Grupo de prueba',
        participants: participants ?? [
          { id: senderJid, admin: 'admin' },
          { id: targetJid },
          { id: botJid, admin: 'admin' },
        ],
      }
    },
    async groupParticipantsUpdate(chatId, participantsToUpdate, action) {
      socket.removed.push({ chatId, participants: participantsToUpdate, action })
      return [{ status: '200' }]
    },
    async profilePictureUrl() {
      throw new Error('sin foto')
    },
  }
  return socket
}

function textMessage(chatId, id, text, participant = senderJid) {
  return {
    key: { remoteJid: chatId, fromMe: false, id, participant },
    pushName: 'Usuario',
    message: { conversation: text },
  }
}

function command(name, executions, label, extra = {}) {
  return {
    name,
    category: 'general',
    description: 'Comando de prueba',
    ...extra,
    async handler(ctx) {
      executions.push(label)
      await ctx.reply('ok')
    },
  }
}

test('atomicidad real: dos conexiones a la misma base, un solo ganador por ámbito', () => {
  const file = join(testRoot, 'atomic.sqlite')
  const mainStore = new MessageClaimStore(new DatabaseSync(file))
  const subbotStore = new MessageClaimStore(new DatabaseSync(file))
  const input = { scope: 'command', chatJid: nextGroup(), messageId: 'MSG-1', now: 1_000 }

  assert.equal(mainStore.claim({ ...input, ownerInstance: 'main' }), true)
  assert.equal(subbotStore.claim({ ...input, ownerInstance: 'subbot:7' }), false)
  // Otro ámbito sobre el mismo mensaje no queda bloqueado por el de comando.
  assert.equal(subbotStore.claim({ ...input, scope: 'anti-view-once', ownerInstance: 'subbot:7' }), true)
  // Sin messageId no se suprime nada.
  assert.equal(subbotStore.claim({ ...input, messageId: '', ownerInstance: 'subbot:7' }), true)
})

test('reclamos expirados se pueden reclamar de nuevo y se podan', () => {
  const store = new MessageClaimStore(new DatabaseSync(join(testRoot, 'prune.sqlite')))
  const chatJid = nextGroup()
  assert.equal(store.claim({ scope: 'group-participants', chatJid, messageId: 'add:x', ttlMs: 1_000, now: 10_000 }), true)
  assert.equal(store.claim({ scope: 'group-participants', chatJid, messageId: 'add:x', ttlMs: 1_000, now: 10_500 }), false)
  // Tras expirar, el upsert atómico lo reclama otra vez (TTL corto).
  assert.equal(store.claim({ scope: 'group-participants', chatJid, messageId: 'add:x', ttlMs: 1_000, now: 11_000 }), true)
  assert.equal(store.claim({ scope: 'command', chatJid, messageId: 'viejo', ttlMs: 1_000, now: 10_000 }), true)
  assert.equal(store.pruneExpired(11_500), 1)
  assert.equal(store.count(), 1)
})

test('principal + sub-bot en el mismo grupo: el comando se ejecuta una sola vez', async () => {
  const chatId = nextGroup()
  const executions = []
  const mainRouter = new CommandRouter([command('dedupeprobe', executions, 'main')])
  const subbotRouter = new CommandRouter(
    [command('dedupeprobe', executions, 'subbot')],
    { instanceId: 7, instanceOwnerJid: targetJid },
  )
  const mainSocket = fakeSocket(mainJid)
  const subbotSocket = fakeSocket(subbotJid)
  const message = textMessage(chatId, 'CMD-1', '.dedupeprobe')

  const handled = await Promise.all([
    mainRouter.handle(mainSocket, structuredClone(message)),
    subbotRouter.handle(subbotSocket, structuredClone(message)),
  ])

  assert.deepEqual(handled, [true, true])
  assert.equal(executions.length, 1)
  const visible = [mainSocket, subbotSocket].map((socket) => socket.sent.length)
  assert.equal(visible.filter((count) => count > 0).length, 1, 'solo una instancia reacciona/responde')
  assert.equal(visible.filter((count) => count === 0).length, 1, 'la perdedora no manda nada')
})

test('sub-bot solo en el grupo ejecuta normal; un mensaje nuevo vuelve a ejecutar', async () => {
  const chatId = nextGroup()
  const executions = []
  const subbotRouter = new CommandRouter(
    [command('dedupeprobe', executions, 'subbot')],
    { instanceId: 7, instanceOwnerJid: targetJid },
  )
  const socket = fakeSocket(subbotJid)

  assert.equal(await subbotRouter.handle(socket, textMessage(chatId, 'CMD-2', '.dedupeprobe')), true)
  assert.equal(await subbotRouter.handle(socket, textMessage(chatId, 'CMD-3', '.dedupeprobe')), true)
  assert.deepEqual(executions, ['subbot', 'subbot'])
})

test('si el sub-bot no puede ejecutar, no reclama ni bloquea al principal', async () => {
  const chatId = nextGroup()
  const executions = []
  const subbotRouter = new CommandRouter(
    [command('dedupeprobe', executions, 'subbot', { staffOnly: true })],
    { instanceId: 7, instanceOwnerJid: targetJid },
  )
  const mainRouter = new CommandRouter([command('dedupeprobe', executions, 'main')])
  const message = textMessage(chatId, 'CMD-4', '.dedupeprobe')

  // El remitente no es staff del sub-bot: deniega sin reclamar el mensaje.
  assert.equal(await subbotRouter.handle(fakeSocket(subbotJid), structuredClone(message)), true)
  assert.deepEqual(executions, [])
  assert.equal(await mainRouter.handle(fakeSocket(mainJid), structuredClone(message)), true)
  assert.deepEqual(executions, ['main'])
})

test('en privado no se suprime nada: ambas cuentas ejecutan', async () => {
  allowPrivateChat(senderJid, mainJid)
  const executions = []
  const mainRouter = new CommandRouter([command('dedupeprobe', executions, 'main')])
  const subbotRouter = new CommandRouter(
    [command('dedupeprobe', executions, 'subbot')],
    { instanceId: 7, instanceOwnerJid: targetJid },
  )
  const message = textMessage(senderJid, 'PRIV-1', '.dedupeprobe')

  assert.equal(await mainRouter.handle(fakeSocket(mainJid), structuredClone(message)), true)
  assert.equal(await subbotRouter.handle(fakeSocket(subbotJid), structuredClone(message)), true)
  assert.deepEqual(executions, ['main', 'subbot'])
})

test('participantes: la bienvenida se manda una sola vez entre instancias', async () => {
  const chatId = nextGroup()
  economy.setGroupPolicy(chatId, 'welcome', true)
  const update = {
    id: chatId,
    action: 'add',
    author: senderJid,
    participants: [{ id: targetJid }],
  }
  const mainSocket = fakeSocket(mainJid)
  const subbotSocket = fakeSocket(subbotJid)

  await handleParticipantUpdateV2(mainSocket, structuredClone(update))
  await handleParticipantUpdateV2(subbotSocket, structuredClone(update), 7)

  assert.equal(mainSocket.sent.length + mainSocket.relayed.length, 1)
  assert.equal(subbotSocket.sent.length + subbotSocket.relayed.length, 0)
})

test('anti-view-once: solo una instancia republica o avisa', async () => {
  const chatId = nextGroup()
  groupControlsV9.setAntiViewOnce(chatId, true)
  const message = {
    key: { remoteJid: chatId, fromMe: false, id: 'VO-1', participant: senderJid },
    message: { viewOnceMessage: { message: { conversation: 'sin media extraíble' } } },
  }
  const mainSocket = fakeSocket(mainJid)
  const subbotSocket = fakeSocket(subbotJid)

  assert.equal(await handleAntiViewOnce(mainSocket, structuredClone(message)), true)
  assert.equal(await handleAntiViewOnce(subbotSocket, structuredClone(message)), true)
  assert.equal(mainSocket.sent.length, 1)
  assert.equal(subbotSocket.sent.length, 0)
})

test('moderación: una sola advertencia y un solo conteo entre instancias', async () => {
  const chatId = nextGroup()
  economy.setGroupPolicy(chatId, 'antiLink', true)
  const participants = [{ id: senderJid }, { id: mainJid, admin: 'admin' }]
  const message = textMessage(chatId, 'MOD-1', 'mira https://example.com')
  const mainSocket = fakeSocket(mainJid, participants)
  const subbotSocket = fakeSocket(subbotJid, participants)

  assert.equal(await moderateIncomingV2(mainSocket, structuredClone(message)), true)
  assert.equal(await moderateIncomingV2(subbotSocket, structuredClone(message)), true)
  assert.equal(mainSocket.sent.length, 2, 'borrado + advertencia')
  assert.equal(subbotSocket.sent.length, 0)
})

test('kick-sticker: una sola expulsión entre instancias', async () => {
  const chatId = nextGroup()
  const waSha = Buffer.from('kick-hash').toString('base64')
  economy.db.prepare(`
    INSERT INTO global_sticker_actions(action, wa_sha256, content_sha256, file_path, updated_by, updated_at)
    VALUES('kick', ?, NULL, NULL, ?, ?)
    ON CONFLICT(action) DO UPDATE SET wa_sha256 = excluded.wa_sha256
  `).run(waSha, senderJid, Date.now())
  const message = {
    key: { remoteJid: chatId, fromMe: false, id: 'KICK-1', participant: senderJid },
    message: {
      stickerMessage: {
        fileSha256: Buffer.from('kick-hash'),
        contextInfo: { participant: targetJid },
      },
    },
  }
  const mainSocket = fakeSocket(mainJid)
  const subbotSocket = fakeSocket(subbotJid)

  assert.equal(await handleKickSticker(mainSocket, structuredClone(message)), true)
  assert.equal(await handleKickSticker(subbotSocket, structuredClone(message)), true)
  assert.equal(mainSocket.removed.length, 1)
  assert.equal(mainSocket.sent.length, 1)
  assert.equal(subbotSocket.removed.length, 0)
  assert.equal(subbotSocket.sent.length, 0)
})

test('interacción automática: una sola reacción entre instancias', async () => {
  const chatId = nextGroup()
  await settings.setReactionMode('emoji')
  const originalRandom = Math.random
  const rolls = [0, 0, 0.99, 0.99]
  Math.random = () => rolls.shift() ?? 0.99
  try {
    const message = textMessage(chatId, 'AUTO-1', 'hola')
    const mainSocket = fakeSocket(mainJid)
    const subbotSocket = fakeSocket(subbotJid)
    assert.equal(await maybeHumanInteraction(mainSocket, structuredClone(message)), true)
    assert.equal(await maybeHumanInteraction(subbotSocket, structuredClone(message)), false)
    assert.equal(mainSocket.sent.length, 1)
    assert.equal(subbotSocket.sent.length, 0)
  } finally {
    Math.random = originalRandom
    await settings.setReactionMode('mixed')
  }
})

test('chat libre/automático e interacción humana comparten ámbito', async () => {
  const chatId = nextGroup()
  // Simula que el chat libre del principal ya reclamó la respuesta automática.
  assert.equal(claimGroupMessage({
    scope: 'automatic-response',
    chatJid: chatId,
    messageId: 'AUTO-2',
    ownerInstance: 'main',
  }), true)
  const socket = fakeSocket(subbotJid)
  assert.equal(await maybeHumanInteraction(socket, textMessage(chatId, 'AUTO-2', 'hola')), false)
  assert.equal(socket.sent.length, 0)
})
