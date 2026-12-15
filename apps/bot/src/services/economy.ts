import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { config } from '../config.js'

export const COIN_NAME = 'Nexora Coins'
export const COIN_SYMBOL = 'NXC'
const STARTING_WALLET = 250

export const PROFESSIONS = {
  developer: { label: 'Desarrollador/a', emoji: '💻', min: 70, max: 190, description: 'Aplicaciones, bots, APIs y automatización.', aliases: ['dev', 'programador', 'programadora', 'developer'] },
  sysadmin: { label: 'Administrador/a de sistemas', emoji: '🖥️', min: 75, max: 200, description: 'Servidores, redes, Linux y despliegues.', aliases: ['sysadmin', 'servidores', 'admin', 'sistemas'] },
  security: { label: 'Analista de seguridad', emoji: '🛡️', min: 80, max: 205, description: 'Auditoría, hardening y respuesta a incidentes.', aliases: ['security', 'seguridad', 'cyber', 'ciberseguridad'] },
  designer: { label: 'Diseñador/a', emoji: '🎨', min: 55, max: 175, description: 'UI, branding, ilustración y contenido visual.', aliases: ['designer', 'disenador', 'disenadora', 'diseño', 'diseno'] },
  editor: { label: 'Editor/a multimedia', emoji: '🎬', min: 60, max: 185, description: 'Video, audio, clips y producción multimedia.', aliases: ['editor', 'edicion', 'multimedia'] },
  qa: { label: 'QA / Tester', emoji: '🧪', min: 60, max: 180, description: 'Pruebas, reportes y control de calidad.', aliases: ['qa', 'tester', 'testing', 'pruebas'] },
  moderator: { label: 'Moderador/a', emoji: '🛡️', min: 50, max: 165, description: 'Moderación de comunidades y soporte de normas.', aliases: ['mod', 'moderador', 'moderadora', 'moderation'] },
  support: { label: 'Soporte técnico', emoji: '🎧', min: 50, max: 170, description: 'Atención a usuarios y resolución de incidencias.', aliases: ['support', 'soporte', 'helpdesk'] },
  data: { label: 'Analista de datos', emoji: '📊', min: 65, max: 190, description: 'Datos, reportes, métricas y automatizaciones.', aliases: ['data', 'datos', 'analista'] },
} as const

export type ProfessionId = keyof typeof PROFESSIONS
const DEFAULT_PROFESSION: ProfessionId = 'developer'

export type GroupPolicy = {
  welcome: boolean
  antiLink: boolean
  antiSpam: boolean
  adultAllowed: boolean
}

export type SubbotRecord = {
  id: number
  ownerJid: string
  phone: string | null
  status: string
  expiresAt: number
  createdAt: number
  lastSeenAt: number | null
  messagesProcessed: number
  downloadBytes: number
}

export type AtomicWalletLeg = {
  userJid: string
  walletDelta?: number
  bankDelta?: number
  kind: string
  counterparty?: string
  note?: string
}

type LegacyEconomyRow = {
  userJid: string
  wallet: number
  bank: number
  lastWork: number
  lastRob: number
  profession: string
  createdAt: number
}

const now = () => Date.now()
const int = (value: unknown) => Number(value ?? 0)

function digitsFromJid(jid: string): string {
  return jid.split('@')[0]?.split(':')[0]?.replace(/\D/g, '') ?? ''
}

function normalizeProfession(value: string): ProfessionId | null {
  const normalized = value.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  for (const [id, config] of Object.entries(PROFESSIONS) as Array<[ProfessionId, typeof PROFESSIONS[ProfessionId]]>) {
    if (id === normalized || config.aliases.some((alias) => alias.normalize('NFD').replace(/[\u0300-\u036f]/g, '') === normalized)) return id
  }
  return null
}

function sqlPath(value: string) {
  return value.replace(/'/g, "''")
}

export class EconomyStore {
  readonly file = path.join(config.dataDir, 'ghostnexora.sqlite')
  readonly walletFile: string
  readonly db: DatabaseSync
  readonly walletDb: DatabaseSync
  // >0 mientras esta instancia es dueña (o participante) de una transacción
  // abierta en walletDb; permite que applyAtomicWallet sea reentrante.
  private walletTxDepth = 0
  // Ledger local pendiente: solo se vuelca tras el COMMIT global, para no
  // dejar filas huérfanas si la transacción de walletDb hace rollback.
  private pendingLocalLedger: Array<{ userJid: string; kind: string; amount: number; counterparty?: string; note?: string }> = []

  constructor() {
    mkdirSync(config.dataDir, { recursive: true })
    this.walletFile = process.env.NEXORA_GLOBAL_ECONOMY_DB || path.join(config.dataDir, 'nexora-economy.sqlite')
    mkdirSync(path.dirname(this.walletFile), { recursive: true })

    this.db = new DatabaseSync(this.file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS economy_users (
        user_jid TEXT PRIMARY KEY,
        wallet INTEGER NOT NULL DEFAULT ${STARTING_WALLET},
        bank INTEGER NOT NULL DEFAULT 0,
        last_work INTEGER NOT NULL DEFAULT 0,
        last_rob INTEGER NOT NULL DEFAULT 0,
        profession TEXT NOT NULL DEFAULT 'developer',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS economy_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_jid TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount INTEGER NOT NULL,
        counterparty_jid TEXT,
        note TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entitlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_jid TEXT NOT NULL,
        kind TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        metadata TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entitlements_user_kind ON entitlements(user_jid, kind, expires_at);
      CREATE TABLE IF NOT EXISTS group_policies (
        group_jid TEXT PRIMARY KEY,
        welcome INTEGER NOT NULL DEFAULT 0,
        anti_link INTEGER NOT NULL DEFAULT 0,
        anti_spam INTEGER NOT NULL DEFAULT 0,
        adult_allowed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subbots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_jid TEXT NOT NULL,
        phone TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        messages_processed INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_subbots_owner ON subbots(owner_jid, expires_at);
      CREATE TABLE IF NOT EXISTS portal_tokens (
        token_hash TEXT PRIMARY KEY,
        user_jid TEXT NOT NULL,
        subbot_id INTEGER,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(subbot_id) REFERENCES subbots(id) ON DELETE CASCADE
      );
    `)

    const columns = this.db.prepare('PRAGMA main.table_info(economy_users)').all() as Array<{ name: string }>
    if (!columns.some((column) => column.name === 'profession')) {
      this.db.exec(`ALTER TABLE economy_users ADD COLUMN profession TEXT NOT NULL DEFAULT '${DEFAULT_PROFESSION}'`)
    }

    // Perfil/cooldowns siguen siendo locales a cada instancia. Solo wallet/bank son globales.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS economy_local_users (
        user_jid TEXT PRIMARY KEY,
        last_work INTEGER NOT NULL DEFAULT 0,
        last_rob INTEGER NOT NULL DEFAULT 0,
        profession TEXT NOT NULL DEFAULT '${DEFAULT_PROFESSION}',
        created_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO economy_local_users(user_jid, last_work, last_rob, profession, created_at)
      SELECT user_jid, last_work, last_rob, COALESCE(profession, '${DEFAULT_PROFESSION}'), created_at FROM main.economy_users;
    `)

    this.walletDb = new DatabaseSync(this.walletFile)
    this.walletDb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;')
    this.walletDb.exec(`
      CREATE TABLE IF NOT EXISTS global_economy_users (
        user_jid TEXT PRIMARY KEY,
        wallet INTEGER NOT NULL DEFAULT ${STARTING_WALLET},
        bank INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wallet_migrations (
        source_id TEXT PRIMARY KEY,
        source_file TEXT NOT NULL,
        users_migrated INTEGER NOT NULL DEFAULT 0,
        migrated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS economy_global_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_jid TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount INTEGER NOT NULL,
        counterparty_jid TEXT,
        note TEXT,
        instance_role TEXT,
        instance_id INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_global_ledger_user ON economy_global_ledger(user_jid, created_at DESC);

      CREATE TABLE IF NOT EXISTS economy_transactions (
        transaction_id TEXT PRIMARY KEY,
        user_jid TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount INTEGER NOT NULL,
        wallet_delta INTEGER NOT NULL,
        bank_delta INTEGER NOT NULL,
        wallet_before INTEGER,
        bank_before INTEGER,
        balance_before INTEGER,
        wallet_after INTEGER NOT NULL,
        bank_after INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        source TEXT NOT NULL,
        counterparty_jid TEXT,
        note TEXT,
        instance_role TEXT,
        instance_id INTEGER,
        legacy_ledger_id INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_economy_transactions_user
        ON economy_transactions(user_jid, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_economy_transactions_kind
        ON economy_transactions(kind, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_economy_transactions_source
        ON economy_transactions(source, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_economy_transactions_instance
        ON economy_transactions(instance_role, instance_id, created_at DESC);

      CREATE TRIGGER IF NOT EXISTS gn_e9_account_opening
      AFTER INSERT ON global_economy_users
      BEGIN
        INSERT INTO economy_transactions(
          transaction_id, user_jid, kind, amount, wallet_delta, bank_delta,
          wallet_before, bank_before, balance_before,
          wallet_after, bank_after, balance_after, source, created_at
        ) VALUES(
          'nxc_' || lower(hex(randomblob(16))),
          NEW.user_jid,
          'account_opening_or_import',
          NEW.wallet + NEW.bank,
          NEW.wallet,
          NEW.bank,
          0,
          0,
          0,
          NEW.wallet,
          NEW.bank,
          NEW.wallet + NEW.bank,
          'system_account',
          NEW.updated_at
        );
      END;

      CREATE TRIGGER IF NOT EXISTS gn_e9_account_closing
      AFTER DELETE ON global_economy_users
      BEGIN
        INSERT INTO economy_transactions(
          transaction_id, user_jid, kind, amount, wallet_delta, bank_delta,
          wallet_before, bank_before, balance_before,
          wallet_after, bank_after, balance_after, source, created_at
        ) VALUES(
          'nxc_' || lower(hex(randomblob(16))),
          OLD.user_jid,
          'account_closing_or_merge',
          -(OLD.wallet + OLD.bank),
          -OLD.wallet,
          -OLD.bank,
          OLD.wallet,
          OLD.bank,
          OLD.wallet + OLD.bank,
          0,
          0,
          0,
          'identity',
          unixepoch('subsec') * 1000
        );
      END;

      CREATE TRIGGER IF NOT EXISTS gn_e9_balance_change
      AFTER UPDATE OF wallet, bank ON global_economy_users
      WHEN OLD.wallet <> NEW.wallet OR OLD.bank <> NEW.bank
      BEGIN
        INSERT INTO economy_transactions(
          transaction_id, user_jid, kind, amount, wallet_delta, bank_delta,
          wallet_before, bank_before, balance_before,
          wallet_after, bank_after, balance_after, source, created_at
        ) VALUES(
          'nxc_' || lower(hex(randomblob(16))),
          NEW.user_jid,
          CASE
            WHEN (NEW.wallet + NEW.bank) > (OLD.wallet + OLD.bank) THEN 'credit_unattributed'
            WHEN (NEW.wallet + NEW.bank) < (OLD.wallet + OLD.bank) THEN 'debit_unattributed'
            ELSE 'bucket_transfer'
          END,
          (NEW.wallet + NEW.bank) - (OLD.wallet + OLD.bank),
          NEW.wallet - OLD.wallet,
          NEW.bank - OLD.bank,
          OLD.wallet,
          OLD.bank,
          OLD.wallet + OLD.bank,
          NEW.wallet,
          NEW.bank,
          NEW.wallet + NEW.bank,
          'automatic_guard',
          NEW.updated_at
        );
      END;

      CREATE TRIGGER IF NOT EXISTS gn_e9_enrich_from_global_ledger
      AFTER INSERT ON economy_global_ledger
      BEGIN
        UPDATE economy_transactions
        SET
          kind = NEW.kind,
          source = CASE
            WHEN NEW.kind LIKE 'work%' THEN 'work'
            WHEN NEW.kind LIKE 'game%' OR NEW.kind LIKE '%_game%' THEN 'games'
            WHEN NEW.kind LIKE 'miner%' THEN 'mining'
            WHEN NEW.kind LIKE 'transfer%' THEN 'transfer'
            WHEN NEW.kind LIKE 'admin%' THEN 'admin'
            WHEN NEW.kind LIKE 'purchase%' OR NEW.kind LIKE '%shop%' THEN 'shop'
            WHEN NEW.kind LIKE 'bank%' OR NEW.kind LIKE 'loan%' OR NEW.kind LIKE 'interest%' THEN 'banking'
            WHEN NEW.kind LIKE 'rob%' OR NEW.kind LIKE 'crime%' OR NEW.kind LIKE 'fine%' THEN 'justice'
            WHEN NEW.kind LIKE 'profession%' THEN 'career'
            ELSE NEW.kind
          END,
          counterparty_jid = NEW.counterparty_jid,
          note = NEW.note,
          instance_role = NEW.instance_role,
          instance_id = NEW.instance_id,
          legacy_ledger_id = NEW.id
        WHERE transaction_id = (
          SELECT transaction_id
          FROM economy_transactions
          WHERE user_jid = NEW.user_jid
            AND legacy_ledger_id IS NULL
            AND source = 'automatic_guard'
            AND created_at BETWEEN NEW.created_at - 2500 AND NEW.created_at + 2500
          ORDER BY
            CASE WHEN amount = NEW.amount THEN 0 ELSE 1 END,
            ABS(created_at - NEW.created_at),
            created_at DESC
          LIMIT 1
        );
      END;

      -- Red de seguridad: ningún sitio (migrado o no) puede dejar wallet/bank
      -- en negativo. En UPDATE solo aborta si el bucket empeora, para no
      -- bloquear reparaciones sobre saldos negativos preexistentes ni
      -- actualizaciones del otro bucket.
      CREATE TRIGGER IF NOT EXISTS gn_wallet_no_negative_insert
      BEFORE INSERT ON global_economy_users
      WHEN NEW.wallet < 0 OR NEW.bank < 0
      BEGIN
        SELECT RAISE(ABORT, 'INSUFFICIENT_FUNDS');
      END;

      CREATE TRIGGER IF NOT EXISTS gn_wallet_no_negative_update
      BEFORE UPDATE OF wallet, bank ON global_economy_users
      WHEN (NEW.wallet < 0 AND NEW.wallet < OLD.wallet)
        OR (NEW.bank < 0 AND NEW.bank < OLD.bank)
      BEGIN
        SELECT RAISE(ABORT, 'INSUFFICIENT_FUNDS');
      END;
    `)

    const role = process.env.NEXORA_INSTANCE_ROLE === 'subbot' ? 'subbot' : 'main'
    const sourceId = role === 'subbot' ? `subbot:${process.env.NEXORA_SUBBOT_ID || path.basename(config.dataDir)}` : 'main'
    this.migrateLegacyDb(this.db, sourceId, this.file)

    // El padre también recoge saldos de subbots guardados, incluso si hoy están offline/expirados.
    if (role === 'main') this.migrateStoredSubbots()

    // Toda referencia SQL existente a economy_users queda redirigida de forma transparente:
    // wallet/bank -> DB global; cooldown/profesión -> DB local de la instancia.
    this.db.exec(`ATTACH DATABASE '${sqlPath(this.walletFile)}' AS global_wallet;`)
    this.db.exec(`
      DROP VIEW IF EXISTS temp.economy_users;
      DROP TRIGGER IF EXISTS temp.gn_economy_users_insert;
      DROP TRIGGER IF EXISTS temp.gn_economy_users_update;
      DROP TRIGGER IF EXISTS temp.gn_economy_users_delete;

      CREATE TEMP VIEW economy_users AS
      SELECT
        g.user_jid,
        g.wallet,
        g.bank,
        COALESCE(l.last_work, 0) AS last_work,
        COALESCE(l.last_rob, 0) AS last_rob,
        COALESCE(l.profession, '${DEFAULT_PROFESSION}') AS profession,
        COALESCE(l.created_at, g.created_at) AS created_at
      FROM global_wallet.global_economy_users AS g
      LEFT JOIN main.economy_local_users AS l ON l.user_jid = g.user_jid;

      CREATE TEMP TRIGGER gn_economy_users_insert
      INSTEAD OF INSERT ON economy_users
      BEGIN
        INSERT OR IGNORE INTO global_economy_users(user_jid, wallet, bank, created_at, updated_at)
        VALUES(NEW.user_jid, COALESCE(NEW.wallet, ${STARTING_WALLET}), COALESCE(NEW.bank, 0), COALESCE(NEW.created_at, unixepoch('subsec') * 1000), unixepoch('subsec') * 1000);
        INSERT OR IGNORE INTO economy_local_users(user_jid, last_work, last_rob, profession, created_at)
        VALUES(NEW.user_jid, COALESCE(NEW.last_work, 0), COALESCE(NEW.last_rob, 0), COALESCE(NEW.profession, '${DEFAULT_PROFESSION}'), COALESCE(NEW.created_at, unixepoch('subsec') * 1000));
      END;

      CREATE TEMP TRIGGER gn_economy_users_update
      INSTEAD OF UPDATE ON economy_users
      BEGIN
        INSERT OR IGNORE INTO global_economy_users(user_jid, wallet, bank, created_at, updated_at)
        VALUES(NEW.user_jid, COALESCE(NEW.wallet, ${STARTING_WALLET}), COALESCE(NEW.bank, 0), COALESCE(NEW.created_at, unixepoch('subsec') * 1000), unixepoch('subsec') * 1000);
        UPDATE global_economy_users
          SET wallet = COALESCE(NEW.wallet, wallet), bank = COALESCE(NEW.bank, bank), updated_at = unixepoch('subsec') * 1000
          WHERE user_jid = OLD.user_jid;
        INSERT OR IGNORE INTO economy_local_users(user_jid, last_work, last_rob, profession, created_at)
        VALUES(NEW.user_jid, COALESCE(NEW.last_work, 0), COALESCE(NEW.last_rob, 0), COALESCE(NEW.profession, '${DEFAULT_PROFESSION}'), COALESCE(NEW.created_at, unixepoch('subsec') * 1000));
        UPDATE economy_local_users
          SET last_work = COALESCE(NEW.last_work, last_work), last_rob = COALESCE(NEW.last_rob, last_rob), profession = COALESCE(NEW.profession, profession)
          WHERE user_jid = OLD.user_jid;
      END;

      CREATE TEMP TRIGGER gn_economy_users_delete
      INSTEAD OF DELETE ON economy_users
      BEGIN
        DELETE FROM global_economy_users WHERE user_jid = OLD.user_jid;
        DELETE FROM economy_local_users WHERE user_jid = OLD.user_jid;
      END;
    `)
  }

  private legacyRows(source: DatabaseSync): LegacyEconomyRow[] {
    const table = source.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'economy_users'").get()
    if (!table) return []
    return source.prepare(`
      SELECT user_jid AS userJid, wallet, bank,
             COALESCE(last_work, 0) AS lastWork,
             COALESCE(last_rob, 0) AS lastRob,
             COALESCE(profession, '${DEFAULT_PROFESSION}') AS profession,
             created_at AS createdAt
      FROM economy_users
    `).all() as LegacyEconomyRow[]
  }

  private migrateLegacyDb(source: DatabaseSync, sourceId: string, sourceFile: string) {
    const migrated = this.walletDb.prepare('SELECT 1 FROM wallet_migrations WHERE source_id = ?').get(sourceId)
    if (migrated) return
    const rows = this.legacyRows(source)

    this.walletDb.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) {
        const wallet = Math.max(0, int(row.wallet))
        const bank = Math.max(0, int(row.bank))
        const existing = this.walletDb.prepare('SELECT wallet, bank FROM global_economy_users WHERE user_jid = ?').get(row.userJid) as { wallet: number; bank: number } | undefined
        if (!existing) {
          this.walletDb.prepare('INSERT INTO global_economy_users(user_jid, wallet, bank, created_at, updated_at) VALUES(?, ?, ?, ?, ?)')
            .run(row.userJid, wallet, bank, row.createdAt || now(), now())
          continue
        }

        // Cada DB antigua regalaba 250 NXC al crear usuario. Al fusionar fuentes se
        // suma el patrimonio real y se descuenta esa bonificación duplicada.
        const extraTotal = Math.max(0, wallet + bank - STARTING_WALLET)
        if (!extraTotal) continue
        const extraBank = Math.min(bank, extraTotal)
        const extraWallet = extraTotal - extraBank
        this.walletDb.prepare('UPDATE global_economy_users SET wallet = wallet + ?, bank = bank + ?, updated_at = ? WHERE user_jid = ?')
          .run(extraWallet, extraBank, now(), row.userJid)
        this.walletDb.prepare('INSERT INTO economy_global_ledger(user_jid, kind, amount, note, instance_role, instance_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)')
          .run(row.userJid, 'legacy_wallet_merge', extraTotal, `source:${sourceId}`, sourceId.startsWith('subbot:') ? 'subbot' : 'main', Number(sourceId.split(':')[1] || 0) || null, now())
      }
      this.walletDb.prepare('INSERT INTO wallet_migrations(source_id, source_file, users_migrated, migrated_at) VALUES(?, ?, ?, ?)')
        .run(sourceId, sourceFile, rows.length, now())
      this.walletDb.exec('COMMIT')
    } catch (error) {
      this.walletDb.exec('ROLLBACK')
      throw error
    }
  }

  private migrateStoredSubbots() {
    const root = path.join(config.dataDir, 'subbots')
    if (!existsSync(root)) return
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const legacyFile = path.join(root, entry.name, 'ghostnexora.sqlite')
      if (!existsSync(legacyFile)) continue
      const sourceId = `subbot:${entry.name}`
      if (this.walletDb.prepare('SELECT 1 FROM wallet_migrations WHERE source_id = ?').get(sourceId)) continue
      let source: DatabaseSync | null = null
      try {
        source = new DatabaseSync(legacyFile, { readOnly: true })
        this.migrateLegacyDb(source, sourceId, legacyFile)
      } catch {
        // Un subbot activo puede estar rotando su WAL justo durante el arranque.
        // El propio worker repetirá la migración de esa fuente al iniciar.
      } finally {
        try { source?.close() } catch {}
      }
    }
  }

  private ensureUser(userJid: string) {
    this.db.prepare('INSERT OR IGNORE INTO economy_users(user_jid, created_at) VALUES(?, ?)').run(userJid, now())
  }

  // Como ensureUser, pero escribiendo cada fila por su propia conexión:
  // la global por walletDb (misma conexión que la transacción atómica, sin
  // pelear por el lock del archivo vía la vista adjunta) y la local por db.
  private ensureWalletUser(userJid: string) {
    const stamp = now()
    this.db.prepare('INSERT OR IGNORE INTO economy_local_users(user_jid, last_work, last_rob, profession, created_at) VALUES(?, 0, 0, ?, ?)')
      .run(userJid, DEFAULT_PROFESSION, stamp)
    // Si la conexión local ya tiene una transacción abierta (p. ej. world-v4
    // credit/spend con BEGIN IMMEDIATE), esa transacción bloquea el archivo
    // global adjunto y escribir por walletDb esperaría el busy_timeout hasta
    // fallar con "database is locked". En ese caso se inserta por la misma
    // conexión local, uniéndose a su transacción.
    if ((this.db as { isTransaction?: boolean }).isTransaction === true) {
      this.db.prepare('INSERT OR IGNORE INTO global_wallet.global_economy_users(user_jid, wallet, bank, created_at, updated_at) VALUES(?, ?, 0, ?, ?)')
        .run(userJid, STARTING_WALLET, stamp, stamp)
    } else {
      this.walletDb.prepare('INSERT OR IGNORE INTO global_economy_users(user_jid, wallet, bank, created_at, updated_at) VALUES(?, ?, 0, ?, ?)')
        .run(userJid, STARTING_WALLET, stamp, stamp)
    }
  }

  private flushPendingLocalLedger() {
    const entries = this.pendingLocalLedger.splice(0)
    for (const entry of entries) {
      try {
        this.db.prepare('INSERT INTO economy_ledger(user_jid, kind, amount, counterparty_jid, note, created_at) VALUES(?, ?, ?, ?, ?, ?)')
          .run(entry.userJid, entry.kind, entry.amount, entry.counterparty ?? null, entry.note ?? null, now())
      } catch {
        // El ledger global es el autoritativo; un fallo del local no debe
        // deshacer una transacción global ya confirmada.
      }
    }
  }

  // Ejecuta fn dentro de BEGIN IMMEDIATE sobre walletDb. Si ya hay una
  // transacción activa en walletDb (propia, por reentrancia, o abierta por
  // código externo sobre la misma conexión), se une a ella sin BEGIN/COMMIT
  // propios: el dueño de la transacción decide commit/rollback.
  private withWalletTransaction<T>(fn: () => T): T {
    const externalTx = this.walletTxDepth === 0
      && (this.walletDb as { isTransaction?: boolean }).isTransaction === true
    if (this.walletTxDepth > 0 || externalTx) {
      this.walletTxDepth += 1
      try {
        return fn()
      } finally {
        this.walletTxDepth -= 1
      }
    }
    const ledgerMark = this.pendingLocalLedger.length
    this.walletDb.exec('BEGIN IMMEDIATE')
    this.walletTxDepth = 1
    try {
      const result = fn()
      this.walletDb.exec('COMMIT')
      this.walletTxDepth = 0
      this.flushPendingLocalLedger()
      return result
    } catch (error) {
      this.walletTxDepth = 0
      try { this.walletDb.exec('ROLLBACK') } catch {}
      this.pendingLocalLedger.length = ledgerMark
      throw error
    }
  }

  // Primitiva atómica de dinero: aplica todas las patas o ninguna, en una
  // sola transacción BEGIN IMMEDIATE sobre la DB global. Cada pata es un
  // UPDATE guardado (el saldo resultante de cada bucket debe ser >= 0), así
  // que procesos concurrentes (main/subbots) no pueden sobregirar aunque
  // hayan leído un saldo viejo. El ledger global de cada pata se escribe en
  // la misma transacción; el local se vuelca tras el commit.
  applyAtomicWallet(legs: AtomicWalletLeg[]) {
    if (!Array.isArray(legs) || legs.length === 0) return
    const normalized = legs.map((leg) => {
      const walletDelta = Math.trunc(leg.walletDelta ?? 0)
      const bankDelta = Math.trunc(leg.bankDelta ?? 0)
      if (!leg.userJid || !leg.kind || !Number.isFinite(walletDelta) || !Number.isFinite(bankDelta)) {
        throw new Error('Movimiento de cartera inválido.')
      }
      return { ...leg, walletDelta, bankDelta }
    })
    // Ensure antes de BEGIN: crear usuarios fuera de la transacción evita
    // contención de locks entre conexiones. Si ya hay transacción activa
    // (reentrancia), ensureWalletUser escribe por walletDb y se une a ella.
    for (const leg of normalized) this.ensureWalletUser(leg.userJid)

    this.withWalletTransaction(() => {
      for (const leg of normalized) {
        const result = this.walletDb.prepare(`
          UPDATE global_economy_users
          SET wallet = wallet + ?, bank = bank + ?, updated_at = ?
          WHERE user_jid = ? AND wallet + ? >= 0 AND bank + ? >= 0
        `).run(leg.walletDelta, leg.bankDelta, now(), leg.userJid, leg.walletDelta, leg.bankDelta)
        if (Number(result.changes) !== 1) {
          throw new Error('Fondos insuficientes para completar la operación.')
        }
        const amount = leg.walletDelta + leg.bankDelta
        this.walletDb.prepare('INSERT INTO economy_global_ledger(user_jid, kind, amount, counterparty_jid, note, instance_role, instance_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
          .run(
            leg.userJid,
            leg.kind,
            amount,
            leg.counterparty ?? null,
            leg.note ?? null,
            process.env.NEXORA_INSTANCE_ROLE === 'subbot' ? 'subbot' : 'main',
            Number(process.env.NEXORA_SUBBOT_ID || 0) || null,
            now(),
          )
        this.pendingLocalLedger.push({ userJid: leg.userJid, kind: leg.kind, amount, counterparty: leg.counterparty, note: leg.note })
      }
    })
  }

  recordGlobalLedger(userJid: string, kind: string, amount: number, counterparty?: string, note?: string) {
    const params = [
      userJid,
      kind,
      Math.trunc(amount),
      counterparty ?? null,
      note ?? null,
      process.env.NEXORA_INSTANCE_ROLE === 'subbot' ? 'subbot' : 'main',
      Number(process.env.NEXORA_SUBBOT_ID || 0) || null,
      now(),
    ] as const
    try {
      this.db.prepare('INSERT INTO global_wallet.economy_global_ledger(user_jid, kind, amount, counterparty_jid, note, instance_role, instance_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
        .run(...params)
      return
    } catch {
      // A few maintenance paths can execute before/without the attached DB.
    }
    try {
      this.walletDb.prepare('INSERT INTO economy_global_ledger(user_jid, kind, amount, counterparty_jid, note, instance_role, instance_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
        .run(...params)
    } catch {}
  }

  private ledger(userJid: string, kind: string, amount: number, counterparty?: string, note?: string) {
    this.db.prepare('INSERT INTO economy_ledger(user_jid, kind, amount, counterparty_jid, note, created_at) VALUES(?, ?, ?, ?, ?, ?)')
      .run(userJid, kind, amount, counterparty ?? null, note ?? null, now())
    this.recordGlobalLedger(userJid, kind, amount, counterparty, note)
  }

  balance(userJid: string) {
    // Lectura directa por walletDb: ve la transacción atómica en curso si la
    // hay (reentrancia) y evita el INSERT de ensureUser en cada consulta,
    // que tomaba el lock de escritura de ambas DBs y bloqueaba contra una
    // transacción abierta en walletDb. Solo se crea el usuario si no existe.
    let row = this.walletDb.prepare('SELECT wallet, bank FROM global_economy_users WHERE user_jid = ?').get(userJid) as { wallet: number; bank: number } | undefined
    if (!row) {
      this.ensureWalletUser(userJid)
      row = this.walletDb.prepare('SELECT wallet, bank FROM global_economy_users WHERE user_jid = ?').get(userJid) as { wallet: number; bank: number } | undefined
      // Si el usuario se creó dentro de una transacción de la conexión local
      // aún sin commit, walletDb no ve la fila: se lee por la adjunta.
      if (!row) {
        row = this.db.prepare('SELECT wallet, bank FROM global_wallet.global_economy_users WHERE user_jid = ?').get(userJid) as { wallet: number; bank: number }
      }
    }
    return { wallet: int(row.wallet), bank: int(row.bank), total: int(row.wallet) + int(row.bank) }
  }

  profession(userJid: string) {
    this.ensureUser(userJid)
    const row = this.db.prepare('SELECT profession FROM economy_users WHERE user_jid = ?').get(userJid) as { profession?: string }
    const id = normalizeProfession(row.profession ?? '') ?? DEFAULT_PROFESSION
    if (row.profession !== id) this.db.prepare('UPDATE economy_users SET profession = ? WHERE user_jid = ?').run(id, userJid)
    return { id, ...PROFESSIONS[id] }
  }

  setProfession(userJid: string, value: string) {
    this.ensureUser(userJid)
    const id = normalizeProfession(value)
    if (!id) throw new Error(`Profesión inválida. Usa .job para ver las ${Object.keys(PROFESSIONS).length} disponibles.`)
    this.db.prepare('UPDATE economy_users SET profession = ? WHERE user_jid = ?').run(id, userJid)
    return { id, ...PROFESSIONS[id] }
  }

  work(userJid: string) {
    this.ensureUser(userJid)
    const row = this.db.prepare('SELECT last_work FROM economy_users WHERE user_jid = ?').get(userJid) as { last_work: number }
    const cooldownMs = 60_000
    const remaining = Math.max(0, int(row.last_work) + cooldownMs - now())
    if (remaining > 0) return { ok: false as const, remaining }
    const profession = this.profession(userJid)
    const reward = profession.min + Math.floor(Math.random() * (profession.max - profession.min + 1))
    this.db.prepare('UPDATE economy_users SET wallet = wallet + ?, last_work = ? WHERE user_jid = ?').run(reward, now(), userJid)
    this.ledger(userJid, 'work', reward, undefined, `profession:${profession.id}`)
    return { ok: true as const, reward, profession, ...this.balance(userJid) }
  }

  deposit(userJid: string, amount: number) {
    this.ensureUser(userJid)
    const value = Math.floor(amount)
    if (value <= 0) throw new Error('La cantidad debe ser mayor a 0.')
    if (this.balance(userJid).wallet < value) throw new Error('No tienes suficientes Nexora Coins en la cartera.')
    this.applyAtomicWallet([{ userJid, walletDelta: -value, bankDelta: value, kind: 'deposit', note: 'wallet -> bank' }])
    return this.balance(userJid)
  }

  withdraw(userJid: string, amount: number) {
    this.ensureUser(userJid)
    const value = Math.floor(amount)
    if (value <= 0) throw new Error('La cantidad debe ser mayor a 0.')
    if (this.balance(userJid).bank < value) throw new Error('No tienes suficientes Nexora Coins en el banco.')
    this.applyAtomicWallet([{ userJid, walletDelta: value, bankDelta: -value, kind: 'withdraw', note: 'bank -> wallet' }])
    return this.balance(userJid)
  }

  transfer(fromJid: string, toJid: string, amount: number) {
    if (fromJid === toJid) throw new Error('No puedes transferirte a ti mismo.')
    const value = Math.floor(amount)
    if (!Number.isFinite(value) || value <= 0) throw new Error('La cantidad debe ser mayor a 0.')
    this.ensureWalletUser(fromJid)
    this.ensureWalletUser(toJid)
    // Lectura y débito dentro del mismo BEGIN IMMEDIATE: el mensaje de
    // cartera se conserva y la guarda de applyAtomicWallet es la que manda.
    this.withWalletTransaction(() => {
      const sender = this.walletDb.prepare('SELECT wallet FROM global_economy_users WHERE user_jid = ?').get(fromJid) as { wallet?: number } | undefined
      if (int(sender?.wallet) < value) throw new Error('No tienes suficientes Nexora Coins en la cartera.')
      this.applyAtomicWallet([
        { userJid: fromJid, walletDelta: -value, kind: 'transfer_out', counterparty: toJid },
        { userJid: toJid, walletDelta: value, kind: 'transfer_in', counterparty: fromJid },
      ])
    })
    return this.balance(fromJid)
  }

  rob(thiefJid: string, victimJid: string) {
    if (thiefJid === victimJid) throw new Error('No puedes robarte a ti mismo.')
    this.ensureUser(thiefJid)
    this.ensureUser(victimJid)
    const row = this.db.prepare('SELECT last_rob FROM economy_users WHERE user_jid = ?').get(thiefJid) as { last_rob: number }
    const cooldownMs = 60 * 60_000
    const remaining = Math.max(0, int(row.last_rob) + cooldownMs - now())
    if (remaining > 0) return { ok: false as const, remaining }
    const victim = this.balance(victimJid)
    this.db.prepare('UPDATE economy_users SET last_rob = ? WHERE user_jid = ?').run(now(), thiefJid)
    if (victim.wallet < 50) return { ok: true as const, success: false, amount: 0, reason: 'empty' as const }

    const success = Math.random() < 0.45
    if (!success) {
      const penalty = Math.min(this.balance(thiefJid).wallet, 35 + Math.floor(Math.random() * 66))
      if (penalty > 0) {
        try { this.applyAtomicWallet([{ userJid: thiefJid, walletDelta: -penalty, kind: 'rob_penalty', counterparty: victimJid }]) }
        catch { return { ok: true as const, success: false, amount: 0, reason: 'failed' as const } }
      }
      return { ok: true as const, success: false, amount: penalty, reason: 'failed' as const }
    }

    const amount = Math.max(20, Math.min(800, Math.floor(victim.wallet * (0.05 + Math.random() * 0.2))))
    this.applyAtomicWallet([
      { userJid: victimJid, walletDelta: -amount, kind: 'rob_loss', counterparty: thiefJid },
      { userJid: thiefJid, walletDelta: amount, kind: 'rob_gain', counterparty: victimJid },
    ])
    return { ok: true as const, success: true, amount, reason: 'success' as const }
  }

  top(limit = 10) {
    return this.db.prepare('SELECT user_jid as userJid, wallet, bank, wallet + bank as total FROM economy_users ORDER BY total DESC LIMIT ?')
      .all(Math.max(1, Math.min(25, limit))) as Array<{ userJid: string; wallet: number; bank: number; total: number }>
  }

  grantEntitlement(userJid: string, kind: string, durationMs: number, metadata?: Record<string, unknown>) {
    const active = this.db.prepare('SELECT MAX(expires_at) as expiresAt FROM entitlements WHERE user_jid = ? AND kind = ?').get(userJid, kind) as { expiresAt?: number | null }
    const base = Math.max(now(), int(active.expiresAt))
    const expiresAt = base + durationMs
    this.db.prepare('INSERT INTO entitlements(user_jid, kind, expires_at, metadata, created_at) VALUES(?, ?, ?, ?, ?)')
      .run(userJid, kind, expiresAt, metadata ? JSON.stringify(metadata) : null, now())
    return expiresAt
  }

  hasEntitlement(userJid: string, kind: string, extraCandidates: string[] = []) {
    const stamp = now()
    const candidates = [...new Set([userJid, ...extraCandidates].filter(Boolean))]

    for (const candidate of candidates) {
      const row = this.db
        .prepare('SELECT MAX(expires_at) as expiresAt FROM entitlements WHERE user_jid = ? AND kind = ? AND expires_at > ?')
        .get(candidate, kind, stamp) as { expiresAt?: number | null }
      const expires = int(row.expiresAt)
      if (expires) return expires
    }

    const digitsList = [...new Set(candidates.map(digitsFromJid).filter((d) => d.length >= 8))]
    for (const digits of digitsList) {
      const rows = this.db
        .prepare(`SELECT user_jid as userJid, expires_at as expiresAt FROM entitlements WHERE kind = ? AND expires_at > ? AND user_jid LIKE ?`)
        .all(kind, stamp, `${digits}@%`) as Array<{ userJid: string; expiresAt: number }>
      let best = 0
      for (const row of rows) {
        if (digitsFromJid(row.userJid) === digits && int(row.expiresAt) > best) best = int(row.expiresAt)
      }
      if (best) return best
    }
    return null
  }

  purchase(userJid: string, price: number, kind: string, durationMs: number, metadata?: Record<string, unknown>) {
    const value = Math.floor(price)
    if (!Number.isFinite(value) || value <= 0) throw new Error('El precio del producto no es válido.')
    if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error('La duración del producto no es válida.')
    this.ensureWalletUser(userJid)

    // El split wallet/bank se calcula leyendo el saldo dentro del mismo
    // BEGIN IMMEDIATE que debita; applyAtomicWallet se une a esa
    // transacción y su guarda impide sobregirar cualquier bucket.
    let walletUse = 0
    let bankUse = 0
    this.withWalletTransaction(() => {
      const row = this.walletDb.prepare('SELECT wallet, bank FROM global_economy_users WHERE user_jid = ?').get(userJid) as { wallet?: number; bank?: number } | undefined
      const wallet = int(row?.wallet)
      const bank = int(row?.bank)
      if (wallet + bank < value) throw new Error(`Necesitas ${value.toLocaleString()} ${COIN_SYMBOL}.`)
      walletUse = Math.min(wallet, value)
      bankUse = value - walletUse
      this.applyAtomicWallet([
        { userJid, walletDelta: -walletUse, bankDelta: -bankUse, kind: 'purchase', note: kind },
      ])
    })

    // El entitlement vive en la DB local (en subbots, el bridge lo redirige
    // a la del main), fuera de la transacción global ya confirmada. Si el
    // grant falla, se reembolsa atómicamente el split exacto debitado.
    let expiresAt: number
    try {
      expiresAt = this.grantEntitlement(userJid, kind, durationMs, metadata)
    } catch (error) {
      try {
        this.applyAtomicWallet([
          { userJid, walletDelta: walletUse, bankDelta: bankUse, kind: 'purchase_refund', note: `failed_entitlement:${kind}` },
        ])
      } catch (refundError) {
        throw new Error(`La compra no pudo registrar el acceso y el reembolso automático falló: ${refundError instanceof Error ? refundError.message : String(refundError)}`)
      }
      throw error
    }
    return { expiresAt, balance: this.balance(userJid) }
  }

  getGroupPolicy(groupJid: string): GroupPolicy {
    const row = this.db.prepare('SELECT welcome, anti_link as antiLink, anti_spam as antiSpam, adult_allowed as adultAllowed FROM group_policies WHERE group_jid = ?').get(groupJid) as Record<string, number> | undefined
    return {
      welcome: Boolean(row?.welcome), antiLink: Boolean(row?.antiLink), antiSpam: Boolean(row?.antiSpam), adultAllowed: Boolean(row?.adultAllowed),
    }
  }

  setGroupPolicy(groupJid: string, key: keyof GroupPolicy, enabled: boolean) {
    const columns: Record<keyof GroupPolicy, string> = { welcome: 'welcome', antiLink: 'anti_link', antiSpam: 'anti_spam', adultAllowed: 'adult_allowed' }
    this.db.prepare('INSERT OR IGNORE INTO group_policies(group_jid, updated_at) VALUES(?, ?)').run(groupJid, now())
    this.db.prepare(`UPDATE group_policies SET ${columns[key]} = ?, updated_at = ? WHERE group_jid = ?`).run(enabled ? 1 : 0, now(), groupJid)
    return this.getGroupPolicy(groupJid)
  }

  createSubbot(ownerJid: string, expiresAt: number) {
    const result = this.db.prepare('INSERT INTO subbots(owner_jid, status, expires_at, created_at) VALUES(?, ?, ?, ?)')
      .run(ownerJid, 'pending', expiresAt, now())
    return Number(result.lastInsertRowid)
  }

  getActiveSubbot(ownerJid: string): SubbotRecord | null {
    const row = this.db.prepare('SELECT id, owner_jid as ownerJid, phone, status, expires_at as expiresAt, created_at as createdAt, last_seen_at as lastSeenAt, messages_processed as messagesProcessed, download_bytes as downloadBytes FROM subbots WHERE owner_jid = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1')
      .get(ownerJid, now()) as SubbotRecord | undefined
    return row ?? null
  }

  listSubbots(): SubbotRecord[] {
    return this.db.prepare('SELECT id, owner_jid as ownerJid, phone, status, expires_at as expiresAt, created_at as createdAt, last_seen_at as lastSeenAt, messages_processed as messagesProcessed, download_bytes as downloadBytes FROM subbots ORDER BY created_at DESC').all() as SubbotRecord[]
  }

  updateSubbot(id: number, patch: { phone?: string; status?: string; lastSeenAt?: number }) {
    if (patch.phone !== undefined) this.db.prepare('UPDATE subbots SET phone = ? WHERE id = ?').run(patch.phone, id)
    if (patch.status !== undefined) this.db.prepare('UPDATE subbots SET status = ? WHERE id = ?').run(patch.status, id)
    if (patch.lastSeenAt !== undefined) this.db.prepare('UPDATE subbots SET last_seen_at = ? WHERE id = ?').run(patch.lastSeenAt, id)
  }

  createPortalToken(userJid: string, subbotId: number | null, ttlMs = 7 * 86400_000) {
    const token = randomBytes(24).toString('base64url')
    const hash = createHash('sha256').update(token).digest('hex')
    const expiresAt = now() + ttlMs
    this.db.prepare('INSERT INTO portal_tokens(token_hash, user_jid, subbot_id, expires_at, created_at) VALUES(?, ?, ?, ?, ?)')
      .run(hash, userJid, subbotId, expiresAt, now())
    return { token, expiresAt }
  }

  resolvePortalToken(token: string) {
    const hash = createHash('sha256').update(token).digest('hex')
    return this.db.prepare('SELECT user_jid as userJid, subbot_id as subbotId, expires_at as expiresAt FROM portal_tokens WHERE token_hash = ? AND expires_at > ?')
      .get(hash, now()) as { userJid: string; subbotId: number | null; expiresAt: number } | undefined
  }
}

export const economy = new EconomyStore()

