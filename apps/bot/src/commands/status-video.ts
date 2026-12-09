import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { downloadMessageMedia, getMessageText, type DownloadedMedia } from '../utils/message.js'

// .agregarvideo — publica un vídeo como estado de WhatsApp (status@broadcast).
// Solo dueño y admins del bot (staffOnly, igual que .code/.cookies): el estado
// se publica desde el número del bot y lo ven sus contactos.
//
// El vídeo sale del mensaje citado/respondido o de un vídeo adjunto en el
// mismo mensaje que trae el comando como caption. NO se usan rutas de
// archivo: el vídeo viaja en el propio mensaje, así que no hay ENOENT que
// valga. El texto opcional tras el comando es el caption del estado.
//
// PROHIBIDO: no se aceptan ni se generan campos de autor/música gigantes
// con caracteres repetidos. Los ejemplos que circulaban traían un author de
// ~200k-300k caracteres repetidos para crashear el WhatsApp de quien ve el
// estado; este comando solo manda vídeo + caption normal.

const MAX_CAPTION_CHARS = 1000

export function extractStatusCaption(ctx: LegacyCompatibleCommandContext): string {
  // Igual que extractCode en code.ts: el caption del vídeo o el texto del
  // mensaje trae el comando al inicio; se quita prefijo + nombre.
  const text = getMessageText(ctx.message)
  const withoutPrefix = text.slice(ctx.prefix.length).trimStart()
  const firstSpace = withoutPrefix.search(/\s/)
  if (firstSpace === -1) return ''
  return withoutPrefix.slice(firstSpace + 1).trim()
}

export async function resolveStatusVideoInput(
  ctx: LegacyCompatibleCommandContext,
  download: (message: LegacyCompatibleCommandContext['message']) => Promise<DownloadedMedia | null> = downloadMessageMedia,
): Promise<DownloadedMedia> {
  const media = await download(ctx.message)
  if (!media || media.kind !== 'video') {
    throw new Error(
      `Responde a un vídeo con ${ctx.prefix}agregarvideo [texto] o envía un vídeo con ese texto como caption.`,
    )
  }
  return media
}

export async function publishStatusVideo(
  ctx: LegacyCompatibleCommandContext,
  media: DownloadedMedia,
  caption: string,
): Promise<{ id?: string }> {
  const sent = (await ctx.socket.sendMessage('status@broadcast', {
    video: media.buffer,
    ...(caption ? { caption } : {}),
  })) as { key?: { id?: string } } | null | undefined
  return { id: sent?.key?.id }
}

async function agregarVideo(ctx: LegacyCompatibleCommandContext) {
  // Doble guarda: el router ya aplica `staffOnly: true` y el handler lo
  // vuelve a comprobar por si el comando se invocara por otra vía.
  if (!ctx.isOwner && !ctx.isBotStaff) {
    throw new Error('Solo el dueño del bot y sus administradores pueden publicar estados.')
  }
  const caption = extractStatusCaption(ctx)
  if (caption.length > MAX_CAPTION_CHARS) {
    throw new Error(`El texto del estado no puede pasar de ${MAX_CAPTION_CHARS} caracteres.`)
  }
  const media = await resolveStatusVideoInput(ctx)
  const { id } = await publishStatusVideo(ctx, media, caption)
  await ctx.reply(`✅ Vídeo publicado como estado.${id ? ` (id: ${id})` : ''}`)
}

export const statusVideoCommands: BotCommand[] = [
  {
    name: 'agregarvideo',
    aliases: ['statusvideo'],
    category: 'owner',
    description: 'Publica un vídeo como estado de WhatsApp. Responde a un vídeo o envíalo con el comando como caption.',
    usage: 'agregarvideo [texto del estado]',
    staffOnly: true,
    discoverable: false,
    handler: agregarVideo,
  },
]
