import type { BotCommand } from '../types.js'
import { sendCarousel } from '../services/interactive.js'
import {
  downloadFdroidApk,
  downloadGitHubRepo,
  downloadGoogleDrive,
  formatGoogleDriveFolderList,
  handleGoogleDriveSelection,
  listGoogleDriveFolder,
  parseGoogleDriveLink,
  rememberGoogleDriveSelection,
  searchFdroid,
  searchManga,
  type TempDownload,
} from '../services/resources.js'
import { recordSubbotDownload } from '../services/subbot-metrics.js'

const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`
const count = (value: number) => new Intl.NumberFormat('es-MX', { notation: value >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value)

export const resourceCommands: BotCommand[] = [
  {
    name: 'gitclone', aliases: ['githubdl', 'repozip'], category: 'downloads', description: 'Descarga un repositorio público de GitHub como ZIP.', usage: 'gitclone <url>',
    async handler(ctx) {
      const url = ctx.args[0]; if (!url) throw new Error('Indica la URL del repositorio.')
      const file = await downloadGitHubRepo(url)
      try {
        const repo = file.repository
        const caption = [
          '🐙 *GITHUB REPOSITORY*',
          '━━━━━━━━━━━━━━',
          `📦 Repositorio » *${repo.fullName}*`,
          `👤 Owner » *${repo.owner}*`,
          `⭐ Estrellas » *${count(repo.stars)}*`,
          `🍴 Forks » *${count(repo.forks)}*`,
          `👁️ Watchers » *${count(repo.watchers)}*`,
          `❗ Issues abiertas » *${count(repo.openIssues)}*`,
          `🌿 Rama » *${repo.defaultBranch}*`,
          repo.language ? `💻 Lenguaje » *${repo.language}*` : '',
          repo.license ? `📄 Licencia » *${repo.license}*` : '',
          repo.fork ? '🔀 Tipo » *Fork*' : '🔀 Tipo » *Repositorio original*',
          repo.archived ? '📚 Estado » *Archivado*' : '📚 Estado » *Activo*',
          `🗜️ ZIP » *${size(file.size)}*`,
          repo.description ? `\n📝 ${repo.description.slice(0, 350)}` : '',
          `\n🔗 ${repo.url}`,
        ].filter(Boolean).join('\n')
        await ctx.socket.sendMessage(ctx.chatId, { document: { url: file.filePath }, fileName: file.fileName, mimetype: 'application/zip', caption }, { quoted: ctx.message })
        recordSubbotDownload(ctx.instanceId, file.size)
      } finally { await file.cleanup() }
    },
  },
  {
    name: 'gdrive', aliases: ['googledrive', 'drivedl'], category: 'downloads', description: 'Descarga un archivo público de Google Drive o lista una carpeta para elegir por número.', usage: 'gdrive <url|número>',
    async handler(ctx) {
      const input = ctx.args[0]
      if (!input) throw new Error('Indica un enlace público de Google Drive (archivo o carpeta).')

      const sendFile = async (file: TempDownload) => {
        await ctx.socket.sendMessage(ctx.chatId, { document: { url: file.filePath }, fileName: file.fileName, mimetype: file.contentType, caption: `☁️ Google Drive · ${size(file.size)}` }, { quoted: ctx.message })
        recordSubbotDownload(ctx.instanceId, file.size)
      }

      // Respaldo de la respuesta numérica suelta (y única vía en
      // Telegram/Discord): .gdrive 3 elige de la última carpeta listada.
      if (/^\d{1,3}$/.test(input)) {
        const handled = await handleGoogleDriveSelection({
          instanceId: ctx.instanceId,
          chatId: ctx.chatId,
          sender: ctx.sender,
          prefix: ctx.prefix,
          selection: Number(input),
          reply: (text) => ctx.reply(text),
          sendFile,
        })
        if (!handled) throw new Error(`No tienes una carpeta de Drive en selección. Primero usa *${ctx.prefix}gdrive <enlace de carpeta>*.`)
        return
      }

      const link = parseGoogleDriveLink(input)
      if (!link) throw new Error('No pude identificar el ID del archivo o carpeta de Google Drive.')

      if (link.kind === 'folder') {
        const listing = await listGoogleDriveFolder(link.id)
        rememberGoogleDriveSelection(
          { instanceId: ctx.instanceId, chatId: ctx.chatId, sender: ctx.sender },
          listing,
        )
        await ctx.reply(formatGoogleDriveFolderList(listing, ctx.prefix))
        return
      }

      const file = await downloadGoogleDrive(input)
      try {
        await sendFile(file)
      } finally { await file.cleanup() }
    },
  },
  {
    name: 'apk', aliases: ['app', 'fdroid'], category: 'downloads', description: 'Busca aplicaciones libres/legítimas en F-Droid.', usage: 'apk <búsqueda>',
    async handler(ctx) {
      const query = ctx.argText.trim(); if (!query) throw new Error('Indica una aplicación para buscar.')
      const results = await searchFdroid(query, 8)
      if (!results.length) throw new Error('No encontré paquetes en F-Droid.')
      await sendCarousel(ctx.socket, ctx.chatId, ctx.message, {
        title: '📦 APK · F-DROID', body: `Resultados para: ${query}`, footer: 'Fuente oficial F-Droid',
        cards: results.map((item, index) => ({ title: `APP #${index + 1}`, body: `${item.title}\n${item.description || 'Aplicación disponible en F-Droid.'}`, buttons: [
          { type: 'reply', text: '📥 APK', id: `${ctx.prefix}apkdl ${item.url}` },
          { type: 'url', text: '🌐 Ver ficha', url: item.url },
        ] })),
      })
    },
  },
  {
    name: 'apkdl', aliases: ['appdl'], category: 'downloads', description: 'Descarga una APK desde una ficha oficial de F-Droid.', usage: 'apkdl <url-fdroid>',
    async handler(ctx) {
      const url = ctx.args[0]; if (!url) throw new Error('Indica la ficha de F-Droid.')
      const file = await downloadFdroidApk(url)
      try {
        await ctx.socket.sendMessage(ctx.chatId, { document: { url: file.filePath }, fileName: file.fileName.endsWith('.apk') ? file.fileName : `${file.fileName}.apk`, mimetype: 'application/vnd.android.package-archive', caption: `📦 APK de F-Droid · ${size(file.size)}\nVerifica permisos y firma antes de instalar.` }, { quoted: ctx.message })
        recordSubbotDownload(ctx.instanceId, file.size)
      } finally { await file.cleanup() }
    },
  },
  {
    name: 'manga', aliases: ['mangasearch'], category: 'general', description: 'Busca manga en MangaDex.', usage: 'manga <título>',
    async handler(ctx) {
      const query = ctx.argText.trim(); if (!query) throw new Error('Indica el manga a buscar.')
      const results = await searchManga(query)
      if (!results.length) throw new Error('No encontré manga.')
      const lines = results.map((item, index) => {
        const title = item.attributes?.title?.en ?? item.attributes?.title?.es ?? Object.values(item.attributes?.title ?? {})[0] ?? 'Sin título'
        const desc = item.attributes?.description?.es ?? item.attributes?.description?.en ?? ''
        const link = `https://mangadex.org/title/${item.id}`
        return [
          `${index + 1}. *${title}* · ${item.attributes?.status ?? 'N/D'}`,
          desc.replace(/\s+/g, ' ').slice(0, 180),
          `Abrir: ${link}`,
          `Capítulos: *${ctx.prefix}mangachapters ${item.id} es*`,
          `Descargar último: *${ctx.prefix}mangadl ${item.id} latest es*`,
        ].filter(Boolean).join('\n')
      })
      await ctx.reply(`📚 *MANGADEX*\n\n${lines.join('\n\n')}`)
    },
  },
]
