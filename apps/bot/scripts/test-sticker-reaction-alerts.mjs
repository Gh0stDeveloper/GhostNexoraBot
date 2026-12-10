import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// La economía se instancia al importar los servicios: se contiene en un
// DATA_DIR temporal para no tocar la DB real.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'sticker-alert-test-'))

const { STICKER_REACTION_CHANCE } = await import('../dist/services/human-behavior-v8.js')
const { relayStickerReaction, sendStickerReaction } = await import('../dist/services/sticker-reaction.js')
const {
  createStickerReactionAlerts,
  reportStickerReactionFailure,
  shouldAlertStickerFailure,
  stickerFailureKey,
  STICKER_REACTION_ALERT_WINDOW_MS,
} = await import('../dist/services/sticker-reaction-alerts.js')

const groupMessage = {
  key: {
    remoteJid: '120363123456789@g.us',
    id: 'ABC123',
    participant: '521234567890@s.whatsapp.net',
  },
}
const webpEntry = { kind: 'webp', id: 1 }

test('la constante de sticker es 0.8 (4 de cada 5 reacciones)', () => {
  assert.equal(STICKER_REACTION_CHANCE, 0.8)
})

test('sendStickerReaction con socket que lanza en relay devuelve la razón del fallo', async () => {
  const failingSocket = {
    relayMessage: async () => {
      throw new Error('relay boom')
    },
  }
  const result = await sendStickerReaction(failingSocket, groupMessage, webpEntry, {
    buildStickerMessage: async () => ({ ok: true, stickerMessage: { fake: true } }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'relay-fallo: relay boom')
  assert.deepEqual(result.entry, webpEntry)

  const okSocket = { relayMessage: async () => ({ key: { id: 'XYZ' } }) }
  const okResult = await sendStickerReaction(okSocket, groupMessage, webpEntry, {
    buildStickerMessage: async () => ({ ok: true, stickerMessage: { fake: true } }),
  })
  assert.deepEqual(okResult, { ok: true, entry: webpEntry })
})

test('relayStickerReaction fuera de grupo no intenta nada', async () => {
  const socket = { relayMessage: async () => { throw new Error('no debería llamarse') } }
  const result = await relayStickerReaction(socket, { key: { remoteJid: '123@s.whatsapp.net', id: 'X' } }, {})
  assert.deepEqual(result, { ok: false, error: 'no-es-grupo' })
})

test('throttle: un segundo fallo igual dentro de la ventana no manda otro DM', async () => {
  const sent = []
  const socket = { sendMessage: async (jid, content) => { sent.push({ jid, content }) } }
  const ownerJid = '521000000001@s.whatsapp.net'
  const failure = { error: 'relay-fallo: boom', entry: webpEntry, chatId: '120363123456789@g.us' }

  assert.equal(await reportStickerReactionFailure(socket, ownerJid, failure), true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].jid, ownerJid)
  assert.match(sent[0].content.text, /relay-fallo: boom/)

  // Mismo error dentro de la hora: no se manda otro DM.
  assert.equal(await reportStickerReactionFailure(socket, ownerJid, failure), false)
  assert.equal(sent.length, 1)

  // Error distinto: sí se avisa (es otro problema).
  assert.equal(await reportStickerReactionFailure(socket, ownerJid, { ...failure, error: 'sticker-lottie-json-invalido: x' }), true)
  assert.equal(sent.length, 2)

  // Sin dueño: no se manda nada ni se rompe.
  assert.equal(await reportStickerReactionFailure(socket, undefined, failure), false)
  assert.equal(sent.length, 2)
})

test('shouldAlertStickerFailure respeta la ventana de 1 hora', () => {
  const hour = STICKER_REACTION_ALERT_WINDOW_MS
  assert.equal(STICKER_REACTION_ALERT_WINDOW_MS, 60 * 60 * 1000)
  assert.equal(shouldAlertStickerFailure(null, 1000), true)
  assert.equal(shouldAlertStickerFailure(undefined, 1000), true)
  assert.equal(shouldAlertStickerFailure(1000, 1000 + 59 * 60 * 1000), false)
  assert.equal(shouldAlertStickerFailure(1000, 1000 + hour), true)
  assert.equal(shouldAlertStickerFailure(1000, 1000 + 2 * hour), true)
})

test('stickerFailureKey toma la primera línea y el throttle es por error distinto', () => {
  assert.equal(stickerFailureKey('relay-fallo: boom\ndetalle'), 'relay-fallo: boom')
  assert.notEqual(stickerFailureKey('relay-fallo: a'), stickerFailureKey('sticker-lottie-json-invalido: b'))

  const db = new DatabaseSync(':memory:')
  const alerts = createStickerReactionAlerts(db)
  assert.equal(alerts.shouldAlert('dueño@x', 'relay-fallo: a', 1000), true)
  alerts.markAlerted('dueño@x', 'relay-fallo: a', 1000)
  assert.equal(alerts.shouldAlert('dueño@x', 'relay-fallo: a', 1000 + 30 * 60 * 1000), false)
  assert.equal(alerts.shouldAlert('dueño@x', 'otro-error', 1000 + 30 * 60 * 1000), true)
  assert.equal(alerts.shouldAlert('dueño@x', 'relay-fallo: a', 1000 + 61 * 60 * 1000), true)
  db.close()
})
