/**
 * Shared internals for the local-downloads port (Phase 1).
 *
 * Port of Pedro's Termux video-download scripts to TypeScript. The scripts
 * themselves (~/workspace/user/files/*.py) are the spec; this module only
 * holds the plumbing every network module needs:
 *
 * - {@link runTrackedTool}: the execa wrapper from
 *   `services/downloader.ts` (`runTrackedTool`, lines 54-91) — ops-job
 *   tracking + SIGTERM cancellation — copied here because that function is
 *   not exported. Behaviour is identical; only the `source` tag differs
 *   (`local-downloads`) and `gallery-dl` is an allowed tool.
 * - {@link extractFirstUrl}: the scripts' `extraer_url_del_texto` verbatim.
 * - {@link listProducedFiles}: recursive listing of what a tool wrote into
 *   the caller's temp dir. Recursive on purpose: yt-dlp writes flat, but
 *   gallery-dl may create subdirectories under `--destination`.
 *
 * Send-then-delete: every download function in this folder writes ONLY into
 * the `tempDir` passed in by the caller (mkdtemp pattern, caller owns
 * cleanup) and never into a persistent folder. Functions return file paths;
 * they never send or delete anything themselves.
 */
import { mkdir, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { execa } from 'execa'
import { config } from '../../config.js'
import { createOpsJob } from '../ops-jobs.js'
import type { CookieNetwork } from './cookies.js'

export type LocalMediaKind = 'image' | 'video' | 'audio' | 'unknown'

export interface LocalDownloadedFile {
  kind: LocalMediaKind
  filePath: string
  fileName: string
  size: number
  sourceUrl: string
}

export interface LocalDownloadResult {
  files: LocalDownloadedFile[]
  sourceUrl: string
  provider: string
  cookiesUsed: boolean
}

export type TrackedTool = 'yt-dlp' | 'gallery-dl' | 'ffmpeg' | 'ffprobe'

/**
 * Error de una herramienta externa (yt-dlp / gallery-dl) con el stderr
 * real adjunto. execa no incluye el stderr en `error.message` (solo la
 * línea de invocación), así que sin esto el motivo del fallo se perdía:
 * el log y el usuario solo veían "Command failed with exit code N".
 * `message` lleva un resumen del stderr (últimas líneas de error) y el
 * código de salida; el stderr completo queda en `stderr` para el
 * clasificador de causas ({@link classifyDownloadError}).
 */
export class TrackedToolError extends Error {
  readonly tool: TrackedTool
  readonly label: string
  readonly stderr: string
  readonly stdout: string
  readonly exitCode: number | undefined
  readonly toolCode: string | undefined

  constructor(
    tool: TrackedTool,
    label: string,
    message: string,
    detail: { stderr: string; stdout: string; exitCode: number | undefined; code: string | undefined },
  ) {
    super(message)
    this.name = 'TrackedToolError'
    this.tool = tool
    this.label = label
    this.stderr = detail.stderr
    this.stdout = detail.stdout
    this.exitCode = detail.exitCode
    this.toolCode = detail.code
  }
}

function execaDetail(error: unknown): { stderr: string; stdout: string; exitCode: number | undefined; code: string | undefined } {
  const record = (error ?? {}) as Record<string, unknown>
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  return {
    stderr: text(record.stderr),
    stdout: text(record.stdout),
    exitCode: typeof record.exitCode === 'number' ? record.exitCode : undefined,
    code: typeof record.code === 'string' ? record.code : undefined,
  }
}

/**
 * Resumen del stderr: las líneas de error (las herramientas imprimen el
 * error al final) o, si no hay ninguna, las últimas líneas no vacías.
 * Sin esto el mensaje sería ruido de setup ("Setting up session"...).
 */
function stderrSummary(stderr: string, max = 500): string {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const errorIndex = lines.map((line) => /error/i.test(line)).lastIndexOf(true)
  const relevant = errorIndex >= 0 ? lines.slice(errorIndex) : lines.slice(-3)
  return relevant.join(' ').replace(/\s+/g, ' ').slice(0, max)
}

export async function runTrackedTool(
  tool: TrackedTool,
  label: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number; cwd?: string } = { timeout: 20 * 60_000 },
): Promise<{ stdout: string; stderr: string }> {
  const job = createOpsJob({
    type: tool === 'yt-dlp' ? 'yt-dlp' : 'download',
    label,
    source: 'local-downloads',
    cancellable: true,
    retryable: false,
  })
  job.start('process_started')
  let cancelled = false
  const child = execa(tool, args, {
    timeout: options.timeout ?? 20 * 60_000,
    ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  })
  job.setCancelHandler(() => {
    cancelled = true
    child.kill('SIGTERM')
    return true
  })
  try {
    const result = await child
    job.complete('process_completed')
    return { stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    if (cancelled) job.cancelled()
    else job.fail(error)
    const detail = execaDetail(error)
    const stderrText = detail.stderr.trim()
    const summary = stderrText
      ? stderrSummary(detail.stderr)
      : compactError(error instanceof Error ? error.message : String(error), 300)
    const message = detail.exitCode !== undefined
      ? `Command failed with exit code ${detail.exitCode}: ${tool} — ${summary}`
      : summary
    throw new TrackedToolError(tool, label, message, detail)
  }
}

/**
 * The scripts' `extraer_url_del_texto`: first URL in the text, or the whole
 * trimmed text when there is none (the tools then fail on it, as in Python).
 */
export function extractFirstUrl(text: string): string {
  const match = /https?:\/\/[^\s]+/.exec(text)
  return match ? match[0] : text.trim()
}

export function kindFromFileName(fileName: string): LocalMediaKind {
  const lower = fileName.toLowerCase()
  if (/\.(?:jpe?g|png|webp|avif|gif)$/.test(lower)) return 'image'
  if (/\.(?:mp3|m4a|ogg|opus|wav|flac)$/.test(lower)) return 'audio'
  if (/\.(?:mp4|webm|mov|m4v|mkv)$/.test(lower)) return 'video'
  return 'unknown'
}

export function compactError(error: unknown, max = 220): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').slice(0, max)
}

async function walkFiles(dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
}

/**
 * Everything a tool produced inside `tempDir`, newest contract first:
 * skips partial/sidecar files (`.part`, `.ytdl`, `.json`), skips empty
 * files, enforces the configured max-download size, sorted by path so
 * multi-file results (photo carousels) come back in a stable order.
 */
export async function listProducedFiles(tempDir: string, sourceUrl: string): Promise<LocalDownloadedFile[]> {
  const found: string[] = []
  await walkFiles(tempDir, found)
  const produced = found
    .filter((file) => !/\.part$/i.test(file) && !/\.ytdl$/i.test(file) && !/\.json$/i.test(file))
    .sort((a, b) => a.localeCompare(b))
  const files: LocalDownloadedFile[] = []
  for (const filePath of produced) {
    const fileStat = await stat(filePath)
    if (fileStat.size <= 0) continue
    if (fileStat.size > config.maxDownloadBytes) {
      throw new Error(`El archivo supera el límite configurado de ${config.maxDownloadMb} MB.`)
    }
    files.push({
      kind: kindFromFileName(filePath),
      filePath,
      fileName: path.basename(filePath),
      size: fileStat.size,
      sourceUrl,
    })
  }
  return files
}

export async function ensureTempDir(tempDir: string): Promise<void> {
  await mkdir(tempDir, { recursive: true })
}

// ---------------------------------------------------------------------------
// Diagnóstico de causa de error (descargas locales)
// ---------------------------------------------------------------------------
//
// Antes de esto, un fallo de descarga llegaba al usuario como un mensaje
// genérico ("No se pudo descargar ese video en este momento" / "Error
// interno en el servidor...") y al log solo como "Command failed with exit
// code N": ni Pedro ni el usuario sabían si faltaban cookies, si la
// plataforma bloqueaba la IP del VPS o si faltaba la herramienta.
// `classifyDownloadError` traduce el error real de yt-dlp / gallery-dl a
// una causa en lenguaje llano (español) + su solución, y la conserva junto
// al detalle técnico. Los patrones de abajo son literales que emiten de
// verdad estas herramientas (verificados en el código de yt-dlp y en
// ejecuciones reales): no se inventó ninguno.
//
// - "Sign in to confirm you're not a bot" es el texto que devuelve
//   YouTube cuando bloquea una IP (playabilityStatus ERROR) y que yt-dlp
//   propaga tal cual; `raise_login_required` añade el sufijo
//   "Use --cookies-from-browser or --cookies for the authentication".
// - Instagram sin cookies: gallery-dl falla con
//   "HttpError: '401 Unauthorized'" y yt-dlp con "Login required" /
//   "This content is unreachable" / "You need to log in to access this
//   content". Sin cookies, gallery-dl sale con código 4 (sin resultados)
//   y yt-dlp con código 1: ese patrón combinado también se mapea.
// - Facebook sin login: "You must log in to continue".

export const DOWNLOAD_NETWORK_LABELS: Record<CookieNetwork, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  x: 'X',
  facebook: 'Facebook',
}

export type DownloadFailureKind = 'missing-cookies' | 'blocked' | 'tool-missing' | 'no-files' | 'unknown'

/**
 * Error de descarga con causa clasificada. `message` es lo que ve el
 * usuario en WhatsApp: causa en claro + solución, y el detalle técnico
 * compacto. `kind`/`network`/`detail` quedan para el log y para el router
 * (que deja pasar estos mensajes en los comandos de YouTube).
 */
export class DownloadFailureError extends Error {
  readonly kind: DownloadFailureKind
  readonly network: CookieNetwork
  readonly detail: string

  constructor(kind: DownloadFailureKind, network: CookieNetwork, userMessage: string, detail: string) {
    super(userMessage)
    this.name = 'DownloadFailureError'
    this.kind = kind
    this.network = network
    this.detail = detail
  }
}

// Señales de que la plataforma pide inicio de sesión / verificación de
// bot. Con cookies suelen resolverse; sin ellas, la solución es subirlas.
const AUTH_PATTERNS = [
  /sign in to confirm you'?re not a bot/i,
  /not a bot/i,
  /please sign in/i,
  /login required/i,
  /you need to log in/i,
  /only available for registered users/i,
  /this content is unreachable/i,
  /you must log in to continue/i,
  /requires authentication/i,
  /confirm your age/i,
  /use --cookies/i,
  /requires cookies/i,
  /401 unauthorized/i,
  /403 forbidden/i,
  /http error 403/i,
  /authentication ?error/i,
]

// Límite de peticiones: no es falta de login, es bloqueo temporal.
const RATE_PATTERNS = [
  /429/,
  /too many requests/i,
  /rate[- ]?limit/i,
]

// El contenido ya no existe / es privado: las cookies no lo arreglan.
const UNAVAILABLE_PATTERNS = [
  /not available/i,
  /no longer available/i,
  /private video/i,
  /this video is unavailable/i,
  /content isn'?t available/i,
  /404 not found/i,
]

// Instagram/X: el error combinado "gallery-dl falló (...) y el reintento
// con yt-dlp también (...)" sin más señal: si fallaron las dos sin
// cookies, casi siempre es login requerido (caso real .ig /p/ sin cookies:
// gallery-dl salida 4 + yt-dlp salida 1).
const COMBINED_FALLBACK_PATTERN = /gallery-dl falló .* reintento con yt-dlp también/i

// Carrusel de Instagram: gallery-dl/yt-dlp devuelven HTML en vez de JSON
// (JSONDecodeError / Failed to parse JSON) o yt-dlp no encuentra formatos
// de video ("No video formats found") porque el post es un carrusel de
// imágenes, no un video (caso real .ig DgpvE8tEd7c, 2026-12-11). Esos
// textos son el traceback crudo de las herramientas: el usuario no debe
// verlos; la causa va en claro y sin el detalle pegado al mensaje (el
// detalle técnico se conserva en `DownloadFailureError.detail` para el log).
const CAROUSEL_PATTERNS = [
  /jsondecodeerror/i,
  /failed to parse json/i,
  /no video formats found/i,
]

// YouTube no entregó ningún player response (todos los clientes fueron
// rechazados) o la sesión guardada ya no sirve. Es un rechazo de
// sesión/verificación, no un error que el usuario pueda interpretar desde
// el traceback de yt-dlp: mensaje en claro y detalle solo para el log.
const YOUTUBE_PLAYER_PATTERNS = [
  /failed to extract any player response/i,
  /all player responses are invalid/i,
  /cookies are no longer valid/i,
  /po token/i,
]

// Errores que ya son claros para el usuario: no se reescriben.
const ALREADY_CLEAR_PATTERN = /^(El archivo supera el límite configurado|Indica un enlace|La URL no pertenece|URL .* inválida|Solo se permiten URLs)/i

function failure(
  kind: DownloadFailureKind,
  network: CookieNetwork,
  cause: string,
  detail: string,
): DownloadFailureError {
  const userMessage = detail ? `${cause}\n\nDetalle: ${detail}` : cause
  return new DownloadFailureError(kind, network, userMessage, detail)
}

/**
 * Traduce un error de descarga local a causa en claro. `cookiesUsed`
 * indica si la descarga usó archivo de cookies: sin cookies, un fallo de
 * login/bloqueo se reporta como "faltan las cookies" con su solución; con
 * cookies, como bloqueo de la plataforma (las cookies pueden estar
 * vencidas). El detalle técnico original se conserva en el mensaje y en
 * `DownloadFailureError.detail` (el log lo muestra).
 */
export function classifyDownloadError(
  error: unknown,
  network: CookieNetwork,
  cookiesUsed: boolean,
  options: { contentType?: string } = {},
): Error {
  if (error instanceof DownloadFailureError) return error
  const label = DOWNLOAD_NETWORK_LABELS[network]
  const message = error instanceof Error ? error.message : String(error)
  if (ALREADY_CLEAR_PATTERN.test(message)) return error instanceof Error ? error : new Error(message)

  const stderr = error instanceof TrackedToolError ? error.stderr : ''
  const code = error instanceof TrackedToolError ? error.toolCode : undefined
  const haystack = `${stderr}\n${message}`.toLowerCase()
  const detail = error instanceof TrackedToolError ? error.message : compactError(message, 500)

  const toolMatch = /spawn (yt-dlp|gallery-dl|ffmpeg|ffprobe) ENOENT/i.exec(message) ?? /spawn (yt-dlp|gallery-dl|ffmpeg|ffprobe) ENOENT/i.exec(stderr)
  if (code === 'ENOENT' || toolMatch || /\bENOENT\b/.test(haystack)) {
    const tool = toolMatch?.[1] ?? 'yt-dlp'
    return failure('tool-missing', network, `Falta la herramienta ${tool} en el servidor; no se puede descargar sin ella.`, detail)
  }
  if (/no produjo archivos/i.test(message)) {
    return failure('no-files', network, 'La descarga no produjo archivos para este enlace.', detail)
  }
  if (UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return new DownloadFailureError('unknown', network, `No se pudo descargar: ${detail}`, detail)
  }
  const isAuth = AUTH_PATTERNS.some((pattern) => pattern.test(haystack))
  const isRate = RATE_PATTERNS.some((pattern) => pattern.test(haystack))
  const isCombinedFallback = COMBINED_FALLBACK_PATTERN.test(message)
  if (network === 'youtube' && YOUTUBE_PLAYER_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return new DownloadFailureError(
      cookiesUsed ? 'blocked' : 'missing-cookies',
      network,
      cookiesUsed
        ? 'La descarga fue bloqueada por YouTube (rechazó la sesión o la verificación del reproductor). Prueba con cookies nuevas con .cookies youtube.'
        : 'Faltan las cookies de YouTube. Súbelas con .cookies youtube y vuelve a intentarlo.',
      // Tope mayor: el detalle puede traer varios intentos (con/sin
      // cookies, con/sin EJS) y el log necesita verlos todos.
      compactError(message, 2000),
    )
  }
  if (isAuth || (isCombinedFallback && !cookiesUsed)) {
    if (!cookiesUsed) {
      return failure(
        'missing-cookies',
        network,
        `Faltan las cookies de ${label}. Súbelas con .cookies ${network} y vuelve a intentarlo.`,
        detail,
      )
    }
    return failure(
      'blocked',
      network,
      `La descarga fue bloqueada por ${label} (pide iniciar sesión o verificación). Prueba con cookies nuevas con .cookies ${network}.`,
      detail,
    )
  }
  if (isRate) {
    return failure(
      'blocked',
      network,
      `La descarga fue bloqueada por ${label} (demasiadas peticiones). Espera unos minutos o sube cookies con .cookies ${network}.`,
      detail,
    )
  }
  if (options.contentType === 'video' && CAROUSEL_PATTERNS.some((pattern) => pattern.test(haystack))) {
    // Un reel/tv NO es un carrusel: los mismos textos (JSONDecodeError /
    // Failed to parse JSON / No video formats found) en la ruta de video
    // significan sesión rechazada o bloqueo, no fotos que extraer. Sin
    // esta rama el usuario veía "parece un carrusel de imágenes" para
    // reels de video (caso real 2026-12-13, tres reels seguidos).
    return new DownloadFailureError(
      'blocked',
      network,
      `No se pudo descargar ese video de ${label}: la plataforma rechazó la petición o la sesión guardada. Inténtalo de nuevo en un momento o sube cookies nuevas con .cookies ${network}.`,
      compactError(message, 2000),
    )
  }
  if (CAROUSEL_PATTERNS.some((pattern) => pattern.test(haystack))) {
    // Sin el detalle crudo en el mensaje: el usuario vería el traceback
    // de las herramientas ("Command failed with exit code 1: gallery-dl —
    // JSONDecodeError..."). El detalle queda en `detail` para el log, con
    // un tope mayor que el genérico para que el diagnóstico del fallback
    // de carrusel (salida de yt-dlp, inventario de dumps, parseo) no se
    // corte a la mitad.
    return new DownloadFailureError(
      'unknown',
      network,
      network === 'instagram'
        ? 'No se pudo descargar esa publicación de Instagram. Parece un carrusel de imágenes y no se pudieron extraer sus fotos. Inténtalo de nuevo en un momento o sube cookies nuevas con .cookies instagram.'
        : `No se pudo descargar esa publicación de ${label}: no se pudieron extraer sus datos. Inténtalo de nuevo en un momento.`,
      compactError(message, 2000),
    )
  }
  return new DownloadFailureError('unknown', network, `No se pudo descargar: ${detail}`, detail)
}
