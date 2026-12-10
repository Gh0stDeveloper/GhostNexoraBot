import type { DatabaseSync } from 'node:sqlite'

// Bolsa barajada persistida para la reacción automática con stickers.
//
// Idea: el bot tiene una biblioteca de stickers (.botsticker → webp y
// premium → Lottie). Cuando decide reaccionar con un sticker, saca el
// siguiente de una bolsa barajada: cada sticker sale exactamente una vez
// por ciclo y nunca se repite hasta agotar la colección. La bolsa vive en
// economy.db para que el ciclo sobreviva a reinicios del bot.
//
// Con un solo sticker en la biblioteca la repetición es inevitable; con
// más de uno, el rebarajado nunca empieza con el último sticker usado.

export type ReactionStickerKind = 'webp' | 'lottie'

export interface ReactionStickerEntry {
  kind: ReactionStickerKind
  id: number
}

export type ReactionStickerKey = `${ReactionStickerKind}:${number}`

export function reactionStickerKey(entry: ReactionStickerEntry): ReactionStickerKey {
  return `${entry.kind}:${entry.id}`
}

function entryKeyOf(kind: string, id: number): string {
  return `${kind}:${id}`
}

/**
 * Baraja un ciclo completo (Fisher-Yates). Pura: no toca la DB, recibe el
 * azar por parámetro para poder testearla.
 *
 * Si hay más de un sticker y el primero del ciclo barajado coincide con
 * `lastKey` (el último sticker usado), lo intercambia con otra posición
 * al azar para que el nuevo ciclo nunca empiece repitiendo.
 */
export function shuffleCycle<T extends ReactionStickerEntry>(
  pool: T[],
  lastKey: string | null,
  random: () => number = Math.random,
): T[] {
  const items = [...pool]
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const tmp = items[i]!
    items[i] = items[j]!
    items[j] = tmp
  }
  if (items.length > 1 && lastKey) {
    const first = items[0]!
    if (entryKeyOf(first.kind, first.id) === lastKey) {
      const j = 1 + Math.floor(random() * (items.length - 1))
      const tmp = items[0]!
      items[0] = items[j]!
      items[j] = tmp
    }
  }
  return items
}

export class StickerReactionQueue {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS global_sticker_reaction_queue (
        position INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        sticker_id INTEGER NOT NULL,
        UNIQUE(kind, sticker_id)
      );
      CREATE TABLE IF NOT EXISTS global_sticker_reaction_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
  }

  private readBag(): ReactionStickerEntry[] {
    return this.db
      .prepare('SELECT kind, sticker_id AS id FROM global_sticker_reaction_queue ORDER BY position ASC')
      .all() as unknown as ReactionStickerEntry[]
  }

  private writeBag(entries: ReactionStickerEntry[]): void {
    this.db.prepare('DELETE FROM global_sticker_reaction_queue').run()
    const insert = this.db.prepare('INSERT INTO global_sticker_reaction_queue(position, kind, sticker_id) VALUES(?, ?, ?)')
    entries.forEach((entry, index) => insert.run(index, entry.kind, entry.id))
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM global_sticker_reaction_meta WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value ?? null
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO global_sticker_reaction_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /**
   * Saca el siguiente sticker del ciclo. Si la bolsa está vacía o su
   * conjunto ya no coincide con el pool actual (se agregaron o quitaron
   * stickers de la biblioteca), reconstruye la bolsa con un ciclo nuevo
   * barajado. La operación es atómica (BEGIN IMMEDIATE / COMMIT) y
   * síncrona: sin awaits intermedios que dejen colar otra reacción.
   *
   * La bolsa guarda en `cycle_pool` la huella del pool con el que se
   * armó el ciclo: mientras la huella coincida, la bolsa es el resto
   * del ciclo en curso (cada llamada saca uno sin rebarajar); cuando
   * cambia, el ciclo se reconstruye con el pool nuevo.
   */
  next(pool: ReactionStickerEntry[]): ReactionStickerEntry | null {
    if (!pool.length) return null
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const poolKey = pool.map(reactionStickerKey).sort().join(',')
      let bag = this.readBag()
      if (this.getMeta('cycle_pool') !== poolKey || !bag.length) {
        bag = shuffleCycle(pool, this.getMeta('last_reaction'))
        this.writeBag(bag)
        this.setMeta('cycle_pool', poolKey)
      }
      const picked = bag[0]!
      this.db.prepare('DELETE FROM global_sticker_reaction_queue WHERE kind = ? AND sticker_id = ?').run(picked.kind, picked.id)
      this.setMeta('last_reaction', reactionStickerKey(picked))
      this.db.exec('COMMIT')
      return picked
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // La transacción ya no está activa; no hay nada que revertir.
      }
      throw error
    }
  }
}

export function createStickerReactionQueue(db: DatabaseSync): StickerReactionQueue {
  return new StickerReactionQueue(db)
}
