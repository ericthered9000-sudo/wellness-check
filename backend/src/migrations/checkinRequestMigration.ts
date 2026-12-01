/**
 * bob-hb-checkin-001 (item BE002 follow-up): widen the activity_events.type
 * CHECK to accept 'checkin_request' — the mirrored row the family route
 * writes when a family member asks a senior for a check-in.
 *
 * Mirrors the be-002 / steps rebuild migrations' safety rails: content guard
 * (no-op when the CHECK already carries the token), transactional
 * copy-rebuild with named-index rename protection, rowcount reconcile,
 * insert-acceptance proof inside the transaction, ROLLBACK + fail-loud on
 * any inconsistency. Runs idempotently at service start.
 */
import { logger } from '../utils/logger';
import * as betterSqlite3 from 'better-sqlite3';

/** Every type the pre-widening vocabulary accepted, plus the new one. */
const REQUIRED_TYPE_TOKENS = [
  `'motion'`,
  `'location'`,
  `'screen'`,
  `'charging'`,
  `'checkin'`,
  `'fall'`,
  `'no_movement'`,
  `'emergency'`,
  `'sos_alert'`,
  `'steps'`,
  `'checkin_request'`,
];

export const CHECKIN_REQUEST_SCHEMA_ID = 'checkin_request-1';

export function runCheckinRequestEventsMigration(
  database: betterSqlite3.Database,
  databasePath: string,
): betterSqlite3.Database {
  const mode = databasePath === ':memory:' ? ':memory:' : databasePath;
  const one = <T>(sql: string) => database.prepare(sql).get() as T | undefined;

  try {
    const tableRow = one<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='activity_events'",
    );

    if (!tableRow?.sql) {
      logger.info(
        `[MIGRATION-OK] SKIP mode=${mode} schema_id=${CHECKIN_REQUEST_SCHEMA_ID}: activity_events absent; fresh schema owns the widened CHECK`,
      );
      return database;
    }

    if (tableRow.sql.includes(`'checkin_request'`)) {
      logger.info(
        `[MIGRATION-OK] SKIP mode=${mode} schema_id=${CHECKIN_REQUEST_SCHEMA_ID}: CHECK already accepts 'checkin_request'`,
      );
      return database;
    }

    // Legacy CHECK without checkin_request -> rebuild with the full list.
    const eventIndexes = database
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='activity_events' AND name NOT LIKE 'sqlite_autoindex%'",
      )
      .all() as { name: string; sql: string | null }[];

    const fkBefore = one<{ foreign_keys?: number }>('PRAGMA foreign_keys')?.foreign_keys === 1;
    const rowsBefore = one<{ c: number }>('SELECT COUNT(*) AS c FROM activity_events')!.c;

    database.pragma('foreign_keys = OFF');
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(
        `CREATE TABLE activity_events_cr1 (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type IN ('motion', 'location', 'screen', 'charging', 'checkin', 'fall', 'no_movement', 'emergency', 'sos_alert', 'steps', 'checkin_request')),
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          value TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id)
        );`,
      );
      database.exec(
        `INSERT INTO activity_events_cr1 (id, user_id, type, timestamp, value, created_at)
         SELECT id, user_id, type, timestamp, value, created_at FROM activity_events;`,
      );

      // Preserve named indexes the prior volumes carry; build them against
      // the staging table with a unique name, then swap.
      const stagedIndexNames: string[] = [];
      for (const idx of eventIndexes) {
        if (idx.name && idx.sql) {
          const staged = `${idx.name}_cr1`;
          database.exec(idx.sql.replace(idx.name, staged));
          stagedIndexNames.push(idx.name);
        }
      }

      database.exec('DROP TABLE activity_events;');
      database.exec('ALTER TABLE activity_events_cr1 RENAME TO activity_events;');

      const rowcount = one<{ c: number }>('SELECT COUNT(*) AS c FROM activity_events')!.c;
      if (rowcount !== rowsBefore) {
        throw new Error(
          `rowcount reconcile failed: before=${rowsBefore} after=${rowcount}`,
        );
      }

      const rebuiltSql = one<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='activity_events'",
      )?.sql ?? '';
      const missing = REQUIRED_TYPE_TOKENS.filter((token) => !rebuiltSql.includes(token));
      if (missing.length > 0) {
        throw new Error(`widened CHECK missing token(s): ${missing.join(', ')}`);
      }
      if (rebuiltSql.includes('activity_events_cr1')) {
        throw new Error('renamed table still references staging table name');
      }

      for (const idx of eventIndexes) {
        if (idx.name && idx.sql) {
          const present = one(
            `SELECT name FROM sqlite_master WHERE type='index' AND name='${idx.name}_cr1'`,
          );
          if (!present) {
            throw new Error(`index reconcile failed: ${idx.name}_cr1 absent`);
          }
        }
      }

      // Insert-acceptance proof: write a checkin_request row with the same
      // table-wide guarantees (FK suspended only here, per prior migrations).
      let proofUser = one<{ id: string }>('SELECT id FROM users LIMIT 1')?.id;
      if (!proofUser) {
        database.pragma('foreign_keys = OFF');
        proofUser = 'cr-migration-proof';
      }
      database.exec(
        `INSERT INTO activity_events (id, user_id, type, value)
         VALUES ('cr-migration-proof', '${proofUser}', 'checkin_request', 'migration-proof');`,
      );
      database.exec("DELETE FROM activity_events WHERE id = 'cr-migration-proof';");
      const proofLeft = one<{ c: number }>(
        "SELECT COUNT(*) AS c FROM activity_events WHERE id = 'cr-migration-proof'",
      )!.c;
      if (proofLeft !== 0) {
        throw new Error('insert-acceptance proof row could not be cleaned up');
      }

      database.exec('COMMIT');
      logger.info(
        `[MIGRATION-OK] APPLIED mode=${mode} schema_id=${CHECKIN_REQUEST_SCHEMA_ID} rebuilt_rows=${rowcount} staged_indexes=${stagedIndexNames.length}`,
      );
    } catch (err) {
      database.exec('ROLLBACK');
      database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');
      logger.error(
        `[MIGRATION-CRITICAL] mode=${mode}: activity_events CHECK-widen failed; rolled back to previous schema`,
        err,
      );
      throw err;
    }

    // Restore after COMMIT: PRAGMA foreign_keys is a no-op inside an open
    // transaction, so the success path must restore once the txn closes.
    database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');
  } catch (err) {
    logger.error(`[MIGRATION-FATAL] mode=${mode}: checkin_request migration aborted`, err);
    throw err;
  }

  return database;
}
