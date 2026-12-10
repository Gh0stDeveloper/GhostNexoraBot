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

async function buildStickerMessage(socket: WASocket, entry: ReactionStickerEntry): Promise<Record<string, unknown> | null> {
  if (entry.kind === 'webp') {
    const row = economy.db.prepare('SELECT file_path AS filePath FROM global_stickers WHERE id = ?').get(entry.id) as { filePath?: string } | undefined
    if (!row?.filePath) return null
    const buffer = await readFile(row.filePath).catch(() => null)
    if (!buffer?.length) return null
    const b = await baileys()
    const prepare = pick(b, 'prepareWAMessageMedia')
    const prepared = await prepare({ sticker: buffer }, { upload: (socket as any).waUploadToServer })
    return (prepared?.stickerMessage ?? null) as Record<string, unknown> | null
  }
  const row = economy.db.prepare('SELECT payload_json AS payloadJson FROM global_premium_stickers WHERE id = ?').get(entry.id) as { payloadJson?: string } | undefined
  if (!row?.payloadJson) return null
  const payload = JSON.parse(row.payloadJson) as SerializedPremiumSticker
  return deserializeSticker(payload) as Record<string, unknown>
}

/**
 * Pega un sticker como reacción al mensaje (messageAssociation tipo 11).
 * Devuelve true si la reacción se envió; false si algo falló (el llamador
 * cae al emoji). Nunca lanza.
 */
export async function sendStickerReaction(socket: WASocket, message: WAMessage, entry: ReactionStickerEntry): Promise<boolean> {
  const chatId = message.key.remoteJid
  if (!chatId?.endsWith('@g.us') || !message.key.id) return false
  try {
    const stickerMessage = await buildStickerMessage(socket, entry)
    if (!stickerMessage) return false
    const payload = {
      messageContextInfo: {
        messageAssociation: {
          associationType: 11,
          parentMessageKey: {
            id: message.key.id,
            participant: message.key.participant ?? message.key.remoteJid,
            remoteJid: message.key.remoteJid,
            addressingMode: 'lid',
            fromMe: false,
          },
        },
      },
      stickerMessage,
    }
    await relayWhatsAppMessage(socket, chatId, payload)
    return true
  } catch (error) {
    console.log('[sticker-reaction] no pude reaccionar con sticker:', (error as Error)?.message ?? error)
    return false
  }
}

/**
 * Intenta una reacción con sticker sacando el siguiente de la bolsa
 * barajada. Solo en grupos. Devuelve false si no hay stickers en la
 * biblioteca o si el envío falló, para que el llamador use el emoji.
 */
export async function maybeSendStickerReaction(socket: WASocket, message: WAMessage): Promise<boolean> {
  const chatId = message.key.remoteJid
  if (!chatId?.endsWith('@g.us') || message.key.fromMe) return false
  try {
    const pool = listReactionPool()
    if (!pool.length) return false
    const entry = getQueue().next(pool)
    if (!entry) return false
    return await sendStickerReaction(socket, message, entry)
  } catch (error) {
    console.log('[sticker-reaction] no pude reaccionar con sticker:', (error as Error)?.message ?? error)
    return false
  }
}
