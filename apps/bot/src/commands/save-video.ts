import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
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
// `utils/welcome-video.mp4`, para no alimentar ese snippet.

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// En el VPS el build vive en apps/bot/dist/commands, así que el archivo
// queda en /opt/ghost-nexora-bot/apps/bot/dist/utils/welcome-video.mp4.
export const WELCOME_VIDEO_PATH = path.join(__dirname, '..', 'utils', 'welcome-video.mp4')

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
