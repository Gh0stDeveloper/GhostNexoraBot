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

export type TrackedTool = 'yt-dlp' | 'gallery-dl'

export async function runTrackedTool(
  tool: TrackedTool,
  label: string,
  args: string[],
  options: { timeout: number; maxBuffer?: number } = { timeout: 20 * 60_000 },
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
    timeout: options.timeout,
    ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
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
    throw error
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
