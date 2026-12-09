import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { downloadMessageMedia } from '../utils/message.js'
import {
  COOKIE_NETWORKS,
  cookieFilePath,
  validateCookieContent,
  type CookieNetwork,
} from '../services/local-downloads/cookies.js'

const MAX_COOKIE_FILE_BYTES = 1024 * 1024

function isCookieNetwork(value: string): value is CookieNetwork {
  return (COOKIE_NETWORKS as readonly string[]).includes(value)
}

async function cookies(ctx: LegacyCompatibleCommandContext) {
  // Doble guarda: el router ya aplica `staffOnly: true` (isBotStaff =
  // dueño o admin del bot según settings.isBotAdmin; los admins de GRUPO
  // NO son bot staff), y el handler lo vuelve a comprobar por si el
  // comando se invocara por otra vía.
  if (!ctx.isOwner && !ctx.isBotStaff) {
    throw new Error('Solo el dueño del bot y sus administradores pueden subir cookies.')
  }

  const raw = (ctx.args[0] ?? '').trim().toLowerCase()
  if (!raw) {
    throw new Error(
      `Uso: ${ctx.prefix}cookies <red> adjuntando el archivo de cookies o respondiendo a él.\nRedes: ${COOKIE_NETWORKS.join(', ')}`,
    )
  }
  if (!isCookieNetwork(raw)) {
    throw new Error(`Red desconocida: "${raw}". Redes permitidas: ${COOKIE_NETWORKS.join(', ')}.`)
  }
  const network = raw

  // downloadMessageMedia() acepta el documento del mensaje mismo o del
  // mensaje citado (mismo patrón que apkbuild en developer-v7.ts).
  const media = await downloadMessageMedia(ctx.message)
  if (!media) {
    throw new Error(`Adjunta el archivo de cookies o responde a él con *${ctx.prefix}cookies ${network}*.`)
  }
  if (media.kind !== 'document') {
    throw new Error('El archivo debe ser un documento (cookies.txt en formato Netscape), no una imagen, video ni sticker.')
  }
  if (media.buffer.length > MAX_COOKIE_FILE_BYTES) {
    throw new Error('El archivo de cookies es demasiado grande (máx. 1 MB).')
  }

  // validateCookieContent() es la misma validación que validateCookieFile()
  // pero sobre el buffer recibido, sin pasar por un archivo temporal.
  const validation = validateCookieContent(media.buffer.toString('utf8'))
  if (!validation.valid) {
    throw new Error(`Archivo de cookies inválido: ${validation.reason ?? 'formato no reconocido.'} Sube un archivo Netscape válido (exportado del navegador).`)
  }

  // Una sola fuente de verdad: exactamente la ruta que leen los módulos
  // de descarga local (cookieFilePath). Modo 0600, también al sobrescribir.
  const target = cookieFilePath(network)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, media.buffer, { mode: 0o600 })
  await chmod(target, 0o600).catch(() => undefined)

  await ctx.reply(
    [
      '🍪 *COOKIES GUARDADAS*',
      '━━━━━━━━━━━━━━',
      `🌐 Red: *${network}*`,
      `✅ Cookies válidas: *${validation.entries}*`,
      `📁 Guardadas para las descargas locales de ${network}.`,
      'Las descargas de esa red ya pueden usarlas.',
    ].join('\n'),
  )
}

export const cookiesCommands: BotCommand[] = [
  {
    name: 'cookies',
    aliases: [],
    category: 'tools',
    description: 'Guarda el archivo de cookies de una red para las descargas locales. Solo dueño y admins del bot.',
    usage: 'cookies <youtube|tiktok|instagram|x|facebook> (adjuntando el archivo o respondiendo a él)',
    staffOnly: true,
    handler: cookies,
  },
]
