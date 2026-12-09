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

async function downloadPostOrStory(
  url: string,
  type: 'post' | 'story',
  baseName: string,
  tempDir: string,
  cookieArgs: string[],
): Promise<{ fallbackUsed: boolean }> {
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
    await downloadWithYtDlp(url, baseName, tempDir, cookieArgs).catch((ytDlpError: unknown) => {
      throw new Error(`Instagram: gallery-dl falló (${galleryError}) y el reintento con yt-dlp también (${compactError(ytDlpError)}).`)
    })
    return { fallbackUsed: true }
  }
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
    if (type === 'video' || type === 'unknown') {
      await downloadWithYtDlp(url, baseName, tempDir, cookieArgs)
    } else {
      fallbackUsed = (await downloadPostOrStory(url, type, baseName, tempDir, cookieArgs)).fallbackUsed
    }

    const files = await listProducedFiles(tempDir, url)
    if (!files.length) throw new Error('Instagram no produjo archivos para este enlace.')
    return {
      files,
      sourceUrl: url,
      provider: fallbackUsed ? 'gallery-dl→yt-dlp' : type === 'video' || type === 'unknown' ? 'yt-dlp' : 'gallery-dl',
      cookiesUsed,
      type,
      fallbackUsed,
    }
  } catch (error) {
    throw classifyDownloadError(error, 'instagram', cookiesUsed)
  }
}
