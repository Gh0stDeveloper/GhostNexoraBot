import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { sendCarousel, sendInteractiveCard } from '../services/interactive.js'
import { createDownloadProgress } from '../services/progress.js'
import { downloadFromUrl as downloadTikTokFromUrl } from '../services/local-downloads/tiktok.js'
import {
  listTikTokProfileVideos,
  searchTikTokProfilesByName,
  type ProfileSearchResult,
  type ProfileVideo,
} from '../services/local-downloads/search.js'
import { searchTikTokVideos, type TikTokVideoSearchResult } from '../services/tiktok-search.js'
import { recordSubbotDownload } from '../services/subbot-metrics.js'

const TOKEN_TTL_MS = 30 * 60_000
const MAX_RESULTS = 8

type CachedVideo = {
  url: string
  title: string
  username?: string
  thumbnail?: string
  duration?: number
  views?: number
  likes?: number
  expiresAt: number
}

const videos = new Map<string, CachedVideo>()

function compact(value?: number) {
  return value === undefined || !Number.isFinite(value)
    ? undefined
    : new Intl.NumberFormat('es-MX', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

function bytes(value: number) {
  return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(2)} GB` : `${(value / 1024 ** 2).toFixed(1)} MB`
}

function duration(value?: number) {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  const seconds = Math.floor(value)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function requireText(value: string, usage: string) {
  const text = value.trim()
  if (!text) throw new Error(usage)
  return text.slice(0, 180)
}

function isTikTokUrl(value: string) {
  try {
    const url = new URL(value)
    const host = url.hostname.toLowerCase()
    return ['http:', 'https:'].includes(url.protocol) && (host === 'tiktok.com' || host.endsWith('.tiktok.com'))
  } catch {
    return false
  }
}

function looksLikeUrl(value: string) {
  return /^https?:\/\//i.test(value.trim())
}

// ---------------------------------------------------------------------------
// RUTEO EXPLÍCITO (fix del bug de confusión enlace/búsqueda):
// un enlace de TikTok DESCARGA, el texto plano BUSCA. El enlace se detecta
// en CUALQUIER posición del texto pegado (con palabras alrededor, acortado
// vm/vt.tiktok.com, o sin esquema) y decide solo: ningún texto sin enlace
// llega a la descarga y ningún enlace llega a la búsqueda. El test del
// enlace va PRIMERO en tiktok() y es la única puerta a downloadTikTok().
// ---------------------------------------------------------------------------
const TIKTOK_LINK_PATTERN = /(?:https?:\/\/)?(?:www\.|m\.|vm\.|vt\.)?tiktok\.com\/[^\s]+/i

function extractTikTokLink(input: string): string | undefined {
  const match = TIKTOK_LINK_PATTERN.exec(input)
  if (!match) return undefined
  const raw = match[0]
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
}

// Miniatura de un vídeo, venga del feed local (ProfileVideo, con
// `thumbnailUrl?`) o del scraper del repo (TikTokVideoSearchResult, con
// `thumbnail?`). Un `in`-check directo no estrecha la unión: `thumbnailUrl`
// es opcional en ProfileVideo, así que la rama falsa seguiría incluyendo
// ProfileVideo y `item.thumbnail` no existiría ahí. Este guarda resuelve
// cada tipo por la propiedad que sí declara.
function thumbnailOf(item: ProfileVideo | TikTokVideoSearchResult): string | undefined {
  if ('thumbnailUrl' in item && item.thumbnailUrl) return item.thumbnailUrl
  return 'thumbnail' in item ? item.thumbnail : undefined
}

function remember(item: ProfileVideo | TikTokVideoSearchResult, username?: string) {
  const token = `tt_${createHash('sha256').update(item.url).digest('hex').slice(0, 16)}`
  videos.set(token, {
    url: item.url,
    title: item.title || (username ? `Video de @${username}` : 'Video de TikTok'),
    username: username ?? ('username' in item ? item.username : undefined),
    thumbnail: thumbnailOf(item),
    duration: 'duration' in item ? item.duration : undefined,
    views: 'views' in item ? item.views : undefined,
    likes: 'likes' in item ? item.likes : undefined,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  })
  return token
}

function getVideo(token: string) {
  const row = videos.get(token.trim())
  if (!row || row.expiresAt <= Date.now()) {
    videos.delete(token.trim())
    throw new Error('Ese resultado de TikTok expiró. Repite la búsqueda o abre otra vez el perfil.')
  }
  return row
}

async function downloadTikTok(ctx: LegacyCompatibleCommandContext, source: string, title?: string) {
  if (!isTikTokUrl(source)) throw new Error('La URL no pertenece a TikTok.')
  const progress = await createDownloadProgress(ctx, 'TikTok · video')
  await progress.update('downloading', title ? `Descargando: ${title.slice(0, 90)}` : 'Preparando y descargando el video…')
  // Descarga local (Fase 1: services/local-downloads/tiktok.ts). Sin Lempi:
  // video o post de fotos (imágenes + audio MP3) en tempDir, envío y
  // borrado en `finally` (send-then-delete).
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ghostnexora-local-tt-'))
  try {
    const result = await downloadTikTokFromUrl(source, tempDir)
    if (!result.files.length) throw new Error('TikTok no produjo archivos para este enlace.')
    const total = result.files.reduce((sum, file) => sum + file.size, 0)
    await progress.update('sending', `${result.files.length} archivo(s) · ${bytes(total)} · enviando a WhatsApp`)
    for (const [index, file] of result.files.entries()) {
      const caption = index === 0
        ? [
          '🎵 *TIKTOK*',
          title ? `🎬 ${title.slice(0, 180)}` : '',
          `📦 ${bytes(total)}`,
          '👻 Ghost Nexora Bot',
        ].filter(Boolean).join('\n')
        : undefined
      if (file.kind === 'image') {
        await ctx.socket.sendMessage(ctx.chatId, { image: { url: file.filePath }, caption }, { quoted: ctx.message })
      } else if (file.kind === 'audio') {
        // WhatsApp no expone caption normal para audio; la ficha va antes.
        if (caption) await ctx.socket.sendMessage(ctx.chatId, { text: caption }, { quoted: ctx.message })
        await ctx.socket.sendMessage(ctx.chatId, {
          audio: { url: file.filePath },
          mimetype: 'audio/mpeg',
          ptt: false,
        }, { quoted: ctx.message })
      } else {
        await ctx.socket.sendMessage(ctx.chatId, {
          video: { url: file.filePath },
          mimetype: 'video/mp4',
          caption,
        }, { quoted: ctx.message })
      }
    }
    if (result.audioError) {
      await ctx.reply(`⚠️ TikTok: el audio del post de fotos no se pudo extraer (${result.audioError}). Las imágenes se enviaron igual.`)
    }
    recordSubbotDownload(ctx.instanceId, total)
    await progress.update('done', `${bytes(total)} enviados.`)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function videoBody(item: ProfileVideo | TikTokVideoSearchResult, username?: string) {
  const user = username ?? ('username' in item ? item.username : undefined)
  return [
    item.title?.slice(0, 90) || 'Video de TikTok',
    user ? `Usuario: @${user}` : '',
    'duration' in item && item.duration !== undefined ? `Duración: ${duration(item.duration)}` : '',
    'views' in item && item.views !== undefined ? `Vistas: ${compact(item.views)}` : '',
    'likes' in item && item.likes !== undefined ? `Likes: ${compact(item.likes)}` : '',
  ].filter(Boolean).join('\n').slice(0, 135)
}

async function showVideos(
  ctx: LegacyCompatibleCommandContext,
  title: string,
  body: string,
  rows: Array<ProfileVideo | TikTokVideoSearchResult>,
  username?: string,
) {
  const unique = [...new Map(rows.map((item) => [item.url, item])).values()].slice(0, MAX_RESULTS)
  if (!unique.length) throw new Error('No encontré videos de TikTok para esa consulta.')
  await sendCarousel(ctx.socket, ctx.chatId, ctx.message, {
    title,
    body,
    footer: 'Ghost Nexora Bot · TikTok',
    cards: unique.map((item, index) => {
      const token = remember(item, username)
      const cardUser = username ?? ('username' in item ? item.username : undefined)
      return {
        title: `#${index + 1} · ${cardUser ? `@${cardUser}` : 'TikTok'}`.slice(0, 80),
        body: videoBody(item, username),
        imageUrl: thumbnailOf(item),
        buttons: [{ type: 'reply' as const, text: 'Seleccionar', id: `${ctx.prefix}tiktokselect ${token}` }],
      }
    }),
  })
}

async function searchVideos(ctx: LegacyCompatibleCommandContext, query: string) {
  // Sin Lempi: la búsqueda de videos por palabra usa el scraper del repo
  // (services/tiktok-search.ts), el mismo que ya usaba downloads-progress-v2.
  // La Fase 1 no trae búsqueda de videos por palabra (solo perfiles + feed).
  let rows: TikTokVideoSearchResult[]
  try {
    rows = await searchTikTokVideos(query, MAX_RESULTS)
  } catch {
    throw new Error('No se pudo completar la búsqueda de TikTok en este momento.')
  }
  await showVideos(ctx, '🎵 TIKTOK · BÚSQUEDA', `Resultados para: ${query}`, rows)
}

async function searchProfiles(ctx: LegacyCompatibleCommandContext, query: string) {
  let profiles: ProfileSearchResult[]
  try {
    profiles = await searchTikTokProfilesByName(query, MAX_RESULTS)
  } catch {
    throw new Error('No se pudo completar la búsqueda de perfiles en este momento.')
  }
  if (!profiles.length) throw new Error('No encontré perfiles de TikTok para esa búsqueda.')
  await sendCarousel(ctx.socket, ctx.chatId, ctx.message, {
    title: '👤 TIKTOK · PERFILES',
    body: `Perfiles relacionados con: ${query}`,
    footer: 'Ghost Nexora Bot · TikTok',
    cards: profiles.slice(0, MAX_RESULTS).map((profile, index) => ({
      title: `#${index + 1} · @${profile.username}`.slice(0, 80),
      body: [
        profile.nickname?.slice(0, 70) ?? '',
        profile.followers !== undefined ? `Seguidores: ${compact(profile.followers)}` : '',
        profile.videoCount !== undefined ? `Videos: ${compact(profile.videoCount)}` : '',
      ].filter(Boolean).join('\n').slice(0, 130) || 'Perfil público de TikTok',
      imageUrl: profile.avatarUrl,
      buttons: [{ type: 'reply' as const, text: 'Ver perfil', id: `${ctx.prefix}tiktok profile @${profile.username}` }],
    })),
  })
}

function usernameFromProfileTarget(target: string): string {
  const clean = target.trim().replace(/^@/, '')
  const urlMatch = /tiktok\.com\/@([^/?#]+)/i.exec(clean)
  return urlMatch?.[1] ? decodeURIComponent(urlMatch[1]) : clean
}

async function showProfile(ctx: LegacyCompatibleCommandContext, target: string) {
  // Sin Lempi: el perfil se resuelve buscando por nombre y tomando la
  // coincidencia exacta de username (igual que hacía getLempiTikTokProfileV2
  // sobre la misma búsqueda). La tarjeta ya no trae bio, siguiendo, likes
  // ni verificado: search.ts no los devuelve (ver WIRING-NOTES.md).
  const clean = usernameFromProfileTarget(target)
  let profiles: ProfileSearchResult[]
  try {
    profiles = await searchTikTokProfilesByName(clean, MAX_RESULTS)
  } catch {
    throw new Error('No se pudo obtener ese perfil de TikTok en este momento.')
  }
  const profile = profiles.find((item) => item.username.toLowerCase() === clean.toLowerCase())
  if (!profile) throw new Error(`No encontré el perfil @${clean} en TikTok. Revisa el nombre o usa ${ctx.prefix}tiktok profiles <nombre>.`)
  await sendInteractiveCard(ctx.socket, ctx.chatId, ctx.message, {
    title: profile.nickname ? `${profile.nickname} · @${profile.username}`.slice(0, 80) : `@${profile.username}`,
    body: [
      profile.followers !== undefined ? `Seguidores: ${compact(profile.followers)}` : '',
      profile.videoCount !== undefined ? `Videos: ${compact(profile.videoCount)}` : '',
    ].filter((value) => value !== '').join('\n'),
    footer: 'Ghost Nexora Bot · TikTok',
    imageUrl: profile.avatarUrl,
  })

  let feed: ProfileVideo[] = []
  try {
    feed = await listTikTokProfileVideos(profile.username, MAX_RESULTS)
  } catch {
    return
  }
  if (!feed.length) return
  await showVideos(
    ctx,
    `🎬 @${profile.username} · VIDEOS`,
    `Videos públicos de @${profile.username} en orden`,
    feed,
    profile.username,
  )
}

async function selectVideo(ctx: LegacyCompatibleCommandContext) {
  const token = ctx.args[0] ?? ''
  if (!token) throw new Error(`Usa primero ${ctx.prefix}tiktok <búsqueda> o ${ctx.prefix}tiktok profile <usuario>.`)
  const item = getVideo(token)
  await sendInteractiveCard(ctx.socket, ctx.chatId, ctx.message, {
    title: item.username ? `🎵 @${item.username}` : '🎵 TikTok',
    body: [
      item.title.slice(0, 220),
      item.duration !== undefined ? `Duración: ${duration(item.duration)}` : '',
      item.views !== undefined ? `Vistas: ${compact(item.views)}` : '',
      item.likes !== undefined ? `Likes: ${compact(item.likes)}` : '',
    ].filter(Boolean).join('\n'),
    footer: 'Ghost Nexora Bot · TikTok',
    imageUrl: item.thumbnail,
    buttons: [{ type: 'reply', text: '⬇️ Descargar', id: `${ctx.prefix}tiktokdl ${token}` }],
  })
}

async function downloadSelected(ctx: LegacyCompatibleCommandContext) {
  const tokenOrUrl = ctx.args[0] ?? ''
  if (!tokenOrUrl) throw new Error(`Uso: ${ctx.prefix}tiktokdl <resultado>`)
  // Un enlace (también sin esquema o acortado) descarga directo; si no,
  // es un token del carrusel.
  const link = extractTikTokLink(tokenOrUrl)
  if (link) {
    await downloadTikTok(ctx, link)
    return
  }
  const item = getVideo(tokenOrUrl)
  await downloadTikTok(ctx, item.url, item.title)
}

async function tiktok(ctx: LegacyCompatibleCommandContext) {
  const input = requireText(ctx.argText, `Uso: ${ctx.prefix}tiktok <url|búsqueda> | ${ctx.prefix}tiktok profile <usuario>`)

  // RUTEO EXPLÍCITO: el enlace va primero y decide solo. Un enlace pegado
  // (con o sin esquema, con texto alrededor) DESCARGA; cualquier otro
  // texto BUSCA. Un enlace http(s) que no es de TikTok se rechaza aquí,
  // nunca llega a la búsqueda.
  const link = extractTikTokLink(input)
  if (link) {
    await downloadTikTok(ctx, link)
    return
  }
  if (looksLikeUrl(input)) throw new Error('La URL indicada no pertenece a TikTok.')

  const action = (ctx.args[0] ?? '').toLowerCase()
  if (['profile', 'perfil', 'user', 'usuario'].includes(action)) {
    const target = requireText(ctx.args.slice(1).join(' '), `Uso: ${ctx.prefix}tiktok profile <@usuario|url>`)
    await showProfile(ctx, target)
    return
  }
  if (['profiles', 'perfiles', 'users', 'usuarios'].includes(action)) {
    const query = requireText(ctx.args.slice(1).join(' '), `Uso: ${ctx.prefix}tiktok profiles <nombre|usuario>`)
    await searchProfiles(ctx, query)
    return
  }
  if (['search', 'buscar', 'videos'].includes(action)) {
    const query = requireText(ctx.args.slice(1).join(' '), `Uso: ${ctx.prefix}tiktok search <texto>`)
    await searchVideos(ctx, query)
    return
  }

  await searchVideos(ctx, input)
}

export const tiktokV15Commands: BotCommand[] = [
  {
    name: 'tiktok',
    aliases: ['tt'],
    category: 'downloads',
    description: 'Descarga enlaces, busca videos/perfiles y muestra el feed público exacto de un perfil TikTok.',
    usage: 'tiktok <url|búsqueda> | tiktok profile <usuario> | tiktok profiles <búsqueda>',
    handler: tiktok,
  },
  {
    name: 'tiktokselect',
    aliases: ['ttselect'],
    category: 'downloads',
    description: 'Abre un resultado de TikTok antes de descargarlo.',
    handler: selectVideo,
  },
  {
    name: 'tiktokdl',
    aliases: ['ttdl'],
    category: 'downloads',
    description: 'Descarga un resultado de TikTok seleccionado.',
    usage: 'tiktokdl <resultado>',
    handler: downloadSelected,
  },
]
