/**
 * Instagram carousel (carrusel de imágenes) — tercer intento de `.ig`.
 *
 * Por qué existe: yt-dlp NO puede bajar imágenes de carrusel por diseño —
 * su extractor de Instagram salta todo nodo que no sea video
 * (`_extract_nodes` solo acepta `GraphVideo`/`is_video`) y falla con
 * "No video formats found!". gallery-dl sí las baja, pero solo por la API
 * v1 autenticada, y la sesión actual es rechazada por Instagram
 * (probable checkpoint, no vencida). Los videos no se ven afectados: sí
 * tienen formatos de video y siguen por su ruta de siempre.
 *
 * La vía que sí funciona (probada en vivo 2026-12-11 con el post
 * DgpvE8tEd7c, carrusel de 10 imágenes de bocchi_the_bass): traer la
 * página del post SIN cookies con yt-dlp `--write-pages` y sacar las
 * URLs de las imágenes del JSON `xig_polaris_media.if_not_gated_logged_out
 * .carousel_media` (cada hijo con `image_versions2.candidates`). Esas
 * URLs de `scontent*.cdninstagram.com` se descargan con un fetch plano,
 * sin autenticación (HTTP 200, webp).
 *
 * El dump de yt-dlp viene en DOS formatos según el camino que tome su
 * extractor, y hay que leer ambos (probado en vivo 2026-12-11 contra el
 * mismo post, con y sin `curl_cffi`):
 * - Sin `curl_cffi` (sin impersonación): yt-dlp trae la página HTML del
 *   post y el JSON viene dentro de scripts SJS
 *   (`<script type="application/json" ... data-sjs>`).
 * - Con `curl_cffi` (impersonación; el VPS lo tiene desde 2026-12-09
 *   por el arreglo de `.fb`): yt-dlp llama la API GraphQL
 *   `PolarisLoggedOutDesktopWWWPostRootContentQuery` y el dump es JSON
 *   puro (`{"data":{"xig_polaris_media":{...}}}`), SIN etiquetas SJS.
 * Leer solo el formato SJS hizo que el fallback devolviera 0 fotos en el
 * VPS aunque las 10 URLs sí estaban en el dump GraphQL.
 *
 * Limitación documentada: la música del carrusel NO sale por esta vía —
 * `seo_original_audio` es `null` en estos datos. El contenido son las
 * imágenes; el audio no bloquea el arreglo.
 *
 * Solo se usa como tercer intento en `downloadPostOrStory` (instagram.ts),
 * después de que gallery-dl Y yt-dlp fallaron, y solo para posts/stories:
 * la ruta de video (`/reel/`, `/tv/`, `/reels/`) no se toca.
 */
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { runTrackedTool, TrackedToolError } from './shared.js'

// Las etiquetas SJS llevan atributos entre `type` y `data-sjs`
// (`nonce`, `data-content-len`): no se puede exigir `data-sjs>` pegado.
const SJS_SCRIPT_RE = /<script type="application\/json"[^>]*data-sjs>([\s\S]*?)<\/script>/g

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Busca recursivamente el primer objeto con la clave dada (arrays incluidos). */
function findKeyDeep(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findKeyDeep(item, key)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (isRecord(value)) {
    if (key in value) return value[key]
    for (const child of Object.values(value)) {
      const found = findKeyDeep(child, key)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/**
 * Mejor variante de `image_versions2.candidates`: la de mayor área cuando
 * hay dimensiones, si no la primera con URL. En los datos reales de
 * Instagram los candidatos solo traen `url` (sin width/height) y el
 * primero es el original a tamaño completo — las variantes siguientes son
 * redimensionadas (`stp=dst-jpg...` en la URL).
 */
function bestCandidateUrl(candidates: unknown): string | undefined {
  if (!Array.isArray(candidates)) return undefined
  let best: string | undefined
  let bestArea = -1
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue
    const url = candidate.url
    if (typeof url !== 'string' || !url.startsWith('http')) continue
    if (best === undefined) best = url
    const width = candidate.width
    const height = candidate.height
    if (typeof width === 'number' && typeof height === 'number') {
      const area = width * height
      if (area > bestArea) {
        bestArea = area
        best = url
      }
    }
  }
  return best
}

function urlsFromMedia(media: unknown): string[] {
  if (!isRecord(media)) return []
  const gated = media.if_not_gated_logged_out
  const post = isRecord(gated) ? gated : media
  const urls: string[] = []
  const carousel = post.carousel_media
  if (Array.isArray(carousel)) {
    for (const child of carousel) {
      if (!isRecord(child)) continue
      const candidates = isRecord(child.image_versions2) ? child.image_versions2.candidates : undefined
      const url = bestCandidateUrl(candidates)
      if (url) urls.push(url)
    }
    if (urls.length) return urls
  }
  // Imagen única: el propio post trae sus `image_versions2`.
  const candidates = isRecord(post.image_versions2) ? post.image_versions2.candidates : undefined
  const single = bestCandidateUrl(candidates)
  return single ? [single] : []
}

interface DumpAnalysis {
  urls: string[]
  /** Scripts SJS encontrados en el dump (formato página HTML). */
  sjsScripts: number
  /** El dump completo parsea como JSON (formato GraphQL). */
  jsonParseable: boolean
  /** Se encontró `xig_polaris_media` en algún formato. */
  xigFound: boolean
}

/**
 * Analiza un `.dump` de yt-dlp en sus dos formatos posibles (ver la
 * cabecera del archivo): primero los scripts SJS de la página HTML y, si
 * ninguno dio URLs, el dump completo como JSON puro (respuesta GraphQL,
 * que no trae etiquetas SJS). Nunca lanza.
 */
function analyzeDump(text: string): DumpAnalysis {
  const seen = new Set<string>()
  const urls: string[] = []
  let sjsScripts = 0
  let xigFound = false
  const addFromMedia = (media: unknown): void => {
    for (const url of urlsFromMedia(media)) {
      if (!seen.has(url)) {
        seen.add(url)
        urls.push(url)
      }
    }
  }
  for (const match of text.matchAll(SJS_SCRIPT_RE)) {
    sjsScripts += 1
    let parsed: unknown
    try {
      parsed = JSON.parse(match[1] ?? '') as unknown
    } catch {
      continue
    }
    const media = findKeyDeep(parsed, 'xig_polaris_media')
    if (media === undefined) continue
    xigFound = true
    addFromMedia(media)
    if (urls.length) break
  }
  let jsonParseable = false
  try {
    const parsed = JSON.parse(text) as unknown
    jsonParseable = true
    if (!urls.length) {
      const media = findKeyDeep(parsed, 'xig_polaris_media')
      if (media !== undefined) {
        xigFound = true
        addFromMedia(media)
      }
    }
  } catch {
    // No es JSON puro (página HTML u otro texto): queda el resultado SJS.
  }
  return { urls, sjsScripts, jsonParseable, xigFound }
}

/**
 * URLs de las imágenes de un carrusel (o de una imagen única) a partir de
 * un dump de yt-dlp: la página HTML del post (scripts SJS) o la
 * respuesta GraphQL en JSON puro. Devuelve `[]` si no hay datos — nunca
 * lanza.
 */
export function extractCarouselImageUrls(pageHtml: string): string[] {
  try {
    return analyzeDump(pageHtml).urls
  } catch {
    return []
  }
}

function shortcodeFromUrl(url: string): string {
  const match = /instagram\.com\/(?:[^/?#]+\/)?(?:p|reel|tv)\/([^/?#]+)/.exec(url)
  return match?.[1] ?? 'instagram'
}

function extensionFromUrl(url: string): string {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase()
    if (ext === '.webp' || ext === '.jpg' || ext === '.jpeg' || ext === '.png') {
      return ext === '.jpeg' ? '.jpg' : ext
    }
  } catch {
    // URL inválida: cae al valor por defecto.
  }
  return '.jpg'
}

/**
 * Cola del stderr de yt-dlp en una línea, para el diagnóstico del log.
 */
function stderrTail(stderr: string, max = 200): string {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines.slice(-2).join(' ').replace(/\s+/g, ' ').slice(-max)
}

/**
 * Descarga las imágenes de un carrusel de Instagram a `tempDir`:
 * 1. yt-dlp `--write-pages --skip-download` SIN cookies (con cookies toma
 *    la rama con sesión y falla antes de llegar a la página) y con
 *    `cwd = tempDir`, para que los `.dump` caigan ahí. Que yt-dlp salga
 *    con error es lo esperado en un carrusel ("No video formats found"):
 *    lo que importa son los `.dump`, no su código de salida — pero el
 *    error se captura para el diagnóstico si el fallback no saca fotos.
 * 2. Extrae las URLs de TODOS los `.dump` (página HTML con SJS y/o
 *    respuesta GraphQL en JSON puro, según el camino del extractor),
 *    deduplicadas, y descarga cada imagen con fetch.
 * 3. Borra los `.dump` después (si no, `listProducedFiles` los contaría
 *    como archivos producidos).
 *
 * Devuelve las rutas de las imágenes descargadas. Lanza si no se pudo
 * obtener ninguna; el error lleva un diagnóstico compacto (salida de
 * yt-dlp, inventario de dumps con tamaños y resultado del parseo por
 * dump) para que el log diga el paso exacto que murió, en vez de tragar
 * la causa en un `[]` silencioso.
 */
export async function downloadCarouselImages(url: string, tempDir: string): Promise<string[]> {
  let toolError: unknown
  try {
    await runTrackedTool('yt-dlp', 'yt-dlp instagram carousel page', [
      '--write-pages',
      '--skip-download',
      '--no-warnings',
      url,
    ], { cwd: tempDir })
  } catch (error) {
    toolError = error
  }

  const seen = new Set<string>()
  const imageUrls: string[] = []
  const inventory: string[] = []
  try {
    const entries = (await readdir(tempDir)).filter((name) => name.endsWith('.dump')).sort()
    for (const name of entries) {
      const text = await readFile(path.join(tempDir, name), 'utf8').catch(() => '')
      const analysis = analyzeDump(text)
      inventory.push(
        `${name} ${Buffer.byteLength(text)}B sjs=${analysis.sjsScripts} json=${analysis.jsonParseable ? 'sí' : 'no'} xig=${analysis.xigFound ? 'sí' : 'no'} urls=${analysis.urls.length}`,
      )
      for (const imageUrl of analysis.urls) {
        if (!seen.has(imageUrl)) {
          seen.add(imageUrl)
          imageUrls.push(imageUrl)
        }
      }
    }
  } finally {
    const dumps = (await readdir(tempDir).catch(() => [] as string[])).filter((name) => name.endsWith('.dump'))
    await Promise.all(dumps.map((name) => rm(path.join(tempDir, name), { force: true })))
  }

  const toolPart = toolError === undefined
    ? 'yt-dlp exit=0'
    : toolError instanceof TrackedToolError
      ? `yt-dlp exit=${toolError.exitCode ?? '?'} stderr="${stderrTail(toolError.stderr)}"`
      : `yt-dlp error="${stderrTail(toolError instanceof Error ? toolError.message : String(toolError))}"`
  const diagnostic = `${toolPart}; dumps: ${inventory.length ? inventory.join('; ') : 'ninguno'}`

  if (!imageUrls.length) {
    throw new Error(`Instagram: no se encontraron imágenes del carrusel en la página del post. Diagnóstico: ${diagnostic}`)
  }

  const shortcode = shortcodeFromUrl(url)
  const downloaded: string[] = []
  for (const [index, imageUrl] of imageUrls.entries()) {
    const fileName = `${shortcode}_${String(index + 1).padStart(2, '0')}${extensionFromUrl(imageUrl)}`
    const filePath = path.join(tempDir, fileName)
    try {
      const response = await fetch(imageUrl, { signal: AbortSignal.timeout(60_000) })
      if (!response.ok) continue
      const contentType = response.headers.get('content-type') ?? ''
      if (!contentType.startsWith('image/')) continue
      const buffer = Buffer.from(await response.arrayBuffer())
      if (!buffer.length) continue
      await writeFile(filePath, buffer)
      downloaded.push(filePath)
    } catch {
      continue
    }
  }
  if (!downloaded.length) {
    throw new Error(`Instagram: no se pudo descargar ninguna imagen del carrusel (${imageUrls.length} URLs encontradas). Diagnóstico: ${diagnostic}`)
  }
  return downloaded
}
