import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { reactionStickerCount } from '../services/sticker-reaction.js'

// Modo de reacciones del bot (global, como la biblioteca de .botsticker y
// como .autorespuestas): un solo valor en settings.json, así que activar
// un modo desactiva automáticamente el otro. 'mixed' es el valor inicial
// (sorteo actual: 80% sticker, 20% emoji) antes de usar ninguno de los
// dos comandos. Solo dueño y admins del bot (staffOnly, igual que
// .botsticker).
//
// - .reaccionemoji: solo emojis, siempre disponible.
// - .reaccionsticker: solo stickers; no se activa si la biblioteca está
//   vacía (mismo pool que la reacción con sticker: global_stickers +
//   global_premium_stickers).

async function status(ctx: LegacyCompatibleCommandContext) {
  const mode = ctx.settings.reactionMode
  await ctx.reply(ctx.t('reactionMode.status', {
    mode: ctx.t(`reactionMode.mode.${mode}`),
    emojiCommand: `${ctx.prefix}reaccionemoji`,
    stickerCommand: `${ctx.prefix}reaccionsticker`,
  }))
}

async function activateEmoji(ctx: LegacyCompatibleCommandContext) {
  const action = (ctx.args[0] ?? '').toLowerCase()
  if (['status', 'estado'].includes(action)) return status(ctx)
  if (action) throw new Error(ctx.t('reactionMode.usage', { command: `${ctx.prefix}reaccionemoji` }))
  await ctx.settings.setReactionMode('emoji')
  await ctx.reply(ctx.t('reactionMode.emoji.activated'))
}

async function activateSticker(ctx: LegacyCompatibleCommandContext) {
  const action = (ctx.args[0] ?? '').toLowerCase()
  if (['status', 'estado'].includes(action)) return status(ctx)
  if (action) throw new Error(ctx.t('reactionMode.usage', { command: `${ctx.prefix}reaccionsticker` }))
  if (reactionStickerCount() === 0) {
    await ctx.reply(ctx.t('reactionMode.sticker.empty', { command: `${ctx.prefix}botsticker add` }))
    return
  }
  await ctx.settings.setReactionMode('sticker')
  await ctx.reply(ctx.t('reactionMode.sticker.activated'))
}

export const reactionModeCommands: BotCommand[] = [
  {
    name: 'reaccionemoji',
    aliases: ['reaccionemojis', 'emojireactions'],
    category: 'owner',
    staffOnly: true,
    description: 'Activa las reacciones solo con emojis y desactiva las de stickers.',
    usage: 'reaccionemoji [status]',
    handler: activateEmoji,
  },
  {
    name: 'reaccionsticker',
    aliases: ['reaccionstickers', 'stickerreactions'],
    category: 'owner',
    staffOnly: true,
    description: 'Activa las reacciones solo con stickers y desactiva las de emojis.',
    usage: 'reaccionsticker [status]',
    handler: activateSticker,
  },
]
