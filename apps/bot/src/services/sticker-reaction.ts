import { readFile } from 'node:fs/promises'
import type { WAMessage, WASocket } from 'baileys'
import { relayWhatsAppMessage } from '../platform/whatsapp/raw-relay-transport.js'
import { economy } from './economy.js'
import { deserializeSticker, type SerializedPremiumSticker } from './premium-stickers-v18.js'
import { createStickerReactionQueue, type ReactionStickerEntry, type StickerReactionQueue } from './sticker-reaction-queue.js'

// Reacción automática con stickers.
//
// Cuando el bot decide reaccionar a un mensaje en un grupo, a veces en vez
// de un emoji pega un sticker de la biblioteca (.botsticker y premium) al
// mensaje, con el mismo mecanismo de reagfig: messageAssociation tipo 11
// (reacción) + stickerMessage, enviado con relayMessage.
//
// Los stickers de sonido crudo (audioStickerMessage) quedan fuera: su
// forma de cable no es un stickerMessage plano, así que no pueden pegarse
// como reacción con este payload.
//
// Cuando el sticker NO se puede pegar, las funciones devuelven la razón
// real del fallo en vez de un simple false: el llamador avisa al dueño
// de la instancia por DM (con throttle) y cae al emoji.

const _b: Record<string, any> = {}
async function baileys(): Promise<any> {
  if (!_b.ok) {
    Object.assign(_b, await import('baileys'))
    _b.ok = true
  }
  return _b
}
const pick = (b: any, k: string) => b[k] || (b.default && b.default[k])

let queue: StickerReactionQueue | null = null
function getQueue(): StickerReactionQueue {
  if (!queue) queue = createStickerReactionQueue(economy.db)
  return queue
}

function listReactionPool(): ReactionStickerEntry[] {
  const webp = economy.db.prepare('SELECT id FROM global_stickers ORDER BY id ASC').all() as Array<{ id: number }>
  const lottie = economy.db.prepare('SELECT id FROM global_premium_stickers ORDER BY id ASC').all() as Array<{ id: number }>
  return [
    ...webp.map((row) => ({ kind: 'webp' as const, id: row.id })),
    ...lottie.map((row) => ({ kind: 'lottie' as const, id: row.id })),
  ]
}

export function reactionStickerCount(): number {
  return listReactionPool().length
}

export type StickerReactionResult =
  | { ok: true; entry: ReactionStickerEntry }
  | { ok: false; error: string; entry: ReactionStickerEntry }

export type StickerReactionAttempt =
  | { attempted: false; reason: string }
  | { attempted: true; ok: true; entry: ReactionStickerEntry }
  | { attempted: true; ok: false; error: string; entry?: ReactionStickerEntry }

type BuiltSticker =
  | { ok: true; stickerMessage: Record<string, unknown> }
  | { ok: false; error: string }

async function buildStickerMessage(socket: WASocket, entry: ReactionStickerEntry): Promise<BuiltSticker> {
  if (entry.kind === 'webp') {
    const row = economy.db.prepare('SELECT file_path AS filePath FROM global_stickers WHERE id = ?').get(entry.id) as { filePath?: string } | undefined
    if (!row?.filePath) return { ok: false, error: 'sticker-sin-fila-db' }
    const buffer = await readFile(row.filePath).catch(() => null)
    if (!buffer?.length) return { ok: false, error: 'sticker-archivo-no-legible' }
    try {
      const b = await baileys()
      const prepare = pick(b, 'prepareWAMessageMedia')
      const prepared = await prepare({ sticker: buffer }, { upload: (socket as any).waUploadToServer })
      const stickerMessage = (prepared?.stickerMessage ?? null) as Record<string, unknown> | null
      if (!stickerMessage) return { ok: false, error: 'sticker-preparar-sin-mensaje' }
      return { ok: true, stickerMessage }
    } catch (error) {
      return { ok: false, error: `sticker-preparar-fallo: ${(error as Error)?.message ?? error}` }
    }
  }
  const row = economy.db.prepare('SELECT payload_json AS payloadJson FROM global_premium_stickers WHERE id = ?').get(entry.id) as { payloadJson?: string } | undefined
  if (!row?.payloadJson) return { ok: false, error: 'sticker-sin-fila-db' }
  try {
    const payload = JSON.parse(row.payloadJson) as SerializedPremiumSticker
    return { ok: true, stickerMessage: deserializeSticker(payload) as Record<string, unknown> }
  } catch (error) {
    const message = (error as Error)?.message ?? String(error)
    return { ok: false, error: message.includes('JSON') ? `sticker-lottie-json-invalido: ${message}` : `sticker-lottie-deserializar-fallo: ${message}` }
  }
}

/**
 * Arma el payload de la reacción con sticker, campo por campo igual al de
 * reagfig (payload de referencia de Pedro): messageAssociation tipo 11
 * (STICKER_ANNOTATION) + parentMessageKey del mensaje objetivo +
 * stickerMessage. Puro y testeable.
 *
 * - participant: el remitente del mensaje tal como llegó en key.participant
 *   (LID en grupos LID, PN en grupos PN), igual que el contextInfo.participant
 *   que usa reagfig. Solo si no hay participant se cae al remoteJid.
 * - addressingMode: el modo real del mensaje (key.addressingMode) o 'lid'.
 *   Ojo: el proto MessageKey NO tiene ese campo, así que Baileys lo descarta
 *   al codificar; va aquí para que el payload sea fiel al de referencia.
 * - fromMe: false siempre (el llamador nunca reacciona a mensajes propios).
 */
export function buildStickerReactionPayload(
  message: WAMessage,
  stickerMessage: Record<string, unknown>,
): Record<string, unknown> {
  return {
    messageContextInfo: {
      messageAssociation: {
        associationType: 11,
        parentMessageKey: {
          id: message.key.id,
          participant: message.key.participant ?? message.key.remoteJid,
          remoteJid: message.key.remoteJid,
          addressingMode: message.key.addressingMode ?? 'lid',
          fromMe: false,
        },
      },
    },
    stickerMessage,
  }
}

/**
 * Pega un stickerMessage ya construido como reacción al mensaje
 * (messageAssociation tipo 11). Devuelve la razón real si el relay falla.
 * Nunca lanza.
 *
 * OJO: relayMessage de Baileys EXIGE el 3er argumento (opciones): sin él
 * desestructura `undefined` y lanza TypeError antes de enviar nada. Por
 * eso aquí se pasa `{}` explícito, igual que reagfig y que el resto de
 * llamadores del repo. La reacción con sticker murió exactamente por
 * llamar sin ese `{}`: cada intento fallaba con
 * `relay-fallo: Cannot destructure property 'messageId' of 'undefined'`,
 * el bot caía al emoji y mandaba el sticker aparte como mensaje normal
 * (maybeConfiguredSticker), que es lo que Pedro vio.
 */
export async function relayStickerReaction(
  socket: WASocket,
  message: WAMessage,
  stickerMessage: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const chatId = message.key.remoteJid
  if (!chatId?.endsWith('@g.us') || !message.key.id) {
    return { ok: false, error: !chatId?.endsWith('@g.us') ? 'no-es-grupo' : 'sin-id-mensaje' }
  }
  try {
    const payload = buildStickerReactionPayload(message, stickerMessage)
    await relayWhatsAppMessage(socket, chatId, payload, {})
    return { ok: true }
  } catch (error) {
    return { ok: false, error: `relay-fallo: ${(error as Error)?.message ?? error}` }
  }
}

export interface SendStickerReactionDeps {
  buildStickerMessage?: (socket: WASocket, entry: ReactionStickerEntry) => Promise<BuiltSticker>
}

/**
 * Pega un sticker como reacción al mensaje (messageAssociation tipo 11).
 * Devuelve `{ ok: true }` si la reacción se envió, o `{ ok: false, error }`
 * con la razón real si algo falló (el llamador cae al emoji y avisa al
 * dueño). Nunca lanza. `deps` existe solo como seam para los tests.
 */
export async function sendStickerReaction(
  socket: WASocket,
  message: WAMessage,
  entry: ReactionStickerEntry,
  deps: SendStickerReactionDeps = {},
): Promise<StickerReactionResult> {
  const chatId = message.key.remoteJid
  if (!chatId?.endsWith('@g.us') || !message.key.id) {
    return { ok: false, error: !chatId?.endsWith('@g.us') ? 'no-es-grupo' : 'sin-id-mensaje', entry }
  }
  try {
    const build = deps.buildStickerMessage ?? buildStickerMessage
    const built = await build(socket, entry)
    if (!built.ok) {
      console.log('[sticker-reaction] no pude reaccionar con sticker:', built.error)
      return { ok: false, error: built.error, entry }
    }
    const sent = await relayStickerReaction(socket, message, built.stickerMessage)
    if (!sent.ok) {
      console.log('[sticker-reaction] no pude reaccionar con sticker:', sent.error)
      return { ok: false, error: sent.error, entry }
    }
    return { ok: true, entry }
  } catch (error) {
    const reason = `inesperado: ${(error as Error)?.message ?? error}`
    console.log('[sticker-reaction] no pude reaccionar con sticker:', reason)
    return { ok: false, error: reason, entry }
  }
}

/**
 * Intenta una reacción con sticker sacando el siguiente de la bolsa
 * barajada. Solo en grupos. `attempted: false` significa que ni siquiera
 * se intentó (no es grupo, mensaje propio, o no hay stickers): ahí el
 * llamador usa el emoji sin avisar nada. `attempted: true, ok: false`
 * trae la razón real del fallo para avisar al dueño.
 */
export async function maybeSendStickerReaction(socket: WASocket, message: WAMessage): Promise<StickerReactionAttempt> {
  const chatId = message.key.remoteJid
  if (!chatId?.endsWith('@g.us')) return { attempted: false, reason: 'no-es-grupo' }
  if (message.key.fromMe) return { attempted: false, reason: 'mensaje-propio' }
  try {
    const pool = listReactionPool()
    if (!pool.length) return { attempted: false, reason: 'sin-stickers' }
    const entry = getQueue().next(pool)
    if (!entry) return { attempted: false, reason: 'sin-entrada' }
    const result = await sendStickerReaction(socket, message, entry)
    return { attempted: true, ...result }
  } catch (error) {
    const reason = `inesperado: ${(error as Error)?.message ?? error}`
    console.log('[sticker-reaction] no pude reaccionar con sticker:', reason)
    return { attempted: true, ok: false, error: reason }
  }
}
