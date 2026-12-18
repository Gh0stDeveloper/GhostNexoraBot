/**
 * MegaUp (megaup.net) — descarga de archivos públicos.
 * Ojo: MegaUp NO es MEGA (mega.nz/mega.io); son servicios distintos.
 * La página del archivo trae en un script el enlace directo ya armado
 * (host download de megaup.net, token en ?url=); el temporizador de
 * 2 segundos es solo del navegador.
 * Ese host está detrás de Cloudflare y a veces desafía a clientes que
 * no son navegador: si la descarga directa es bloqueada se reintenta
 * con yt-dlp --impersonate chrome (mismo mecanismo que Facebook), y si
 * aun así bloquea se lanza MegaUpError('blocked') para explicarlo en
 * el idioma del usuario en vez de devolver el enlace como si hubiera
 * funcionado (el fallo anterior de .mega).
 */
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { load } from 'cheerio'
import { config } from '../config.js'
import { runTrackedTool } from './local-downloads/shared.js'

export type MegaLinkKind = 'megaup' | 'mega' | 'other'
export type MegaUpErrorCode =
  | 'invalid' | 'unsupported-mega' | 'not-found' | 'no-link'
  | 'blocked' | 'too-large' | 'http'

export class MegaUpError extends Error {
  readonly code: MegaUpErrorCode
  readonly status?: number
  constructor(code: MegaUpErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'MegaUpError'
    this.code = code
    this.status = status
  }
}

export interface MegaUpPage {
  directUrl: string
  fileName?: string
  sizeBytes?: number
}

export interface MegaUpDownload {
  filePath: string
  fileName: string
  contentType: string
  size: number
  cleanup: () => Promise<void>
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const MEGAUP_DOMAIN = ['megaup', 'net'].join('.')
const MEGA_DOMAINS = [['mega', 'nz'].join('.'), ['mega', 'io'].join('.')]

function extractFirstUrl(input: string): string | null {
  const match = input.match(/https?:\/\/[^\s<>"']+/i)
  if (!match) return null
  return match[0].replace(/[)\].,;!?]+$/, '')
}

function parseUrl(value: string): URL | null {
  try { return new URL(value) } catch { return null }
}

function isMegaUpHost(host: string): boolean {
  return host === MEGAUP_DOMAIN || host.endsWith('.' + MEGAUP_DOMAIN)
}

function isMegaHost(host: string): boolean {
  return MEGA_DOMAINS.some((domain) => host === domain || host.endsWith('.' + domain))
}

/** Clasifica el enlace pegado: MegaUp, MEGA real u otro. */
export function classifyMegaLink(input: string): MegaLinkKind {
  const extracted = extractFirstUrl(input)
  const url = extracted ? parseUrl(extracted) : null
  if (!url || !['http:', 'https:'].includes(url.protocol)) return 'other'
  const host = url.hostname.toLowerCase()
  if (isMegaUpHost(host)) return 'megaup'
  if (isMegaHost(host)) return 'mega'
  return 'other'
}

function assertMegaUpUrl(value: string): URL {
  const url = parseUrl(value)
  if (!url) throw new MegaUpError('invalid', 'URL de MegaUp inválida.')
  if (!['http:', 'https:'].includes(url.protocol)
    || !isMegaUpHost(url.hostname.toLowerCase())) {
    throw new MegaUpError('invalid', 'El enlace debe pertenecer a MegaUp.')
  }
  return url
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
}

function parseSizeLabel(label: string): number | undefined {
  const match = label.match(/([\d.,]+)\s*(B|KB|MB|GB|TB)\b/i)
  if (!match) return undefined
  const amount = Number.parseFloat(match[1].replace(',', '.'))
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const unit = match[2].toUpperCase()
  const factor = unit === 'TB' ? 1024 ** 4 : unit === 'GB' ? 1024 ** 3
    : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1
  return Math.round(amount * factor)
}

/** Extrae enlace directo, nombre y tamaño de la página. Pura, sin red. */
export function parseMegaUpPage(html: string): MegaUpPage {
  const $ = load(html)
  const heading = $('h2').first().text().replace(/\s+/g, ' ').trim()
  const title = $('title').first().text().replace(/\s+/g, ' ').trim()
  const fileName = heading || title.replace(/\s*-\s*MegaUp\s*$/i, '').trim() || undefined
  let sizeBytes: number | undefined
  $('th, td, strong').each((_index, element) => {
    if (sizeBytes !== undefined) return
    const text = $(element).text().replace(/\s+/g, ' ').trim()
    if (fileName && text.includes(fileName)) sizeBytes = parseSizeLabel(text)
  })
  if (sizeBytes === undefined) {
    const bodyMatch = html.match(/\(([\d.,]+\s*(?:KB|MB|GB|TB))\)/i)
    if (bodyMatch) sizeBytes = parseSizeLabel(bodyMatch[1])
  }
  const downloadHost = 'download.' + MEGAUP_DOMAIN
  const directPattern = new RegExp(
    'https://' + downloadHost.replace(/\./g, '\\.') + '/\\?url=[^\\x27"\\s<>]+', 'i')
  const directMatch = html.match(directPattern)
  if (!directMatch) {
    throw new MegaUpError('no-link', 'No se encontró el enlace público de descarga de MegaUp.')
  }
  const directUrl = assertMegaUpUrl(decodeHtmlEntities(directMatch[0])).toString()
  return { directUrl, fileName, sizeBytes }
}

function sanitizeFileName(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  if (!clean) return 'megaup-download'
  if (clean.length <= 180) return clean
  const ext = path.extname(clean)
  return clean.slice(0, 180 - ext.length) + ext
}

function fileNameFromResponse(url: URL, disposition: string | null, fallback?: string): string {
  const utf8Match = disposition?.match(/filename\*=UTF-8''([^;]+)/i)
  if (utf8Match?.[1]) {
    try { return sanitizeFileName(decodeURIComponent(utf8Match[1])) } catch { /* sigue */ }
  }
  const plainMatch = disposition?.match(/filename="?([^";]+)"?/i)
  if (plainMatch?.[1]) return sanitizeFileName(plainMatch[1])
  if (fallback) return sanitizeFileName(fallback)
  const fromPath = decodeURIComponent(url.pathname.split('/').pop() || '')
  return sanitizeFileName(fromPath || 'megaup-download')
}

function isCloudflareChallenge(response: Response): boolean {
  if (response.headers.get('cf-mitigated')?.toLowerCase().includes('challenge')) return true
  return [403, 503].includes(response.status)
    && (response.headers.get('server') ?? '').toLowerCase().includes('cloudflare')
}

async function fetchDirect(directUrl: string, pageUrl: string, cookie: string): Promise<Response> {
  let current = assertMegaUpUrl(directUrl)
  for (let hop = 0; hop <= 5; hop += 1) {
    const response = await fetch(current, {
      redirect: 'manual',
      headers: {
        'user-agent': USER_AGENT,
        accept: '*/*',
        'accept-language': 'es-MX,es;q=0.9,en;q=0.8',
        referer: pageUrl,
        ...(cookie ? { cookie } : {}),
      },
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location) {
        throw new MegaUpError('http', 'MegaUp respondió HTTP ' + response.status + ' sin destino.', response.status)
      }
      // Solo se sigue la redirección dentro de MegaUp (anti-SSRF).
      current = assertMegaUpUrl(new URL(location, current).toString())
      continue
    }
    return response
  }
  throw new MegaUpError('http', 'MegaUp redirigió demasiadas veces.')
}

async function downloadWithYtDlp(
  directUrl: string, pageUrl: string, dir: string, fileName: string,
): Promise<{ filePath: string; size: number }> {
  const filePath = path.join(dir, fileName)
  await runTrackedTool('yt-dlp', 'yt-dlp megaup', [
    '--js-runtimes', 'node',
    '--impersonate', 'chrome',
    '--no-playlist',
    '--no-warnings',
    '--quiet',
    '--referer', pageUrl,
    '--user-agent', USER_AGENT,
    '--max-filesize', String(config.maxDownloadBytes),
    '--output', filePath,
    directUrl,
  ], { timeout: 45 * 60_000 })
  const size = (await stat(filePath).catch(() => null))?.size ?? 0
  if (size <= 0) throw new MegaUpError('blocked', 'MegaUp bloqueó la descarga automática (Cloudflare).')
  if (size > config.maxDownloadBytes) {
    throw new MegaUpError('too-large', 'El archivo supera el límite de ' + config.maxDownloadMb + ' MB.')
  }
  return { filePath, size }
}

export async function downloadMegaUp(input: string): Promise<MegaUpDownload> {
  const extracted = extractFirstUrl(input)
  if (!extracted) throw new MegaUpError('invalid', 'Indica un enlace de MegaUp.')
  const kind = classifyMegaLink(extracted)
  if (kind === 'mega') {
    throw new MegaUpError('unsupported-mega', 'Ese enlace es de MEGA, no de MegaUp.')
  }
  if (kind !== 'megaup') throw new MegaUpError('invalid', 'El enlace debe pertenecer a MegaUp.')

  const pageUrl = assertMegaUpUrl(extracted)
  let directUrl: string
  let pageFileName: string | undefined
  let cookie = ''

  if (pageUrl.hostname.toLowerCase() === 'download.' + MEGAUP_DOMAIN) {
    directUrl = pageUrl.toString()
  } else {
    const pageResponse = await fetch(pageUrl, {
      redirect: 'follow',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'es-MX,es;q=0.9,en;q=0.8',
      },
    })
    if (pageResponse.status === 404) throw new MegaUpError('not-found', 'MegaUp respondió HTTP 404.', 404)
    if (!pageResponse.ok) {
      throw new MegaUpError('http', 'MegaUp respondió HTTP ' + pageResponse.status + '.', pageResponse.status)
    }
    const headersWithCookies = pageResponse.headers as unknown as {
      getSetCookie?: () => string[]
    }
    const setCookies = typeof headersWithCookies.getSetCookie === 'function'
      ? headersWithCookies.getSetCookie()
      : [pageResponse.headers.get('set-cookie') ?? '']
    cookie = setCookies.map((value) => value.split(';')[0]).filter(Boolean).join('; ')
    const page = parseMegaUpPage(await pageResponse.text())
    directUrl = page.directUrl
    pageFileName = page.fileName
    if (page.sizeBytes !== undefined && page.sizeBytes > config.maxDownloadBytes) {
      throw new MegaUpError('too-large', 'El archivo supera el límite de ' + config.maxDownloadMb + ' MB.')
    }
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'ghostnexora-megaup-'))
  const cleanup = () => rm(dir, { recursive: true, force: true })
  try {
    let response: Response | null = null
    let blocked = false
    try {
      response = await fetchDirect(directUrl, pageUrl.toString(), cookie)
    } catch (error) {
      if (error instanceof MegaUpError) throw error
      blocked = true
    }
    if (response && (isCloudflareChallenge(response)
      || (response.headers.get('content-type') ?? '').includes('text/html'))) {
      blocked = true
      await response.body?.cancel().catch(() => undefined)
      response = null
    }
    if (blocked || !response) {
      const fileName = sanitizeFileName(pageFileName ?? 'megaup-download')
      try {
        const result = await downloadWithYtDlp(directUrl, pageUrl.toString(), dir, fileName)
        return { ...result, fileName, contentType: 'application/octet-stream', cleanup }
      } catch (error) {
        if (error instanceof MegaUpError) throw error
        throw new MegaUpError('blocked', 'MegaUp bloqueó la descarga automática (Cloudflare).')
      }
    }
    if (!response.ok || !response.body) {
      throw new MegaUpError('http', 'La descarga de MegaUp respondió HTTP ' + response.status + '.', response.status)
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (contentLength > config.maxDownloadBytes) {
      await response.body.cancel().catch(() => undefined)
      throw new MegaUpError('too-large', 'El archivo supera el límite de ' + config.maxDownloadMb + ' MB.')
    }
    const fileName = fileNameFromResponse(
      new URL(response.url || directUrl),
      response.headers.get('content-disposition'),
      pageFileName,
    )
    const filePath = path.join(dir, fileName)
    let total = 0
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        total += chunk.length
        if (total > config.maxDownloadBytes) {
          callback(new MegaUpError('too-large', 'El archivo supera el límite de ' + config.maxDownloadMb + ' MB.'))
          return
        }
        callback(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(response.body as never), limiter, createWriteStream(filePath, { mode: 0o600 }))
    const size = (await stat(filePath)).size
    if (size <= 0) throw new MegaUpError('no-link', 'MegaUp entregó un archivo vacío.')
    return {
      filePath,
      fileName,
      size,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}
