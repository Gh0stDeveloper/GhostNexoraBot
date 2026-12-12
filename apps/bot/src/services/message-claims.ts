import type { DatabaseSync } from 'node:sqlite'
import { entitlementDb } from './entitlement-bridge.js'
import { logger } from '../utils/logger.js'

export const MESSAGE_CLAIM_TTL_MS = 24 * 60 * 60_000
export const PARTICIPANT_CLAIM_TTL_MS = 15_000

const CLEANUP_INTERVAL_MS = 60_000
const CLEANUP_BATCH_SIZE = 500

export type MessageClaimScope =
  | 'command'
  | 'group-participants'
  | 'anti-view-once'
  | 'moderation'
  | 'kick-sticker'
  | 'automatic-response'

export type ClaimMessageInput = {
  scope: MessageClaimScope | string
  chatJid: string
  messageId: string
  ownerInstance?: string
  ttlMs?: number
  now?: number
}

function cleanPart(value: unknown) {
  return String(value ?? '').trim()
}

export function currentClaimOwnerInstance(instanceId?: number) {
  if (typeof instanceId === 'number' && Number.isFinite(instanceId)) return `subbot:${instanceId}`
  const envId = cleanPart(process.env.NEXORA_SUBBOT_ID)
  if (process.env.NEXORA_INSTANCE_ROLE === 'subbot' && envId) return `subbot:${envId}`
  return 'main'
}

/**
 * Registro atómico compartido entre el bot principal y los sub-bots.
 *
 * Todos los procesos abren la misma base de control (economy.db en el bot
 * principal; NEXORA_GLOBAL_CONTROL_DB en los sub-bots). El INSERT con
 * ON CONFLICT ... WHERE expires_at <= claimed_at es una sola sentencia
 * SQLite: exactamente un proceso obtiene changes=1 para una clave vigente.
 * Si la fila ya expiró, el mismo upsert la reclama atómicamente, lo que
 * permite TTL cortos (p. ej. eventos de participantes) sin claves por
 * ventana de tiempo.
 */
export class MessageClaimStore {
  private schemaReady = false
  private lastCleanupAt = 0

  constructor(private readonly db: DatabaseSync) {}

  private ensureSchema() {
    if (this.schemaReady) return
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS message_claims (
        claim_key TEXT PRIMARY KEY,
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        owner_instance TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_message_claims_expires
        ON message_claims(expires_at);
    `)
    this.schemaReady = true
  }

  claim(input: ClaimMessageInput): boolean {
    const scope = cleanPart(input.scope)
    const chatJid = cleanPart(input.chatJid)
    const messageId = cleanPart(input.messageId)
    // Sin identidad estable del mensaje no hay nada seguro que deduplicar:
    // ejecutar es preferible a suprimir una acción legítima.
    if (!scope || !chatJid || !messageId) return true

    const claimedAt = Math.trunc(input.now ?? Date.now())
    const ttlMs = Math.max(1, Math.trunc(input.ttlMs ?? MESSAGE_CLAIM_TTL_MS))
    const expiresAt = claimedAt + ttlMs
    const ownerInstance = cleanPart(input.ownerInstance) || currentClaimOwnerInstance()
    const claimKey = `${scope}:${chatJid}:${messageId}`

    this.ensureSchema()
    const result = this.db.prepare(`
      INSERT INTO message_claims (
        claim_key, chat_jid, message_id, scope, owner_instance, claimed_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(claim_key) DO UPDATE SET
        chat_jid = excluded.chat_jid,
        message_id = excluded.message_id,
        scope = excluded.scope,
        owner_instance = excluded.owner_instance,
        claimed_at = excluded.claimed_at,
        expires_at = excluded.expires_at
      WHERE message_claims.expires_at <= excluded.claimed_at
    `).run(claimKey, chatJid, messageId, scope, ownerInstance, claimedAt, expiresAt)

    this.maybeCleanup(claimedAt)
    return Number(result.changes) === 1
  }

  pruneExpired(now = Date.now(), limit = CLEANUP_BATCH_SIZE) {
    this.ensureSchema()
    const boundedLimit = Math.max(1, Math.min(10_000, Math.trunc(limit)))
    const result = this.db.prepare(`
      DELETE FROM message_claims
      WHERE claim_key IN (
        SELECT claim_key FROM message_claims
        WHERE expires_at <= ?
        ORDER BY expires_at ASC
        LIMIT ?
      )
    `).run(Math.trunc(now), boundedLimit)
    return Number(result.changes)
  }

  count() {
    this.ensureSchema()
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM message_claims').get() as { total?: number }
    return Number(row?.total ?? 0)
  }

  private maybeCleanup(now: number) {
    if (now - this.lastCleanupAt < CLEANUP_INTERVAL_MS) return
    this.lastCleanupAt = now
    try {
      this.pruneExpired(now)
    } catch (error) {
      logger.warn({ error }, 'message claims cleanup failed')
    }
  }
}

let sharedStore: MessageClaimStore | null = null

export function messageClaimStore() {
  if (!sharedStore) sharedStore = new MessageClaimStore(entitlementDb())
  return sharedStore
}

/**
 * Reclama un efecto de grupo. Devuelve true si esta instancia debe actuar.
 *
 * Ante un error de la base compartida se falla abierto (true): perder la
 * deduplicación durante una avería es preferible a dejar el bot sin
 * responder comandos.
 */
export function claimGroupMessage(input: ClaimMessageInput): boolean {
  if (!cleanPart(input.chatJid).endsWith('@g.us')) return true
  try {
    return messageClaimStore().claim(input)
  } catch (error) {
    logger.warn({
      error,
      scope: input.scope,
      chatJid: input.chatJid,
      messageId: input.messageId,
    }, 'message claim failed; executing without dedupe')
    return true
  }
}
