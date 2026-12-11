import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// La economía se instancia al importar los servicios: se contiene en un
// DATA_DIR temporal para no tocar la DB real.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'sticker-relay-test-'))

const { buildStickerReactionPayload, relayStickerReaction, sendStickerReaction } = await import(
  '../dist/services/sticker-reaction.js'
)
const { relayWhatsAppMessage } = await import('../dist/platform/whatsapp/raw-relay-transport.js')

// Socket falso FIEL a Baileys 7.0.0-rc14: su relayMessage desestructura el
// 3er parámetro SIN valor por defecto
// (`async (jid, message, { messageId, ... }) => {`). Llamarlo con 2
// argumentos lanza TypeError antes de enviar nada — exactamente lo que le
// pasaba a la reacción con sticker (el único llamador sin opciones del
// repo). Si alguien vuelve a llamar sin `{}`, estos tests lo cazan.
function baileysLikeSocket(captured) {
  return {
    relayMessage: async (jid, message, { messageId, participant }) => {
      captured.push({ jid, message, messageId, participant })
      return '3EB0FAKEID'
    },
  }
}

const stickerMessage = { url: 'https://example.invalid/sticker.webp', mimetype: 'image/webp' }

const lidMessage = {
  key: {
    remoteJid: '120363123456789@g.us',
    id: 'ABC123',
    participant: '123456789012345@lid',
    addressingMode: 'lid',
  },
}

test('el payload es campo por campo el de reagfig (grupo LID)', () => {
  assert.deepEqual(buildStickerReactionPayload(lidMessage, stickerMessage), {
    messageContextInfo: {
      messageAssociation: {
        associationType: 11,
        parentMessageKey: {
          id: 'ABC123',
          participant: '123456789012345@lid',
          remoteJid: '120363123456789@g.us',
          addressingMode: 'lid',
          fromMe: false,
        },
      },
    },
    stickerMessage,
  })
})

test('el payload respeta el modo PN cuando el mensaje es PN', () => {
  const pnMessage = {
    key: {
      remoteJid: '120363123456789@g.us',
      id: 'DEF456',
      participant: '521234567890@s.whatsapp.net',
      addressingMode: 'pn',
    },
  }
  const payload = buildStickerReactionPayload(pnMessage, stickerMessage)
  assert.equal(payload.messageContextInfo.messageAssociation.parentMessageKey.participant, '521234567890@s.whatsapp.net')
  assert.equal(payload.messageContextInfo.messageAssociation.parentMessageKey.addressingMode, 'pn')
  assert.equal(payload.messageContextInfo.messageAssociation.associationType, 11)
})

test('sin participant, el parent usa el remoteJid', () => {
  const payload = buildStickerReactionPayload(
    { key: { remoteJid: '120363123456789@g.us', id: 'GHI789' } },
    stickerMessage,
  )
  assert.equal(
    payload.messageContextInfo.messageAssociation.parentMessageKey.participant,
    '120363123456789@g.us',
  )
})

test('guardia de regresión: relayMessage de Baileys sin opciones lanza TypeError', async () => {
  const socket = baileysLikeSocket([])
  await assert.rejects(
    socket.relayMessage('120363123456789@g.us', { stickerMessage }),
    (error) => error instanceof TypeError && /Cannot destructure property 'messageId'/.test(error.message),
  )
  // Con `{}` no lanza: es lo que el fix pasa siempre.
  await socket.relayMessage('120363123456789@g.us', { stickerMessage }, {})
})

test('relayStickerReaction llama con opciones: la reacción sí sale', async () => {
  const captured = []
  const socket = baileysLikeSocket(captured)
  const result = await relayStickerReaction(socket, lidMessage, stickerMessage)
  assert.deepEqual(result, { ok: true })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].jid, '120363123456789@g.us')
  assert.equal(captured[0].message.messageContextInfo.messageAssociation.associationType, 11)
  assert.equal(captured[0].message.messageContextInfo.messageAssociation.parentMessageKey.id, 'ABC123')
  assert.equal(captured[0].message.stickerMessage, stickerMessage)
})

test('relayWhatsAppMessage sin opciones ya no rompe (default {})', async () => {
  const captured = []
  const socket = baileysLikeSocket(captured)
  await relayWhatsAppMessage(socket, '120363123456789@g.us', { stickerMessage })
  assert.equal(captured.length, 1)
})

test('relayStickerReaction devuelve la razón real si el relay falla', async () => {
  const failingSocket = {
    relayMessage: async () => {
      throw new Error('relay boom')
    },
  }
  const result = await relayStickerReaction(failingSocket, lidMessage, stickerMessage)
  assert.deepEqual(result, { ok: false, error: 'relay-fallo: relay boom' })
})

test('sendStickerReaction completa con socket fiel a Baileys', async () => {
  const captured = []
  const socket = baileysLikeSocket(captured)
  const entry = { kind: 'webp', id: 1 }
  const result = await sendStickerReaction(socket, lidMessage, entry, {
    buildStickerMessage: async () => ({ ok: true, stickerMessage }),
  })
  assert.deepEqual(result, { ok: true, entry })
  assert.equal(captured.length, 1)
})
