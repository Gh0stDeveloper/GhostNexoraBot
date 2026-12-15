import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { load } from 'cheerio'
import { config } from '../config.js'
import { trackedProviderCall } from './provider-health.js'
import {
  clearGoogleDriveSelection,
  formatGoogleDriveFolderList,
  listGoogleDriveFolder,
  parseGoogleDriveLink,
  peekGoogleDriveSelection,
  rememberGoogleDriveSelection,
  type GoogleDriveSelectionKey,
} from './gdrive-folder.js'

export {
  formatGoogleDriveFolderList,
  listGoogleDriveFolder,
  parseGoogleDriveLink,
  peekGoogleDriveSelection,
  rememberGoogleDriveSelection,
} from './gdrive-folder.js'
export type { GoogleDriveEntry, GoogleDriveFolderListing, GoogleDriveLink } from './gdrive-folder.js'

export type TempDownload = { filePath: string; fileName: string; size: number; contentType: string; cleanup: () => Promise<void> }

export type GitHubRepoMetadata = {
  name: string
  fullName: string
  owner: string
  url: string
  description?: string
  defaultBranch: string
  stars: number
  forks: number
  watchers: number
  openIssues: number
  language?: string
  license?: string
  archived: boolean
  fork: boolean
  updatedAt?: string
}

export type GitHubRepoDownload = TempDownload & { repository: GitHubRepoMetadata }

async function downloadToTemp(url: string, fallbackName: string): Promise<TempDownload> {
  const response = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'GhostNexoraBot/1.0 Mozilla/5.0' }, signal: AbortSignal.timeout(60_000) })
  if (!response.ok || !response.body) throw new Error(`Descarga respondió HTTP ${response.status}.`)
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > config.maxDownloadBytes) throw new Error(`El archivo supera ${config.maxDownloadMb} MB.`)
  const disposition = response.headers.get('content-disposition')
  const match = disposition?.match(/filename\*?=(?:UTF-8''|"?)([^";]+)/i)
  const fromUrl = decodeURIComponent(new URL(response.url).pathname.split('/').pop() || fallbackName)
  const fileName = (match?.[1] ? decodeURIComponent(match[1]) : fromUrl).replace(/[\\/:*?"<>|]/g, '_') || fallbackName
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ghostnexora-resource-'))
  const filePath = path.join(dir, fileName)
  let total = 0
  const source = Readable.fromWeb(response.body as never)
  source.on('data', (chunk: Buffer) => {
    total += chunk.length
    if (total > config.maxDownloadBytes) source.destroy(new Error(`El archivo supera ${config.maxDownloadMb} MB.`))
  })
  try {
    await pipeline(source, createWriteStream(filePath, { mode: 0o600 }))
    const size = (await stat(filePath)).size
    return { filePath, fileName, size, contentType: response.headers.get('content-type') ?? 'application/octet-stream', cleanup: () => rm(dir, { recursive: true, force: true }) }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

export async function downloadGitHubRepo(input: string): Promise<GitHubRepoDownload> {
  const url = new URL(input)
  if (url.hostname !== 'github.com') throw new Error('Solo se admiten repositorios públicos de GitHub.')
  const [owner, repoRaw] = url.pathname.split('/').filter(Boolean)
  const repo = repoRaw?.replace(/\.git$/, '')
  if (!owner || !repo) throw new Error('URL de repositorio inválida.')
  const meta = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'GhostNexoraBot/1.0' } })
  if (!meta.ok) throw new Error('No pude consultar ese repositorio público.')
  const data = await meta.json() as {
    name?: string
    full_name?: string
    html_url?: string
    description?: string | null
    default_branch?: string
    private?: boolean
    stargazers_count?: number
    forks_count?: number
    watchers_count?: number
    open_issues_count?: number
    language?: string | null
    owner?: { login?: string }
    license?: { spdx_id?: string | null } | null
    archived?: boolean
    fork?: boolean
    updated_at?: string
  }
  if (data.private) throw new Error('Solo se admiten repositorios públicos.')
  const branch = data.default_branch ?? 'main'
  const file = await downloadToTemp(`https://github.com/${owner}/${repo}/archive/refs/heads/${encodeURIComponent(branch)}.zip`, `${repo}-${branch}.zip`)
  return {
    ...file,
    repository: {
      name: data.name ?? repo,
      fullName: data.full_name ?? `${owner}/${repo}`,
      owner: data.owner?.login ?? owner,
      url: data.html_url ?? `https://github.com/${owner}/${repo}`,
      description: data.description?.trim() || undefined,
      defaultBranch: branch,
      stars: Number(data.stargazers_count ?? 0),
      forks: Number(data.forks_count ?? 0),
      watchers: Number(data.watchers_count ?? 0),
      openIssues: Number(data.open_issues_count ?? 0),
      language: data.language?.trim() || undefined,
      license: data.license?.spdx_id?.trim() || undefined,
      archived: Boolean(data.archived),
      fork: Boolean(data.fork),
      updatedAt: data.updated_at,
    },
  }
}

export async function downloadGoogleDriveFile(id: string, fallbackName?: string) {
  return downloadToTemp(
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`,
    fallbackName?.replace(/[\\/:*?"<>|]/g, '_') || `gdrive-${id}`,
  )
}

export async function downloadGoogleDrive(input: string) {
  const link = parseGoogleDriveLink(input)
  if (!link) throw new Error('No pude identificar el ID del archivo de Google Drive.')
  if (link.kind === 'folder') {
    throw new Error('Ese enlace es una carpeta de Google Drive. Usa el comando de nuevo y elige el número del archivo.')
  }
  return downloadGoogleDriveFile(link.id)
}

/**
 * Resuelve la respuesta numérica a una lista de carpeta de Drive:
 * si el número es una subcarpeta, la lista y renueva la selección;
 * si es un archivo, lo descarga y lo entrega con sendFile.
 * Devuelve false si el usuario no tiene selección activa (el mensaje
 * numérico no es para este comando y debe seguir su curso normal).
 */
export async function handleGoogleDriveSelection(input: GoogleDriveSelectionKey & {
  prefix: string
  selection: number
  reply: (text: string) => Promise<unknown>
  sendFile: (file: TempDownload) => Promise<void>
}): Promise<boolean> {
  const listing = peekGoogleDriveSelection(input)
  if (!listing) return false

  const entry = listing.entries[input.selection - 1]
  if (!entry) {
    throw new Error(`Elige un número entre 1 y ${listing.entries.length}.`)
  }

  if (entry.kind === 'folder') {
    const subListing = await listGoogleDriveFolder(entry.id)
    rememberGoogleDriveSelection(input, subListing)
    await input.reply(formatGoogleDriveFolderList(subListing, input.prefix, entry.name))
    return true
  }

  clearGoogleDriveSelection(input)
  const file = await downloadGoogleDriveFile(entry.id, entry.name)
  try {
    await input.sendFile(file)
  } finally {
    await file.cleanup()
  }
  return true
}

export async function searchFdroid(input: string, limit = 8) {
  const query = input.trim()
  if (!query) throw new Error('Indica una aplicación para buscar.')
  const response = await fetch(`https://search.f-droid.org/?q=${encodeURIComponent(query)}&lang=es`, { headers: { 'user-agent': 'Mozilla/5.0 GhostNexoraBot/1.0' } })
  if (!response.ok) throw new Error('F-Droid no respondió correctamente.')
  const $ = load(await response.text())
  const results = new Map<string, { title: string; url: string; description: string }>()
  $('a[href*="/packages/"]').each((_, element) => {
    if (results.size >= limit) return
    const href = $(element).attr('href')
    if (!href) return
    const url = new URL(href, 'https://f-droid.org').toString()
    const title = ($(element).find('h4, h3').first().text() || $(element).text()).replace(/\s+/g, ' ').trim()
    if (!title || title.length > 160) return
    const description = $(element).find('p').first().text().replace(/\s+/g, ' ').trim().slice(0, 220)
    results.set(url, { title, url, description })
  })
  return [...results.values()]
}

export async function downloadFdroidApk(input: string) {
  const url = new URL(input)
  if (url.hostname !== 'f-droid.org' || !url.pathname.includes('/packages/')) throw new Error('Solo se admiten páginas de paquete oficiales de F-Droid.')
  const response = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 GhostNexoraBot/1.0' } })
  if (!response.ok) throw new Error('No pude abrir la página de F-Droid.')
  const $ = load(await response.text())
  const href = $('a[href$=".apk"]').first().attr('href')
  if (!href) throw new Error('No encontré una APK descargable en esa página.')
  return downloadToTemp(new URL(href, url).toString(), 'application.apk')
}

export async function searchAnime(input: string) {
  return trackedProviderCall('jikan', async () => {
    const response = await fetch(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(input.trim())}&limit=6&sfw=true`)
    if (!response.ok) throw new Error(`jikan_http_${response.status}`)
    const json = await response.json() as { data?: Array<{ title?: string; title_english?: string; episodes?: number; score?: number; synopsis?: string; url?: string; images?: { jpg?: { large_image_url?: string } } }> }
    return json.data ?? []
  }, { label: 'Jikan' })
}

export async function searchManga(input: string) {
  const params = new URLSearchParams({ title: input.trim(), limit: '8', 'order[relevance]': 'desc', 'includes[]': 'cover_art' })
  const response = await fetch(`https://api.mangadex.org/manga?${params}`)
  if (!response.ok) throw new Error('MangaDex no respondió correctamente.')
  const json = await response.json() as { data?: Array<{ id: string; attributes?: { title?: Record<string, string>; description?: Record<string, string>; status?: string } }> }
  return json.data ?? []
}
