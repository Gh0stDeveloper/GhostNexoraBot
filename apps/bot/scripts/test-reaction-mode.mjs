import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Los servicios se instancian al importar: se contienen en un DATA_DIR
// temporal para no tocar la DB ni el settings.json reales.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'reaction-mode-test-'))

const { settings } = await import('../dist/core/settings.js')
const { reactionPlan } = await import('../dist/services/human-behavior-v8.js')
const { reactionStickerCount } = await import('../dist/services/sticker-reaction.js')
const { globalStickers } = await import('../dist/services/human-stickers.js')
const { reactionModeCommands } = await import('../dist/commands/reaction-mode.js')
const { translate } = await import('../dist/i18n/index.js')

await settings.init()

const emojiCmd = reactionModeCommands.find((cmd) => cmd.name === 'reaccionemoji')
const stickerCmd = reactionModeCommands.find((cmd) => cmd.name === 'reaccionsticker')
assert.ok(emojiCmd, 'falta el comando reaccionemoji')
assert.ok(stickerCmd, 'falta el comando reaccionsticker')

function fakeCtx(cmd, args = []) {
  const replies = []
  return {
    ctx: {
      settings,
      t: (key, values) => translate('es', key, values),
      reply: async (text) => { replies.push(text) },
      prefix: '.',
      args,
    },
    replies,
  }
}

test('reactionPlan: mixto sortea sticker/emoji con caída al emoji', () => {
  assert.deepEqual(reactionPlan('mixed'), { stickerChance: 0.8, emojiFallback: true })
})

test('reactionPlan: emoji nunca intenta sticker; sticker nunca cae al emoji', () => {
  assert.deepEqual(reactionPlan('emoji'), { stickerChance: 0, emojiFallback: true })
  assert.deepEqual(reactionPlan('sticker'), { stickerChance: 1, emojiFallback: false })
})

test('el modo por defecto es mixto y persiste entre reinicios', async () => {
  assert.equal(settings.reactionMode, 'mixed')
  await settings.setReactionMode('sticker')
  assert.equal(settings.reactionMode, 'sticker')
  // Simula reinicio: se vuelve a leer settings.json del disco.
  await settings.init()
  assert.equal(settings.reactionMode, 'sticker')
  await settings.setReactionMode('emoji')
  await settings.init()
  assert.equal(settings.reactionMode, 'emoji')
})

test('un valor guardado inválido vuelve a mixto', async () => {
  const file = join(process.env.DATA_DIR, 'settings.json')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  parsed.reactionMode = 'nope'
  writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`)
  await settings.init()
  assert.equal(settings.reactionMode, 'mixed')
})

test('.reaccionsticker con la biblioteca vacía no activa nada', async () => {
  assert.equal(reactionStickerCount(), 0)
  const { ctx, replies } = fakeCtx(stickerCmd)
  await stickerCmd.handler(ctx)
  assert.equal(settings.reactionMode, 'mixed')
  assert.equal(replies.length, 1)
  assert.match(replies[0], /NO HAY STICKERS/)
  assert.match(replies[0], /\.botsticker add/)
})

test('.reaccionemoji activa y confirma que los stickers quedan off', async () => {
  const { ctx, replies } = fakeCtx(emojiCmd)
  await emojiCmd.handler(ctx)
  assert.equal(settings.reactionMode, 'emoji')
  assert.match(replies[0], /EMOJIS ACTIVADAS/)
  assert.match(replies[0], /stickers quedan \*desactivadas\*/)
})

test('.reaccionsticker activa con stickers y .reaccionemoji lo apaga (exclusión mutua)', async () => {
  await globalStickers.add(Buffer.from('fake-webp-bytes'), 'test')
  assert.equal(reactionStickerCount(), 1)
  const first = fakeCtx(stickerCmd)
  await stickerCmd.handler(first.ctx)
  assert.equal(settings.reactionMode, 'sticker')
  assert.match(first.replies[0], /STICKERS ACTIVADAS/)
  assert.match(first.replies[0], /emojis quedan \*desactivadas\*/)
  // Activar el otro modo apaga este: un solo valor, no hay estado mixto
  // entre medias.
  const second = fakeCtx(emojiCmd)
  await emojiCmd.handler(second.ctx)
  assert.equal(settings.reactionMode, 'emoji')
})

test('status muestra el modo actual', async () => {
  const { ctx, replies } = fakeCtx(emojiCmd, ['status'])
  await emojiCmd.handler(ctx)
  assert.equal(settings.reactionMode, 'emoji')
  assert.match(replies[0], /MODO DE REACCIONES/)
  assert.match(replies[0], /Solo emojis/)
})
