/**
 * YouTube — TypeScript port of `YouTube_2_73ht.py` (Pedro's Termux script).
 *
 * The script's mode prompt (1 = video, 2 = MP3) becomes two functions;
 * the flags are the script's, verbatim:
 *
 * - Video (`downloadVideo`): yt-dlp
 *   `--format bestvideo+bestaudio/best --merge-output-format mp4
 *   --embed-metadata`, output `%(title).80s-%(id)s.%(ext)s` con
 *   `--trim-filenames 200`.
 * - MP3 (`downloadMp3`): yt-dlp
 *   `--extract-audio --audio-format mp3 --audio-quality 0
 *   --embed-thumbnail --add-metadata`, output `%(title).80s-%(id)s.%(ext)s`
 *   con `--trim-filenames 200`.
 *   (El título completo como nombre superaba los 255 bytes por nombre de
 *   archivo y yt-dlp fallaba con "File name too long"; el título
 *   recortado + ID mantiene el nombre legible y corto.)
 * - Cookies from the per-network file when present, passed as `--cookies`
 *   (`cookies/youtube/cookies.txt` in the bot; the script used
 *   `cookies_youtube.txt` next to itself).
 *
 * Bot adaptations (documented, not in the script):
 * - Output goes to the caller-provided `tempDir` instead of the script's
 *   `descargas_youtube` folder (send-then-delete: caller owns cleanup).
 * - `--js-runtimes node` is added to yt-dlp calls, following the repo
 *   convention in `services/downloader.ts` (`ytDlpRuntimeArgs`).
 * - A YouTube hostname guard was added (script had none).
 * - Errors throw instead of printing; callers log.
 */
import path from 'node:path'
import { cookieArgsFor } from './cookies.js'
import {
  classifyDownloadError,
  ensureTempDir,
  extractFirstUrl,
  listProducedFiles,
  runTrackedTool,
  type LocalDownloadResult,
} from './shared.js'

export type YouTubeDownloadKind = 'video' | 'mp3'

export interface YouTubeDownloadResult extends LocalDownloadResult {
  kind: YouTubeDownloadKind
}

const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']

export function assertYouTubeUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('URL de YouTube inválida.')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Solo se permiten URLs HTTP/HTTPS.')
  const host = url.hostname.toLowerCase()
  if (!YOUTUBE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
    throw new Error('La URL no pertenece a YouTube.')
  }
  return url.toString()
}

async function download(
  kind: YouTubeDownloadKind,
  input: string,
  tempDir: string,
): Promise<YouTubeDownloadResult> {
  const extracted = extractFirstUrl(input)
  if (!extracted) throw new Error('Indica un enlace de YouTube.')
  const url = assertYouTubeUrl(extracted)
  await ensureTempDir(tempDir)
  const cookieArgs = await cookieArgsFor('youtube')
  const cookiesUsed = cookieArgs.length > 0
  const output = path.join(tempDir, '%(title).80s-%(id)s.%(ext)s')
  // Video: prefer H.264 + AAC (WhatsApp plays AVC in MP4; VP9-in-MP4 from
  // `bestvideo+bestaudio` arrives unplayable, same as Instagram reels —
  // see instagram.ts). `best` (combined H.264 ≤720p) before the plain
  // merge fallback.
  const args = kind === 'video'
    ? [
      '--js-runtimes', 'node',
      ...cookieArgs,
      '--format', 'bv*[vcodec^=avc1]+ba[acodec^=mp4a]/best/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '--output', output,
      '--trim-filenames', '200',
      '--embed-metadata',
      '--no-warnings',
      '--quiet',
      url,
    ]
    : [
      '--js-runtimes', 'node',
      ...cookieArgs,
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', '0',
      '--output', output,
      '--trim-filenames', '200',
      '--embed-thumbnail',
      '--add-metadata',
      '--no-warnings',
      '--quiet',
      url,
    ]
  try {
    await runTrackedTool('yt-dlp', kind === 'video' ? 'yt-dlp youtube video' : 'yt-dlp youtube mp3', args)
    const files = await listProducedFiles(tempDir, url)
    if (!files.length) throw new Error('YouTube no produjo archivos para este enlace.')
    return {
      files,
      sourceUrl: url,
      provider: 'yt-dlp',
      cookiesUsed,
      kind,
    }
  } catch (error) {
    throw classifyDownloadError(error, 'youtube', cookiesUsed)
  }
}

/**
 * Download a YouTube video (best quality, MP4, metadata embedded).
 * Writes ONLY into `tempDir`; the caller owns cleanup (send-then-delete).
 */
export function downloadVideo(url: string, tempDir: string): Promise<YouTubeDownloadResult> {
  return download('video', url, tempDir)
}

/**
 * Download a YouTube video's audio as MP3 (quality 0, thumbnail and
 * metadata embedded). Writes ONLY into `tempDir`; the caller owns
 * cleanup (send-then-delete).
 */
export function downloadMp3(url: string, tempDir: string): Promise<YouTubeDownloadResult> {
  return download('mp3', url, tempDir)
}
