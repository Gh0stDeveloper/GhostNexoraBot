/**
 * TikTok — TypeScript port of `Tiktok_2_3_ss6k.py` (Pedro's Termux script).
 *
 * Script behaviour preserved:
 * - Extract the first URL from the input text.
 * - Resolve short URLs (vm/vt.tiktok.com) by following redirects with a
 *   browser User-Agent (15 s timeout; on failure keep the original URL).
 * - `/photo/` in the final URL = photo post: gallery-dl downloads all
 *   images (`{post_id}_{num:02d}.{extension}`) + yt-dlp extracts the
 *   background audio as MP3 (`/photo/` -> `/video/`). Audio extraction
 *   failure does NOT fail the download (script only warns) — it is
 *   reported as `audioError`.
 * - Otherwise a video: yt-dlp
 *   `--format "bestvideo+bestaudio/best[format_id!*=download]/best"`
 *   `--merge-output-format mp4`, output `<username>_%(id)s.%(ext)s`
 *   (username from `tiktok.com/@<user>/`, fallback `"tiktok"`).
 *
 * Bot corrections vs the script (Pedro, 2026-12-08): TikTok ALSO uses its
 * per-network cookies file (`cookies/tiktok/cookies.txt`) when present,
 * passed as `--cookies` to both yt-dlp and gallery-dl, like the other
 * networks. The original script had no cookies at all.
 *
 * Bot adaptations (documented, not in the script):
 * - Output goes to the caller-provided `tempDir` instead of the script's
 *   `descargas_tiktok` folder (send-then-delete: caller owns cleanup).
 * - `--js-runtimes node` is added to yt-dlp calls, following the repo
 *   convention in `services/downloader.ts` (`ytDlpRuntimeArgs`).
 * - Errors throw instead of printing; callers log.
 */
import path from 'node:path'
import { cookieArgsFor } from './cookies.js'
import {
  classifyDownloadError,
  compactError,
  ensureTempDir,
  extractFirstUrl,
  listProducedFiles,
  runTrackedTool,
  type LocalDownloadResult,
} from './shared.js'

export const TIKTOK_BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'

export type TikTokDownloadKind = 'video' | 'photo'

export interface TikTokDownloadResult extends LocalDownloadResult {
  kind: TikTokDownloadKind
  username: string
  /** Background-audio extraction failed on a photo post; the images still downloaded. */
  audioError?: string
}

export function isTikTokPhotoUrl(url: string): boolean {
  return url.includes('/photo/')
}

export function usernameFromTikTokUrl(url: string): string {
  const match = /tiktok\.com\/@([^/?#]+)/.exec(url)
  return match?.[1] ? decodeURIComponent(match[1]) : 'tiktok'
}

/** Follow redirects (short links); on any failure return the original URL, as the script does. */
export async function resolveTikTokUrl(url: string): Promise<string> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': TIKTOK_BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    })
    return response.url || url
  } catch {
    return url
  }
}

async function downloadPhoto(
  url: string,
  username: string,
  tempDir: string,
  cookieArgs: string[],
): Promise<TikTokDownloadResult> {
  await runTrackedTool('gallery-dl', 'gallery-dl tiktok photos', [
    ...cookieArgs,
    '--destination', tempDir,
    '--filename', '{post_id}_{num:02d}.{extension}',
    url,
  ])
  let audioError: string | undefined
  try {
    await runTrackedTool('yt-dlp', 'yt-dlp tiktok photo audio', [
      '--js-runtimes', 'node',
      ...cookieArgs,
      '--extract-audio',
      '--audio-format', 'mp3',
      '--output', path.join(tempDir, `${username}_%(id)s.%(ext)s`),
      '--no-warnings',
      '--quiet',
      url.replace('/photo/', '/video/'),
    ])
  } catch (error) {
    audioError = compactError(error)
  }
  const files = await listProducedFiles(tempDir, url)
  if (!files.length) throw new Error('TikTok no produjo archivos para este post de fotos.')
  return {
    files,
    sourceUrl: url,
    provider: 'gallery-dl+yt-dlp',
    cookiesUsed: cookieArgs.length > 0,
    kind: 'photo',
    username,
    ...(audioError ? { audioError } : {}),
  }
}

async function downloadVideo(
  url: string,
  username: string,
  tempDir: string,
  cookieArgs: string[],
): Promise<TikTokDownloadResult> {
  await runTrackedTool('yt-dlp', 'yt-dlp tiktok video', [
    '--js-runtimes', 'node',
    ...cookieArgs,
    '--format', 'bestvideo+bestaudio/best[format_id!*=download]/best',
    '--merge-output-format', 'mp4',
    '--output', path.join(tempDir, `${username}_%(id)s.%(ext)s`),
    '--no-warnings',
    '--quiet',
    url,
  ])
  const files = await listProducedFiles(tempDir, url)
  if (!files.length) throw new Error('TikTok no produjo archivos para este video.')
  return {
    files,
    sourceUrl: url,
    provider: 'yt-dlp',
    cookiesUsed: cookieArgs.length > 0,
    kind: 'video',
    username,
  }
}

/**
 * Download a TikTok video or photo post from a URL (or text containing
 * one). Writes ONLY into `tempDir`; the caller owns the directory and its
 * cleanup (send-then-delete).
 */
export async function downloadFromUrl(input: string, tempDir: string): Promise<TikTokDownloadResult> {
  const extracted = extractFirstUrl(input)
  if (!extracted) throw new Error('Indica un enlace de TikTok.')
  const url = await resolveTikTokUrl(extracted)
  const username = usernameFromTikTokUrl(url)
  await ensureTempDir(tempDir)
  const cookieArgs = await cookieArgsFor('tiktok')
  const cookiesUsed = cookieArgs.length > 0
  try {
    if (isTikTokPhotoUrl(url)) return downloadPhoto(url, username, tempDir, cookieArgs)
    return downloadVideo(url, username, tempDir, cookieArgs)
  } catch (error) {
    throw classifyDownloadError(error, 'tiktok', cookiesUsed)
  }
}
