import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { config } from '../config.js'
import { downloadMessageMedia, type DownloadedMedia } from '../utils/message.js'

// .guardarvideo — guarda en disco un vídeo enviado por WhatsApp y responde
// con la ruta absoluta donde quedó guardado. Solo dueño y admins del bot
// (staffOnly, igual que .code/.cookies).
//
// NO publica estados ni envía el vídeo a ningún lado: solo guardar +
// responder con la ruta. Pedro lo usará para probar la bienvenida con
// vídeo desde .code (el vídeo se envía una vez con código, leyéndolo
// desde disco), así que la ruta es fija y estable.
//
// La ruta es DEDICADA y distinta de `utils/video.mp4`: esa es la que lee
// su snippet CrashUI y queda PROHIBIDA. Aquí se usa
// `welcome-video.mp4` dentro del data dir, para no alimentar ese snippet.
//
// POR QUÉ NO `dist/utils/`: el servicio systemd del VPS
// (`systemd/ghost-nexora-bot.service`) tiene `ProtectSystem=strict` con
// `ReadWritePaths=/var/lib/ghost-nexora-bot` (STATE_DIR). El proceso del
// bot ve todo el sistema de archivos en solo lectura salvo el state dir,
// así que guardar en `/opt/ghost-nexora-bot/apps/bot/dist/utils/` falla
// con `EROFS: read-only file system`. Por eso el vídeo va al data dir
// (`config.dataDir`, `DATA_DIR`, por defecto `./data`; el instalador lo
// pone en `${STATE_DIR}/data` = `/var/lib/ghost-nexora-bot/data` en el
// VPS), que SÍ es escribible bajo ProtectSystem=strict — igual que las
// cookies en `/var/lib/ghost-nexora-bot/cookies/<red>/cookies.txt`.

// En el VPS queda en /var/lib/ghost-nexora-bot/data/welcome-video.mp4.
export const WELCOME_VIDEO_PATH = path.join(config.dataDir, 'welcome-video.mp4')

export async function resolveSaveVideoInput(
  ctx: LegacyCompatibleCommandContext,
  download: (message: LegacyCompatibleCommandContext['message']) => Promise<DownloadedMedia | null> = downloadMessageMedia,
): Promise<DownloadedMedia> {
  const media = await download(ctx.message)
  if (!media || media.kind !== 'video') {
    throw new Error(
      `Responde a un vídeo con ${ctx.prefix}guardarvideo o envía un vídeo con ese texto como caption.`,
    )
  }
  return media
}

export async function saveVideoFile(
  media: DownloadedMedia,
  targetPath: string = WELCOME_VIDEO_PATH,
): Promise<{ path: string; bytes: number }> {
  await mkdir(path.dirname(targetPath), { recursive: true })
  await writeFile(targetPath, media.buffer)
  return { path: targetPath, bytes: media.buffer.length }
}

async function guardarVideo(ctx: LegacyCompatibleCommandContext) {
  // Doble guarda: el router ya aplica `staffOnly: true` y el handler lo
  // vuelve a comprobar por si el comando se invocara por otra vía.
  if (!ctx.isOwner && !ctx.isBotStaff) {
    throw new Error('Solo el dueño del bot y sus administradores pueden guardar vídeos.')
  }
  const media = await resolveSaveVideoInput(ctx)
  const { path: savedPath, bytes } = await saveVideoFile(media)
  await ctx.reply(`✅ Vídeo guardado en:\n${savedPath}\n(${bytes} bytes)`)
}

export const saveVideoCommands: BotCommand[] = [
  {
    name: 'guardarvideo',
    aliases: [],
    category: 'owner',
    description: 'Guarda un vídeo en disco y responde con la ruta. Responde a un vídeo o envíalo con el comando como caption.',
    usage: 'guardarvideo',
    staffOnly: true,
    discoverable: false,
    handler: guardarVideo,
  },
]
