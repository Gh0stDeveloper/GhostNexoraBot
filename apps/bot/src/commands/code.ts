import { inspect } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { getMessageText } from '../utils/message.js'

// .code — eval para el dueño y los admins del bot, y para el dueño de un
// sub-bot (subbotOwnerAllowed: el dueño del sub-bot ejecuta código DENTRO
// del proceso del bot con el socket de SU sub-bot, no el del principal).
// El código corre DENTRO del proceso del bot (usuario ghostbot en la VPS),
// así que tiene el mismo poder que el bot: leer archivos, la sesión, las
// cookies, llamar APIs y mandar mensajes con `sock`. Por eso el comando es
// staffOnly (dueño o admin del bot según settings.isBotAdmin, o dueño del
// sub-bot) y NUNCA admins de grupo: el router ya aplica esa guarda y el
// handler la repite.

const MAX_CODE_BYTES = 64 * 1024
const EVAL_TIMEOUT_MS = 30_000
const MAX_OUTPUT_CHARS = 3500

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// `require` para el código transpilado a CommonJS (snippets con `import`).
const require = createRequire(import.meta.url)

let typescriptAvailable: boolean | null = null
let tsModule: typeof import('typescript') | null = null

function stripCodeFences(code: string): string {
  const trimmed = code.trim()
  const fenced = trimmed.match(/^```(?:js|javascript|ts|typescript)?\s*\n?([\s\S]*?)\n?```$/)
  return fenced ? (fenced[1] ?? '').trim() : trimmed
}

function extractCode(ctx: LegacyCompatibleCommandContext): string {
  // argText no sirve aquí: el router parte el mensaje por espacios y une
  // con ' ', así que perdería los saltos de línea (y un `//` comentaría
  // todo lo que sigue). Se toma el texto crudo del mensaje y se quita
  // solo el prefijo + el nombre del comando.
  const text = getMessageText(ctx.message)
  const withoutPrefix = text.slice(ctx.prefix.length).trimStart()
  const firstSpace = withoutPrefix.search(/\s/)
  if (firstSpace === -1) return ''
  let code = withoutPrefix.slice(firstSpace + 1)
  // El otro bot marcaba sus evals con `isval` / `!isval` al inicio: si el
  // código pegado lo trae, se quita para que no dé error de sintaxis.
  code = code.replace(/^\s*!?isval\s+/, '')
  return stripCodeFences(code)
}

function formatPlain(value: unknown): string {
  if (typeof value === 'string') return value
  return inspect(value, { depth: 4, maxArrayLength: 100, breakLength: 100 })
}

function formatValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  return inspect(value, { depth: 4, maxArrayLength: 100, breakLength: 100, maxStringLength: 2000 })
}

// `import`/`export` estáticos no caben en AsyncFunction: cuando el código
// los trae, se transpila a CommonJS y el scope expone `require` (más
// `module`/`exports`). Sin ellos, el transpile sigue en ESNext como antes.
const HAS_IMPORT_EXPORT = /^\s*import\s+(?!\()|^\s*export\s/m

export async function maybeTranspile(code: string): Promise<{ code: string; transpiled: boolean }> {
  if (typescriptAvailable === false) return { code, transpiled: false }
  try {
    const ts = await import('typescript')
    tsModule = ts
    typescriptAvailable = true
    // TypeScript pasa intacto por transpileModule si es JS plano, y con
    // tipos se le quitan antes de ejecutar. No se toca nada más.
    const commonJs = HAS_IMPORT_EXPORT.test(code)
    const out = ts.transpileModule(code, {
      compilerOptions: {
        module: commonJs ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
        // Sin esModuleInterop, `import fs from 'node:fs'` se transpila a
        // `require("node:fs")` y el uso queda como `fs_1.default...`, que
        // es undefined en un módulo CJS. Con interop, `__importDefault`
        // envuelve y `.default` sí es el módulo.
        ...(commonJs ? { esModuleInterop: true } : {}),
        target: ts.ScriptTarget.ES2022,
      },
    })
    return { code: out.outputText, transpiled: true }
  } catch {
    typescriptAvailable = false
    return { code, transpiled: false }
  }
}

type AsyncFunctionConstructor = new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as AsyncFunctionConstructor

// Parte el código en (todo menos la última sentencia, última sentencia)
// cuando la última es una expresión, para poder devolver su valor. Así un
// `.code import fs from 'node:fs'; fs.existsSync('/tmp')` muestra true en
// vez de "Ejecutado sin valor de retorno". Devuelve null si no aplica: la
// última sentencia no es una expresión (p. ej. un `return`, una
// declaración o un `throw`) o no hay TypeScript para parsear.
export function splitLastExpression(code: string): { prefix: string; last: string } | null {
  const ts = tsModule
  if (!ts) return null
  try {
    const sf = ts.createSourceFile('eval.ts', code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
    const statements = sf.statements
    if (statements.length === 0) return null
    const last = statements[statements.length - 1]
    if (!ts.isExpressionStatement(last)) return null
    const lastText = code.slice(last.getStart(sf), last.end).replace(/;\s*$/, '')
    if (!lastText.trim()) return null
    return { prefix: code.slice(0, last.getStart(sf)), last: lastText }
  } catch {
    return null
  }
}

export async function evaluate(code: string, scope: Record<string, unknown>): Promise<unknown> {
  const names = Object.keys(scope)
  const values = names.map((name) => scope[name])
  // 1) Como expresión (`return (...)`) para que un `.code 1+1` o `.code
  // await sock.sendMessage(...)` devuelva el valor. 2) Si eso no compila
  // (varias sentencias...), se intenta devolver el valor de la última
  // sentencia cuando es una expresión. 3) Si tampoco, se ejecuta tal cual
  // (código con `return`, declaraciones, etc.).
  // La compilación se hace fuera del try de ejecución: un SyntaxError en
  // tiempo de ejecución (p. ej. JSON.parse) NO debe re-ejecutar el código.
  let fn: (...values: unknown[]) => Promise<unknown>
  try {
    fn = new AsyncFunction(...names, `return (\n${code}\n)`)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    const split = splitLastExpression(code)
    if (split) {
      try {
        fn = new AsyncFunction(...names, `${split.prefix}\nreturn (${split.last})`)
      } catch {
        fn = new AsyncFunction(...names, code)
      }
    } else {
      fn = new AsyncFunction(...names, code)
    }
  }
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Tiempo agotado: el código tardó más de ${EVAL_TIMEOUT_MS / 1000} s.`)),
      EVAL_TIMEOUT_MS,
    )
    timer.unref?.()
  })
  try {
    return await Promise.race([fn(...values), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface RecordedSend {
  jid: string
  type: string
  caption?: string
  text?: string
  keyId?: string
}

const SEND_TYPE_KEYS = [
  'videoMessage',
  'imageMessage',
  'stickerMessage',
  'audioMessage',
  'documentMessage',
  'conversation',
  'text',
  'pollCreationMessage',
  'reactionMessage',
  'contactMessage',
  'locationMessage',
]

export function describeContent(content: unknown): { type: string; caption?: string; text?: string } {
  if (!content || typeof content !== 'object') return { type: 'mensaje' }
  const record = content as Record<string, unknown>
  // Forma larga (WAMessage decodificado): videoMessage, imageMessage...
  // con el caption anidado dentro del mensaje.
  for (const key of SEND_TYPE_KEYS) {
    if (record[key] === undefined) continue
    const inner = record[key] as Record<string, unknown> | string
    const caption =
      typeof inner === 'object' && inner !== null && typeof inner.caption === 'string' ? inner.caption : undefined
    const text = typeof record[key] === 'string' ? (record[key] as string) : undefined
    return { type: key, caption, text }
  }
  // Forma corta (lo que recibe sock.sendMessage): { video, caption }.
  // El caption va a nivel superior y la clave es `video`, no
  // `videoMessage`; se muestra con el nombre largo para que el registro
  // se lea igual en ambos casos.
  const SHORT_TO_LONG: Record<string, string> = {
    video: 'videoMessage',
    image: 'imageMessage',
    sticker: 'stickerMessage',
    audio: 'audioMessage',
    document: 'documentMessage',
    text: 'conversation',
    conversation: 'conversation',
    poll: 'pollCreationMessage',
    contact: 'contactMessage',
    location: 'locationMessage',
    react: 'reactionMessage',
  }
  for (const key of Object.keys(SHORT_TO_LONG)) {
    if (record[key] === undefined) continue
    const caption = typeof record.caption === 'string' ? record.caption : undefined
    const text = typeof record[key] === 'string' ? (record[key] as string) : undefined
    return { type: SHORT_TO_LONG[key] as string, caption, text }
  }
  return { type: Object.keys(record)[0] ?? 'mensaje' }
}

export function formatSends(sends: RecordedSend[]): string {
  const shown = sends.slice(0, 5)
  const lines = shown.map((send) => {
    const detail = send.caption
      ? ` — «${send.caption.slice(0, 120)}»`
      : send.text
        ? ` — «${send.text.slice(0, 120)}»`
        : ''
    const id = send.keyId ? ` (id: ${send.keyId})` : ''
    return `• ${send.type} → ${send.jid}${detail}${id}`
  })
  if (sends.length > shown.length) lines.push(`… y ${sends.length - shown.length} más`)
  return ['📤 Enviado en WhatsApp:', ...lines].join('\n')
}

// Envuelve el socket SOLO para este eval: registra cada sendMessage que el
// snippet hace (destino, tipo, caption, id) sin cambiar argumentos ni valor
// de retorno y sin tragar errores. No muta el socket original: el socket
// localizado es un Proxy y su `sendMessage` se resuelve en cada acceso, así
// que se envuelve con otro Proxy encima.
export function createRecordingSocket(
  sock: { sendMessage: (...args: any[]) => Promise<any> },
  record: (send: RecordedSend) => void,
): { sendMessage: (...args: any[]) => Promise<any> } {
  return new Proxy(sock, {
    get(target, property, receiver) {
      if (property === 'sendMessage') {
        return async (jid: string, content: unknown, options?: unknown) => {
          const sent = await target.sendMessage(jid, content, options)
          const described = describeContent(content)
          const keyId = (sent as { key?: { id?: string } } | null | undefined)?.key?.id
          record({ jid, ...described, keyId })
          return sent
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (salida recortada)`
}

async function code(ctx: LegacyCompatibleCommandContext) {
  // Doble guarda: el router ya aplica `staffOnly: true` y el handler lo
  // vuelve a comprobar por si el comando se invocara por otra vía. El
  // dueño de un sub-bot también puede (subbotOwnerAllowed): su `sock` es
  // el de su sub-bot, así que el código actúa como el sub-bot, no como
  // el bot principal.
  if (!ctx.isOwner && !ctx.isBotStaff && !ctx.isSubbotOwner) {
    throw new Error('Solo el dueño del bot, sus administradores y el dueño de un sub-bot pueden ejecutar código.')
  }

  const rawCode = extractCode(ctx)
  if (!rawCode) {
    throw new Error(
      `Uso: ${ctx.prefix}code <código JavaScript o TypeScript>.\nEj.: ${ctx.prefix}code return 1 + 1`,
    )
  }
  if (Buffer.byteLength(rawCode, 'utf8') > MAX_CODE_BYTES) {
    throw new Error(`El código es demasiado largo (máx. ${MAX_CODE_BYTES / 1024} KB).`)
  }

  const { code: runnable, transpiled } = await maybeTranspile(rawCode)

  const logs: string[] = []
  const sandboxConsole = {
    log: (...args: unknown[]) => {
      logs.push(args.map(formatPlain).join(' '))
    },
    info: (...args: unknown[]) => {
      logs.push(args.map(formatPlain).join(' '))
    },
    debug: (...args: unknown[]) => {
      logs.push(args.map(formatPlain).join(' '))
    },
    warn: (...args: unknown[]) => {
      logs.push(`[warn] ${args.map(formatPlain).join(' ')}`)
    },
    error: (...args: unknown[]) => {
      logs.push(`[error] ${args.map(formatPlain).join(' ')}`)
    },
  }

  // Registro de envíos: vive fuera del try/catch para que sobreviva aunque
  // el snippet lance una excepción después de mandar algo.
  const sends: RecordedSend[] = []
  const recordSend = (send: RecordedSend) => {
    sends.push(send)
  }
  const recordingSock = createRecordingSocket(ctx.socket, recordSend)
  // `ctx.reply` NO pasa por `ctx.socket.sendMessage` (va por el adapter),
  // así que también se envuelve para registrarlo. La respuesta final del
  // comando usa el `ctx.reply` original, así que no se registra a sí misma.
  const recordingReply = async (text: string) => {
    const raw = await ctx.reply(text)
    const keyId = (raw as { key?: { id?: string } } | null | undefined)?.key?.id
    sends.push({ jid: ctx.chatId, type: 'conversation', text: text.slice(0, 120), keyId })
    return raw
  }
  const scopedCtx = { ...ctx, socket: recordingSock, reply: recordingReply }

  // `sock` es el socket localizado del bot: sendMessage funciona con la
  // misma firma de Baileys. `from` es el chat donde se mandó el comando.
  // `ctx` es el contexto completo (con `socket` y `reply` que registran
  // los envíos). `require`/`module`/`exports` existen para el código
  // transpilado a CommonJS (snippets con `import`). `cwd` es el directorio
  // de trabajo del proceso, para construir rutas sin adivinar.
  const moduleObj = { exports: {} as Record<string, unknown> }
  const scope: Record<string, unknown> = {
    sock: recordingSock,
    ctx: scopedCtx,
    from: ctx.chatId,
    msg: ctx.message,
    sender: ctx.sender,
    reply: recordingReply,
    path,
    __dirname,
    __filename,
    cwd: process.cwd(),
    require,
    module: moduleObj,
    exports: moduleObj.exports,
    console: sandboxConsole,
  }

  const started = Date.now()
  try {
    const result = await evaluate(runnable, scope)
    const ms = Date.now() - started
    const parts: string[] = []
    if (logs.length > 0) parts.push(logs.join('\n'))
    parts.push(result === undefined && logs.length > 0 ? '' : formatValue(result))
    if (typeof result === 'function') {
      const name = (result as { name?: string }).name
      parts.push(
        name
          ? `ℹ️ La función '${name}' se definió pero no se ejecutó. Llámala con \`await ${name}()\`.`
          : 'ℹ️ El código devolvió una función que no se ejecutó. Guárdala en una variable y llámala con `await`.',
      )
    }
    if (sends.length > 0) parts.push(formatSends(sends))
    const body = parts.filter((part) => part !== '').join('\n')
    const header = transpiled ? '💻 *.code* (TypeScript transpilado)' : '💻 *.code*'
    await ctx.reply(
      truncate(
        [
          header,
          '━━━━━━━━━━━━━━',
          body || '✅ Ejecutado sin valor de retorno.',
          `⏱ ${ms} ms`,
        ].join('\n'),
      ),
    )
  } catch (error) {
    const ms = Date.now() - started
    const message = error instanceof Error ? error.message : String(error)
    const stack =
      error instanceof Error && error.stack
        ? error.stack
            .split('\n')
            .slice(1, 4)
            .map((line) => line.trim())
            .filter(Boolean)
            .join('\n')
        : ''
    const parts: string[] = []
    if (logs.length > 0) parts.push(logs.join('\n'))
    parts.push(`❌ ${error instanceof Error ? error.name : 'Error'}: ${message}`)
    if (stack) parts.push(stack)
    if (!transpiled && HAS_IMPORT_EXPORT.test(rawCode)) {
      parts.push('💡 El código usa import/export y TypeScript no estaba disponible para transpilarlo.')
    }
    if (sends.length > 0) parts.push(formatSends(sends))
    await ctx.reply(
      truncate(['💻 *.code*', '━━━━━━━━━━━━━━', ...parts, `⏱ ${ms} ms`].join('\n')),
    )
  }
}

export const codeCommands: BotCommand[] = [
  {
    name: 'code',
    aliases: ['eval'],
    category: 'owner',
    description: 'Ejecuta código JavaScript/TypeScript en el proceso del bot. Solo dueño y admins del bot, y dueño del sub-bot (con el socket de su sub-bot).',
    usage: 'code <código JS/TS> (multilínea; devuelve el resultado o el error)',
    staffOnly: true,
    subbotOwnerAllowed: true,
    discoverable: false,
    handler: code,
  },
]
