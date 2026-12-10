import type { DatabaseSync } from 'node:sqlite'
import type { WASocket } from 'baileys'
import { config } from '../config.js'
import { economy } from './economy.js'
import type { ReactionStickerEntry } from './sticker-reaction-queue.js'

// Aviso al dueño cuando un sticker NO se puede pegar como reacción.
//
// Pedro lo pidió así el 2026-12-10: no un log, sino un mensaje que se
// MANDA. El aviso va por MENSAJE PRIVADO al dueño de la instancia, nunca
// en el grupo (no spamear a los miembros). Con throttle: como mucho 1
// aviso por hora por cada error distinto. Si el DM falla, se traga el
// error: nunca debe tumbar la reacción ni el mensaje. El fallback a emoji
// sigue igual cuando el sticker falla.

// Ventana de throttle: 1 aviso por hora por (dueño, error distinto).
export const STICKER_REACTION_ALERT_WINDOW_MS = 60 * 60 * 1000

/** Decisión pura: ¿toca avisar? `lastAlertAtMs` null = nunca se avisó. */
export function shouldAlertStickerFailure(
  lastAlertAtMs: number | null | undefined,
  nowMs: number,
  windowMs: number = STICKER_REACTION_ALERT_WINDOW_MS,
): boolean {
  if (lastAlertAtMs === null || lastAlertAtMs === undefined) return true
  return nowMs - lastAlertAtMs >= windowMs
}

/** Clave del error para el throttle: primera línea, recortada. */
export function stickerFailureKey(error: string): string {
  const first = (error || 'error-desconocido').split('\n')[0]?.trim() ?? ''
  return first.slice(0, 120) || 'error-desconocido'
}

/** JID del dueño del bot principal (primer OWNER_NUMBERS), si hay uno. */
export function mainOwnerJid(): string | undefined {
  const digits = config.owners[0]
  return digits ? `${digits}@s.whatsapp.net` : undefined
}

export class StickerReactionAlerts {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS sticker_reaction_alerts (
      owner_jid TEXT NOT NULL,
      error_key TEXT NOT NULL,
      last_alert_at INTEGER NOT NULL,
      PRIMARY KEY (owner_jid, error_key)
    )`)
  }

  lastAlertAt(ownerJid: string, errorKey: string): number | null {
    const row = this.db
      .prepare('SELECT last_alert_at AS lastAlertAt FROM sticker_reaction_alerts WHERE owner_jid = ? AND error_key = ?')
      .get(ownerJid, errorKey) as { lastAlertAt?: number } | undefined
    return row?.lastAlertAt ?? null
  }

  shouldAlert(ownerJid: string, errorKey: string, nowMs: number = Date.now()): boolean {
    return shouldAlertStickerFailure(this.lastAlertAt(ownerJid, errorKey), nowMs)
  }

  markAlerted(ownerJid: string, errorKey: string, nowMs: number = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO sticker_reaction_alerts (owner_jid, error_key, last_alert_at) VALUES (?, ?, ?)
         ON CONFLICT(owner_jid, error_key) DO UPDATE SET last_alert_at = excluded.last_alert_at`,
      )
      .run(ownerJid, errorKey, nowMs)
  }
}

export function createStickerReactionAlerts(db: DatabaseSync): StickerReactionAlerts {
  return new StickerReactionAlerts(db)
}

let alerts: StickerReactionAlerts | null = null
function getAlerts(): StickerReactionAlerts {
  if (!alerts) alerts = createStickerReactionAlerts(economy.db)
  return alerts
}

export interface StickerReactionFailure {
  error: string
  entry?: ReactionStickerEntry
  chatId?: string | null
}

function failureHint(error: string): string | undefined {
  const lower = error.toLowerCase()
  if (lower.includes('lottie') || lower.includes('islottie')) {
    return 'Pista: era un sticker Lottie — se manda como stickerMessage plano y quizá haya que envolverlo en lottieStickerMessage.'
  }
  if (lower.includes('lid') || lower.includes('association') || lower.includes('relay')) {
    return 'Pista: puede ser el addressingMode (se usa \'lid\') o el relay de la reacción.'
  }
  return undefined
}

/**
 * Avisa al dueño por DM que un sticker no se pudo pegar como reacción.
 * Devuelve true si el DM se envió. Nunca lanza. Si no hay dueño, si el
 * throttle dice que no toca, o si el DM falla, devuelve false en silencio.
 */
export async function reportStickerReactionFailure(
  socket: Pick<WASocket, 'sendMessage'>,
  ownerJid: string | undefined | null,
  failure: StickerReactionFailure,
): Promise<boolean> {
  if (!ownerJid) return false
  const key = stickerFailureKey(failure.error)
  const store = getAlerts()
  const now = Date.now()
  try {
    if (!store.shouldAlert(ownerJid, key, now)) return false
  } catch {
    return false
  }
  // Se marca ANTES de enviar: el aviso es como mucho 1 por hora por error,
  // aunque el DM falle. Así un fallo persistente no spamea intentos de DM.
  try {
    store.markAlerted(ownerJid, key, now)
  } catch {
    // Sigue: el DM es lo importante, el throttle es secundario.
  }
  const sticker = failure.entry ? `${failure.entry.kind}:${failure.entry.id}` : 'desconocido'
  const group = failure.chatId ? failure.chatId.replace('@g.us', '') : 'desconocido'
  const hint = failureHint(failure.error)
  const text = [
    '⚠️ *Reacción con sticker falló*',
    '',
    `Grupo: ${group}`,
    `Sticker: ${sticker}`,
    `Error: ${failure.error}`,
    ...(hint ? ['', hint] : []),
    '',
    'La reacción se hizo con emoji. Te aviso de nuevo como mucho 1 vez por hora por cada error distinto.',
  ].join('\n')
  try {
    await socket.sendMessage(ownerJid, { text })
    return true
  } catch (error) {
    console.log('[sticker-reaction] no pude avisar al dueño del fallo:', (error as Error)?.message ?? error)
    return false
  }
}
