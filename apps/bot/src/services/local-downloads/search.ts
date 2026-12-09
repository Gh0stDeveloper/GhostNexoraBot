/**
 * Profile search + profile video listing backends (Phase 1).
 *
 * Pure TypeScript + execa/fetch only. NO Lempi, NO other external
 * download API. These are the backends Phase 2 command wiring will plug
 * into the existing carousel flow (`sendCarousel`, same as YouTube's
 * `.yts` and TikTok's `.tiktok profiles` / `.tiktok profile` today):
 * search by name -> profile card -> list that profile's videos in order
 * -> pick one -> download with the modules in this folder.
 *
 * Mechanisms chosen (see PORT-NOTES.md for the full reasoning):
 *
 * - TikTok name search: REUSES the existing repo scraper
 *   `searchTikTokProfiles` (`services/tiktok-search.ts` — currently only
 *   called from the shadowed `commands/downloads.ts`). It scrapes
 *   tiktok.com/search/user + /search and parses the embedded
 *   `__UNIVERSAL_DATA_FOR_REHYDRATION__` JSON. No cookies, no key.
 * - TikTok profile feed: yt-dlp `--flat-playlist --print-json` on
 *   `https://www.tiktok.com/@<user>` (with the per-network cookies when
 *   present) FIRST, because it returns the profile's own videos in
 *   order; fallback to the existing repo scraper `getTikTokProfileVideos`
 *   (`services/tiktok-profile-feed.ts`, currently zero callers).
 * - Instagram name search: Instagram web topsearch
 *   (`/web/search/topsearch/?query=...`) with the per-network cookies as
 *   a `Cookie` header. Instagram needs login/cookies for search, so
 *   WITHOUT a cookies file this throws a clear error instead of failing
 *   silently. Topsearch returns no follower/video counts — those fields
 *   stay undefined.
 * - Instagram profile feed: yt-dlp `--flat-playlist --print-json` on
 *   `https://www.instagram.com/<user>/` with the per-network cookies.
 *   WITHOUT a cookies file this throws a clear error. There is no repo
 *   scraper fallback for Instagram feeds.
 *
 * LIVE BEHAVIOUR UNVERIFIED: none of these four paths has been run
 * against the live sites in this phase (no builds/tests allowed here).
 * TikTok/Instagram change their web pages and bot checks often; the
 * yt-dlp flat-playlist paths are the most likely to keep working, the
 * scrapers and topsearch the most likely to need adjustment. The
 * `searchTikTokProfiles` / `getTikTokProfileVideos` scrapers already
 * existed in the repo and were only reused, not re-verified.
 */
import { buildCookieHeader, cookieArgsFor, resolveCookieFile } from './cookies.js'
import { compactError, runTrackedTool } from './shared.js'
import { searchTikTokProfiles } from '../tiktok-search.js'
import { getTikTokProfileVideos } from '../tiktok-profile-feed.js'

export interface ProfileSearchResult {
  username: string
  nickname?: string
  avatarUrl?: string
  followers?: number
  videoCount?: number
}

export interface ProfileVideo {
  url: string
  title: string
  thumbnailUrl?: string
  duration?: number
}

const TIKTOK_BASE = 'https://www.tiktok.com'
const INSTAGRAM_BASE = 'https://www.instagram.com'
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

type JsonRecord = Record<string, unknown>

function record(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function cleanTikTokUsername(input: string): string {
  const username = input.trim().replace(/^@/, '')
  if (!/^[A-Za-z0-9._-]{2,64}$/.test(username)) throw new Error('Usuario de TikTok inválido.')
  return username
}

function cleanInstagramUsername(input: string): string {
  const username = input.trim().replace(/^@/, '')
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) throw new Error('Usuario de Instagram inválido.')
  return username
}

function thumbnailFromEntry(entry: JsonRecord): string | undefined {
  const direct = stringValue(entry.thumbnail)
  if (direct) return direct
  const thumbnails = entry.thumbnails
  if (Array.isArray(thumbnails)) {
    for (let i = thumbnails.length - 1; i >= 0; i--) {
      const url = stringValue(record(thumbnails[i])?.url)
      if (url) return url
    }
  }
  return undefined
}

/**
 * Parse yt-dlp `--flat-playlist --print-json` output. Each stdout line is
 * either a single flat entry or a playlist object carrying `entries`.
 * Lines that do not parse are skipped. `urlFor` builds the canonical
 * video URL when an entry has no usable URL of its own.
 */
function parseFlatPlaylist(
  stdout: string,
  urlFor: (entry: JsonRecord) => string | undefined,
): ProfileVideo[] {
  const videos: ProfileVideo[] = []
  const seen = new Set<string>()
  const visitEntry = (entry: JsonRecord) => {
    const id = stringValue(entry.id)
    const url = urlFor(entry)
    if (!url || seen.has(url)) return
    seen.add(url)
    const title = stringValue(entry.title) || stringValue(entry.description) || `Video ${id || ''}`.trim()
    videos.push({
      url,
      title,
      ...(thumbnailFromEntry(entry) ? { thumbnailUrl: thumbnailFromEntry(entry) } : {}),
      ...(numberValue(entry.duration) !== undefined ? { duration: numberValue(entry.duration) } : {}),
    })
  }
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed) as unknown
    } catch {
      continue
    }
    const obj = record(parsed)
    if (!obj) continue
    const entries = obj.entries
    if (Array.isArray(entries)) {
      for (const item of entries) {
        const entry = record(item)
        if (entry) visitEntry(entry)
      }
    } else {
      visitEntry(obj)
    }
  }
  return videos
}

async function flatPlaylistVideos(
  profileUrl: string,
  network: 'tiktok' | 'instagram',
  label: string,
  urlFor: (entry: JsonRecord) => string | undefined,
): Promise<ProfileVideo[]> {
  const cookieArgs = await cookieArgsFor(network)
  const { stdout } = await runTrackedTool('yt-dlp', label, [
    '--js-runtimes', 'node',
    ...cookieArgs,
    '--flat-playlist',
    '--no-warnings',
    '--no-progress',
    '--print-json',
    '--skip-download',
    profileUrl,
  ], { timeout: 180_000, maxBuffer: 20 * 1024 * 1024 })
  return parseFlatPlaylist(stdout, urlFor)
}

// ---------------------------------------------------------------- TikTok

/**
 * Search TikTok profiles by name (reuses the repo's `searchTikTokProfiles`
 * scraper — no Lempi, no cookies). Returns up to `limit` matches.
 */
export async function searchTikTokProfilesByName(
  query: string,
  limit = 8,
): Promise<ProfileSearchResult[]> {
  const count = Math.max(1, Math.min(10, limit))
  const results = await searchTikTokProfiles(query, count)
  return results.map((profile) => ({
    username: profile.username,
    ...(profile.nickname ? { nickname: profile.nickname } : {}),
    ...(profile.avatar ? { avatarUrl: profile.avatar } : {}),
    ...(profile.followers !== undefined ? { followers: profile.followers } : {}),
    ...(profile.videos !== undefined ? { videoCount: profile.videos } : {}),
  }))
}

/**
 * List a TikTok profile's videos in order. yt-dlp flat-playlist first;
 * the repo's profile-feed scraper as fallback. Returns [] when the
 * profile has no readable public videos.
 */
export async function listTikTokProfileVideos(
  username: string,
  limit = 8,
): Promise<ProfileVideo[]> {
  const user = cleanTikTokUsername(username)
  const count = Math.max(1, Math.min(12, limit))
  const profileUrl = `${TIKTOK_BASE}/@${encodeURIComponent(user)}`
  let flatError: unknown
  try {
    const videos = await flatPlaylistVideos(profileUrl, 'tiktok', 'yt-dlp tiktok profile feed', (entry) => {
      const webpage = stringValue(entry.webpage_url)
      if (/^https?:\/\//i.test(webpage)) return webpage
      const direct = stringValue(entry.url)
      if (/^https?:\/\//i.test(direct)) return direct
      const id = stringValue(entry.id)
      return id ? `${TIKTOK_BASE}/@${encodeURIComponent(user)}/video/${id}` : undefined
    })
    if (videos.length) return videos.slice(0, count)
  } catch (error) {
    flatError = error
  }
  try {
    const scraped = await getTikTokProfileVideos(user, count)
    return scraped.slice(0, count).map((video) => ({
      url: video.url,
      title: video.title,
      ...(video.thumbnail ? { thumbnailUrl: video.thumbnail } : {}),
    }))
  } catch (scraperError) {
    throw new Error(
      `No pude listar los videos de @${user} en TikTok. yt-dlp: ${compactError(flatError)} · scraper: ${compactError(scraperError)}`,
    )
  }
}

// ------------------------------------------------------------- Instagram

async function requireInstagramCookieHeader(): Promise<string> {
  const file = await resolveCookieFile('instagram')
  if (!file) {
    throw new Error(
      'Instagram necesita las cookies de la cuenta para buscar perfiles. Sube el archivo con .cookies instagram y vuelve a intentarlo.',
    )
  }
  const header = await buildCookieHeader(file)
  if (!header) {
    throw new Error('El archivo de cookies de Instagram no tiene cookies válidas. Vuelve a subirlo con .cookies instagram.')
  }
  return header
}

interface InstagramTopsearchUser {
  user?: {
    username?: string
    full_name?: string
    profile_pic_url?: string
  }
}

/**
 * Search Instagram profiles by name via web topsearch, authenticated with
 * the per-network cookies. Throws when there is no usable cookies file.
 * UNVERIFIED live: topsearch may need extra headers or reject the
 * session; follower/video counts are not returned by this endpoint.
 */
export async function searchInstagramProfilesByName(
  query: string,
  limit = 8,
): Promise<ProfileSearchResult[]> {
  const clean = query.trim().replace(/^@/, '')
  if (!clean) throw new Error('Indica un nombre para buscar en Instagram.')
  const count = Math.max(1, Math.min(10, limit))
  const cookieHeader = await requireInstagramCookieHeader()
  const endpoint = `${INSTAGRAM_BASE}/web/search/topsearch/?query=${encodeURIComponent(clean)}`
  const response = await fetch(endpoint, {
    redirect: 'follow',
    headers: {
      'user-agent': BROWSER_USER_AGENT,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'es-MX,es;q=0.9,en;q=0.7',
      cookie: cookieHeader,
      referer: `${INSTAGRAM_BASE}/`,
    },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    throw new Error(`Instagram respondió HTTP ${response.status} a la búsqueda de perfiles. Revisa las cookies con .cookies instagram.`)
  }
  const data = await response.json() as { users?: InstagramTopsearchUser[] }
  const users = Array.isArray(data.users) ? data.users : []
  const results: ProfileSearchResult[] = []
  for (const item of users) {
    const user = item.user
    if (!user?.username) continue
    results.push({
      username: user.username,
      ...(user.full_name ? { nickname: user.full_name } : {}),
      ...(user.profile_pic_url ? { avatarUrl: user.profile_pic_url } : {}),
    })
    if (results.length >= count) break
  }
  return results
}

/**
 * List an Instagram profile's videos/posts in order via yt-dlp
 * flat-playlist on the profile URL, authenticated with the per-network
 * cookies. Throws when there is no usable cookies file. Returns [] when
 * the profile has no readable public posts. UNVERIFIED live.
 */
export async function listInstagramProfileVideos(
  username: string,
  limit = 8,
): Promise<ProfileVideo[]> {
  const user = cleanInstagramUsername(username)
  const count = Math.max(1, Math.min(12, limit))
  await requireInstagramCookieHeader()
  const profileUrl = `${INSTAGRAM_BASE}/${encodeURIComponent(user)}/`
  const videos = await flatPlaylistVideos(profileUrl, 'instagram', 'yt-dlp instagram profile feed', (entry) => {
    const webpage = stringValue(entry.webpage_url)
    if (/^https?:\/\//i.test(webpage)) return webpage
    const direct = stringValue(entry.url)
    if (/^https?:\/\//i.test(direct)) return direct
    const id = stringValue(entry.id)
    return id ? `${INSTAGRAM_BASE}/p/${id}/` : undefined
  })
  return videos.slice(0, count)
}
