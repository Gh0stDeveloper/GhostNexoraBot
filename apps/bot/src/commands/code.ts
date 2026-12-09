import { inspect } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BotCommand, LegacyCompatibleCommandContext } from '../types.js'
import { getMessageText } from '../utils/message.js'

// .code — eval para el dueño y los admins del bot.
// El código corre DENTRO del proceso del bot (usuario ghostbot en la VPS),
// así que tiene el mismo poder que el bot: leer archivos, la sesión, las
// cookies, llamar APIs y mandar mensajes con `sock`. Por eso el comando es
// staffOnly (dueño o admin del bot según settings.isBotAdmin) y NUNCA
// admins de grupo: el router ya aplica esa guarda y el handler la repite.

const MAX_CODE_BYTES = 64 * 1024
const EVAL_TIMEOUT_MS = 30_000
const MAX_OUTPUT_CHARS = 3500

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

let typescriptAvailable: boolean | null = null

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

async function maybeTranspile(code: string): Promise<{ code: string; transpiled: boolean }> {
  if (typescriptAvailable === false) return { code, transpiled: false }
  try {
    const ts = await import('typescript')
    typescriptAvailable = true
    // TypeScript pasa intacto por transpileModule si es JS plano, y con
    // tipos se le quitan antes de ejecutar. No se toca nada más.
    const out = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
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

async function evaluate(code: string, scope: Record<string, unknown>): Promise<unknown> {
  const names = Object.keys(scope)
  const values = names.map((name) => scope[name])
  // Primero se intenta como expresión (`return (...)`) para que un `.code
  // 1+1` o `.code await sock.sendMessage(...)` devuelva el valor. Si eso
  // no compila (declaraciones, varias sentencias...), se ejecuta tal cual.
  // La compilación se hace fuera del try de ejecución: un SyntaxError en
  // tiempo de ejecución (p. ej. JSON.parse) NO debe re-ejecutar el código.
  let fn: (...values: unknown[]) => Promise<unknown>
  try {
    fn = new AsyncFunction(...names, `return (\n${code}\n)`)
  } catch (error) {
    if (error instanceof SyntaxError) {
      fn = new AsyncFunction(...names, code)
    } else {
      throw error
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

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (salida recortada)`
}

async function code(ctx: LegacyCompatibleCommandContext) {
  // Doble guarda: el router ya aplica `staffOnly: true` y el handler lo
  // vuelve a comprobar por si el comando se invocara por otra vía.
  if (!ctx.isOwner && !ctx.isBotStaff) {
    throw new Error('Solo el dueño del bot y sus administradores pueden ejecutar código.')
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

  // `sock` es el socket localizado del bot: sendMessage funciona con la
  // misma firma de Baileys. `from` es el chat donde se mandó el comando.
  const scope: Record<string, unknown> = {
    sock: ctx.socket,
    from: ctx.chatId,
    msg: ctx.message,
    sender: ctx.sender,
    reply: ctx.reply,
    path,
    __dirname,
    __filename,
    console: sandboxConsole,
  }

  const started = Date.now()
  try {
    const result = await evaluate(runnable, scope)
    const ms = Date.now() - started
    const parts: string[] = []
    if (logs.length > 0) parts.push(logs.join('\n'))
    parts.push(result === undefined && logs.length > 0 ? '' : formatValue(result))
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
    description: 'Ejecuta código JavaScript/TypeScript en el proceso del bot. Solo dueño y admins del bot.',
    usage: 'code <código JS/TS> (multilínea; devuelve el resultado o el error)',
    staffOnly: true,
    discoverable: false,
    handler: code,
  },
]
