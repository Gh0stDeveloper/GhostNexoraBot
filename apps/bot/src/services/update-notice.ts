import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config.js'
import { translate } from '../i18n/index.js'
import { normalizeLocale, type LocaleCode } from '../i18n/types.js'
import { logger } from '../utils/logger.js'

export const UPDATE_NOTICE_FILENAME = 'update-notice.json'
export const UPDATE_STATUS_FILENAME = 'update-status.json'

/** El aviso se descarta si la actualización no deja un estado terminal en 2 h. */
const STALE_MARKER_MS = 2 * 60 * 60_000
/** Intentos de envío antes de soltar el marcador y no reintentarlo más. */
const MAX_SEND_ATTEMPTS = 2
const MAX_ERROR_CHARS = 300
const POLL_MS = 30_000

export type UpdateNoticeMarker = {
  schemaVersion: 1
  jobId: string
  chatId: string
  requestedBy: string
  locale: LocaleCode
  requestedAt: string
  attempts: number
}

type UpdateStatusFile = {
  jobId?: string | null
  stage?: string | null
  status?: string | null
  error?: string | null
  newSha?: string | null
  version?: string | null
  updatedAt?: number | null
}

/** Superficie mínima del socket que necesita el aviso: enviar un texto. */
export type UpdateNoticeSocket = {
  sendMessage: (jid: string, content: { text: string }) => Promise<unknown>
}

export type UpdateNoticeOutcome =
  | 'none'
  | 'pending'
  | 'sent'
  | 'retry'
  | 'dropped'
  | 'error'

export function updateNoticePath(dataDir: string = config.dataDir) {
  return path.join(dataDir, UPDATE_NOTICE_FILENAME)
}

export function updateStatusPath(dataDir: string = config.dataDir) {
  return path.join(dataDir, UPDATE_STATUS_FILENAME)
}

async function persistMarker(marker: UpdateNoticeMarker): Promise<void> {
  const file = updateNoticePath()
  await mkdir(config.dataDir, { recursive: true })
  // Escritura atómica: un marcador a medias nunca debe leerse en el arranque.
  const temp = `${file}.tmp-${process.pid}`
  await writeFile(temp, `${JSON.stringify(marker, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, file)
}

/**
 * Registra dónde avisar cuando termine la actualización. Vive en dataDir
 * (nunca en dist, que update.sh reconstruye) y sobrevive al reinicio del bot.
 * Debe llamarse ANTES de escribir el update-request: si falla, el comando
 * falla sin disparar la actualización.
 */
export async function writeUpdateNotice(input: {
  jobId: string
  chatId: string
  requestedBy: string
  locale: LocaleCode
  requestedAt?: string
}): Promise<UpdateNoticeMarker> {
  const marker: UpdateNoticeMarker = {
    schemaVersion: 1,
    jobId: input.jobId,
    chatId: input.chatId,
    requestedBy: input.requestedBy,
    locale: normalizeLocale(input.locale),
    requestedAt: input.requestedAt ?? new Date().toISOString(),
    attempts: 0,
  }
  await persistMarker(marker)
  return marker
}

export async function readUpdateNotice(): Promise<UpdateNoticeMarker | null> {
  const file = updateNoticePath()
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<UpdateNoticeMarker>
    if (parsed?.schemaVersion !== 1
      || typeof parsed.jobId !== 'string' || !parsed.jobId
      || typeof parsed.chatId !== 'string' || !parsed.chatId
      || typeof parsed.requestedBy !== 'string'
      || Number.isNaN(Date.parse(String(parsed.requestedAt ?? '')))) {
      throw new Error('invalid_update_notice_marker')
    }
    return {
      schemaVersion: 1,
      jobId: parsed.jobId,
      chatId: parsed.chatId,
      requestedBy: parsed.requestedBy,
      locale: normalizeLocale(parsed.locale),
      requestedAt: String(parsed.requestedAt),
      attempts: Number.isFinite(parsed.attempts) ? Math.max(0, Math.floor(Number(parsed.attempts))) : 0,
    }
  } catch (error) {
    logger.warn({ error }, 'invalid update notice marker; dropping it')
    await rm(file, { force: true }).catch(() => undefined)
    return null
  }
}

async function readUpdateStatus(): Promise<UpdateStatusFile | null> {
  const file = updateStatusPath()
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as UpdateStatusFile
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function buildNoticeText(locale: LocaleCode, status: UpdateStatusFile): string {
  const unknown = translate(locale, 'update.unknown')
  const stage = String(status.stage ?? '').trim() || unknown
  if (status.status === 'completed') {
    return translate(locale, 'update.notice.completed', {
      version: String(status.version ?? '').trim() || unknown,
      sha: String(status.newSha ?? '').trim().slice(0, 12) || unknown,
    })
  }
  if (status.status === 'cancelled') {
    return translate(locale, 'update.notice.cancelled', { stage })
  }
  const error = String(status.error ?? '').trim().slice(0, MAX_ERROR_CHARS)
  return translate(locale, 'update.notice.failed', {
    stage,
    error: error || translate(locale, 'update.notice.noDetail'),
  })
}

/**
 * Revisa el marcador pendiente y, si la actualización ya dejó un estado
 * terminal en update-status.json (lo escribe scripts/update-progress.mjs),
 * envía el aviso al chat registrado y borra el marcador: se envía una sola
 * vez, nunca en cada arranque.
 *
 * - Estado running/waiting o sin estado todavía: la actualización sigue en
 *   curso (o el runner aún no la recogió); se espera.
 * - Sin estado terminal tras 2 h: el marcador quedó huérfano (p. ej. el
 *   update-request falló antes de disparar el runner); se descarta y se
 *   registra, sin avisar de algo que nunca ocurrió.
 * - Si el envío falla: se reintenta una sola vez (el contador vive en el
 *   marcador, así sobrevive a reinicios); al segundo fallo se suelta el
 *   marcador y se registra. Nunca se reintenta en bucle.
 */
export async function deliverPendingUpdateNotice(socket: UpdateNoticeSocket): Promise<UpdateNoticeOutcome> {
  try {
    const file = updateNoticePath()
    if (!existsSync(file)) return 'none'
    const marker = await readUpdateNotice()
    if (!marker) return 'dropped'
    const status = await readUpdateStatus()
    const terminal = status?.jobId === marker.jobId
      && ['completed', 'failed', 'cancelled'].includes(String(status?.status ?? ''))
    if (terminal && status) {
      const text = buildNoticeText(marker.locale, status)
      try {
        await socket.sendMessage(marker.chatId, { text })
      } catch (error) {
        const attempts = marker.attempts + 1
        if (attempts >= MAX_SEND_ATTEMPTS) {
          logger.warn({ error, jobId: marker.jobId, chatId: marker.chatId }, 'update notice could not be delivered; dropping marker')
          await rm(file, { force: true }).catch(() => undefined)
          return 'dropped'
        }
        logger.warn({ error, jobId: marker.jobId, chatId: marker.chatId, attempts }, 'update notice delivery failed; will retry once')
        await persistMarker({ ...marker, attempts }).catch(() => undefined)
        return 'retry'
      }
      await rm(file, { force: true }).catch(() => undefined)
      logger.info({ jobId: marker.jobId, chatId: marker.chatId, status: status.status }, 'update notice delivered')
      return 'sent'
    }

    const ageMs = Date.now() - Date.parse(marker.requestedAt)
    if (ageMs > STALE_MARKER_MS) {
      logger.warn({ jobId: marker.jobId, ageMs, status: status?.status ?? null }, 'stale update notice without terminal status; dropping marker')
      await rm(file, { force: true }).catch(() => undefined)
      return 'dropped'
    }
    return 'pending'
  } catch (error) {
    logger.error({ error }, 'pending update notice check failed')
    return 'error'
  }
}

let watcherStarted = false

/**
 * Vigilancia del aviso pendiente. El chequeo inmediato cubre el arranque
 * tras un reinicio; el intervalo cubre el caso normal de update.sh, que
 * escribe `completed` en update-status.json DESPUÉS de reiniciar el bot y
 * pasar el healthcheck, así que en el arranque el estado suele ser aún
 * `running`. Sin socket (aún no conectado) no hace nada.
 */
export function startUpdateNoticeWatcher(getSocket: () => UpdateNoticeSocket | null) {
  if (watcherStarted) return
  watcherStarted = true
  const tick = () => {
    const socket = getSocket()
    if (!socket) return
    void deliverPendingUpdateNotice(socket)
  }
  tick()
  const timer = setInterval(tick, POLL_MS)
  timer.unref?.()
}
