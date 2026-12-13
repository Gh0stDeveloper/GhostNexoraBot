/**
 * Instagram — TypeScript port of `Instagram_1_0_zqxy.py` (Pedro's Termux script).
 *
 * Script behaviour preserved:
 * - Type by URL: `/reel/` | `/tv/` | `/reels/` = video -> yt-dlp
 *   `--format best/bv*+ba/b --merge-output-format mp4 --remux-video mp4`
 *   (CORRECTION 2026-12-09, verified against a real reel: the script's
 *   `bestvideo+bestaudio/best` picks Instagram's DASH renditions, whose
 *   video is VP9-only — the `-F` list has no avc1 video format at all.
 *   Merged into MP4 that file is VP9-in-MP4, which WhatsApp cannot play:
 *   the video arrives "corrupt" and unplayable. The progressive
 *   renditions (`best`, IDs 1/2/3) are H.264 + AAC MP4 and play fine, so
 *   video downloads prefer `best` (720p H.264) with the DASH merge only
 *   as fallback. `--recode-video mp4` does NOT fix this: yt-dlp skips the
 *   recode because VP9-in-MP4 already "is" MP4.)
 * - `/stories/` = story, `/p/` = post -> gallery-dl
 *   `--filename "{post_id}_{num:02d}.{extension}"`, and on gallery-dl
 *   failure retry with yt-dlp; unknown type -> yt-dlp.
 * - Video (bot, corrección 2026-12-13): yt-dlp con cookies puede fallar
 *   en reels cuando Instagram rechaza la sesión guardada (checkpoint:
 *   devuelve HTML y yt-dlp muere con "Failed to parse JSON"), el mismo
 *   rechazo que ya obligó al fallback de carrusel sin cookies. La ruta
 *   de video reintenta SIN cookies y, si aún falla, con gallery-dl
 *   (con y sin cookies). Antes un solo intento con cookies caía en el
 *   clasificador como "carrusel de imágenes" para reels de video.
 * - Tercer intento (bot, no está en el script): si gallery-dl Y yt-dlp
 *   fallan en un post/story, `instagram-carousel.ts` trae el dump del
 *   post sin cookies y saca las fotos del JSON (scripts SJS de la página
 *   HTML o respuesta GraphQL en JSON puro, según haya curl_cffi) —
 *   yt-dlp no baja imágenes de carrusel ("No video formats found!") y
 *   gallery-dl exige sesión válida. La música del carrusel no sale por
 *   esta vía (`seo_original_audio` es null en los datos). La ruta de
 *   video no cambia.
 * - Conversión REAL a MP4 reproducible en WhatsApp (2026-12-09):
 *   el remux de yt-dlp solo cambia el contenedor, así que un video VP9
 *   bajado en la VPS queda como VP9-in-MP4 y WhatsApp no lo reproduce.
 *   Tras la descarga, cada video se sondea con ffprobe y solo si su
 *   codec no es H.264/AAC se transcodifica con ffmpeg a H.264 + AAC con
 *   faststart (ver `transcodeVideoToMp4IfNeeded`); si ya es H.264/AAC
 *   no se toca, sin pérdida de calidad ni tiempo.
 * - Output name from the post shortcode in the URL
 *   (`instagram.com/(p|reel|tv)/<shortcode>`), fallback `"instagram"`.
 * - Cookies from the per-network file when present, passed as `--cookies`
 *   to both tools (`cookies/instagram/cookies.txt` in the bot; the script
 *   used `cookies_ig.txt` next to itself).
 *
 * Bot adaptations (documented, not in the script):
 * - Output goes to the caller-provided `tempDir` instead of the script's
 *   `descargas_instagram` folder (send-then-delete: caller owns cleanup).
 * - `--js-runtimes node` is added to yt-dlp calls, following the repo
 *   convention in `services/downloader.ts` (`ytDlpRuntimeArgs`).
 * - A hostname guard was added (script had none): non-Instagram URLs are
 *   rejected instead of being handed to the tools.
 * - Errors throw instead of printing; callers log.
 *
 * Faithful quirk kept: the script's shortcode regex only matches
 * `p|reel|tv`, so a `/reels/<id>/` URL is detected as video but its output
 * name falls back to `"instagram"` (no shortcode captured). Not "fixed"
 * here — Pedro's script is the spec.
 */
import path from 'node:path'
import { rename, rm } from 'node:fs/promises'
import { cookieArgsFor } from './cookies.js'
import { downloadCarouselImages } from './instagram-carousel.js'
import {
  classifyDownloadError,
  compactError,
  ensureTempDir,
  extractFirstUrl,
  listProducedFiles,
  runTrackedTool,
  TrackedToolError,
  type LocalDownloadResult,
} from './shared.js'

export type InstagramContentType = 'video' | 'post' | 'story' | 'unknown'

export interface InstagramDownloadResult extends LocalDownloadResult {
  type: InstagramContentType
  /** True when the gallery-dl attempt failed and the yt-dlp retry produced the files. */
  fallbackUsed: boolean
}

export function detectInstagramType(url: string): InstagramContentType {
  if (url.includes('/reel/') || url.includes('/tv/') || url.includes('/reels/')) return 'video'
  if (url.includes('/stories/')) return 'story'
  if (url.includes('/p/')) return 'post'
  return 'unknown'
}

export function shortcodeFromInstagramUrl(url: string): string {
  const match = /instagram\.com\/(?:[^/?#]+\/)?(?:p|reel|tv)\/([^/?#]+)/.exec(url)
  return match?.[1] ?? 'instagram'
}

function assertInstagramUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('URL de Instagram inválida.')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Solo se permiten URLs HTTP/HTTPS.')
  if (!/(^|\.)instagram\.com$/i.test(url.hostname)) throw new Error('La URL no pertenece a Instagram.')
  return url.toString()
}

async function downloadWithYtDlp(
  url: string,
  baseName: string,
  tempDir: string,
  cookieArgs: string[],
): Promise<void> {
  await runTrackedTool('yt-dlp', 'yt-dlp instagram', [
    '--js-runtimes', 'node',
    ...cookieArgs,
    '--format', 'best/bv*+ba/b',
    '--merge-output-format', 'mp4',
    '--remux-video', 'mp4',
    '--output', path.join(tempDir, `${baseName}_%(id)s.%(ext)s`),
    '--no-warnings',
    '--quiet',
    url,
  ])
}

async function downloadWithGalleryDl(
  url: string,
  tempDir: string,
  cookieArgs: string[],
): Promise<void> {
  await runTrackedTool('gallery-dl', 'gallery-dl instagram video', [
    ...cookieArgs,
    '--destination', tempDir,
    '--filename', '{post_id}_{num:02d}.{extension}',
    url,
  ])
}

/**
 * Ruta de video con reintentos. La sesión guardada puede estar rechazada
 * (checkpoint) aunque el contenido sea público: con cookies yt-dlp recibe
 * HTML y falla parseando JSON, sin cookies el mismo reel baja. Orden:
 * yt-dlp con cookies -> yt-dlp sin cookies -> gallery-dl con cookies ->
 * gallery-dl sin cookies (sin duplicar intentos cuando no hay cookies).
 */
async function downloadVideo(
  url: string,
  baseName: string,
  tempDir: string,
  cookieArgs: string[],
): Promise<{ fallbackUsed: boolean; provider: string }> {
  const attempts: Array<{ label: string; run: () => Promise<void> }> = []
  if (cookieArgs.length) {
    attempts.push({ label: 'yt-dlp', run: () => downloadWithYtDlp(url, baseName, tempDir, cookieArgs) })
  }
  attempts.push({ label: 'yt-dlp-sin-cookies', run: () => downloadWithYtDlp(url, baseName, tempDir, []) })
  if (cookieArgs.length) {
    attempts.push({ label: 'gallery-dl', run: () => downloadWithGalleryDl(url, tempDir, cookieArgs) })
  }
  attempts.push({ label: 'gallery-dl-sin-cookies', run: () => downloadWithGalleryDl(url, tempDir, []) })

  const errors: string[] = []
  for (const [index, attempt] of attempts.entries()) {
    try {
      await attempt.run()
      return { fallbackUsed: index > 0, provider: index === 0 ? 'yt-dlp' : attempt.label }
    } catch (error) {
      errors.push(`${attempt.label}: ${compactError(error, 400)}`)
    }
  }
  throw new Error(`Instagram: no se pudo descargar el video. Intentos: ${errors.join(' | ')}`)
}

async function downloadPostOrStory(
  url: string,
  type: 'post' | 'story',
  baseName: string,
  tempDir: string,
  cookieArgs: string[],
): Promise<{ fallbackUsed: boolean; provider?: string }> {
  try {
    await runTrackedTool('gallery-dl', `gallery-dl instagram ${type}`, [
      ...cookieArgs,
      '--destination', tempDir,
      '--filename', '{post_id}_{num:02d}.{extension}',
      url,
    ])
    return { fallbackUsed: false }
  } catch (error) {
    const galleryError = compactError(error)
    try {
      await downloadWithYtDlp(url, baseName, tempDir, cookieArgs)
    } catch (ytDlpError) {
      // Tercer intento: carrusel de imágenes. yt-dlp solo maneja video
      // ("No video formats found!") y gallery-dl necesita sesión válida;
      // el fallback saca las fotos del dump sin sesión (página HTML con
      // SJS o respuesta GraphQL en JSON puro, según haya curl_cffi).
      let carouselFiles: string[] = []
      let carouselError: unknown
      try {
        carouselFiles = await downloadCarouselImages(url, tempDir)
      } catch (error) {
        carouselError = error
      }
      if (carouselFiles.length) {
        return { fallbackUsed: true, provider: 'gallery-dl→yt-dlp→carousel-images' }
      }
      // El diagnóstico del carrusel viaja en el error: el clasificador
      // muestra al usuario el mensaje claro de siempre y conserva este
      // detalle en `DownloadFailureError.detail` para el log.
      throw new Error(`Instagram: gallery-dl falló (${galleryError}) y el reintento con yt-dlp también (${compactError(ytDlpError)}). Carrusel: ${compactError(carouselError, 900)}`)
    }
    return { fallbackUsed: true }
  }
}

interface ProbeResult {
  videoCodec: string | undefined
  audioCodec: string | undefined
}

/**
 * Codecs del archivo según ffprobe (JSON). Devuelve undefined si el
 * archivo no se puede sondear: en ese caso se deja intacto, sin regresión
 * respecto a antes del transcode. Si ffprobe no está instalado el fallo
 * es real y se propaga: el clasificador lo traduce a "Falta la
 * herramienta ffprobe en el servidor".
 */
async function probeCodecs(filePath: string): Promise<ProbeResult | undefined> {
  try {
    const { stdout } = await runTrackedTool('ffprobe', 'ffprobe instagram', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name',
      '-of', 'json',
      filePath,
    ])
    const parsed = JSON.parse(stdout) as { streams?: Array<{ codec_type?: string; codec_name?: string }> }
    const video = parsed.streams?.find((stream) => stream.codec_type === 'video')
    const audio = parsed.streams?.find((stream) => stream.codec_type === 'audio')
    return { videoCodec: video?.codec_name, audioCodec: audio?.codec_name }
  } catch (error) {
    if (error instanceof TrackedToolError && error.toolCode === 'ENOENT') throw error
    return undefined
  }
}

/**
 * Conversión REAL a MP4 reproducible en WhatsApp. Si el video ya es
 * H.264 + AAC (o H.264 sin audio) no se toca. Si no, se transcodifica
 * con ffmpeg a H.264 + AAC con faststart y se reemplaza el original
 * (el transcode va a un archivo temporal que se borra si ffmpeg falla).
 * Devuelve true si transcodificó el archivo.
 */
export async function transcodeVideoToMp4IfNeeded(filePath: string): Promise<boolean> {
  const codecs = await probeCodecs(filePath)
  if (!codecs || codecs.videoCodec === undefined) return false
  const videoOk = codecs.videoCodec === 'h264'
  const audioOk = codecs.audioCodec === undefined || codecs.audioCodec === 'aac'
  if (videoOk && audioOk) return false
  const tmpPath = `${filePath}.transcoded.mp4`
  try {
    await runTrackedTool('ffmpeg', 'ffmpeg instagram transcode', [
      '-y',
      '-i', filePath,
      ...(videoOk ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast']),
      ...(codecs.audioCodec === undefined ? [] : audioOk ? ['-c:a', 'copy'] : ['-c:a', 'aac']),
      '-movflags', '+faststart',
      tmpPath,
    ])
  } catch (error) {
    await rm(tmpPath, { force: true })
    throw error
  }
  await rename(tmpPath, filePath)
  return true
}

/**
 * Download an Instagram reel / post / story from a URL (or text
 * containing one). Writes ONLY into `tempDir`; the caller owns the
 * directory and its cleanup (send-then-delete).
 */
export async function downloadFromUrl(input: string, tempDir: string): Promise<InstagramDownloadResult> {
  const extracted = extractFirstUrl(input)
  if (!extracted) throw new Error('Indica un enlace de Instagram.')
  const url = assertInstagramUrl(extracted)
  const type = detectInstagramType(url)
  const baseName = shortcodeFromInstagramUrl(url)
  await ensureTempDir(tempDir)
  const cookieArgs = await cookieArgsFor('instagram')
  const cookiesUsed = cookieArgs.length > 0
  try {
    let fallbackUsed = false
    let provider: string | undefined
    if (type === 'video' || type === 'unknown') {
      const videoResult = await downloadVideo(url, baseName, tempDir, cookieArgs)
      fallbackUsed = videoResult.fallbackUsed
      provider = videoResult.provider
    } else {
      const postResult = await downloadPostOrStory(url, type, baseName, tempDir, cookieArgs)
      fallbackUsed = postResult.fallbackUsed
      provider = postResult.provider
    }

    let files = await listProducedFiles(tempDir, url)
    if (!files.length) throw new Error('Instagram no produjo archivos para este enlace.')
    if (type === 'video' || type === 'unknown') {
      for (const file of files) {
        if (file.kind === 'video') await transcodeVideoToMp4IfNeeded(file.filePath)
      }
      // El transcode puede cambiar el tamaño: re-listar para tamaños
      // frescos y volver a aplicar el límite configurado.
      files = await listProducedFiles(tempDir, url)
      if (!files.length) throw new Error('Instagram no produjo archivos para este enlace.')
    }
    return {
      files,
      sourceUrl: url,
      provider: provider ?? (fallbackUsed ? 'gallery-dl→yt-dlp' : type === 'video' || type === 'unknown' ? 'yt-dlp' : 'gallery-dl'),
      cookiesUsed,
      type,
      fallbackUsed,
    }
  } catch (error) {
    throw classifyDownloadError(error, 'instagram', cookiesUsed, { contentType: type })
  }
}
