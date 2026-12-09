import { jidNormalizedUser } from 'baileys'
import { config } from '../config.js'
import { settings } from '../core/settings.js'
import { logger } from '../utils/logger.js'

/**
 * Auto-leave de grupos no autorizados (bot principal).
 *
 * Cuando agregan al bot a un grupo que no está en la lista de grupos
 * autorizados (settings.authorizedGroups), el bot avisa en el grupo,
 * avisa al dueño por privado y se sale solo. Los grupos donde el bot
 * YA está no disparan el evento 'add', así que no necesitan estar en
 * la lista. Los sub-bots no usan este servicio.
 */

/** Superficie mínima del socket que necesita el auto-leave. */
export interface AutoLeaveSocket {
  user?: { id?: string | null; lid?: string | null } | null
  sendMessage(jid: string, content: { text: string }): Promise<unknown>
  groupMetadata(jid: string): Promise<{ subject?: string }>
  groupLeave(jid: string): Promise<void>
}

export interface AutoLeaveUpdate {
  id: string
  author?: string
  participants: Array<{ id?: string | null; phoneNumber?: string | null; lid?: string | null }>
  action: string
}

function ownJids(socket: AutoLeaveSocket) {
  const values = [socket.user?.id, socket.user?.lid].filter((value): value is string => Boolean(value))
  const normalized = new Set<string>()
  for (const value of values) {
    normalized.add(value)
    try { normalized.add(jidNormalizedUser(value)) } catch { /* JID sin formato esperado */ }
  }
  return normalized
}

export function isBotAmongParticipants(socket: AutoLeaveSocket, participants: AutoLeaveUpdate['participants']) {
  const own = ownJids(socket)
  if (!own.size) return false
  for (const participant of participants) {
    for (const value of [participant.id, participant.phoneNumber, participant.lid]) {
      if (!value) continue
      if (own.has(value)) return true
      try { if (own.has(jidNormalizedUser(value))) return true } catch { /* JID sin formato esperado */ }
    }
  }
  return false
}

function digitsOf(jid: string) {
  return jid.split('@')[0] ?? ''
}

/**
 * Aplica el auto-leave si el bot fue agregado a un grupo no autorizado.
 * Devuelve true si el bot se salió (o lo intentó). Nunca lanza: cada
 * paso es best-effort y la salida ocurre aunque los avisos fallen.
 */
export async function enforceAuthorizedGroup(socket: AutoLeaveSocket, update: AutoLeaveUpdate): Promise<boolean> {
  if (update.action !== 'add') return false
  if (!isBotAmongParticipants(socket, update.participants)) return false
  if (settings.isGroupAuthorized(update.id)) return false

  const groupName = await socket.groupMetadata(update.id)
    .then((metadata) => metadata.subject || update.id)
    .catch(() => update.id)
  const addedBy = update.author ? `+${digitsOf(update.author)}` : null

  await socket.sendMessage(update.id, {
    text: `👋 Hola, soy ${settings.botDisplayName}. Este grupo no está autorizado, así que me retiro. Si el dueño quiere agregarme, debe autorizar el grupo primero.`,
  }).catch(() => undefined)

  const owner = config.owners[0]
  if (owner) {
    await socket.sendMessage(`${owner}@s.whatsapp.net`, {
      text: [
        '🚪 *AUTO-LEAVE* · Me agregaron a un grupo no autorizado y me salí.',
        '',
        `👥 Grupo: ${groupName}`,
        ...(addedBy ? [`👤 Agregado por: ${addedBy}`] : []),
        `🆔 ${update.id}`,
        '',
        `Para autorizarlo: ${settings.prefix}autogrupo add`,
      ].join('\n'),
    }).catch(() => undefined)
  }

  try {
    await socket.groupLeave(update.id)
  } catch (error) {
    logger.warn({ error, groupId: update.id }, 'auto-leave: no se pudo salir del grupo no autorizado')
  }
  return true
}
