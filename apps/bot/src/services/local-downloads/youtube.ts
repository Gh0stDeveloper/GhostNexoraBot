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
 * - `--remote-components ejs:github` enables yt-dlp's current YouTube
 *   JavaScript challenge solver when the local `yt-dlp-ejs` package is not
 *   installed. Without a solver, extraction can appear to succeed while
 *   the selected media URL still returns HTTP 403.
 * - If an authenticated attempt is rejected at player-response/session
 *   level, retry once without cookies. Presence of a cookies file changes
 *   yt-dlp's default YouTube clients; a stale/rejected session must not
 *   prevent the public, unauthenticated clients from being tried.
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

interface YouTubeAttempt {
  cookies: boolean
  remoteEjs: boolean
}

function errorText(error: unknown): string {
  const record = (error ?? {}) as Record<string, unknown>
  const stderr = typeof record.stderr === 'string' ? record.stderr : ''
  const message = error instanceof Error ? error.message : String(error)
  return `${stderr}\n${message}`
}

/**
 * Fallos en los que cambiar el estado de sesión puede cambiar el resultado:
 * YouTube no entregó ningún player response, rechazó la sesión, exige
 * verificación/PO token, o entregó URLs que luego responden 403 por no
 * resolver los desafíos JS. Un video privado/inexistente no se reintenta.
 */
export function isRetryableYouTubeError(error: unknown): boolean {
  return /failed to extract any player response|all player responses are invalid|sign in to confirm|not a bot|login required|please sign in|use --cookies|cookies are no longer valid|po token|http error 403|403 forbidden|signature solving failed|n challenge solving failed|requested format is not available/i
    .test(errorText(error))
}

/**
 * La opción EJS remota puede no existir en un yt-dlp viejo o no poder
 * descargarse en el VPS. En ese caso se reintenta sin la bandera; si el
 * paquete local yt-dlp-ejs está instalado, yt-dlp lo usa igualmente.
 */
export function isRemoteEjsUnavailableError(error: unknown): boolean {
  return /no such option: --remote-components|unrecognized arguments:.*--remote-components|remote component.*(?:skipped|unavailable|not available)|(?:could not|failed to) download.*(?:challenge solver|ejs)|challenge solver.*(?:could not|failed to) download/i
    .test(errorText(error))
}

function downloadArgs(
  kind: YouTubeDownloadKind,
  url: string,
  attemptDir: string,
  cookieArgs: string[],
  attempt: YouTubeAttempt,
): string[] {
  const output = path.join(attemptDir, '%(title).80s-%(id)s.%(ext)s')
  const common = [
    '--js-runtimes', 'node',
    ...(attempt.remoteEjs ? ['--remote-components', 'ejs:github'] : []),
    ...(attempt.cookies ? cookieArgs : []),
    '--output', output,
    '--trim-filenames', '200',
    '--quiet',
    url,
  ]
  // Video: prefer H.264 + AAC (WhatsApp plays AVC in MP4; VP9-in-MP4 from
  // `bestvideo+bestaudio` arrives unplayable, same as Instagram reels —
  // see instagram.ts). `best` (combined H.264 ≤720p) before the plain
  // merge fallback.
  return kind === 'video'
    ? [
      ...common.slice(0, -1),
      '--format', 'bv*[vcodec^=avc1]+ba[acodec^=mp4a]/best/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '--embed-metadata',
      url,
    ]
    : [
      ...common.slice(0, -1),
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', '0',
      '--embed-thumbnail',
      '--add-metadata',
      url,
    ]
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
  const hasCookies = cookieArgs.length > 0

  // No se usa --no-warnings: yt-dlp imprime ahí la causa útil (cookies
  // rotadas, desafío JS sin resolver, cliente omitido) y el clasificador
  // la necesita. El usuario no ve ese stderr crudo.
  const attempts: YouTubeAttempt[] = [
    { cookies: hasCookies, remoteEjs: true },
    ...(hasCookies ? [{ cookies: false, remoteEjs: true }] : []),
    { cookies: hasCookies, remoteEjs: false },
    ...(hasCookies ? [{ cookies: false, remoteEjs: false }] : []),
  ]

  const failures: string[] = []
  let lastError: unknown
  for (const [index, attempt] of attempts.entries()) {
    const attemptDir = path.join(tempDir, `attempt-${index + 1}`)
    await ensureTempDir(attemptDir)
    try {
      await runTrackedTool(
        'yt-dlp',
        kind === 'video' ? 'yt-dlp youtube video' : 'yt-dlp youtube mp3',
        downloadArgs(kind, url, attemptDir, cookieArgs, attempt),
      )
      const produced = await listProducedFiles(attemptDir, url)
      const files = produced.filter((file) => file.kind === (kind === 'mp3' ? 'audio' : 'video'))
      if (!files.length) throw new Error('YouTube no produjo archivos para este enlace.')
      return {
        files,
        sourceUrl: url,
        provider: attempt.cookies || !hasCookies ? 'yt-dlp' : 'yt-dlp (sin cookies)',
        cookiesUsed: attempt.cookies,
        kind,
      }
    } catch (error) {
      lastError = error
      const label = `${attempt.cookies ? 'con cookies' : 'sin cookies'}${attempt.remoteEjs ? ' + EJS' : ''}`
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)

      if (isRemoteEjsUnavailableError(error)) {
        const remainingWithoutEjs = attempts.slice(index + 1).filter((candidate) => !candidate.remoteEjs)
        attempts.splice(index + 1, attempts.length, ...remainingWithoutEjs)
      }
      const next = attempts[index + 1]
      if (!next) break
      // Pasar de EJS remoto a sin EJS solo tiene sentido si esa bandera o
      // su descarga fueron el problema. Cambiar cookies sí se intenta ante
      // rechazos de sesión/player/403.
      const onlyRemovingEjs = attempt.cookies === next.cookies && attempt.remoteEjs && !next.remoteEjs
      if (onlyRemovingEjs) {
        if (!isRemoteEjsUnavailableError(error)) break
      } else if (!isRetryableYouTubeError(error) && !isRemoteEjsUnavailableError(error)) {
        break
      }
    }
  }

  const combined = failures.length > 1
    ? new Error(`YouTube: ${failures.join(' · reintento ')}`)
    : lastError
  throw classifyDownloadError(combined, 'youtube', hasCookies)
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
