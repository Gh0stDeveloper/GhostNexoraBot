import type { WAMessage, WASocket } from 'baileys'
import { config } from '../config.js'
import { settings } from '../core/settings.js'
import { getMessageText } from '../utils/message.js'
import { maybeSendHumanSticker } from './human-stickers.js'
import { premiumStickersV18 } from './premium-stickers-v18.js'
import { HUMAN_RULES, pickHumanReply } from './human-responses-v8.js'
import { maybeSendStickerReaction } from './sticker-reaction.js'
import { mainOwnerJid, reportStickerReactionFailure } from './sticker-reaction-alerts.js'

const REPLY_CHANCE = 0.20
const DIRECT_REPLY_CHANCE = 0.55
const GENERAL_REACTION_CHANCE = 0.35
const MATCHED_REACTION_CHANCE = 0.78
// Probabilidad de que, cuando el bot decide reaccionar, la reacción sea un
// sticker pegado al mensaje (de la biblioteca de .botsticker / premium) en
// vez de un emoji. 0.8 = 4 de cada 5 reacciones son sticker. Nunca manda
// ambas en un mensaje.
export const STICKER_REACTION_CHANCE = 0.8

const reactionRules: Array<{ test: RegExp; emojis: string[] }> = [
  { test: /\b(hola|buenas|buenos dias|buenas tardes|buenas noches)\b/i, emojis: ['👋', '😊', '✨'] },
  { test: /\b(jaja+|xd+|lol|lmao|me rio|😂|🤣)\b/i, emojis: ['😂', '🤣', '😭'] },
  { test: /\b(gracias|thank you|ty|agradecido)\b/i, emojis: ['❤️', '👍', '😊'] },
  { test: /\b(felicidades|felicidades|gan[eé]|victoria|ganamos|campeon)\b/i, emojis: ['🎉', '🔥', '👏'] },
  { test: /\b(triste|lloro|llorando|😭|depre)\b/i, emojis: ['😢', '❤️', '🫂'] },
  { test: /\b(enojado|enojo|molesto|rabia|furioso)\b/i, emojis: ['😡', '💀', '😮‍💨'] },
  { test: /\b(que\?|como\?|por que\?|porque\?|no entiendo|wtf|qué)\b/i, emojis: ['🤔', '👀', '😮'] },
  { test: /\b(amor|te quiero|te amo|crush|lindo|bonita|guapo)\b/i, emojis: ['❤️', '🥰', '😍'] },
  { test: /\b(ouch|dolor|me pegue|me golpee|au)\b/i, emojis: ['😬', '😭', '🫂'] },
  { test: /\b(fuego|epico|god|basado|brutal|increible|increíble)\b/i, emojis: ['🔥', '💯', '⚡'] },
]
const fallbackEmojis = ['👍', '😂', '❤️', '🔥', '👀', '🤔', '😮', '👏', '✨', '💀', '😭', '🥰']

function matchingRules(text: string) { return HUMAN_RULES.filter((rule) => rule.pattern.test(text)) }
function pickReaction(text: string) {
  const rule = reactionRules.find((item) => item.test.test(text))
  const pool = rule?.emojis ?? fallbackEmojis
  return pool[Math.floor(Math.random() * pool.length)] ?? '👍'
}

async function maybeReactToMessage(socket: WASocket, message: WAMessage, text: string, matched: boolean, ownerJid?: string) {
  const chance = matched ? MATCHED_REACTION_CHANCE : GENERAL_REACTION_CHANCE
  if (Math.random() > chance) return false
  // Solo en grupos: la reacción con sticker va pegada al mensaje y usa la
  // biblioteca de .botsticker / premium. Si no hay stickers, se cae al
  // emoji de siempre sin avisar. Si HABÍA sticker y falló, se avisa al
  // dueño por DM (con throttle) y también se cae al emoji.
  if (Math.random() <= STICKER_REACTION_CHANCE) {
    const attempt = await maybeSendStickerReaction(socket, message)
    if (attempt.attempted && attempt.ok) return true
    if (attempt.attempted && !attempt.ok) {
      void reportStickerReactionFailure(socket, ownerJid, {
        error: attempt.error,
        entry: attempt.entry,
        chatId: message.key.remoteJid,
      }).catch(() => undefined)
    }
  }
  const emoji = pickReaction(text)
  await socket.sendMessage(message.key.remoteJid!, { react: { text: emoji, key: message.key } }).catch(() => undefined)
  return true
}

async function maybeConfiguredSticker(socket: WASocket, message: WAMessage) {
  // Premium/Lottie first so a matching trigger is not eclipsed by the small
  // random chance of the legacy WebP library. At most one sticker is sent.
  if (await premiumStickersV18.maybeSend(socket, message)) return true
  return maybeSendHumanSticker(socket, message)
}

export async function maybeHumanInteraction(socket: WASocket, message: WAMessage, opts?: { ownerJid?: string }) {
  if (!config.autoReact || message.key.fromMe || !message.key.remoteJid) return false
  const text = getMessageText(message).trim()
  if (!text || text.startsWith(config.defaultPrefix)) return maybeConfiguredSticker(socket, message)

  // Dueño de la instancia para avisarle por DM si un sticker falla:
  // el que pasa el llamador (dueño del sub-bot) o, por defecto, el dueño
  // del bot principal.
  const ownerJid = opts?.ownerJid ?? mainOwnerJid()
  const matches = matchingRules(text)
  const reacted = await maybeReactToMessage(socket, message, text, matches.length > 0, ownerJid)

  if (settings.automaticResponsesEnabled && matches.length) {
    const rule = matches[Math.floor(Math.random() * matches.length)]!
    const direct = /como se llama|cómo se llama|tu nombre|nombre del bot|quien eres|quién eres/i.test(rule.pattern.source)
    const chance = direct ? DIRECT_REPLY_CHANCE : REPLY_CHANCE
    if (Math.random() <= chance) {
      await socket.sendMessage(message.key.remoteJid, { text: pickHumanReply(rule) }, { quoted: message }).catch(() => undefined)
      return true
    }
  }
  const sticker = await maybeConfiguredSticker(socket, message)
  return reacted || sticker
}

export function clearHumanBehaviorState(_chatId?: string) {
  // Compatibilidad: no existe estado temporal ni cooldown por chat.
}
