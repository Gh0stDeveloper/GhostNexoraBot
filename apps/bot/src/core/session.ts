import { mkdir } from 'node:fs/promises'
import makeWASocket, {
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type WASocket,
} from 'baileys'
import { config } from '../config.js'
import { registerOpsSocket } from '../services/group-ops-runtime.js'
import { performanceAudit } from '../services/performance-audit.js'
import { canSendToChatJid } from '../services/private-chat-policy.js'
import { startRuntimeDiagnostics } from '../services/runtime-diagnostics.js'
import { registerSecurityPocSocket } from '../services/security-poc-scope.js'
import { silentWaLogger } from '../utils/logger.js'

type WaVersion = [number, number, number]

/**
 * WhatsApp rechaza las versiones viejas de WhatsApp Web cerrando la
 * conexión con 405 en cada intento — también con sesiones nuevas y en
 * procesos nuevos — así que el socket debe presentar la versión viva de
 * web.whatsapp.com. La versión del repo de Baileys va por detrás de la
 * viva (y la empaquetada, más aún), y estas funciones nunca lanzan
 * excepciones: si la consulta falla devuelven la versión obsoleta con
 * isLatest: false. Por eso se comprueba isLatest y nunca se usa una
 * versión en silencio: se prefiere la viva, se acepta la del repo solo
 * si está actualizada, y si ninguna lo está se avisa en el log y se deja
 * que Baileys use su valor por defecto en vez de insistir con una
 * versión que WhatsApp va a rechazar.
 */
async function resolveWaVersion(): Promise<WaVersion | undefined> {
  const live = await fetchLatestWaWebVersion().catch(() => null)
  if (live?.isLatest) return live.version
  const repo = await fetchLatestBaileysVersion().catch(() => null)
  if (repo?.isLatest) return repo.version
  console.warn(
    `[session] no hay versión actual de WhatsApp Web (viva isLatest=${live?.isLatest}, repo isLatest=${repo?.isLatest}); se usa la versión por defecto de Baileys y WhatsApp puede rechazarla con 405`,
  )
  return undefined
}

export async function createSocket(sessionDir = config.sessionDir): Promise<{ socket: WASocket; saveCreds: () => Promise<void> }> {
  await mkdir(sessionDir, { recursive: true })
  startRuntimeDiagnostics()
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir)
  const version = await resolveWaVersion()
  const socket = makeWASocket({
    ...(version ? { version } : {}),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, silentWaLogger) },
    logger: silentWaLogger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: true,
    getMessage: async () => undefined,
  })

  // Los recibos de lectura se gestionan en la capa de sesión para que funcionen
  // igual en MainBot, subbots y Termux. Solo se marcan como vistos los mensajes
  // entrantes de grupos; los mensajes propios, estados y chats privados no se tocan.
  socket.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return
    const keys = messages
      .filter((message) => !message.key.fromMe && Boolean(message.key.id) && message.key.remoteJid?.endsWith('@g.us'))
      .map((message) => message.key)
    if (!keys.length) return
    void socket.readMessages(keys).catch(() => undefined)
  })

  // Firewall de salida: ninguna ruta interna, actual o futura, puede escribir a un
  // chat privado no autorizado saltándose el router. En subbots el owner válido
  // es exclusivamente NEXORA_SUBBOT_OWNER_JID; en MainBot se usan OWNER_NUMBERS.
  const rawSendMessage = socket.sendMessage.bind(socket)
  socket.sendMessage = (async (jid, content, options) => {
    const instanceOwnerJid = process.env.NEXORA_SUBBOT_OWNER_JID || undefined
    if (!canSendToChatJid(jid, instanceOwnerJid)) return undefined
    const started = performance.now()
    try {
      return await rawSendMessage(jid, content, options)
    } finally {
      performanceAudit.recordStage('07', performance.now() - started)
    }
  }) as WASocket['sendMessage']

  registerOpsSocket(socket)
  registerSecurityPocSocket(socket)
  socket.ev.on('creds.update', saveCreds)
  return { socket, saveCreds }
}
