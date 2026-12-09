import { createHash } from 'node:crypto'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { sendCarousel, type InteractiveButton } from '../services/interactive.js'
import {
  askLempiDeepSeek,
  downloadLempiMedia,
  resolveLempiHappyMod,
  searchLempiHappyMod,
  searchLempiPinterest,
  type LempiDownloadedMedia,
  type LempiHappyModResult,
  type LempiPinterestResult,
} from '../services/lempi-api.js'
import { recordSubbotDownload } from '../services/subbot-metrics.js'

const TOKEN_TTL_MS = 30 * 60_000

type PendingDownload = {
  url: string
  kind: 'image' | 'video' | 'audio' | 'document'
  baseName: string
  expiresAt: number
}

const pendingDownloads = new Map<string, PendingDownload>()

function rememberDownload(item: Omit<PendingDownload, 'expiresAt'>) {
  const token = createHash('sha256')
    .update(`${item.url}:${Date.now()}:${Math.random()}`)
    .digest('hex')
    .slice(0, 12)
  pendingDownloads.set(token, { ...item, expiresAt: Date.now() + TOKEN_TTL_MS })
  return token
}

function takeDownload(token: string) {
  const item = pendingDownloads.get(token.trim())
  if (!item) throw new Error('Ese enlace expiró. Vuelve a realizar la búsqueda.')
  pendingDownloads.delete(token.trim())
  if (item.expiresAt <= Date.now()) throw new Error('Ese enlace expiró. Vuelve a realizar la búsqueda.')
  return item
}

function requireQuery(ctx: LegacyCompatibleCommandContext, usage: string) {
  const query = ctx.argText.trim()
  if (query.length < 2) throw new Error(usage)
  return query.slice(0, 500)
}

function formatBytes(value: number) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`
  return `${(value / 1024 ** 2).toFixed(1)} MB`
}

function inferFenceLanguage(lines: string[]) {
  const sample = lines.slice(0, 10).join('\n')
  if (/^\s*(?:from\s+\S+\s+import|import\s+\S+|def\s+\w+\(|class\s+\w+[:(]|print\s*\()/m.test(sample)) return 'python'
  if (/\b(?:const|let|var|function|interface|type)\s+\w+|=>|console\.log\(/.test(sample)) return /interface\s+\w+|type\s+\w+\s*=|:\s*(?:string|number|boolean)\b/.test(sample) ? 'typescript' : 'javascript'
  if (/^\s*(?:sudo\s+|apt\s+|npm\s+|pnpm\s+|yarn\s+|git\s+|curl\s+|systemctl\s+|journalctl\s+|#!\/bin\/(?:ba)?sh)/m.test(sample)) return 'bash'
  if (/^\s*[\[{]/.test(sample.trim()) && /[}\]]\s*$/.test(sample.trim())) return 'json'
  if (/<(?:html|div|span|script|body|head|section)\b/i.test(sample)) return 'html'
  if (/\bSELECT\b[\s\S]+\bFROM\b|\bCREATE\s+TABLE\b/i.test(sample)) return 'sql'
  if (/^[.#]?[\w-]+\s*\{[^}]*:[^}]*\}/m.test(sample)) return 'css'
  if (/\b(?:package|import)\s+\w+|func\s+\w+\s*\(/.test(sample)) return 'go'
  if (/\b(?:fn|let mut|struct|impl)\s+\w+/.test(sample)) return 'rust'
  if (/^\s*(?:public\s+class|private\s+class|System\.out\.println)\b/m.test(sample)) return 'java'
  return 'text'
}

function normalizeCodeFences(input: string) {
  const lines = input.replace(/\r\n/g, '\n').split('\n')
  let inside = false
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^```\s*([^\s`]*)\s*$/.exec(lines[index]!)
    if (!match) continue
    if (inside) {
      inside = false
      lines[index] = '```'
      continue
    }
    inside = true
    if (!match[1]) lines[index] = `\`\`\`${inferFenceLanguage(lines.slice(index + 1, index + 11))}`
  }
  if (inside) lines.push('```')
  return lines.join('\n').trim()
}

function splitForWhatsApp(input: string, limit = 3500) {
  const text = normalizeCodeFences(input)
  const lines = text.split('\n')
  const chunks: string[] = []
  let current = ''
  let activeFence: string | null = null
  const flush = () => {
    const trimmed = current.trimEnd()
    if (!trimmed) return
    chunks.push(activeFence ? `${trimmed}\n\`\`\`` : trimmed)
    current = activeFence ? `${activeFence}\n` : ''
  }
  for (const line of lines) {
    const fence = /^```[^\s`]*\s*$/.exec(line)
    const addition = `${current ? '\n' : ''}${line}`
    if (current.length + addition.length > limit && current) flush()
    current += `${current ? '\n' : ''}${line}`
    if (fence) activeFence = activeFence ? null : line
  }
  if (current.trim()) chunks.push(current.trimEnd())
  return chunks
}

async function sendFormattedText(ctx: LegacyCompatibleCommandContext, text: string) {
  for (const chunk of splitForWhatsApp(text)) await ctx.reply(chunk)
}

function pinterestBody(item: LempiPinterestResult) {
  return [
    item.title ? item.title.slice(0, 480) : 'Imagen de Pinterest',
    item.author ? `Autor: ${item.author}` : '',
    item.likes ? `Likes: ${item.likes}` : '',
    item.type ? `Tipo: ${item.type}` : 'Tipo: imagen',
  ].filter(Boolean).join('\n')
}

async function sendImagesDirectly(ctx: LegacyCompatibleCommandContext, items: Array<{ url: string; baseName: string }>, source: string) {
  let sent = 0
  let total = 0
  for (const item of items.slice(0, 12)) {
    try {
      const result = await downloadLempiMedia(item.url, { kind: 'image', baseName: item.baseName })
      try {
        await ctx.socket.sendMessage(ctx.chatId, {
          image: { url: result.filePath },
          caption: sent === 0
            ? `📥 *${source}*\n━━━━━━━━━━━━━━\n🖼️ Imágenes: *${items.length}*\n📏 Peso: *${formatBytes(result.size)}*\n👻 Ghost Nexora Bot`
            : undefined,
        }, { quoted: sent === 0 ? ctx.message : undefined })
        sent += 1
        total += result.size
      } finally {
        await result.cleanup()
      }
    } catch {
      // Continue with the remaining media.
    }
  }
  if (!sent) throw new Error(`No se pudo descargar ninguna imagen de ${source}.`)
  recordSubbotDownload(ctx.instanceId, total)
  return sent
}

async function showPinterest(ctx: LegacyCompatibleCommandContext, query: string) {
  const results = await searchLempiPinterest(query, 20)
  const images = results
    .map((item, index) => item.download ? { url: item.download, baseName: `pinterest-${index + 1}` } : null)
    .filter((item): item is { url: string; baseName: string } => Boolean(item))
  if (!images.length) throw new Error('No encontré imágenes de Pinterest para esa búsqueda.')
  await ctx.reply(`📥 *PINTEREST*\n━━━━━━━━━━━━━━\n⬇️ Descargando ${Math.min(12, images.length)} imágenes...`)
  const sent = await sendImagesDirectly(ctx, images, 'Pinterest')
  await ctx.reply(`✅ *PINTEREST*\n━━━━━━━━━━━━━━\n📤 ${sent} imágenes enviadas.`)
}

function happyModBody(item: LempiHappyModResult) {
  return [
    item.version ? `Versión: ${item.version}` : '',
    'APK modificada: revisa permisos antes de instalar.',
  ].filter(Boolean).join('\n')
}

async function showHappyMod(ctx: LegacyCompatibleCommandContext, query: string) {
  const results = await searchLempiHappyMod(query, 20)
  if (!results.length) throw new Error('No encontré APKs para esa búsqueda.')
  await sendCarousel(ctx.socket, ctx.chatId, ctx.message, {
    title: '🧩 HAPPYMOD · APK',
    body: `Resultados para: ${query}`,
    footer: 'Ghost Nexora Bot',
    cards: results.map((item, index) => {
      const token = rememberDownload({
        url: item.download ?? item.url,
        kind: 'document',
        baseName: `happymod-${index + 1}`,
      })
      const buttons: InteractiveButton[] = [
        { type: 'reply', text: '⬇️ Descargar APK', id: `${ctx.prefix}happymoddl ${token}` },
      ]
      if (item.url) buttons.push({ type: 'url', text: '🌐 Abrir', url: item.url })
      return {
        title: `#${item.numero ?? index + 1} · ${item.nombre}`,
        body: happyModBody(item),
        imageUrl: item.imagen,
        footer: 'Ghost Nexora Bot',
        buttons,
      }
    }),
  })
}

async function sendDownloadedMedia(ctx: LegacyCompatibleCommandContext, result: LempiDownloadedMedia, label: string, quoted: boolean) {
  const caption = `📥 *${label}*\n━━━━━━━━━━━━━━\n📦 ${formatBytes(result.size)}\n👻 Ghost Nexora Bot`
  if (result.kind === 'image') {
    await ctx.socket.sendMessage(ctx.chatId, { image: { url: result.filePath }, caption }, { quoted: quoted ? ctx.message : undefined })
  } else if (result.kind === 'video') {
    await ctx.socket.sendMessage(ctx.chatId, { video: { url: result.filePath }, mimetype: 'video/mp4', caption }, { quoted: quoted ? ctx.message : undefined })
  } else if (result.kind === 'audio') {
    await ctx.socket.sendMessage(ctx.chatId, { audio: { url: result.filePath }, mimetype: 'audio/mpeg', ptt: false }, { quoted: quoted ? ctx.message : undefined })
  } else {
    await ctx.socket.sendMessage(ctx.chatId, {
      document: { url: result.filePath },
      mimetype: 'application/vnd.android.package-archive',
      fileName: result.fileName.endsWith('.apk') ? result.fileName : `${result.fileName.replace(/\.[^.]+$/, '')}.apk`,
      caption: `${caption}\n⚠️ Verifica permisos antes de instalar.`,
    }, { quoted: quoted ? ctx.message : undefined })
  }
}

async function sendPendingDownload(ctx: LegacyCompatibleCommandContext, token: string, label: string) {
  const item = takeDownload(token)
  await ctx.reply(`📥 *${label}*\n━━━━━━━━━━━━━━\n⬇️ Descargando...`)
  let sourceUrl = item.url
  if (item.kind === 'document' && !/\.apk(?:$|[?#])/i.test(sourceUrl)) {
    sourceUrl = await resolveLempiHappyMod(sourceUrl)
  }
  const result = await downloadLempiMedia(sourceUrl, { kind: item.kind, baseName: item.baseName })
  try {
    await sendDownloadedMedia(ctx, result, label, true)
    recordSubbotDownload(ctx.instanceId, result.size)
  } finally {
    await result.cleanup()
  }
}

export const lempiApiCommands: BotCommand[] = [
  // TikTok/Instagram eliminados en la Fase 2: esos nombres los sirven ahora
  // los comandos locales (tiktok-v15.ts, media-download-fixes-v2.ts). Este
  // archivo conserva solo Pinterest, HappyMod y DeepSeek (siguen con Lempi).
  {
    name: 'pinterest',
    aliases: ['pin', 'pinterestimg', 'pinterestimages'],
    category: 'downloads',
    description: 'Busca imágenes de Pinterest y las envía directamente.',
    usage: 'pinterest <búsqueda>',
    async handler(ctx) {
      await showPinterest(ctx, requireQuery(ctx, `Uso: ${ctx.prefix}pinterest <búsqueda>`))
    },
  },
  {
    name: 'pindl',
    aliases: ['pinterestdl'],
    category: 'downloads',
    description: 'Descarga una imagen de Pinterest seleccionada.',
    usage: 'pindl <token>',
    async handler(ctx) {
      const token = ctx.args[0]
      if (!token) throw new Error(`Uso: ${ctx.prefix}pindl <token>`)
      await sendPendingDownload(ctx, token, 'PINTEREST')
    },
  },
  {
    name: 'happymod',
    aliases: ['hm', 'hmod', 'happymods', 'happynod'],
    category: 'downloads',
    description: 'Busca APKs modificadas.',
    usage: 'happymod <aplicación>',
    async handler(ctx) {
      await showHappyMod(ctx, requireQuery(ctx, `Uso: ${ctx.prefix}happymod <nombre de aplicación>`))
    },
  },
  {
    name: 'happymoddl',
    aliases: ['hmdl', 'hmoddl'],
    category: 'downloads',
    description: 'Descarga una APK seleccionada.',
    usage: 'happymoddl <token>',
    async handler(ctx) {
      const token = ctx.args[0]
      if (!token) throw new Error(`Uso: ${ctx.prefix}happymoddl <token>`)
      await sendPendingDownload(ctx, token, 'HAPPYMOD')
    },
  },
  {
    name: 'deepseek',
    aliases: ['ds', 'deepseekai'],
    category: 'general',
    description: 'Consulta DeepSeek y conserva los bloques de código.',
    usage: 'deepseek <pregunta>',
    async handler(ctx) {
      const prompt = requireQuery(ctx, `Uso: ${ctx.prefix}deepseek <pregunta>`)
      await ctx.socket.sendPresenceUpdate('composing', ctx.chatId).catch(() => undefined)
      const response = await askLempiDeepSeek(prompt)
      await sendFormattedText(ctx, response)
    },
  },
]
