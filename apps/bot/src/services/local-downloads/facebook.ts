/**
 * Facebook — TypeScript port of `facebook.py` (Pedro's script).
 *
 * Script behaviour preserved:
 * - yt-dlp `--merge-output-format mp4`,
 *   `-f "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best"`
 *   (Facebook suele servir video y audio por separado; se fuerza MP4),
 *   output `%(title).80s-%(id)s.%(ext)s` con `--trim-filenames 200`
 *   (el título completo superaba los 255 bytes por nombre de archivo y
 *   yt-dlp fallaba con "File name too long"; el título recortado + ID
 *   mantiene el nombre legible y corto), `--impersonate chrome` (a veces Facebook
 *   lo exige), `--no-warnings`, cookies opcionales por `--cookies`.
 * - Cookies from the per-network file when present, passed as `--cookies`
 *   (`cookies/facebook/cookies.txt` in the bot; the script took the path
 *   as an argument).
 *
 * Bot adaptations (documented, not in the script):
 * - Output goes to the caller-provided `tempDir` instead of the working
 *   directory (send-then-delete: caller owns cleanup). The script located
 *   the file by parsing yt-dlp's stdout ("[download] Destination:" /
 *   "Merging formats into") or the newest media file in cwd; the bot
 *   lists what the tool wrote into `tempDir` instead.
 * - `--js-runtimes node` is added to yt-dlp calls, following the repo
 *   convention in `services/downloader.ts` (`ytDlpRuntimeArgs`).
 * - A hostname guard was added (script had none): non-Facebook URLs are
 *   rejected instead of being handed to the tool.
 * - `--impersonate chrome` needs curl_cffi in yt-dlp; when it is missing
 *   yt-dlp only warns ("no impersonate target is available") and keeps
 *   downloading without it — that warning never fails the download.
 * - Errors throw instead of printing; callers log. The failure is
 *   classified ({@link classifyDownloadError}) so the user sees the cause
 *   (faltan cookies / Facebook pide inicio de sesión o verificación).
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

export interface FacebookDownloadResult extends LocalDownloadResult {
  kind: 'video'
}

const FACEBOOK_HOSTS = [
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
  'fb.watch',
  'fb.com',
  'www.fb.com',
]

export function assertFacebookUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('URL de Facebook inválida.')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Solo se permiten URLs HTTP/HTTPS.')
  const host = url.hostname.toLowerCase()
  if (!FACEBOOK_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
    throw new Error('La URL no pertenece a Facebook.')
  }
  return url.toString()
}

/**
 * Download a Facebook video from a URL (or text containing one). Writes
 * ONLY into `tempDir`; the caller owns the directory and its cleanup
 * (send-then-delete).
 */
export async function downloadFromUrl(input: string, tempDir: string): Promise<FacebookDownloadResult> {
  const extracted = extractFirstUrl(input)
  if (!extracted) throw new Error('Indica un enlace de Facebook.')
  const url = assertFacebookUrl(extracted)
  await ensureTempDir(tempDir)
  const cookieArgs = await cookieArgsFor('facebook')
  const cookiesUsed = cookieArgs.length > 0
  try {
    await runTrackedTool('yt-dlp', 'yt-dlp facebook', [
      '--js-runtimes', 'node',
      ...cookieArgs,
      '--impersonate', 'chrome',
      '--merge-output-format', 'mp4',
      '--format', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
      '--output', path.join(tempDir, '%(title).80s-%(id)s.%(ext)s'),
      '--trim-filenames', '200',
      '--no-warnings',
      '--quiet',
      url,
    ])
    const files = await listProducedFiles(tempDir, url)
    if (!files.length) throw new Error('Facebook no produjo archivos para este enlace.')
    return {
      files,
      sourceUrl: url,
      provider: 'yt-dlp',
      cookiesUsed,
      kind: 'video',
    }
  } catch (error) {
    throw classifyDownloadError(error, 'facebook', cookiesUsed)
  }
}
