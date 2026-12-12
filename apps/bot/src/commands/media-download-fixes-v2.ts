import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { sendCarousel, sendInteractiveCard } from '../services/interactive.js'
import { downloadLempiMedia, searchLempiPinterest, type LempiDownloadedMedia } from '../services/lempi-api.js'
import { recordSubbotDownload } from '../services/subbot-metrics.js'
import { downloadFromUrl as downloadInstagramFromUrl } from '../services/local-downloads/instagram.js'
import {
  listInstagramProfileVideos,
  searchInstagramProfilesByName,
  type ProfileSearchResult,
  type ProfileVideo,
} from '../services/local-downloads/search.js'
import type { LocalDownloadedFile } from '../services/local-downloads/shared.js'
import { likeeCommands } from './likee.js'
import { teraboxCommands } from './terabox.js'

const IG_TOKEN_TTL_MS = 30 * 60_000
const MAX_RESULTS = 8

// Patrón de tokens copiado de tiktok-v15.ts (Map en memoria, TTL 30 min):
// el video elegido en el carrusel se guarda por token y se descarga con
// .igdl <token>. Tokens `ig_` + 16 hex del sha256 de la URL.
type CachedInstagramVideo = {
  url: string
  title: string
  thumbnail?: string
  duration?: number
  expiresAt: number
}

const instagramVideos = new Map<string, CachedInstagramVideo>()

function rememberInstagramVideo(item: ProfileVideo) {
  const token = `ig_${createHash('sha256').update(item.url).digest('hex').slice(0, 16)}`
  instagramVideos.set(token, {
    url: item.url,
    title: item.title || 'Publicación de Instagram',
    thumbnail: item.thumbnailUrl,
    duration: item.duration,
    expiresAt: Date.now() + IG_TOKEN_TTL_MS,
  })
  return token
}

function getInstagramVideo(token: string) {
  const row = instagramVideos.get(token.trim())
  if (!row || row.expiresAt <= Date.now()) {
    instagramVideos.delete(token.trim())
    throw new Error('Ese resultado de Instagram expiró. Repite la búsqueda o abre otra vez el perfil.')
  }
  return row
}

function requireUrl(value: string, usage: string) {
  const source = value.trim()
  if (!source || !/^https?:\/\//i.test(source)) throw new Error(usage)
  try {
    const url = new URL(source)
    const host = url.hostname.toLowerCase()
    if (!(host === 'instagram.com' || host.endsWith('.instagram.com'))) throw new Error('La URL indicada no pertenece a Instagram.')
  } catch (error) {
    if (error instanceof Error && /Instagram/.test(error.message)) throw error
    throw new Error(usage)
  }
  return source
}

function requireText(ctx: LegacyCompatibleCommandContext, usage: string) {
  const value = ctx.argText.trim()
  if (value.length < 2) throw new Error(usage)
  return value.slice(0, 500)
}

function formatBytes(value: number) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`
  return `${(value / 1024 ** 2).toFixed(1)} MB`
}

function duration(value?: number) {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  const seconds = Math.floor(value)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

async function sendDownloadedMedia(ctx: LegacyCompatibleCommandContext, result: LocalDownloadedFile, label: string, quoted = true) {
  const caption = `📥 *${label}*\n━━━━━━━━━━━━━━\n📦 ${formatBytes(result.size)}\n👻 Ghost Nexora Bot`

  if (result.kind === 'image') {
    await ctx.socket.sendMessage(ctx.chatId, { image: { url: result.filePath }, caption }, quoted ? { quoted: ctx.message } : undefined)
    return
  }
  if (result.kind === 'video') {
    await ctx.socket.sendMessage(ctx.chatId, { video: { url: result.filePath }, mimetype: 'video/mp4', caption }, quoted ? { quoted: ctx.message } : undefined)
    return
  }
  if (result.kind === 'audio') {
    await ctx.socket.sendMessage(ctx.chatId, { audio: { url: result.filePath }, mimetype: 'audio/mpeg', ptt: false }, quoted ? { quoted: ctx.message } : undefined)
    return
  }

  await ctx.socket.sendMessage(ctx.chatId, {
    document: { url: result.filePath },
    fileName: result.fileName,
    caption,
  }, quoted ? { quoted: ctx.message } : undefined)
}

type AlbumImageFile = { filePath: string; size: number }

// Tope de imágenes por álbum de WhatsApp (el cliente oficial agrupa hasta
// 30 medios por envío en lote). Pinterest manda 12 y un carrusel de
// Instagram trae ~20 como máximo, así que el corte es solo defensivo: si
// alguna ruta devuelve más, se parte en álbumes sucesivos en vez de soltar
// imágenes sueltas una por una (riesgo de que parezca spam).
const MAX_ALBUM_IMAGES = 30

// Envía 2+ imágenes como álbum(es) de WhatsApp: primero el mensaje padre
// `{ album: { expectedImageCount } }` y después cada imagen con
// `albumParentKey` apuntando al padre, para que WhatsApp las agrupe en un
// solo álbum. Caption y quoted solo en la primera imagen del primer álbum.
async function sendImageAlbum(
  ctx: LegacyCompatibleCommandContext,
  files: AlbumImageFile[],
  caption: string,
  albumError: string,
) {
  // Reparto parejo entre álbumes para que nunca sobre una imagen suelta
  // (31 imágenes -> 16 + 15, no 30 + 1).
  const albumCount = Math.ceil(files.length / MAX_ALBUM_IMAGES)
  const chunkSize = Math.ceil(files.length / albumCount)
  for (let start = 0; start < files.length; start += chunkSize) {
    const chunk = files.slice(start, start + chunkSize)
    const parent = await ctx.socket.sendMessage(ctx.chatId, {
      album: { expectedImageCount: chunk.length },
    })
    if (!parent?.key) throw new Error(albumError)

    await Promise.all(chunk.map((file, index) => ctx.socket.sendMessage(ctx.chatId, {
      image: { url: file.filePath },
      caption: start === 0 && index === 0 ? caption : undefined,
      albumParentKey: parent.key,
    }, { quoted: start === 0 && index === 0 ? ctx.message : undefined })))
  }
}

export async function sendPinterestAlbum(ctx: LegacyCompatibleCommandContext, files: LempiDownloadedMedia[], totalFound: number) {
  if (!files.length) throw new Error('No se pudo descargar ninguna imagen de Pinterest.')

  if (files.length === 1) {
    await ctx.socket.sendMessage(ctx.chatId, {
      image: { url: files[0]!.filePath },
      caption: `📥 *PINTEREST*\n━━━━━━━━━━━━━━\n🖼️ Resultados: *${totalFound}*\n📏 Peso: *${formatBytes(files[0]!.size)}*\n👻 Ghost Nexora Bot`,
    }, { quoted: ctx.message })
    return
  }

  await sendImageAlbum(
    ctx,
    files,
    `📥 *PINTEREST*\n━━━━━━━━━━━━━━\n🖼️ Resultados: *${totalFound}*\n📤 Enviadas: *${files.length}*\n👻 Ghost Nexora Bot`,
    'No se pudo crear el álbum de Pinterest.',
  )
}

// Envío de una publicación de Instagram ya descargada. Con 2+ imágenes
// (carrusel/galería, también .igimg) van en UN álbum de WhatsApp, como
// Pinterest, en vez de una por una (parece spam). Una sola imagen, videos
// y audios se envían como siempre; en carruseles mixtos el álbum lleva
// solo las imágenes y los videos/audios van sueltos después.
export async function sendInstagramMedia(ctx: LegacyCompatibleCommandContext, files: LocalDownloadedFile[]) {
  const images = files.filter((file) => file.kind === 'image')
  if (images.length < 2) {
    for (const [index, file] of files.entries()) await sendDownloadedMedia(ctx, file, 'INSTAGRAM', index === 0)
    return
  }

  const totalSize = images.reduce((total, file) => total + file.size, 0)
  await sendImageAlbum(
    ctx,
    images,
    ctx.t('instagram.albumCaption', { count: images.length, size: formatBytes(totalSize) }),
    'No se pudo crear el álbum de Instagram.',
  )
  for (const file of files) {
    if (file.kind !== 'image') await sendDownloadedMedia(ctx, file, 'INSTAGRAM', false)
  }
}

async function runPinterest(ctx: LegacyCompatibleCommandContext) {
  const query = requireText(ctx, `Uso: ${ctx.prefix}pinterest <búsqueda>`)
  let results
  try {
    results = await searchLempiPinterest(query, 12)
  } catch {
    throw new Error('No se pudo completar la búsqueda de Pinterest en este momento.')
  }
  const candidates = results
    .map((item, index) => item.download ? { url: item.download, baseName: `pinterest-${index + 1}` } : null)
    .filter((item): item is { url: string; baseName: string } => Boolean(item))
    .slice(0, 12)

  if (!candidates.length) throw new Error('No encontré imágenes para esa búsqueda.')

  await ctx.reply(`📥 *PINTEREST*\n━━━━━━━━━━━━━━\n⬇️ Descargando ${candidates.length} imágenes...`)

  const settled = await Promise.allSettled(candidates.map((item) => downloadLempiMedia(item.url, {
    kind: 'image',
    baseName: item.baseName,
  })))
  const files = settled
    .filter((item): item is PromiseFulfilledResult<LempiDownloadedMedia> => item.status === 'fulfilled')
    .map((item) => item.value)

  try {
    await sendPinterestAlbum(ctx, files, candidates.length)
    recordSubbotDownload(ctx.instanceId, files.reduce((total, file) => total + file.size, 0))
  } finally {
    await Promise.all(files.map((file) => file.cleanup()))
  }
}

async function runInstagramDownload(ctx: LegacyCompatibleCommandContext, source: string, imagesOnly: boolean) {
  const sourceUrl = requireUrl(source, `Uso: ${ctx.prefix}${imagesOnly ? 'igimg' : 'ig'} <url de Instagram>`)
  await ctx.reply('📥 *INSTAGRAM*\n━━━━━━━━━━━━━━\n⬇️ Preparando la descarga...')

  // Descarga local (Fase 1: services/local-downloads/instagram.ts). Sin
  // Lempi: reel/post/story en tempDir, envío y borrado en `finally`
  // (send-then-delete). Con imagesOnly (.igimg) solo se envían imágenes.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ghostnexora-local-ig-'))
  try {
    const result = await downloadInstagramFromUrl(sourceUrl, tempDir)
    let files = result.files
    if (imagesOnly) {
      files = files.filter((file) => file.kind === 'image')
      if (!files.length) throw new Error('No encontré imágenes en esa publicación de Instagram.')
    }
    await sendInstagramMedia(ctx, files)
    recordSubbotDownload(ctx.instanceId, files.reduce((total, file) => total + file.size, 0))
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function searchInstagramProfiles(ctx: LegacyCompatibleCommandContext, query: string) {
  let profiles: ProfileSearchResult[]
  try {
    profiles = await searchInstagramProfilesByName(query, MAX_RESULTS)
  } catch (error) {
    // search.ts ya explica el motivo (normalmente faltan las cookies).
    throw new Error(error instanceof Error ? error.message : 'No se pudo completar la búsqueda de perfiles en este momento.')
  }
  if (!profiles.length) throw new Error('No encontré perfiles de Instagram para esa búsqueda.')
  await sendCarousel(ctx.socket, ctx.chatId, ctx.message, {
    title: '👤 INSTAGRAM · PERFILES',
    body: `Perfiles relacionados con: ${query}`,
    footer: 'Ghost Nexora Bot · Instagram',
    cards: profiles.slice(0, MAX_RESULTS).map((profile, index) => ({
      title: `#${index + 1} · @${profile.username}`.slice(0, 80),
      body: profile.nickname?.slice(0, 130) ?? 'Perfil público de Instagram',
      imageUrl: profile.avatarUrl,
      buttons: [{ type: 'reply' as const, text: 'Ver perfil', id: `${ctx.prefix}ig profile @${profile.username}` }],
    })),
  })
}

async function showInstagramVideos(ctx: LegacyCompatibleCommandContext, username: string) {
  let feed: ProfileVideo[]
  try {
    feed = await listInstagramProfileVideos(username, MAX_RESULTS)
  } catch (error) {
    // listInstagramProfileVideos ya explica el motivo (normalmente faltan
    // las cookies); si el perfil no tiene nada público, no se rompe el
    // flujo: la tarjeta del perfil ya se mostró.
    await ctx.reply(error instanceof Error ? error.message : 'No se pudieron listar las publicaciones de ese perfil.')
    return
  }
  if (!feed.length) return
  const unique = [...new Map(feed.map((item) => [item.url, item])).values()].slice(0, MAX_RESULTS)
  await sendCarousel(ctx.socket, ctx.chatId, ctx.message, {
    title: `🎬 @${username} · PUBLICACIONES`,
    body: `Publicaciones públicas de @${username} en orden`,
    footer: 'Ghost Nexora Bot · Instagram',
    cards: unique.map((item, index) => {
      const token = rememberInstagramVideo(item)
      return {
        title: `#${index + 1} · Instagram`.slice(0, 80),
        body: [
          item.title?.slice(0, 90) || 'Publicación de Instagram',
          item.duration !== undefined ? `Duración: ${duration(item.duration)}` : '',
        ].filter(Boolean).join('\n').slice(0, 135),
        imageUrl: item.thumbnailUrl,
        buttons: [{ type: 'reply' as const, text: 'Seleccionar', id: `${ctx.prefix}igselect ${token}` }],
      }
    }),
  })
}

async function runInstagramProfile(ctx: LegacyCompatibleCommandContext, input: string) {
  // Sin Lempi: el perfil se resuelve buscando por nombre y tomando la
  // coincidencia exacta de username (igual que TikTok en tiktok-v15.ts).
  // La tarjeta ya no trae bio, seguidores, seguidos, nº de posts,
  // verificado ni privado: topsearch no los devuelve (ver WIRING-NOTES.md).
  // Acepta también la URL del perfil (instagram.com/<usuario>/).
  const rawTarget = input.trim().replace(/^@/, '')
  const urlMatch = /instagram\.com\/([^/?#]+)/i.exec(rawTarget)
  const target = urlMatch?.[1] ? decodeURIComponent(urlMatch[1]) : rawTarget
  if (!target) throw new Error(`Uso: ${ctx.prefix}ig profile <usuario>`)
  let profiles: ProfileSearchResult[]
  try {
    profiles = await searchInstagramProfilesByName(target, MAX_RESULTS)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : 'No se pudo obtener ese perfil de Instagram en este momento.')
  }
  const profile = profiles.find((item) => item.username.toLowerCase() === target.toLowerCase())
  if (!profile) throw new Error(`No encontré el perfil @${target} en Instagram. Revisa el nombre o usa ${ctx.prefix}ig profiles <nombre>.`)
  await sendInteractiveCard(ctx.socket, ctx.chatId, ctx.message, {
    title: profile.nickname ? `${profile.nickname} · @${profile.username}`.slice(0, 80) : `@${profile.username}`,
    body: `@${profile.username}`,
    footer: 'Ghost Nexora Bot · Instagram',
    imageUrl: profile.avatarUrl,
  })

  // Paso que faltaba: listar las publicaciones del perfil en orden,
  // espejando showProfile() -> showVideos() de TikTok.
  await showInstagramVideos(ctx, profile.username)
}

async function selectInstagramVideo(ctx: LegacyCompatibleCommandContext) {
  const token = ctx.args[0] ?? ''
  if (!token) throw new Error(`Usa primero ${ctx.prefix}ig profile <usuario> o ${ctx.prefix}ig profiles <nombre>.`)
  const item = getInstagramVideo(token)
  await sendInteractiveCard(ctx.socket, ctx.chatId, ctx.message, {
    title: '📸 Instagram',
    body: [
      item.title.slice(0, 220),
      item.duration !== undefined ? `Duración: ${duration(item.duration)}` : '',
    ].filter(Boolean).join('\n'),
    footer: 'Ghost Nexora Bot · Instagram',
    imageUrl: item.thumbnail,
    buttons: [{ type: 'reply', text: '⬇️ Descargar', id: `${ctx.prefix}igdl ${token}` }],
  })
}

async function downloadSelectedInstagram(ctx: LegacyCompatibleCommandContext) {
  const tokenOrUrl = ctx.args[0] ?? ''
  if (!tokenOrUrl) throw new Error(`Uso: ${ctx.prefix}igdl <resultado>`)
  if (/^https?:\/\//i.test(tokenOrUrl)) {
    await runInstagramDownload(ctx, tokenOrUrl, false)
    return
  }
  const item = getInstagramVideo(tokenOrUrl)
  await runInstagramDownload(ctx, item.url, false)
}

async function instagram(ctx: LegacyCompatibleCommandContext) {
  const action = (ctx.args[0] ?? '').toLowerCase()
  if (['profile', 'perfil', 'user', 'usuario', 'stalk'].includes(action)) {
    await runInstagramProfile(ctx, ctx.args.slice(1).join(' '))
    return
  }
  if (['profiles', 'perfiles', 'users', 'usuarios'].includes(action)) {
    const query = ctx.args.slice(1).join(' ').trim()
    if (query.length < 2) throw new Error(`Uso: ${ctx.prefix}ig profiles <nombre>`)
    await searchInstagramProfiles(ctx, query)
    return
  }
  await runInstagramDownload(ctx, ctx.argText.trim(), false)
}

export const mediaDownloadFixCommands: BotCommand[] = [
  {
    name: 'ig',
    aliases: [],
    category: 'downloads',
    description: 'Descarga contenido de Instagram desde una URL.',
    usage: 'ig <url>',
    handler: instagram,
  },
  {
    name: 'igimg',
    aliases: ['instagramimg', 'instagramimages', 'igimages'],
    category: 'downloads',
    description: 'Descarga imágenes de una publicación de Instagram.',
    usage: 'igimg <url>',
    async handler(ctx) {
      await runInstagramDownload(ctx, ctx.argText.trim(), true)
    },
  },
  {
    name: 'igselect',
    aliases: [],
    category: 'downloads',
    description: 'Abre una publicación de Instagram seleccionada antes de descargarla.',
    handler: selectInstagramVideo,
  },
  {
    name: 'igdl',
    aliases: ['instadl', 'instagramdl'],
    category: 'downloads',
    description: 'Descarga una publicación de Instagram seleccionada.',
    usage: 'igdl <resultado>',
    handler: downloadSelectedInstagram,
  },
  {
    name: 'pinterest',
    aliases: ['pin', 'pinterestimg', 'pinterestimages'],
    category: 'downloads',
    description: 'Busca imágenes de Pinterest y las entrega como álbum.',
    usage: 'pinterest <búsqueda>',
    async handler(ctx) {
      await runPinterest(ctx)
    },
  },
  ...likeeCommands,
  ...teraboxCommands,
]
