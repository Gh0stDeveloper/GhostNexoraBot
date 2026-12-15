import { load } from 'cheerio'

export type GoogleDriveLink = { kind: 'file' | 'folder'; id: string }

export type GoogleDriveEntry = {
  id: string
  name: string
  kind: 'file' | 'folder'
}

export type GoogleDriveFolderListing = {
  entries: GoogleDriveEntry[]
  truncated: boolean
}

/** Máximo de entradas que se muestran numeradas en un solo mensaje. */
export const GOOGLE_DRIVE_FOLDER_LIMIT = 100

/** Tiempo que una selección numérica de carpeta sigue activa. */
export const GOOGLE_DRIVE_SELECTION_TTL_MS = 5 * 60_000

const DRIVE_ID = '[a-zA-Z0-9_-]+'

/**
 * Identifica si un enlace de Google Drive apunta a un archivo o a una
 * carpeta. Cubre las variantes que comparte la app móvil
 * (/drive/mobile/folders/<id>), la web (/drive/folders/<id>,
 * /drive/u/0/folders/<id>), archivos (/file/d/<id>/view, /open?id=<id>,
 * /uc?id=<id>), documentos de Google (/document/d/<id>, etc.) y enlaces
 * directos de descarga (drive.usercontent.google.com/uc?id=<id>&
 * export=download y su variante /download?id=<id>).
 */
export function parseGoogleDriveLink(input: string): GoogleDriveLink | null {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    return null
  }
  if (!['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com'].includes(url.hostname)) return null

  const folderPath = url.pathname.match(new RegExp(`/folders/(${DRIVE_ID})`))
  if (folderPath) return { kind: 'folder', id: folderPath[1] }

  const idParam = url.searchParams.get('id')
  if (idParam && /folderview/i.test(url.pathname)) return { kind: 'folder', id: idParam }

  const filePath = url.pathname.match(new RegExp(`/d/(${DRIVE_ID})`))
  if (filePath) return { kind: 'file', id: filePath[1] }

  if (idParam) return { kind: 'file', id: idParam }
  return null
}

/**
 * Extrae las entradas del HTML de embeddedfolderview, la vista pública
 * embebible de una carpeta compartida como «Cualquiera con el enlace».
 * Cada entrada es un .flip-entry con enlace a /file/d/<id> o a
 * /drive/folders/<id> (subcarpeta) y el nombre en .flip-entry-title.
 */
export function parseGoogleDriveFolderHtml(html: string, folderId: string): GoogleDriveFolderListing {
  const $ = load(html)
  const entries = new Map<string, GoogleDriveEntry>()

  const add = (href: string | undefined, rawName: string) => {
    if (!href) return
    const folder = href.match(new RegExp(`/folders/(${DRIVE_ID})`))
    const file = href.match(new RegExp(`/file/d/(${DRIVE_ID})`))
    const match = folder ?? file
    if (!match) return
    const id = match[1]
    if (id === folderId || entries.has(id)) return
    const name = rawName.replace(/\s+/g, ' ').trim()
    if (!name) return
    entries.set(id, { id, name, kind: folder ? 'folder' : 'file' })
  }

  $('.flip-entry').each((_, element) => {
    const anchor = $(element).find('a[href]').first()
    add(anchor.attr('href'), $(element).find('.flip-entry-title').first().text())
  })

  // Respaldo por si Google cambia las clases de la vista embebida:
  // cualquier enlace directo a archivo/carpeta con texto visible.
  if (!entries.size) {
    $('a[href*="/file/d/"], a[href*="/folders/"]').each((_, element) => {
      add($(element).attr('href'), $(element).find('.flip-entry-title').first().text() || $(element).text())
    })
  }

  const all = [...entries.values()]
  return {
    entries: all.slice(0, GOOGLE_DRIVE_FOLDER_LIMIT),
    truncated: all.length > GOOGLE_DRIVE_FOLDER_LIMIT,
  }
}

/**
 * Lista el contenido de una carpeta pública sin API key usando la vista
 * embebida de Drive. Lanza errores en español listos para el usuario si
 * la carpeta es privada, no existe o está vacía.
 */
export async function listGoogleDriveFolder(folderId: string): Promise<GoogleDriveFolderListing> {
  const response = await fetch(
    `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`,
    {
      redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 GhostNexoraBot/1.0' },
      signal: AbortSignal.timeout(30_000),
    },
  ).catch(() => null)

  if (!response || !response.ok) {
    throw new Error('No pude abrir esa carpeta de Google Drive. Revisa que el enlace sea correcto y que esté compartida como «Cualquiera con el enlace».')
  }

  const finalHost = (() => {
    try { return new URL(response.url).hostname } catch { return '' }
  })()
  const html = await response.text()

  if (finalHost === 'accounts.google.com' || /ServiceLogin|accounts\.google\.com\/v3\/signin/i.test(html)) {
    throw new Error('Esa carpeta de Google Drive es privada. Compártela como «Cualquiera con el enlace» e inténtalo de nuevo.')
  }

  const listing = parseGoogleDriveFolderHtml(html, folderId)
  if (!listing.entries.length) {
    throw new Error('Esa carpeta de Google Drive está vacía o no es pública. Si tiene archivos, compártela como «Cualquiera con el enlace» e inténtalo de nuevo.')
  }
  return listing
}

/** Texto numerado de una carpeta, listo para responder en el chat. */
export function formatGoogleDriveFolderList(
  listing: GoogleDriveFolderListing,
  prefix: string,
  folderName?: string,
): string {
  const lines = listing.entries.map((entry, index) =>
    entry.kind === 'folder'
      ? `${index + 1}. 📁 ${entry.name}/`
      : `${index + 1}. 📄 ${entry.name}`)
  return [
    `☁️ *GOOGLE DRIVE · CARPETA*${folderName ? `\n📁 ${folderName}` : ''}`,
    '',
    ...lines,
    ...(listing.truncated
      ? ['', `⚠️ Solo muestro las primeras ${GOOGLE_DRIVE_FOLDER_LIMIT} entradas de la carpeta.`]
      : []),
    '',
    '👉 Responde solo con el *número* del archivo que quieres descargar.',
    `Las carpetas 📁 se abren con su número. También puedes usar *${prefix}gdrive <número>*.`,
    'La selección vence en 5 minutos.',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Selección numérica pendiente, por instancia + chat + usuario. En memoria:
// si el bot se reinicia la selección se pierde y basta repetir el comando.
// ---------------------------------------------------------------------------

export type GoogleDriveSelectionKey = {
  instanceId?: number
  chatId: string
  sender: string
}

type PendingSelection = {
  listing: GoogleDriveFolderListing
  expiresAt: number
}

const pendingSelections = new Map<string, PendingSelection>()

const selectionKey = ({ instanceId, chatId, sender }: GoogleDriveSelectionKey) =>
  `${instanceId ?? 'main'}:${chatId}:${sender}`

function pruneExpiredSelections(now: number) {
  for (const [key, pending] of pendingSelections) {
    if (pending.expiresAt <= now) pendingSelections.delete(key)
  }
}

export function rememberGoogleDriveSelection(
  key: GoogleDriveSelectionKey,
  listing: GoogleDriveFolderListing,
): void {
  const now = Date.now()
  pruneExpiredSelections(now)
  pendingSelections.set(selectionKey(key), {
    listing,
    expiresAt: now + GOOGLE_DRIVE_SELECTION_TTL_MS,
  })
}

/** Devuelve la selección activa del usuario o null si no hay / ya venció. */
export function peekGoogleDriveSelection(
  key: GoogleDriveSelectionKey,
): GoogleDriveFolderListing | null {
  const mapKey = selectionKey(key)
  const pending = pendingSelections.get(mapKey)
  if (!pending) return null
  if (pending.expiresAt <= Date.now()) {
    pendingSelections.delete(mapKey)
    return null
  }
  return pending.listing
}

export function clearGoogleDriveSelection(key: GoogleDriveSelectionKey): void {
  pendingSelections.delete(selectionKey(key))
}
