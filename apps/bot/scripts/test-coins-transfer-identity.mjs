import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Estado temporal aislado, igual que el resto de smoke tests del bot.
const testRoot = mkdtempSync(join(tmpdir(), 'coins-transfer-identity-test-'))
process.env.DATA_DIR = join(testRoot, 'data')
process.env.SESSION_DIR = join(testRoot, 'session')
process.env.OWNER_NUMBERS = '5215500000001'
process.env.PREFIX = '.'
process.env.LOG_LEVEL = 'fatal'

const { economy } = await import('../dist/services/economy.js')
const { registerIdentity, resolveKnownPhoneJid, resolveStoredIdentity } = await import('../dist/services/identity.js')
const { canonicalizeTarget, resolveTarget } = await import('../dist/utils/target.js')

const groupJid = '1203630000000001@g.us'
const receiverPhone = '5215512345678@s.whatsapp.net'
const receiverLid = '123456789012345@lid'

function ctxWith(participants, extra = {}) {
  return {
    isGroup: true,
    chatId: groupJid,
    args: [],
    message: {},
    socket: { groupMetadata: async () => ({ participants }) },
    ...extra,
  }
}

test('mención @lid llega a la cartera telefónica conocida, no a una fantasma', async () => {
  // El receptor escribió antes: el bot ya conoce LID -> número real.
  registerIdentity(groupJid, [receiverLid, receiverPhone], receiverPhone)
  const before = economy.balance(receiverPhone).wallet

  // Metadatos del grupo solo-LID (WhatsApp oculta el número).
  const ctx = ctxWith([{ id: receiverLid, lid: receiverLid }])
  const target = await canonicalizeTarget(ctx, receiverLid)
  assert.equal(target, receiverPhone)
  assert.equal(resolveStoredIdentity(receiverLid), receiverPhone)

  const senderPhone = '5215500000001@s.whatsapp.net'
  economy.db.prepare('UPDATE economy_users SET wallet = wallet + 1000 WHERE user_jid = ?').run(senderPhone)
  economy.transfer(senderPhone, target, 100)
  assert.equal(economy.balance(receiverPhone).wallet, before + 100)
})

test('respuesta a mensaje @lid y registro solo-LID no degradan el número', async () => {
  const ctx = ctxWith([{ id: receiverLid, lid: receiverLid }], {
    message: { message: { extendedTextMessage: { contextInfo: { participant: receiverLid } } } },
  })
  assert.equal(await resolveTarget(ctx), receiverPhone)
  // rememberGroupMembers/registerIdentity con solo LID tampoco degrada.
  assert.equal(registerIdentity(groupJid, [receiverLid], receiverLid), receiverPhone)
  assert.equal(resolveStoredIdentity(receiverLid), receiverPhone)
})

test('número de 10 dígitos y variantes 52/521 resuelven a la cuenta conocida', async () => {
  assert.equal(resolveKnownPhoneJid('5512345678'), receiverPhone)
  assert.equal(resolveKnownPhoneJid('525512345678'), receiverPhone)
  assert.equal(resolveKnownPhoneJid('5215512345678'), receiverPhone)
  const ctx = ctxWith([], { args: ['5512345678'] })
  assert.equal(await resolveTarget(ctx), receiverPhone)
  // Sin coincidencia conocida no se crea cuenta fantasma con 10 dígitos.
  assert.equal(resolveKnownPhoneJid('5599999999'), '')
})

test('fusión LID->PN sin fila canónica previa no duplica saldo', () => {
  const lid = '987654321098765@lid'
  const phone = '5215598765432@s.whatsapp.net'
  economy.balance(lid)
  economy.db.prepare('UPDATE economy_users SET wallet = wallet + 50 WHERE user_jid = ?').run(lid)
  const lidBalance = economy.balance(lid).wallet
  registerIdentity(groupJid, [lid, phone], phone)
  assert.equal(economy.balance(phone).wallet, lidBalance)
  const rows = economy.db.prepare('SELECT user_jid FROM economy_users WHERE user_jid IN (?, ?)').all(lid, phone)
  assert.deepEqual(rows.map((r) => r.user_jid), [phone])
})
