/**
 * X / Twitter — TypeScript port of `X_1_x0co.py` (Pedro's Termux script).
 *
 * Script behaviour preserved:
 * - Domain validation first: the URL must belong to X/Twitter, else abort.
 * - gallery-dl FIRST, `--filename "{author[name]}_{tweet_id}_{num:02d}.{extension}"`
 *   `--retweets false` (handles tweets and profiles); on failure fall back
 *   to yt-dlp `--format bestvideo+bestaudio/best --merge-output-format mp4`,
 *   output `%(uploader).40s_%(id)s.%(ext)s` con `--trim-filenames 200`
 *   (el nombre visible puede ser largo y multibyte; recortado + ID lo
 *   mantiene bajo los 255 bytes por nombre de archivo).
 * - Cookies from the per-network file when present, passed as `--cookies`
 *   to both tools (`cookies/x/cookies.txt` in the bot; the script used
 *   `cookies_x.txt` next to itself).
 *
 * Bot adaptations (documented, not in the script):
 * - Output goes to the caller-provided `tempDir` instead of the script's
 *   `descargas_x` folder (send-then-delete: caller owns cleanup).
 * - `--js-runtimes node` is added to yt-dlp calls, following the repo
 *   convention in `services/downloader.ts` (`ytDlpRuntimeArgs`).
 * - Domain validation is hostname-based instead of the script's substring
 *   check (`"x.com" in url` also matched hosts like `notx.com`). Same
 *   accepted domains: twitter.com, x.com, t.co (and subdomains).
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

export interface XDownloadResult extends LocalDownloadResult {
  /** True when gallery-dl failed and the yt-dlp retry produced the files. */
  fallbackUsed: boolean
}

export function isXUrl(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return false
  }
  return host === 'x.com' || host.endsWith('.x.com')
    || host === 'twitter.com' || host.endsWith('.twitter.com')
    || host === 't.co' || host.endsWith('.t.co')
}

function assertXUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('URL de X inválida.')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Solo se permiten URLs HTTP/HTTPS.')
  if (!isXUrl(url.toString())) throw new Error('El enlace no parece ser de X/Twitter.')
  return url.toString()
}

/**
 * Download media from an X tweet / profile / video URL (or text containing
 * one). Writes ONLY into `tempDir`; the caller owns the directory and its
 * cleanup (send-then-delete).
 */
export async function downloadFromUrl(input: string, tempDir: string): Promise<XDownloadResult> {
  const extracted = extractFirstUrl(input)
  if (!extracted) throw new Error('Indica un enlace de X/Twitter.')
  const url = assertXUrl(extracted)
  await ensureTempDir(tempDir)
  const cookieArgs = await cookieArgsFor('x')
  const cookiesUsed = cookieArgs.length > 0

  let fallbackUsed = false
  try {
    try {
      await runTrackedTool('gallery-dl', 'gallery-dl x', [
        ...cookieArgs,
        '--destination', tempDir,
        '--filename', '{author[name]}_{tweet_id}_{num:02d}.{extension}',
        '--retweets', 'false',
        url,
      ])
    } catch (error) {
      const galleryError = compactError(error)
      await runTrackedTool('yt-dlp', 'yt-dlp x fallback', [
        '--js-runtimes', 'node',
        ...cookieArgs,
        '--format', 'bestvideo+bestaudio/best',
        '--merge-output-format', 'mp4',
        '--output', path.join(tempDir, '%(uploader).40s_%(id)s.%(ext)s'),
        '--trim-filenames', '200',
        '--no-warnings',
        '--quiet',
        url,
      ]).catch((ytDlpError: unknown) => {
        throw new Error(`X: gallery-dl falló (${galleryError}) y el reintento con yt-dlp también (${compactError(ytDlpError)}).`)
      })
      fallbackUsed = true
    }

    const files = await listProducedFiles(tempDir, url)
    if (!files.length) throw new Error('X no produjo archivos para este enlace.')
    return {
      files,
      sourceUrl: url,
      provider: fallbackUsed ? 'gallery-dl→yt-dlp' : 'gallery-dl',
      cookiesUsed,
      fallbackUsed,
    }
  } catch (error) {
    throw classifyDownloadError(error, 'x', cookiesUsed)
  }
}
