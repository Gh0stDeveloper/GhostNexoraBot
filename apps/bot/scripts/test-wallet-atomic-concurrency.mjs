import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'gnb-wallet-')), 'wallet.sqlite')
const setup = new DatabaseSync(file)
setup.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;
  CREATE TABLE global_economy_users (user_jid TEXT PRIMARY KEY, wallet INTEGER NOT NULL DEFAULT 250, bank INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TRIGGER gn_wallet_no_negative_insert BEFORE INSERT ON global_economy_users
  WHEN NEW.wallet < 0 OR NEW.bank < 0 BEGIN SELECT RAISE(ABORT, 'INSUFFICIENT_FUNDS'); END;
  CREATE TRIGGER gn_wallet_no_negative_update BEFORE UPDATE OF wallet, bank ON global_economy_users
  WHEN (NEW.wallet < 0 AND NEW.wallet < OLD.wallet) OR (NEW.bank < 0 AND NEW.bank < OLD.bank)
  BEGIN SELECT RAISE(ABORT, 'INSUFFICIENT_FUNDS'); END;
  INSERT INTO global_economy_users VALUES('a@s.whatsapp.net', 100, 0, 0, 0);`)
setup.close()

function guardedDebit(db, amount) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const r = db.prepare(`UPDATE global_economy_users SET wallet = wallet - ?
      WHERE user_jid = ? AND wallet >= ?`).run(amount, 'a@s.whatsapp.net', amount)
    if (Number(r.changes) !== 1) throw new Error('insufficient')
    db.exec('COMMIT')
    return true
  } catch { try { db.exec('ROLLBACK') } catch {} return false }
}

const db1 = new DatabaseSync(file); db1.exec('PRAGMA busy_timeout = 10000;')
const db2 = new DatabaseSync(file); db2.exec('PRAGMA busy_timeout = 10000;')
const results = [guardedDebit(db1, 80), guardedDebit(db2, 80)]
assert.equal(results.filter(Boolean).length, 1, 'exactly one concurrent debit of 80 from 100 must pass')
const final = db1.prepare('SELECT wallet FROM global_economy_users WHERE user_jid = ?').get('a@s.whatsapp.net')
assert.equal(Number(final.wallet), 20, 'final balance must be 20, never negative')

// Unguarded debit is stopped by the trigger.
assert.throws(() => db1.prepare('UPDATE global_economy_users SET wallet = wallet - 50 WHERE user_jid = ?').run('a@s.whatsapp.net'), /INSUFFICIENT_FUNDS/)
assert.equal(Number(db1.prepare('SELECT wallet FROM global_economy_users WHERE user_jid = ?').get('a@s.whatsapp.net').wallet), 20)
db1.close(); db2.close()
console.log('wallet atomic concurrency smoke ok')
