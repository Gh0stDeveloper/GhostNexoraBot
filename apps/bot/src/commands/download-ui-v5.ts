import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { getMediaInfo } from '../services/downloader.js'
import { createDownloadProgress } from '../services/progress.js'
import { recordSubbotDownload } from '../services/subbot-metrics.js'
import { downloadFromUrl as downloadFacebookFromUrl } from '../services/local-downloads/facebook.js'

function bytes(value: number) {
  return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(2)} GB` : `${(value / 1024 / 1024).toFixed(1)} MB`
}

function url(input: string) {
  try {
    const parsed = new URL(input)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error()
    return parsed.toString()
  } catch { throw new Error('Indica una URL válida.') }
}

async function facebook(ctx: LegacyCompatibleCommandContext) {
  const source = url(ctx.args[0] ?? '')
  const progress = await createDownloadProgress(ctx, 'Facebook · video')
  const info = await getMediaInfo(source, 'facebook').catch(() => undefined)
  // Descarga local (Fase 1: services/local-downloads/facebook.ts, port del
  // script facebook.py de Pedro). Sin API: yt-dlp con --impersonate chrome
  // y cookies de cookies/facebook/cookies.txt cuando existen, en tempDir;
  // envío y borrado en `finally` (send-then-delete). Si Facebook pide
  // inicio de sesión o verificación, el error clasificado lo dice y pide
  // las cookies (.cookies facebook).
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ghostnexora-local-fb-'))
  try {
    await progress.update('downloading', 'Preparando y descargando el contenido…')
    const result = await downloadFacebookFromUrl(source, tempDir)
    const file = result.files.find((item) => item.kind === 'video') ?? result.files[0]
    if (!file) throw new Error('Facebook no produjo archivos para este enlace.')
    await progress.update('sending', `${bytes(file.size)} · enviando a WhatsApp`)
    const caption = [
      '📘 *FACEBOOK · VIDEO*',
      '━━━━━━━━━━━━━━',
      info?.title ? `🎬 Título: *${info.title}*` : '',
      info?.uploader ? `👤 Autor: *${info.uploader}*` : '',
      info?.views !== undefined ? `👁️ Vistas: *${info.views.toLocaleString('es-MX')}*` : '',
      `📦 Peso: *${bytes(file.size)}*`,
    ].filter(Boolean).join('\n')
    await ctx.socket.sendMessage(ctx.chatId, { video: { url: file.filePath }, mimetype: 'video/mp4', caption }, { quoted: ctx.message })
    recordSubbotDownload(ctx.instanceId, file.size)
    await progress.update('done', `${bytes(file.size)} enviados correctamente.`)
  } finally { await rm(tempDir, { recursive: true, force: true }).catch(() => undefined) }
}

export const downloadUiV5Commands: BotCommand[] = [
  { name: 'facebook', aliases: ['fb'], category: 'downloads', description: 'Descarga videos públicos de Facebook.', usage: 'facebook <url>', handler: facebook },
]
