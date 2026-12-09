/**
 * Per-network cookie files for local downloads (Phase 1).
 *
 * Pedro's scripts each read a cookies file next to the script
 * (`cookies_ig.txt`, `cookies_x.txt`, `cookies_youtube.txt`; TikTok had
 * none, but Pedro corrected this on 2026-12-08: in the bot TikTok MUST also
 * use its per-network file). In the bot the files live per network under
 * the convention already documented in `.env.example:82-84`:
 *
 *   /var/lib/ghost-nexora-bot/cookies/<red>/cookies.txt
 *   red = youtube | tiktok | instagram | x | facebook
 *
 * Cookie-path decision: there is NO config value for a per-network cookies
 * directory — `config.ts` only has the single legacy `YTDLP_COOKIES_FILE`
 * (`config.ts:81`, resolved at `config.ts:170-172`). So the base directory
 * is the documented `/var/lib/ghost-nexora-bot/cookies/` path, hardcoded as
 * {@link DEFAULT_COOKIES_BASE_DIR}. Every resolver below accepts an
 * optional `baseDir` override so Phase 2 (the `.cookies <red>` command) and
 * tests can point elsewhere without editing this module; if a
 * `LOCAL_DOWNLOADS_COOKIES_DIR`-style config value is ever added to
 * `config.ts`, it should be threaded through that parameter. The `.cookies`
 * command MUST write to exactly the path {@link cookieFilePath} returns —
 * one source of truth for the location.
 *
 * Legacy fallback: when a per-network file does not exist,
 * {@link cookieArgsFor} falls back to the legacy global
 * `config.ytdlpCookiesFile` (if set and present on disk). This preserves
 * the current Instagram behaviour (`social-media-download.ts:128-132`,
 * `ytDlpCookieArgs()`), and is safe because yt-dlp only sends cookies
 * whose domain matches the target site. Pass
 * `{ legacyFallback: false }` to disable it.
 *
 * Validation is deliberately lenient: a Netscape file is accepted when it
 * has the `# Netscape HTTP Cookie File` header OR at least one non-comment
 * line with 7+ tab-separated fields (domain, flag, path, secure,
 * expiration, name, value). Empty files and garbage are rejected.
 */
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { config } from '../../config.js'

export type CookieNetwork = 'youtube' | 'tiktok' | 'instagram' | 'x' | 'facebook'

export const COOKIE_NETWORKS: readonly CookieNetwork[] = ['youtube', 'tiktok', 'instagram', 'x', 'facebook']

/** Documented cookies base dir (`.env.example:82-84`). See header note. */
export const DEFAULT_COOKIES_BASE_DIR = '/var/lib/ghost-nexora-bot/cookies'

export interface CookieResolveOptions {
  baseDir?: string
  /** Fall back to the legacy global YTDLP_COOKIES_FILE when the per-network file is missing. Default true. */
  legacyFallback?: boolean
}

export interface ResolvedCookieFile {
  file: string | null
  /** True when the file is the per-network one, false when it is the legacy global fallback (or none). */
  perNetwork: boolean
}

export function cookieFilePath(network: CookieNetwork, baseDir = DEFAULT_COOKIES_BASE_DIR): string {
  return path.join(baseDir, network, 'cookies.txt')
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

/** Per-network file path when it exists on disk, else null. */
export async function resolveCookieFile(
  network: CookieNetwork,
  baseDir = DEFAULT_COOKIES_BASE_DIR,
): Promise<string | null> {
  const file = cookieFilePath(network, baseDir)
  return (await fileExists(file)) ? file : null
}

/** Legacy global file (`YTDLP_COOKIES_FILE`) when set and present, else null. */
export async function legacyCookieFile(): Promise<string | null> {
  const file = config.ytdlpCookiesFile
  if (!file) return null
  return (await fileExists(file)) ? file : null
}

export async function resolveCookieFileWithFallback(
  network: CookieNetwork,
  options: CookieResolveOptions = {},
): Promise<ResolvedCookieFile> {
  const perNetwork = await resolveCookieFile(network, options.baseDir)
  if (perNetwork) return { file: perNetwork, perNetwork: true }
  if (options.legacyFallback !== false) {
    const legacy = await legacyCookieFile()
    if (legacy) return { file: legacy, perNetwork: false }
  }
  return { file: null, perNetwork: false }
}

export async function hasCookieFile(network: CookieNetwork, options: CookieResolveOptions = {}): Promise<boolean> {
  return (await resolveCookieFileWithFallback(network, options)).file !== null
}

/**
 * `--cookies <file>` argv for yt-dlp / gallery-dl when a cookie file
 * exists for the network (per-network first, legacy global as fallback),
 * otherwise an empty array. Mirrors the scripts' `opciones_cookies()` and
 * the existing `ytDlpCookieArgs()` precedent.
 */
export async function cookieArgsFor(
  network: CookieNetwork,
  options: CookieResolveOptions = {},
): Promise<string[]> {
  const resolved = await resolveCookieFileWithFallback(network, options)
  return resolved.file ? ['--cookies', resolved.file] : []
}

export interface CookieValidation {
  valid: boolean
  entries: number
  reason?: string
}

/**
 * Lenient Netscape-format check. Valid when at least one non-comment line
 * has 7+ fields with a non-empty cookie name. The header alone (zero
 * entries) and garbage both fail.
 */
export function validateCookieContent(text: string): CookieValidation {
  let entries = 0
  let sawHeader = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      if (line.toLowerCase().startsWith('# netscape http cookie file')) sawHeader = true
      continue
    }
    const fields = line.includes('\t') ? line.split('\t') : line.split(/\s+/)
    if (fields.length >= 7 && (fields[5] ?? '').trim() !== '' && fields[6] !== undefined) entries += 1
  }
  if (entries > 0) return { valid: true, entries }
  if (sawHeader) return { valid: false, entries: 0, reason: 'El archivo tiene el encabezado Netscape pero ninguna cookie.' }
  return { valid: false, entries: 0, reason: 'El archivo no tiene el formato Netscape de cookies (ni encabezado ni líneas válidas).' }
}

export async function validateCookieFile(filePath: string): Promise<CookieValidation> {
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch {
    return { valid: false, entries: 0, reason: `No se pudo leer el archivo de cookies: ${filePath}` }
  }
  return validateCookieContent(text)
}

/**
 * `name=value; name=value` header built from a Netscape file, for web
 * requests that cannot take `--cookies` (Instagram topsearch in
 * `search.ts`). Returns null when the file has no usable entries.
 */
export async function buildCookieHeader(filePath: string): Promise<string | null> {
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch {
    return null
  }
  const pairs: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const fields = line.includes('\t') ? line.split('\t') : line.split(/\s+/)
    if (fields.length < 7) continue
    const name = (fields[5] ?? '').trim()
    const value = fields[6] ?? ''
    if (name) pairs.push(`${name}=${value}`)
  }
  return pairs.length ? pairs.join('; ') : null
}

export interface CookieFileStatus {
  network: CookieNetwork
  path: string
  exists: boolean
  valid: boolean
  entries: number
  reason?: string
}

/** Diagnostic snapshot for one network (used by the future `.cookies` command). */
export async function cookieFileStatus(
  network: CookieNetwork,
  baseDir = DEFAULT_COOKIES_BASE_DIR,
): Promise<CookieFileStatus> {
  const file = cookieFilePath(network, baseDir)
  if (!(await fileExists(file))) {
    return { network, path: file, exists: false, valid: false, entries: 0, reason: 'No existe el archivo de cookies de esta red.' }
  }
  const validation = await validateCookieFile(file)
  return { network, path: file, exists: true, valid: validation.valid, entries: validation.entries, reason: validation.reason }
}
