import 'dotenv/config'; // Load .env file
import express from 'express';
import path from 'path';
import { createServer } from 'http';
import { Server } from 'socket.io';
import Database from 'better-sqlite3';
import * as betterSqlite3 from 'better-sqlite3';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import { logger } from './utils/logger';
import { analyzeWellness, recordDailyScore, checkForAlerts } from './pattern';
import { runCheckinRequestEventsMigration } from './migrations/checkinRequestMigration';
import medicationsRouter from './routes/medications';
import reportsRouter from './routes/reports';
import visitsRouter from './routes/visits';
import wellnessRouter from './routes/wellness';
import alertsRoutes from './routes/alerts';
import {
  pushAlertToFamilyDevices,
  pushCheckInRequestToSeniorDevices,
  FCM_PUSH_EVENT_TYPES,
} from './fcm';
import { initVisits } from './visits';
import { setDb as setMedsDb, initMedicationTables } from './medications';
import { setMedicationsRouteDb } from './routes/medications';
import { setVisitsRouteDb } from './routes/visits';
import { setReportsDb } from './reports';
import { checkPermission, PERMISSION_LEVELS } from './permissions';
import authRouter from './routes/auth';
import { authMiddleware, bindAuthDb } from './middleware/auth';
import { AuthRequest } from './types/auth';
import invitesRouter from './routes/invites';
import accountRouter from './routes/account';
import subscriptionsRouter from './routes/subscriptions';
import { apiLimiter, checkinLimiter, connectionLimiter } from './middleware/rateLimit';

const app = express();
const PORT = process.env.PORT || 3001;

// Trust proxy for Railway/load balancers (fixes rate limiter behind proxy)
app.set('trust proxy', 1);

// Middleware
app.use(helmet({
  hsts: {
    maxAge: 31536000, // 1 year
    includeSubDomains: true,
    preload: true
  }
}));
app.use(cors({
  origin: function(origin, callback) {
    // Allow requests with no origin (mobile apps, curl, etc)
    if (!origin) return callback(null, true);
    // Allow specific origins only - no wildcards
    const allowedOrigins = [
      'http://localhost:5173',
      'http://localhost:4173',
      'http://localhost:3000',
      'http://localhost:3001',
      'capacitor://localhost',
      'ionic://localhost',
      'http://localhost',
      'https://lucid-growth-production-c2f0.up.railway.app',
      'https://homebeacon.vercel.app',
      'https://frontend-j8fsgfacl-ericthered9000-3193s-projects.vercel.app',
      // Expo development
      'exp://localhost',
      'exp://192.168.1.1',
    ];
    // Also allow any origin that matches Expo's local network pattern
    const isLocalExpo = origin && (
      origin.startsWith('exp://192.168.') ||
      origin.startsWith('exp://10.') ||
      origin.startsWith('exp://172.')
    );
    if (allowedOrigins.includes(origin) || isLocalExpo) {
      callback(null, true);
    } else {
      logger.debug('CORS blocked origin', { origin });
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

// HTTPS enforcement middleware (for self-hosting, Railway handles HTTPS termination)
app.use((req, res, next) => {
  if (!req.secure && process.env.NODE_ENV === 'production' && process.env.FORCE_HTTPS !== 'false') {
    logger.debug('Redirecting to HTTPS', { url: req.url });
    return res.redirect(`https://${req.headers.host}${req.url}`);
  }
  next();
});

app.use(express.json());
app.use(cookieParser());

// Serve static files for privacy policy, terms, etc.
app.use(express.static(path.join(__dirname, '..', 'public')));

// Apply general API rate limiter to all routes
app.use('/api', apiLimiter);

// Database setup
import { existsSync, mkdirSync, readFileSync, copyFileSync, statSync, unlinkSync } from 'fs';

const dbPath = process.env.RAILWAY_VOLUME_MOUNT_PATH 
  ? `${process.env.RAILWAY_VOLUME_MOUNT_PATH}/wellness.db`
  : process.env.DATA_DIR 
    ? `${process.env.DATA_DIR}/wellness.db`
    : './wellness.db';

const dbDir = dbPath.substring(0, dbPath.lastIndexOf('/'));
if (dbDir && !existsSync(dbDir)) {
  mkdirSync(dbDir, { recursive: true });
}

// Schema migrations for persistent DBs: a Railway-volume wellness.db can
// predate a code change (CREATE TABLE IF NOT EXISTS never repairs an existing
// table), and fresh deploys must self-provision every table the routes touch.
function runSchemaMigrations(database: betterSqlite3.Database): void {
  // 1) activity_events type CHECK repair. Older deploys created the table with
  //    a CHECK listing only ('motion','location','screen','charging','checkin'),
  //    so POST /api/v1/alerts/fall (type 'fall'), the no-movement path
  //    ('no_movement') and the vc38 SOS path ('emergency') all failed with
  //    "CHECK constraint failed" -> 500 ALERT_ERROR. SQLite cannot ALTER an
  //    inline CHECK constraint, so rebuild the table only when the old CHECK
  //    is detected (idempotent: skipped once the wide list is present).
  const eventsRow = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_events'")
    .get() as { sql?: string } | undefined;
  const eventsSql = eventsRow?.sql ?? '';
  if (eventsSql.includes("('motion', 'location', 'screen', 'charging', 'checkin'))") && !eventsSql.includes("'fall'")) {
    logger.warn('Migrating activity_events: widening type CHECK to allow fall/no_movement/emergency');
    database.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE activity_events_migrated (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('motion', 'location', 'screen', 'charging', 'checkin', 'fall', 'no_movement', 'emergency', 'sos_alert', 'steps', 'checkin_request')),
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        value TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
      INSERT INTO activity_events_migrated (id, user_id, type, timestamp, value)
        SELECT id, user_id, type, timestamp, value FROM activity_events;
      DROP TABLE activity_events;
      ALTER TABLE activity_events_migrated RENAME TO activity_events;
      COMMIT;
    `);
  }

  // 1b) activity_events.created_at: routes/alerts.ts (POST /fall, /no-movement)
  //     and index.ts write created_at; tables predating that never had the
  //     column ("no column named created_at" -> 500). ALTER cannot add a
  //     CURRENT_TIMESTAMP default in SQLite, so add it without a default —
  //     every writer supplies the value explicitly.
  const eventsHasCol = (name: string): boolean =>
    (database.prepare('PRAGMA table_info(activity_events)').all() as { name: string }[])
      .some(c => c.name === name);
  if (eventsHasCol('id') && !eventsHasCol('created_at')) {
    logger.warn('Migrating activity_events: adding missing created_at column');
    database.exec('ALTER TABLE activity_events ADD COLUMN created_at DATETIME');
  }

  // (be-002 handled separately below init: guarded startup hook
  // runBe002ActivityEventsMigration, called before routes bind.)

  // 2) FamilyShift tables (KEPT after tessa-hb-security-001 F2 removed the
  //    /api/v1/familyshift route block: caregiver_tasks, care_journal,
  //    care_expenses, care_events and expense_splits stay provisioned on both
  //    fresh and persistent volumes). src/familyshift-schema.sql ships
  //    in-tree; load it idempotently (every statement is IF NOT EXISTS).
  try {
    const schemaPath = path.join(__dirname, '..', 'src', 'familyshift-schema.sql');
    database.exec(readFileSync(schemaPath, 'utf8'));
    logger.info('FamilyShift schema loaded', { path: schemaPath });
  } catch (error) {
    logger.warn('FamilyShift schema load skipped', { error: (error as Error).message });
  }

  // 3) users.token_version — tessa-hb-security-001 (F7) real JWT revocation.
  //    Fresh volumes get the column from the users DDL above; existing
  //    persistent volumes (Railway) get it here. SQLite has no
  //    ALTER TABLE ... ADD COLUMN IF NOT EXISTS, so guard on PRAGMA table_info.
  //    Everyone defaults to version 0 and every pre-F7 token (no `tv` claim)
  //    also evaluates as version 0, so the migration logs nobody out.
  const usersHasCol = (name: string): boolean =>
    (database.prepare('PRAGMA table_info(users)').all() as { name: string }[])
      .some(c => c.name === name);
  if (usersHasCol('id') && !usersHasCol('token_version')) {
    logger.warn('Migrating users: adding token_version column (F7 token revocation)');
    database.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
  }
}

// be-002: guarded startup migration for activity_events.type — widen the CHECK
// to accept 'sos_alert' during DB init (BEFORE routes bind). Guard set:
// content-based idempotence (zero writes when already correct), timestamped
// .bak on the volume BEFORE any mutation (size verified > 0), data-preserving
// rebuild with named-index recreation, exact row-count reconcile
// (activity_events/users/alerts), PRAGMA integrity_check + foreign_key_check
// pre/post, explicit BEGIN/ROLLBACK sos_alert insert proof with zero residue,
// and restore-from-.bak on ANY failure with the service still booting
// (fail-open: old schema keeps serving; CRITICAL logged to stdout).
function runBe002ActivityEventsMigration(
  database: betterSqlite3.Database,
  databasePath: string
): betterSqlite3.Database {
  const B = 'BE002:';
  const one = (sql: string): any => database.prepare(sql).get();
  const all = (sql: string): any[] => database.prepare(sql).all();
  const countOf = (table: string): number =>
    (all(`SELECT COUNT(*) AS c FROM ${table}`)[0]?.c ?? -1) as number;
  const tableExists = (name: string): boolean =>
    one(`SELECT 1 AS s FROM sqlite_master WHERE type='table' AND name='${name}'`) !== undefined;

  // Set only once the pre-mutation guards pass, BEFORE any db write.
  let bakPath: string | null = null;
  let abortReason = '';

  // Restore-from-.bak: the only safe sequence with an open handle is
  // close -> remove sidecar files -> copy the backup back -> reopen. The
  // caller must return the reopened handle so the rest of boot binds to it.
  const restoreAndReopen = (detail: string): betterSqlite3.Database => {
    try {
      database.close();
    } catch (error) {
      console.error(`${B}CRITICAL close-before-restore failed: ${(error as Error).message}`);
      return database;
    }
    for (const side of ['-wal', '-shm', '-journal']) {
      try { if (existsSync(databasePath + side)) unlinkSync(databasePath + side); } catch { /* best effort */ }
    }
    try {
      if (bakPath) {
        copyFileSync(bakPath, databasePath);
        console.log(`${B}RESTORED from=${bakPath} (${detail})`);
      }
    } catch (error) {
      console.error(`${B}CRITICAL restore-copy failed: ${(error as Error).message}`);
    }
    console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
    return new Database(databasePath);
  };

  try {
    // (i) idempotent content guard: fresh volume -> nothing to migrate;
    // CHECK already lists 'sos_alert' -> zero writes, no backup.
    const tableRow = one("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_events'") as { sql?: string } | undefined;
    if (!tableRow || !tableRow.sql) {
      console.log(`${B}SKIP activity_events absent on this volume (fresh db; boot schema creates it with sos_alert)`);
      return database;
    }
    if (tableRow.sql.includes("'sos_alert'")) {
      console.log(`${B}SKIPPED_ALREADY_CORRECT (BE002: skipped_already_correct - CHECK already accepts sos_alert; zero writes, no backup)`);
      return database;
    }

    // Read-only recon: reconcile baselines, index recreation plan, guards.
    const integrityPre = (one('PRAGMA integrity_check') as { integrity_check?: string }).integrity_check;
    const fkViolPre = all('PRAGMA foreign_key_check');
    const fkRow = one('PRAGMA foreign_keys') as { foreign_keys?: number };
    const fkBefore = fkRow?.foreign_keys === 1;
    const eventIndexes = all("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='activity_events' AND name NOT LIKE 'sqlite_autoindex%'") as { name: string; sql: string | null }[];
    const aeCountPre = countOf('activity_events');
    const aeDistPre = JSON.stringify(all('SELECT type, COUNT(*) AS c FROM activity_events GROUP BY type ORDER BY type'));
    const usersPre = tableExists('users') ? countOf('users') : -1;
    const alertsPre = tableExists('alerts') ? countOf('alerts') : -1;
    const liveCols = (all('PRAGMA table_info(activity_events)') as { name: string }[]).map(c => c.name);

    // (ii) hard guards BEFORE any mutation: db untouched on failure, so no
    // backup/restore involved; the service continues on the old schema.
    if (integrityPre !== 'ok') {
      abortReason = `integrity_pre:${integrityPre}`;
      console.error(`${B}CRITICAL BE002:ABORT integrity_check=${integrityPre} pre-migration; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }
    if (usersPre === -1) {
      abortReason = 'users_table_missing';
      console.error(`${B}CRITICAL BE002:ABORT users table missing; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }
    const missingCols = (['id', 'user_id', 'type', 'timestamp', 'value', 'created_at'])
      .filter(c => !liveCols.includes(c));
    if (missingCols.length > 0) {
      abortReason = `missing_columns:${missingCols.join(',')}`;
      console.error(`${B}CRITICAL BE002:ABORT activity_events missing columns ${missingCols.join(', ')}; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }

    // (ii) timestamped .bak ON THE SAME VOLUME (same directory as the db),
    // size verified > 0 BEFORE any mutation; WAL sidecars copied too.
    const utcStamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
    bakPath = `${databasePath}.bak-be002-${utcStamp}`;
    copyFileSync(databasePath, bakPath);
    for (const side of ['-wal', '-shm', '-journal']) {
      if (existsSync(databasePath + side)) copyFileSync(databasePath + side, bakPath + side);
    }
    const bakSize = statSync(bakPath).size;
    console.log(`${B}BACKUP ${bakPath} size=${bakSize}`);
    if (bakSize <= 0) {
      abortReason = 'backup_empty';
      console.error(`${B}CRITICAL BE002:ABORT backup empty; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }

    // (iii) data-preserving rebuild: corrected CHECK including 'sos_alert',
    // all six columns copied, named indexes recreated verbatim; any statement
    // failure rolls the whole transaction back and the .bak comes back.
    const indexSqls = eventIndexes.map(i => i.sql).filter((s): s is string => typeof s === 'string');
    const rebuildStatements = [
      'PRAGMA foreign_keys = OFF;',
      'BEGIN;',
      'DROP TABLE IF EXISTS activity_events_migrated;',
      `CREATE TABLE activity_events_migrated (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('motion', 'location', 'screen', 'charging', 'checkin', 'fall', 'no_movement', 'emergency', 'sos_alert', 'steps', 'checkin_request')),
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        value TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );`,
      'INSERT INTO activity_events_migrated (id, user_id, type, timestamp, value, created_at)',
      '  SELECT id, user_id, type, timestamp, value, created_at FROM activity_events;',
      'DROP TABLE activity_events;',
      'ALTER TABLE activity_events_migrated RENAME TO activity_events;',
      ...indexSqls.map(sql => (sql.endsWith(';') ? sql : sql + ';')),
      'COMMIT;'
    ].join('\n');
    try {
      database.exec(rebuildStatements);
      console.log(`${B}MIGRATE_APPLIED rows=${aeCountPre} indexes_recreated=${indexSqls.length}/${eventIndexes.length}`);
    } catch (error) {
      abortReason = `rebuild:${(error as Error).message}`;
      try { database.exec('ROLLBACK'); } catch { /* tx may have auto-rolled-back */ }
      database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');
      console.error(`${B}CRITICAL BE002:ABORT rebuild failed: ${(error as Error).message}; restoring backup`);
      return restoreAndReopen(abortReason);
    }
    database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');

    // (iv) reconcile + integrity/fk checks; on ANY mismatch restore from .bak
    // and keep serving on the old schema.
    const aeCountPost = countOf('activity_events');
    const aeDistPost = JSON.stringify(all('SELECT type, COUNT(*) AS c FROM activity_events GROUP BY type ORDER BY type'));
    const usersPost = tableExists('users') ? countOf('users') : -1;
    const alertsPost = tableExists('alerts') ? countOf('alerts') : -1;
    const integrityPost = (one('PRAGMA integrity_check') as { integrity_check?: string }).integrity_check;
    const fkViolPost = all('PRAGMA foreign_key_check');
    const aeSqlPost = (one("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_events'") as { sql?: string } | undefined)?.sql ?? '';
    const eventIndexNamesPost = all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='activity_events' AND name NOT LIKE 'sqlite_autoindex%'").map(r => r.name);
    const rowcountsReconcile = aeCountPost === aeCountPre && aeDistPost === aeDistPre
      && usersPost === usersPre && alertsPost === alertsPre;
    const structuralOk = integrityPost === 'ok'
      && fkViolPost.length === fkViolPre.length
      && aeSqlPost.includes("'sos_alert'")
      && eventIndexNamesPost.length === eventIndexes.length;
    console.log(`${B}VERIFY rowcounts activity_events=${aeCountPre}->${aeCountPost} users=${usersPre}->${usersPost} alerts=${alertsPre}->${alertsPost} reconcile=${rowcountsReconcile ? 'exact' : 'MISMATCH'} integrity=${integrityPost} fkViol=${fkViolPost.length}(was ${fkViolPre.length}) indexes=${eventIndexes.length}->${eventIndexNamesPost.length} check_contains_sos_alert=${aeSqlPost.includes("'sos_alert'")}`);
    if (!rowcountsReconcile || !structuralOk) {
      abortReason = rowcountsReconcile ? 'verify_structural' : 'rowcount';
      if (!rowcountsReconcile) {
        console.error(`${B}CRITICAL BE002:ABORT rowcount mismatch (BE002: rowcount mismatch); restoring backup`);
      } else {
        console.error(`${B}CRITICAL BE002:ABORT verify failed (structural checks); restoring backup`);
      }
      return restoreAndReopen(abortReason);
    }

    // (v) sos_alert insert-acceptance proof: explicit BEGIN/ROLLBACK, zero
    // test rows left; foreign_keys suspended only for the proof so a
    // synthetic user id works when users is empty.
    const proofUser = (one('SELECT id AS id FROM users LIMIT 1') as { id?: string })?.id ?? 'be002-proof-synthetic';
    const proofId = `be002-proof-${Date.now().toString(36)}`;
    let proofInsertError = '';
    let proofCountAfterInsert = -1;
    try {
      database.pragma('foreign_keys = OFF');
      database.exec('BEGIN');
      database.prepare("INSERT INTO activity_events (id, user_id, type, timestamp, value, created_at) VALUES (?, ?, 'sos_alert', ?, 'BE002-PROOF-INSERT', ?)")
        .run(proofId, proofUser, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
      proofCountAfterInsert = countOf('activity_events');
    } catch (error) {
      proofInsertError = (error as Error).message;
    } finally {
      try { database.exec('ROLLBACK'); } catch { /* proof tx may have died with the error */ }
      database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');
    }
    const proofResidue = countOf('activity_events');
    const proofOk = proofInsertError === '' && proofCountAfterInsert === aeCountPre + 1 && proofResidue === aeCountPre;
    if (proofOk) {
      const integrityPostProof = (one('PRAGMA integrity_check') as { integrity_check?: string }).integrity_check;
      const fkViolPostProof = all('PRAGMA foreign_key_check');
      const postProofOk = integrityPostProof === 'ok' && fkViolPostProof.length === fkViolPre.length;
      console.log(`${B}PROOF_OK sos_insert_accepted=true rolled_back=true test_rows_remaining=0 integrity=${integrityPostProof} fkViol=${fkViolPostProof.length}`);
      if (!postProofOk) {
        abortReason = `post_proof:integrity=${integrityPostProof}:fkViol=${fkViolPostProof.length}`;
        console.error(`${B}CRITICAL BE002:ABORT post-proof checks failed; restoring backup`);
        return restoreAndReopen(abortReason);
      }
    } else {
      abortReason = `proof:${proofInsertError || `after=${proofCountAfterInsert} residue=${proofResidue}`}`;
      console.error(`${B}CRITICAL BE002:ABORT proof failed (${abortReason}); restoring backup`);
      return restoreAndReopen(abortReason);
    }

    console.log(`${B}DONE_OK mode=applied backup=${bakPath} rows=${aeCountPre} abort_reason=none`);
    return database;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    if (bakPath === null) {
      abortReason = `unexpected_pre_backup:${(error as Error).message}`;
      console.error(`${B}CRITICAL BE002:ABORT unexpected: ${(error as Error).message}; continuing without migration`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }
    abortReason = `unexpected_post_backup:${(error as Error).message}`;
    console.error(`${B}CRITICAL BE002:ABORT unexpected: ${(error as Error).message}; restoring backup`);
    return restoreAndReopen(abortReason);
  }
}

// train-bob-hb-train1-001 (F2): guarded startup migration for
// activity_events.type — widen the CHECK to the full ten-value vocabulary
// (adds 'steps'; volumes still missing earlier tokens such as 'fall' are
// rebuilt in the same pass). Same guarded structure as
// runBe002ActivityEventsMigration: content-based idempotence (zero writes
// when the CHECK already lists every type), timestamped .bak on the volume
// BEFORE any mutation (size verified > 0), data-preserving rebuild with
// named-index recreation, exact row-count reconcile
// (activity_events/users/alerts), PRAGMA integrity_check +
// foreign_key_check pre/post, explicit BEGIN/ROLLBACK 'steps' insert proof
// with zero residue, and restore-from-.bak on ANY failure with the service
// still booting (fail-open: old schema keeps serving; CRITICAL logged to
// stdout).
function runStepsActivityEventsMigration(
  database: betterSqlite3.Database,
  databasePath: string
): betterSqlite3.Database {
  const B = 'STEPS:';
  const one = (sql: string): any => database.prepare(sql).get();
  const all = (sql: string): any[] => database.prepare(sql).all();
  const countOf = (table: string): number =>
    (all(`SELECT COUNT(*) AS c FROM ${table}`)[0]?.c ?? -1) as number;
  const tableExists = (name: string): boolean =>
    one(`SELECT 1 AS s FROM sqlite_master WHERE type='table' AND name='${name}'`) !== undefined;

  // Set only once the pre-mutation guards pass, BEFORE any db write.
  let bakPath: string | null = null;
  let abortReason = '';

  // Restore-from-.bak: the only safe sequence with an open handle is
  // close -> remove sidecar files -> copy the backup back -> reopen. The
  // caller must return the reopened handle so the rest of boot binds to it.
  const restoreAndReopen = (detail: string): betterSqlite3.Database => {
    try {
      database.close();
    } catch (error) {
      console.error(`${B}CRITICAL close-before-restore failed: ${(error as Error).message}`);
      return database;
    }
    for (const side of ['-wal', '-shm', '-journal']) {
      try { if (existsSync(databasePath + side)) unlinkSync(databasePath + side); } catch { /* best effort */ }
    }
    try {
      if (bakPath) {
        copyFileSync(bakPath, databasePath);
        console.log(`${B}RESTORED from=${bakPath} (${detail})`);
      }
    } catch (error) {
      console.error(`${B}CRITICAL restore-copy failed: ${(error as Error).message}`);
    }
    console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
    return new Database(databasePath);
  };

  try {
    // (i) idempotent content guard: fresh volume -> nothing to migrate;
    // CHECK already lists every type -> zero writes, no backup.
    const tableRow = one("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_events'") as { sql?: string } | undefined;
    if (!tableRow || !tableRow.sql) {
      console.log(`${B}SKIP activity_events absent on this volume (fresh db; boot schema creates it with the full type list)`);
      return database;
    }
    const tableSql: string = tableRow.sql;
    const requiredTypeTokens = ["'motion'", "'location'", "'screen'", "'charging'", "'checkin'", "'fall'", "'no_movement'", "'emergency'", "'sos_alert'", "'steps'"];
    const missingTokens = requiredTypeTokens.filter(token => !tableSql.includes(token));
    if (missingTokens.length === 0) {
      console.log(`${B}SKIPPED_ALREADY_CORRECT (STEPS: skipped_already_correct - CHECK already lists every type; zero writes, no backup)`);
      return database;
    }
    console.log(`${B}MIGRATE_NEEDED missing_type_tokens=${missingTokens.join(',')}`);

    // Read-only recon: reconcile baselines, index recreation plan, guards.
    const integrityPre = (one('PRAGMA integrity_check') as { integrity_check?: string }).integrity_check;
    const fkViolPre = all('PRAGMA foreign_key_check');
    const fkRow = one('PRAGMA foreign_keys') as { foreign_keys?: number };
    const fkBefore = fkRow?.foreign_keys === 1;
    const eventIndexes = all("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='activity_events' AND name NOT LIKE 'sqlite_autoindex%'") as { name: string; sql: string | null }[];
    const aeCountPre = countOf('activity_events');
    const aeDistPre = JSON.stringify(all('SELECT type, COUNT(*) AS c FROM activity_events GROUP BY type ORDER BY type'));
    const usersPre = tableExists('users') ? countOf('users') : -1;
    const alertsPre = tableExists('alerts') ? countOf('alerts') : -1;
    const liveCols = (all('PRAGMA table_info(activity_events)') as { name: string }[]).map(c => c.name);

    // (ii) hard guards BEFORE any mutation: db untouched on failure, so no
    // backup/restore involved; the service continues on the old schema.
    if (integrityPre !== 'ok') {
      abortReason = `integrity_pre:${integrityPre}`;
      console.error(`${B}CRITICAL STEPS:ABORT integrity_check=${integrityPre} pre-migration; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }
    if (usersPre === -1) {
      abortReason = 'users_table_missing';
      console.error(`${B}CRITICAL STEPS:ABORT users table missing; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }
    const missingCols = (['id', 'user_id', 'type', 'timestamp', 'value', 'created_at'])
      .filter(c => !liveCols.includes(c));
    if (missingCols.length > 0) {
      abortReason = `missing_columns:${missingCols.join(',')}`;
      console.error(`${B}CRITICAL STEPS:ABORT activity_events missing columns ${missingCols.join(', ')}; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }

    // (ii) timestamped .bak ON THE SAME VOLUME (same directory as the db),
    // size verified > 0 BEFORE any mutation; WAL sidecars copied too.
    const utcStamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';
    bakPath = `${databasePath}.bak-steps-${utcStamp}`;
    copyFileSync(databasePath, bakPath);
    for (const side of ['-wal', '-shm', '-journal']) {
      if (existsSync(databasePath + side)) copyFileSync(databasePath + side, bakPath + side);
    }
    const bakSize = statSync(bakPath).size;
    console.log(`${B}BACKUP ${bakPath} size=${bakSize}`);
    if (bakSize <= 0) {
      abortReason = 'backup_empty';
      console.error(`${B}CRITICAL STEPS:ABORT backup empty; continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }

    // (iii) data-preserving rebuild: corrected CHECK listing the full type
    // vocabulary, all six columns copied, named indexes recreated verbatim;
    // any statement failure rolls the whole transaction back and the .bak
    // comes back.
    const indexSqls = eventIndexes.map(i => i.sql).filter((s): s is string => typeof s === 'string');
    const rebuildStatements = [
      'PRAGMA foreign_keys = OFF;',
      'BEGIN;',
      'DROP TABLE IF EXISTS activity_events_migrated;',
      `CREATE TABLE activity_events_migrated (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('motion', 'location', 'screen', 'charging', 'checkin', 'fall', 'no_movement', 'emergency', 'sos_alert', 'steps', 'checkin_request')),
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        value TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );`,
      'INSERT INTO activity_events_migrated (id, user_id, type, timestamp, value, created_at)',
      '  SELECT id, user_id, type, timestamp, value, created_at FROM activity_events;',
      'DROP TABLE activity_events;',
      'ALTER TABLE activity_events_migrated RENAME TO activity_events;',
      ...indexSqls.map(sql => (sql.endsWith(';') ? sql : sql + ';')),
      'COMMIT;'
    ].join('\n');
    try {
      database.exec(rebuildStatements);
      console.log(`${B}MIGRATE_APPLIED rows=${aeCountPre} indexes_recreated=${indexSqls.length}/${eventIndexes.length}`);
    } catch (error) {
      abortReason = `rebuild:${(error as Error).message}`;
      try { database.exec('ROLLBACK'); } catch { /* tx may have auto-rolled-back */ }
      database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');
      console.error(`${B}CRITICAL STEPS:ABORT rebuild failed: ${(error as Error).message}; restoring backup`);
      return restoreAndReopen(abortReason);
    }
    database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');

    // (iv) reconcile + integrity/fk checks; on ANY mismatch restore from .bak
    // and keep serving on the old schema.
    const aeCountPost = countOf('activity_events');
    const aeDistPost = JSON.stringify(all('SELECT type, COUNT(*) AS c FROM activity_events GROUP BY type ORDER BY type'));
    const usersPost = tableExists('users') ? countOf('users') : -1;
    const alertsPost = tableExists('alerts') ? countOf('alerts') : -1;
    const integrityPost = (one('PRAGMA integrity_check') as { integrity_check?: string }).integrity_check;
    const fkViolPost = all('PRAGMA foreign_key_check');
    const aeSqlPost = (one("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_events'") as { sql?: string } | undefined)?.sql ?? '';
    const eventIndexNamesPost = all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='activity_events' AND name NOT LIKE 'sqlite_autoindex%'").map(r => r.name);
    const checkFull = requiredTypeTokens.every(token => aeSqlPost.includes(token));
    const rowcountsReconcile = aeCountPost === aeCountPre && aeDistPost === aeDistPre
      && usersPost === usersPre && alertsPost === alertsPre;
    const structuralOk = integrityPost === 'ok'
      && fkViolPost.length === fkViolPre.length
      && checkFull
      && eventIndexNamesPost.length === eventIndexes.length;
    console.log(`${B}VERIFY rowcounts activity_events=${aeCountPre}->${aeCountPost} users=${usersPre}->${usersPost} alerts=${alertsPre}->${alertsPost} reconcile=${rowcountsReconcile ? 'exact' : 'MISMATCH'} integrity=${integrityPost} fkViol=${fkViolPost.length}(was ${fkViolPre.length}) indexes=${eventIndexes.length}->${eventIndexNamesPost.length} check_contains_full_type_list=${checkFull}`);
    if (!rowcountsReconcile || !structuralOk) {
      abortReason = rowcountsReconcile ? 'verify_structural' : 'rowcount';
      if (!rowcountsReconcile) {
        console.error(`${B}CRITICAL STEPS:ABORT rowcount mismatch; restoring backup`);
      } else {
        console.error(`${B}CRITICAL STEPS:ABORT verify failed (structural checks); restoring backup`);
      }
      return restoreAndReopen(abortReason);
    }

    // (v) 'steps' insert-acceptance proof: explicit BEGIN/ROLLBACK, zero
    // test rows left; foreign_keys suspended only for the proof so a
    // synthetic user id works when users is empty.
    const proofUser = (one('SELECT id AS id FROM users LIMIT 1') as { id?: string })?.id ?? 'steps-proof-synthetic';
    const proofId = `steps-proof-${Date.now().toString(36)}`;
    let proofInsertError = '';
    let proofCountAfterInsert = -1;
    try {
      database.pragma('foreign_keys = OFF');
      database.exec('BEGIN');
      database.prepare("INSERT INTO activity_events (id, user_id, type, timestamp, value, created_at) VALUES (?, ?, 'steps', ?, '{\"stepChange\":1,\"proof\":true}', ?)")
        .run(proofId, proofUser, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
      proofCountAfterInsert = countOf('activity_events');
    } catch (error) {
      proofInsertError = (error as Error).message;
    } finally {
      try { database.exec('ROLLBACK'); } catch { /* proof tx may have died with the error */ }
      database.pragma(fkBefore ? 'foreign_keys = ON' : 'foreign_keys = OFF');
    }
    const proofResidue = countOf('activity_events');
    const proofOk = proofInsertError === '' && proofCountAfterInsert === aeCountPre + 1 && proofResidue === aeCountPre;
    if (proofOk) {
      const integrityPostProof = (one('PRAGMA integrity_check') as { integrity_check?: string }).integrity_check;
      const fkViolPostProof = all('PRAGMA foreign_key_check');
      const postProofOk = integrityPostProof === 'ok' && fkViolPostProof.length === fkViolPre.length;
      console.log(`${B}PROOF_OK steps_insert_accepted=true rolled_back=true test_rows_remaining=0 integrity=${integrityPostProof} fkViol=${fkViolPostProof.length}`);
      if (!postProofOk) {
        abortReason = `post_proof:integrity=${integrityPostProof}:fkViol=${fkViolPostProof.length}`;
        console.error(`${B}CRITICAL STEPS:ABORT post-proof checks failed; restoring backup`);
        return restoreAndReopen(abortReason);
      }
    } else {
      abortReason = `proof:${proofInsertError || `after=${proofCountAfterInsert} residue=${proofResidue}`}`;
      console.error(`${B}CRITICAL STEPS:ABORT proof failed (${abortReason}); restoring backup`);
      return restoreAndReopen(abortReason);
    }

    console.log(`${B}DONE_OK mode=applied backup=${bakPath} rows=${aeCountPre} abort_reason=none`);
    return database;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    if (bakPath === null) {
      abortReason = `unexpected_pre_backup:${(error as Error).message}`;
      console.error(`${B}CRITICAL STEPS:ABORT unexpected: ${(error as Error).message}; continuing without migration`);
      console.log(`${B}STATUS mode=aborted reason="${abortReason}"`);
      return database;
    }
    abortReason = `unexpected_post_backup:${(error as Error).message}`;
    console.error(`${B}CRITICAL STEPS:ABORT unexpected: ${(error as Error).message}; restoring backup`);
    return restoreAndReopen(abortReason);
  }
}

// train-bob-hb-train1-001 (D-c): guarded startup migration for subscriptions.
// One subscription row per user: de-dupe duplicates first (keep the row that
// is active or trialing when one exists, else the most recently updated; log
// every removal), then create the UNIQUE(user_id) index guarded so it no-ops
// when already present. Fully transactional — on any verify mismatch the
// transaction rolls back and the service keeps booting on the unchanged
// schema. The users table is never touched (counts verified before/after).
function runTrain001SubscriptionsDeDupe(
  database: betterSqlite3.Database
): betterSqlite3.Database {
  const B = 'SUBSC:';
  const one = (sql: string): any => database.prepare(sql).get();
  const all = (sql: string): any[] => database.prepare(sql).all();
  const countOf = (table: string): number =>
    (all(`SELECT COUNT(*) AS c FROM ${table}`)[0]?.c ?? -1) as number;

  const uniqueUserIndexPresent = (): boolean => {
    const indexes = all('PRAGMA index_list(subscriptions)') as { name?: string; unique?: number }[];
    for (const idx of indexes) {
      if (!idx?.name || idx.unique !== 1) continue;
      const cols = (all(`PRAGMA index_info('${idx.name.replace(/'/g, '')}')`) as { name?: string }[])
        .map(c => c.name)
        .filter((n): n is string => typeof n === 'string');
      if (cols.length === 1 && cols[0] === 'user_id') return true;
    }
    return false;
  };

  try {
    const tableRow = one("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'subscriptions'") as { sql?: string } | undefined;
    if (!tableRow || !tableRow.sql) {
      console.log(`${B}SKIP subscriptions absent on this volume (fresh db; boot schema creates it with the unique index)`);
      return database;
    }
    if (uniqueUserIndexPresent()) {
      console.log(`${B}SKIPPED_ALREADY_CORRECT (SUBSC: skipped_already_correct - unique index on user_id already present; zero writes)`);
      return database;
    }

    const rowsBefore = countOf('subscriptions');
    const usersBefore = tableExistsSafe(database) ? countOf('users') : -1;
    const dupes = all('SELECT user_id, COUNT(*) AS c FROM subscriptions GROUP BY user_id HAVING c > 1') as { user_id: string; c: number }[];

    if (dupes.length === 0) {
      database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_user_unique ON subscriptions(user_id);');
      console.log(`${B}DONE_OK mode=index_only dupes=0 rows=${rowsBefore} users=${usersBefore} abort_reason=none`);
      return database;
    }

    // De-dupe + index creation inside one transaction; verify matches BEFORE
    // commit, so any mismatch rolls back to the pristine schema.
    const keeperStmt = database.prepare(`SELECT id FROM subscriptions WHERE user_id = ? ORDER BY (status IN ('active', 'trialing')) DESC, updated_at DESC, created_at DESC, rowid DESC LIMIT 1`);
    const listRemoveStmt = database.prepare(`SELECT id FROM subscriptions WHERE user_id = ? AND id <> ?`);
    const deleteStmt = database.prepare(`DELETE FROM subscriptions WHERE user_id = ? AND id <> ?`);
    const removed: string[] = [];
    let rowsAfter = -1;
    let usersAfter = -1;
    try {
      database.exec('BEGIN;');
      for (const dupe of dupes) {
        const keeper = keeperStmt.get(dupe.user_id) as { id?: string } | undefined;
        if (!keeper?.id) continue;
        const doomedRows = listRemoveStmt.all(dupe.user_id, keeper.id) as { id: string }[];
        deleteStmt.run(dupe.user_id, keeper.id);
        removed.push(...doomedRows.map(r => r.id));
      }
      database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_user_unique ON subscriptions(user_id);');

      // Verify inside the open transaction BEFORE commit.
      rowsAfter = countOf('subscriptions');
      usersAfter = tableExistsSafe(database) ? countOf('users') : -1;
      const dupesPost = all('SELECT user_id, COUNT(*) AS c FROM subscriptions GROUP BY user_id HAVING c > 1');
      const reconcile = rowsAfter === rowsBefore - removed.length
        && dupesPost.length === 0
        && usersAfter === usersBefore;
      if (!reconcile) {
        throw new Error(`verify mismatch rows=${rowsBefore}->${rowsAfter} expected=${rowsBefore - removed.length} dupesPost=${dupesPost.length} users=${usersBefore}->${usersAfter}`);
      }
      database.exec('COMMIT;');
      console.log(`${B}VERIFY de_dupe users_with_dupes=${dupes.length} rows_removed=${removed.length} ids=${removed.slice(0, 10).join(',')}${removed.length > 10 ? ',…' : ''} rows=${rowsBefore}->${rowsAfter} users=${usersBefore}->${usersAfter} reconcile=exact unique_index=created`);
    } catch (verifyError) {
      try { database.exec('ROLLBACK'); } catch { /* may have auto-rolled-back */ }
      console.error(`${B}CRITICAL SUBSC:ABORT de-dupe/index failed: ${(verifyError as Error).message}; transaction rolled back, continuing on old schema`);
      console.log(`${B}STATUS mode=aborted reason="dedupe_or_verify:${(verifyError as Error).message}"`);
      return database;
    }

    // Uniqueness proof: a duplicate insert for the same user_id must now be
    // rejected by the index; explicit BEGIN/ROLLBACK, zero residue.
    let proofRejected = false;
    let proofErr = '';
    try {
      database.exec('BEGIN;');
      database.prepare(`INSERT INTO subscriptions (id, user_id, tier, status) VALUES (?, ?, 'free', 'trialing')`)
        .run(`subsc-proof-${Date.now().toString(36)}`, dupes[0].user_id);
      try { database.exec('ROLLBACK'); } catch { /* noop */ }
      console.log(`${B}PROOF_FAIL duplicate_insert accepted (unique index not enforcing)`);
    } catch (proofError) {
      proofRejected = true;
      proofErr = (proofError as Error).message;
      try { database.exec('ROLLBACK'); } catch { /* proof tx died with the error */ }
    }
    if (proofRejected) {
      console.log(`${B}PROOF_OK duplicate_insert_rejected=true rolled_back=true test_rows_remaining=0 error="${proofErr.slice(0, 80)}"`);
    }

    console.log(`${B}DONE_OK mode=dedupe_and_index dupes=${dupes.length} removed=${removed.length} rows=${rowsBefore}->${rowsAfter} users=${usersBefore}->${usersAfter} abort_reason=none`);
    return database;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    console.error(`${B}CRITICAL SUBSC:ABORT unexpected: ${(error as Error).message}; continuing without migration`);
    console.log(`${B}STATUS mode=aborted reason="unexpected:${(error as Error).message}"`);
    return database;
  }
}

// Helper: users may be absent on fresh volumes; the de-dupe path only uses
// their count to prove no user rows were touched.
function tableExistsSafe(database: betterSqlite3.Database): boolean {
  const row = database.prepare(`SELECT 1 AS s FROM sqlite_master WHERE type='table' AND name='users'`).get() as { s?: number } | undefined;
  return row !== undefined;
}

logger.info('Database initialized', { path: dbPath });
let db = new Database(dbPath);
runSchemaMigrations(db);
// be-002 guarded startup migration: runs during DB init, BEFORE routes bind.
// Content-guarded + no-op when already correct; the returned handle replaces
// `db` in case a restore path reopened the connection (every later use reads
// this binding, so route module injections below stay correct).
db = runBe002ActivityEventsMigration(db, dbPath);
// train-bob-hb-train1-001: F2 widen activity_events.type CHECK (adds 'steps';
// covers volumes still missing 'fall' too) + D-c subscriptions de-dupe and
// guarded UNIQUE(user_id). Both run during DB init, BEFORE routes bind.
db = runStepsActivityEventsMigration(db, dbPath);
db = runTrain001SubscriptionsDeDupe(db);
// bob-hb-checkin-001 BE002 follow-up: widen activity_events.type CHECK to
// accept 'checkin_request' — the mirrored row the family route writes when a
// family member asks a senior for a check-in. Content-guarded + idempotent
// at service start, still BEFORE routes bind.
db = runCheckinRequestEventsMigration(db, dbPath);

// Inject DB into medications service
setMedsDb(db);
initMedicationTables();

// Inject DB into route modules for connection-scoped access checks
setMedicationsRouteDb(db);
setVisitsRouteDb(db);

// Inject shared db into the weekly reports service (train-bob-hb-train1-001
// F3): the service used to open its own relative-path './wellness.db'
// connection at module load — the wrong file on the deployed volume — so
// every weekly report route 500'd on 'no such table' errors. setReportsDb
// wires the shared handle and creates weekly_reports.
setReportsDb(db);

// Initialize database schema
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    display_name TEXT,
    role TEXT NOT NULL CHECK(role IN ('senior', 'family')),
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  
  CREATE TABLE IF NOT EXISTS senior_profiles (
    user_id TEXT PRIMARY KEY,
    timezone TEXT DEFAULT 'America/Chicago',
    home_lat REAL,
    home_lng REAL,
    home_radius REAL DEFAULT 100,
    health_share_enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS family_connections (
    id TEXT PRIMARY KEY,
    senior_id TEXT NOT NULL,
    family_member_id TEXT NOT NULL,
    permission_level TEXT DEFAULT 'view' CHECK(permission_level IN ('view', 'alert', 'full')),
    role TEXT DEFAULT 'viewer' CHECK(role IN ('viewer', 'editor', 'admin')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (senior_id) REFERENCES users(id),
    FOREIGN KEY (family_member_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS activity_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('motion', 'location', 'screen', 'charging', 'checkin', 'fall', 'no_movement', 'emergency', 'sos_alert', 'steps', 'checkin_request')),
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    value TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS wellness_scores (
    id TEXT PRIMARY KEY,
    senior_id TEXT NOT NULL,
    date DATE NOT NULL,
    score INTEGER NOT NULL CHECK(score >= 0 AND score <= 100),
    factors TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (senior_id) REFERENCES users(id),
    UNIQUE(senior_id, date)
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    senior_id TEXT,
    type TEXT NOT NULL,
    level TEXT,
    message TEXT,
    data TEXT,
    acknowledged INTEGER DEFAULT 0,
    acknowledged_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS medications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    dosage TEXT,
    unit TEXT,
    instructions TEXT,
    schedule TEXT,
    times TEXT,
    next_due DATETIME,
    last_taken DATETIME,
    active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS medication_logs (
    id TEXT PRIMARY KEY,
    medication_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    taken_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    status TEXT DEFAULT 'taken',
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_medications_user ON medications(user_id);
  CREATE INDEX IF NOT EXISTS idx_medication_logs_user ON medication_logs(user_id);
  CREATE INDEX IF NOT EXISTS idx_medication_logs_date ON medication_logs(taken_at);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  -- bob-hb-fcm-001: FCM device tokens registered by the Android app.
  -- fcm_token has UNIQUE so re-registration upserts instead of duplicating rows.
  CREATE TABLE IF NOT EXISTS device_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    fcm_token TEXT NOT NULL UNIQUE,
    platform TEXT NOT NULL DEFAULT 'android',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS weekly_reports (
    id TEXT PRIMARY KEY,
    senior_id TEXT NOT NULL,
    week_start DATE NOT NULL,
    week_end DATE NOT NULL,
    avg_wellness_score REAL,
    steps_avg INTEGER,
    heart_rate_avg REAL,
    sleep_avg REAL,
    medication_adherence REAL,
    insights TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (senior_id) REFERENCES users(id),
    UNIQUE(senior_id, week_start)
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'free' CHECK(tier IN ('free', 'family', 'premium')),
    billing_cycle TEXT DEFAULT 'monthly' CHECK(billing_cycle IN ('monthly', 'annual')),
    status TEXT DEFAULT 'active' CHECK(status IN ('active', 'trialing', 'cancelled', 'expired', 'unpaid')),
    stripe_subscription_id TEXT UNIQUE,
    stripe_customer_id TEXT,
    current_period_start DATETIME,
    current_period_end DATETIME,
    cancel_at_period_end INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS checkout_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    tier TEXT NOT NULL,
    billing TEXT NOT NULL,
    stripe_session_id TEXT UNIQUE,
    status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'completed', 'expired')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);
  CREATE INDEX IF NOT EXISTS idx_subscriptions_stripe ON subscriptions(stripe_subscription_id);
  CREATE INDEX IF NOT EXISTS idx_checkout_sessions_user ON checkout_sessions(user_id);

  CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);
  CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_user_unique ON subscriptions(user_id);
  CREATE INDEX IF NOT EXISTS idx_checkout_sessions_user ON checkout_sessions(user_id);
`);

// tessa-hb-security-001 (F7): bind the auth middleware's token-revocation
// lookup AFTER the users table DDL (fresh volumes) + the runSchemaMigrations
// token_version backfill (existing volumes) and BEFORE routes bind.
bindAuthDb(db);

// bob-hb-be002-fix2-001 (F1): single source of truth for activity event
// types — the list is DERIVED from the live DB CHECK constraint on
// activity_events.type (after migrations + schema boot), never hardcoded,
// so request validation cannot drift from what the DB actually enforces.
// Both activity POST handlers reject unknown types with 400 before any
// insert, so a bogus type can no longer reach the CHECK and 500.
function deriveActivityEventTypes(database: betterSqlite3.Database): string[] {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_events'")
    .get() as { sql?: string } | undefined;
  const checkMatch = (row?.sql ?? '').match(/CHECK\s*\(\s*type\s+IN\s*\(([^)]*)\)\s*\)/i);
  if (!checkMatch) return [];
  return checkMatch[1]
    .split(',')
    .map(t => t.trim().replace(/^['"`]+|['"`]+$/g, '').trim())
    .filter(t => t.length > 0);
}

// Fail-open if the CHECK cannot be derived (table absent / exotic DDL):
// log CRITICAL and keep the old behavior (unvalidated type reaching the DB
// CHECK) rather than bricking activity ingestion with a reject-everything
// list. In practice the CHECK is always present by this point: fresh
// volumes get it from the schema CREATE above, existing volumes from the
// BE002/STEPS guarded migrations.
const derivedActivityEventTypes = deriveActivityEventTypes(db);
if (derivedActivityEventTypes.length === 0) {
  logger.error('F1 CRITICAL: could not derive activity type CHECK from DB — type enum validation disabled');
}
const isAllowedActivityEventType = (activityType: unknown): boolean =>
  derivedActivityEventTypes.length > 0 &&
  typeof activityType === 'string' &&
  derivedActivityEventTypes.includes(activityType);

// Migration: Add password_hash column if missing (for existing databases)
try {
  db.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT;`);
  logger.info('Migration: Added password_hash column');
} catch (e) {
  // Column already exists - that's fine
  logger.debug('password_hash column already exists');
}

try {
  db.exec(`ALTER TABLE users ADD COLUMN display_name TEXT;`);
  logger.info('Migration: Added display_name column');
} catch (e) {
  logger.debug('display_name column already exists');
}

// bob-hb-pwreset-001: self-service password reset storage. Additive +
// idempotent table creation in the same style as the migration blocks above.
// Raw reset tokens are never stored — only their sha256 hash; expires_at is
// UTC and tokens are single-use with a 60-minute validity window.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at DATETIME NOT NULL,
      used INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_email ON password_reset_tokens(email);
  `);
  logger.info('Migration: password_reset_tokens table verified');
} catch (e) {
  logger.warn('Migration: password_reset_tokens verification failed (may already exist)', { error: e });
}

// Migration: legacy alerts tables used `senior_id` and lacked rich columns.
try {
  const alertsColumns = db.prepare(`PRAGMA table_info(alerts)`).all() as { name: string }[];
  const hasColumn = (col: string) => alertsColumns.some(c => c.name === col);
  const needsLegacyCopy = alertsColumns.some(c => c.name === 'senior_id');

  if (!hasColumn('user_id')) db.exec(`ALTER TABLE alerts ADD COLUMN user_id TEXT`);
  if (!hasColumn('level')) db.exec(`ALTER TABLE alerts ADD COLUMN level TEXT`);
  if (!hasColumn('message')) db.exec(`ALTER TABLE alerts ADD COLUMN message TEXT`);
  if (!hasColumn('data')) db.exec(`ALTER TABLE alerts ADD COLUMN data TEXT`);
  if (!hasColumn('acknowledged')) db.exec(`ALTER TABLE alerts ADD COLUMN acknowledged INTEGER DEFAULT 0`);
  if (!hasColumn('acknowledged_at')) db.exec(`ALTER TABLE alerts ADD COLUMN acknowledged_at DATETIME`);

  if (needsLegacyCopy) {
    db.exec(`UPDATE alerts SET user_id = senior_id WHERE user_id IS NULL`);
  }
  logger.info('Migration: alerts columns verified');
} catch (e) {
  logger.warn('Migration: alerts columns verification failed (may already exist)', { error: e });
}

// Migration: legacy alerts tables still enforce NOT NULL senior_id, but
// routes/alerts.ts (POST /fall, POST /no-movement) writes user_id only ->
// "NOT NULL constraint failed: alerts.senior_id" -> 500 ALERT_ERROR.
// SQLite cannot drop a NOT NULL constraint via ALTER, so rebuild the table
// once in the current shape, preserving every row. Runs after the column
// normalization above so all source columns exist on any legacy shape.
try {
  const alertInfo = db.prepare(`PRAGMA table_info(alerts)`).all() as { name: string; notnull: number }[];
  if (alertInfo.some(c => c.name === 'senior_id' && c.notnull === 1)) {
    logger.warn('Migrating alerts: dropping legacy NOT NULL senior_id constraint');
    const legacyCols = alertInfo.map(c => c.name);
    const has = (col: string) => legacyCols.includes(col);
    const createdAtExpr = has('created_at')
      ? (has('triggered_at') ? 'COALESCE(created_at, triggered_at)' : 'created_at')
      : (has('triggered_at') ? 'triggered_at' : 'CURRENT_TIMESTAMP');
    const userIdExpr = `COALESCE(${has('user_id') ? 'user_id' : 'NULL'}, senior_id)`;
    const ackExpr = has('acknowledged') ? 'COALESCE(acknowledged, 0)' : '0';
    const ackAtExpr = has('acknowledged_at') ? 'acknowledged_at' : 'NULL';
    db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE alerts_migrated (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        senior_id TEXT,
        type TEXT NOT NULL,
        level TEXT,
        message TEXT,
        data TEXT,
        acknowledged INTEGER DEFAULT 0,
        acknowledged_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO alerts_migrated (id, user_id, senior_id, type, level, message, data, acknowledged, acknowledged_at, created_at)
        SELECT id, ${userIdExpr}, senior_id, type, level, message, data, ${ackExpr}, ${ackAtExpr}, ${createdAtExpr}
        FROM alerts;
      DROP TABLE alerts;
      ALTER TABLE alerts_migrated RENAME TO alerts;
      COMMIT;
    `);
    logger.info('Migration: alerts legacy senior_id constraint cleared');
  }
} catch (e) {
  logger.warn('Migration: alerts senior_id rebuild failed', { error: e });
}


// Migration: Add Google Play subscription verification columns if missing
try {
  const subscriptionColumns = db.prepare(`PRAGMA table_info(subscriptions)`).all() as { name: string }[];
  const hasSubscriptionColumn = (col: string) => subscriptionColumns.some(c => c.name === col);

  if (!hasSubscriptionColumn('purchase_token')) db.exec(`ALTER TABLE subscriptions ADD COLUMN purchase_token TEXT`);
  if (!hasSubscriptionColumn('product_id')) db.exec(`ALTER TABLE subscriptions ADD COLUMN product_id TEXT`);
  if (!hasSubscriptionColumn('package_name')) db.exec(`ALTER TABLE subscriptions ADD COLUMN package_name TEXT`);
  if (!hasSubscriptionColumn('verified_at')) db.exec(`ALTER TABLE subscriptions ADD COLUMN verified_at DATETIME`);
  if (!hasSubscriptionColumn('payment_state')) db.exec(`ALTER TABLE subscriptions ADD COLUMN payment_state INTEGER`);
  if (!hasSubscriptionColumn('subscription_state')) db.exec(`ALTER TABLE subscriptions ADD COLUMN subscription_state INTEGER`);
  if (!hasSubscriptionColumn('offer_info')) db.exec(`ALTER TABLE subscriptions ADD COLUMN offer_info TEXT`);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_subscriptions_token ON subscriptions(purchase_token)`);

  logger.info('Migration: Google Play subscription columns verified');
} catch (e) {
  logger.warn('Migration: Google Play subscription columns verification failed (may already exist)', { error: e });
}

// Create HTTP server for Socket.io
const server = createServer(app);

// Socket.io instance
const io = new Server(server, {
  cors: {
    origin: process.env.CORS_ORIGIN || 'http://localhost:5173',
    credentials: true,
    methods: ['GET', 'POST']
  }
});

// Export io for use in alert routes
export function getIo(): Server {
  return io;
}

// Socket.io connection handling
io.on('connection', (socket) => {
  logger.debug('WebSocket client connected', { socketId: socket.id });

  socket.on('join:user', (userId: string) => {
    socket.join(`user:${userId}`);
    logger.debug('Socket joined user room', { socketId: socket.id, room: `user:${userId}` });
  });

  socket.on('join:family', (seniorId: string) => {
    socket.join(`family:${seniorId}`);
    logger.debug('Socket joined family room', { socketId: socket.id, room: `family:${seniorId}` });
  });

  socket.on('disconnect', () => {
    logger.debug('WebSocket client disconnected', { socketId: socket.id });
  });
});

// Helper function to emit real-time updates
function emitWellnessUpdate(userId: string, data: any) {
  io.to(`user:${userId}`).emit('wellness:update', data);
}

function emitFamilyUpdate(seniorId: string, data: any) {
  io.to(`family:${seniorId}`).emit('wellness:family_update', data);
}

function emitAlertNotification(seniorId: string, alert: any) {
  io.to(`family:${seniorId}`).emit('wellness:alert', { alert });
}

function emitCheckInNotification(seniorId: string, checkInData: any) {
  io.to(`family:${seniorId}`).emit('wellness:checkin', checkInData);
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Register auth routes FIRST before other middleware
logger.debug('Registering auth routes...');
app.use('/api/v1/auth', authRouter(db));
logger.debug('Auth routes registered');

// Wellness routes (must be before medications to avoid route conflicts)
app.use('/api/v1/wellness', wellnessRouter(db));

// Medication routes
app.use('/api/v1/medications', medicationsRouter);

// Weekly reports routes (factory receives the shared db — F3 wiring)
app.use('/api/v1/reports', reportsRouter(db));

// Doctor visits routes
app.use('/api/v1/visits', visitsRouter);

// Initialize visits tables
initVisits(db as any);

// v1 aliases for connections and invites
app.get('/api/v1/connections/family/:familyMemberId', authMiddleware, (req: AuthRequest, res) => {
  const { familyMemberId } = req.params;
  // tessa-hb-security-001 (F3): this alias previously served ANY family
  // member's connections to any authenticated caller. Self-only, mirroring
  // the legacy handler's guard and generic 403 body below.
  if (req.user!.id !== familyMemberId) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const connections = db.prepare(
    'SELECT fc.*, u.email as senior_email, u.display_name as senior_name FROM family_connections fc JOIN users u ON fc.senior_id = u.id WHERE fc.family_member_id = ? ORDER BY fc.created_at DESC'
  ).all(familyMemberId);
  res.json(connections);
});

app.use('/api/v1/invites', invitesRouter(db));

// Account management routes (delete account, get account info)
app.use('/api/v1/account', accountRouter(db));

// Subscription routes (native Google Play billing: plans, verify, tier reads;
// tessa-hb-security-001 F6 removed the Stripe + RevenueCat route files)
app.use('/api/v1/subscriptions', subscriptionsRouter(db));

// Legacy non-v1 aliases for HomeBeacon mobile app compatibility
app.use('/api/auth', authRouter(db));
app.use('/api/subscriptions', subscriptionsRouter(db));

// Activity tracking routes - use legacy-compatible v1 aliases (the router file has a
// schema mismatch on the live deployment, so we mirror the working /api/activity
// handlers here at the v1 path for mobile app compatibility). routes/activity.ts is
// deliberately NOT mounted; these inline handlers are the only /api/v1/activity surface.

// v1 aliases for activity (mirror legacy /api/activity handlers so the mobile app works)
app.post('/api/v1/activity', authMiddleware, (req: AuthRequest, res) => {
  const userId = req.user!.id;
  const { type, value } = req.body;

  if (!type) {
    return res.status(400).json({ error: 'Missing required field: type' });
  }

  // bob-hb-be002-fix2-001 (F1): unknown types are rejected BEFORE any insert
  // so they can never reach the DB CHECK and 500. Zero rows written.
  if (!isAllowedActivityEventType(type)) {
    return res.status(400).json({ error: `Invalid activity type: ${type}` });
  }

  const id = `${userId}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

  try {
    const stmt = db.prepare(
      'INSERT INTO activity_events (id, user_id, type, value) VALUES (?, ?, ?, ?)'
    );
    stmt.run(id, userId, type, JSON.stringify(value || null));

    const score = recordDailyScore(db, userId);

    const newActivity = { id, userId, type, timestamp: new Date().toISOString() };
    emitWellnessUpdate(userId, { type: 'activity', data: newActivity });

    const connections = db.prepare(
      'SELECT family_member_id FROM family_connections WHERE senior_id = ?'
    ).all(userId);

    connections.forEach((conn: any) => {
      emitFamilyUpdate(conn.family_member_id, {
        type: 'activity',
        data: newActivity
      });
    });

    // bob-hb-fcm-001: FCM push to family devices for SOS/pattern alerts
    // (sos_alert / emergency via this route; fall / no_movement via the alerts
    // router). Fire-and-forget: a push failure must never fail the write.
    if (FCM_PUSH_EVENT_TYPES.has(type)) {
      void pushAlertToFamilyDevices(db, userId, type, value);
    }

    res.status(201).json({ id, userId, type, timestamp: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ error: 'Failed to record activity' });
  }
});

// train-bob-hb-train1-001 (F2): POST /api/v1/activity/batch — the mobile app
// flushes buffered passive-tracking events here (PassiveTrackingService).
// Batch semantics (mirroring routes/activity.ts /batch): client timestamps
// are preserved per event and values are stored verbatim, without per-event
// wellness emit/score spam. All-or-nothing: an invalid item rejects the whole
// batch so the app retains its buffer; inserts commit atomically. The
// widened CHECK accepts the full vocabulary incl. 'steps' (value frame
// {"steps", "stepChange"} summed by the activity summary consumers).
app.post('/api/v1/activity/batch', authMiddleware, (req: AuthRequest, res) => {
  const userId = req.user!.id;
  const { activities } = req.body || {};

  if (!activities || !Array.isArray(activities) || activities.length === 0) {
    return res.status(400).json({ error: 'Invalid activities array' });
  }

  for (const activity of activities) {
    if (!activity || !activity.type) {
      return res.status(400).json({ error: 'Invalid activity item: missing type' });
    }
    // bob-hb-be002-fix2-001 (F1): ANY bogus entry rejects the ENTIRE batch
    // before the transaction opens, so zero partial rows can be written.
    if (!isAllowedActivityEventType(activity.type)) {
      return res.status(400).json({ error: `Invalid activity type: ${activity.type}` });
    }
  }

  try {
    const insertStmt = db.prepare(
      'INSERT INTO activity_events (id, user_id, type, timestamp, value, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    let inserted = 0;
    const now = new Date().toISOString();
    const idSalt = Date.now();
    // Atomic all-or-nothing batch insert.
    db.exec('BEGIN;');
    try {
      for (const activity of activities) {
        const id = `${userId}-${idSalt}-${Math.random().toString(36).substr(2, 9)}-${inserted}`;
        const timestamp = activity.timestamp || now;
        insertStmt.run(id, userId, activity.type, timestamp, JSON.stringify(activity.value ?? null), now);
        inserted++;
      }
      db.exec('COMMIT;');
    } catch (insertError) {
      try { db.exec('ROLLBACK;'); } catch { /* tx may have auto-rolled-back */ }
      throw insertError;
    }
    logger.info(`User ${userId} uploaded ${inserted} activity events (batch)`);
    return res.status(201).json({ count: inserted });
  } catch (error) {
    logger.error('Batch activity record failed:', error);
    return res.status(500).json({ error: 'Failed to record batch activity' });
  }
});

app.get('/api/v1/activity/:userId', authMiddleware, (req: AuthRequest, res) => {
  const { userId } = req.params;

  if (req.user && req.user.id !== userId) {
    const connection = db.prepare(
      'SELECT * FROM family_connections WHERE senior_id = ? AND family_member_id = ?'
    ).get(userId, req.user.id);

    if (!connection) {
      return res.status(403).json({ error: 'Access denied' });
    }
  }

  const { since, limit = '100' } = req.query;

  let query = 'SELECT * FROM activity_events WHERE user_id = ?';
  const params: any[] = [userId];

  if (since) {
    query += ' AND timestamp >= ?';
    params.push(since);
  }

  query += ' ORDER BY timestamp DESC LIMIT ?';
  params.push(parseInt(limit as string));

  const events = db.prepare(query).all(...params);
  res.json(events.map((e: any) => ({
    ...e,
    value: e.value ? JSON.parse(e.value) : null
  })));
});

// Alerts routes (fall detection, no-movement alerts)
app.use('/api/v1/alerts', alertsRoutes(db, io));

// Permission helpers - DEPRECATED: Use authMiddleware instead
// Keeping for backward compatibility but marking as deprecated
function setUserPermissions(req: express.Request, res: express.Response, next: express.NextFunction) {
  logger.warn('setUserPermissions is deprecated. Use authMiddleware for protected routes.');
  const userId = req.headers['x-user-id'] as string;
  if (!userId) {
    req.userId = 'demo-user';
    req.permissions = { ...PERMISSION_LEVELS.viewer };
    return next();
  }
  
  let seniorId = req.params.seniorId || req.params.userId;
  if (!seniorId && req.params.familyMemberId) {
    seniorId = req.params.familyMemberId;
  }
  
  if (seniorId) {
    req.userId = userId;
    req.permissions = {
      canViewWellness: true,
      canViewActivity: true,
      canViewAlerts: true,
      canInvite: false,
      isAdmin: false,
      userRole: 'family'
    };
  }
  
  next();
}

// Users API - Protected routes
app.post('/api/users', authMiddleware, (req: AuthRequest, res) => {
  // Only allow self-registration or admin
  const { id, email, role } = req.body;
  
  // Verify user can only create their own account
  if (req.user && req.user.id !== id) {
    return res.status(403).json({ error: 'Cannot create account for another user' });
  }
  
  if (!id || !email || !role) {
    return res.status(400).json({ error: 'Missing required fields: id, email, role' });
  }
  
  try {
    const stmt = db.prepare('INSERT INTO users (id, email, role) VALUES (?, ?, ?)');
    stmt.run(id, email, role);
    res.status(201).json({ id, email, role });
  } catch (error: any) {
    if (error.code === 'SQLITE_CONSTRAINT') {
      return res.status(409).json({ error: 'User already exists' });
    }
    res.status(500).json({ error: 'Failed to create user' });
  }
});

app.get('/api/users/:id', authMiddleware, (req: AuthRequest, res) => {
  // Users can only view their own profile
  if (req.user && req.user.id !== req.params.id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }
  // Don't return password hash
  const { password_hash, ...safeUser } = user as any;
  res.json(safeUser);
});

// Activity Events API - Protected routes
app.post('/api/activity', authMiddleware, (req: AuthRequest, res) => {
  const userId = req.user!.id; // From token, not body (authMiddleware guarantees user is set)
  const { type, value } = req.body;
  
  if (!type) {
    return res.status(400).json({ error: 'Missing required field: type' });
  }
  
  const id = `${userId}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  
  try {
    const stmt = db.prepare(
      'INSERT INTO activity_events (id, user_id, type, value) VALUES (?, ?, ?, ?)'
    );
    stmt.run(id, userId, type, JSON.stringify(value || null));
    
    const score = recordDailyScore(db, userId);
    
    const newActivity = { id, userId, type, timestamp: new Date().toISOString() };
    emitWellnessUpdate(userId, { type: 'activity', data: newActivity });
    
    // Emit to family members who have permission
    const connections = db.prepare(
      'SELECT family_member_id FROM family_connections WHERE senior_id = ?'
    ).all(userId);
    
    connections.forEach((conn: any) => {
      emitFamilyUpdate(conn.family_member_id, {
        type: 'activity',
        data: newActivity
      });
    });

    // bob-hb-fcm-001: legacy /api/activity alias — same FCM push hook as the
    // v1 route so older app builds posting here still trigger family pushes.
    if (FCM_PUSH_EVENT_TYPES.has(type)) {
      void pushAlertToFamilyDevices(db, userId, type, value);
    }

    res.status(201).json({ id, userId, type, timestamp: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ error: 'Failed to record activity' });
  }
});

app.get('/api/activity/:userId', authMiddleware, (req: AuthRequest, res) => {
  const { userId } = req.params;
  
  // Users can only view their own activity, or family can view their senior's
  if (req.user && req.user.id !== userId) {
    // Check if user is family member with permission to view this senior
    const connection = db.prepare(
      'SELECT * FROM family_connections WHERE senior_id = ? AND family_member_id = ?'
    ).get(userId, req.user.id);
    
    if (!connection) {
      return res.status(403).json({ error: 'Access denied' });
    }
  }
  
  const { since, limit = '100' } = req.query;
  
  let query = 'SELECT * FROM activity_events WHERE user_id = ?';
  const params: any[] = [userId];
  
  if (since) {
    query += ' AND timestamp >= ?';
    params.push(since);
  }
  
  query += ' ORDER BY timestamp DESC LIMIT ?';
  params.push(parseInt(limit as string));
  
  const events = db.prepare(query).all(...params);
  res.json(events.map((e: any) => ({
    ...e,
    value: e.value ? JSON.parse(e.value) : null
  })));
});

// bob-hb-legacyfix-001: the legacy GET /api/wellness/:userId handler was
// removed entirely. It fabricated Math.min(100, count*5+50) scores when no
// wellness_scores row existed, and served senior-UTC day keys while the rest
// of the API keys by the senior's local day (post bob-hb-trackingfix-001).
// The mobile app (all shipped builds vc33-vc47) calls only /api/v1/wellness;
// see the bob-hb-legacyfix-001 result notes for the website follow-up.

// Family Connections API - Protected routes
app.post('/api/connections', authMiddleware, connectionLimiter, (req: AuthRequest, res) => {
  const { seniorId, familyMemberId, permissionLevel = 'view', role = 'viewer' } = req.body;
  
  if (!seniorId || !familyMemberId) {
    return res.status(400).json({ error: 'Missing required fields: seniorId, familyMemberId' });
  }
  
  // SECURITY (tessa-hb-security-001 F4): fail closed to OWNER CONSENT — the
  // FamilyShift canAccessSenior pattern. The previous check (requester ===
  // familyMemberId) let any authenticated user attach THEMSELVES to an
  // arbitrary seniorId with a body-set permissionLevel/role. Only the senior
  // (the data owner) may create a connection now, connecting an existing
  // account. The app's live creation path is invite redemption
  // (POST /api/v1/invites/redeem); no shipped build calls this route
  // (HomeBeacon-Expo src grep 2026-12-08), so no live flow changes; the
  // 403 body is unchanged from the old branch.
  if (req.user!.id !== seniorId) {
    return res.status(403).json({ error: 'Cannot create connection for another user' });
  }
  
  if (familyMemberId === seniorId) {
    return res.status(400).json({ error: 'Failed to create connection' });
  }
  
  // Owner consent connects an EXISTING account only (consent never mints users).
  const targetUser = db.prepare('SELECT id FROM users WHERE id = ?').get(familyMemberId) as { id: string } | undefined;
  if (!targetUser) {
    return res.status(404).json({ error: 'Failed to create connection' });
  }
  
  // SECURITY: Check subscription limits before allowing new connection
  try {
    // Get senior's subscription tier
    const subscription = db.prepare(`
      SELECT tier FROM subscriptions WHERE user_id = ? AND status = 'active'
    `).get(seniorId) as any;
    
    const tier = subscription?.tier || 'free';
    const tierLimits: Record<string, number> = {
      free: 1,
      family: 5,
      premium: 999999 // unlimited
    };
    
    const maxFamilyMembers = tierLimits[tier] || 1;
    
    // Count current family members for this senior
    const currentCount = db.prepare(`
      SELECT COUNT(*) as count FROM family_connections WHERE senior_id = ?
    `).get(seniorId) as { count: number };
    
    if (currentCount.count >= maxFamilyMembers) {
      return res.status(403).json({ 
        error: 'Subscription limit reached',
        message: `Your ${tier} plan allows ${maxFamilyMembers} family member${maxFamilyMembers === 1 ? '' : 's'}. Upgrade to add more.`,
        current: currentCount.count,
        max: maxFamilyMembers,
        tier: tier
      });
    }
    
    // Rows are capped to the vocabulary the app already understands:
    // permission_level must satisfy the family_connections CHECK
    // ('view'|'alert'|'full'), role whitelisted
    // (tessa-hb-security-001 F4: no more body-set arbitrary grants).
    const grantedPermission = ['view', 'alert', 'full'].includes(permissionLevel) ? permissionLevel : 'view';
    const grantedRole = ['viewer', 'editor', 'admin'].includes(role) ? role : 'viewer';
    const id = `${seniorId}-${familyMemberId}`;
    
    const stmt = db.prepare(
      'INSERT INTO family_connections (id, senior_id, family_member_id, permission_level, role) VALUES (?, ?, ?, ?, ?)'
    );
    stmt.run(id, seniorId, familyMemberId, grantedPermission, grantedRole);
    res.status(201).json({ id, seniorId, familyMemberId, permissionLevel: grantedPermission, role: grantedRole });
  } catch (error: any) {
    if (error.code === 'SQLITE_CONSTRAINT') {
      return res.status(409).json({ error: 'Connection already exists' });
    }
    res.status(500).json({ error: 'Failed to create connection' });
  }
});

app.get('/api/connections/family/:familyMemberId', authMiddleware, (req: AuthRequest, res) => {
  // Users can only view their own connections
  if (req.user && req.user.id !== req.params.familyMemberId) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const connections = db.prepare(
    'SELECT fc.*, u.email as senior_email, u.display_name as senior_name FROM family_connections fc JOIN users u ON fc.senior_id = u.id WHERE fc.family_member_id = ? ORDER BY fc.created_at DESC'
  ).all(req.params.familyMemberId);
  res.json(connections);
});

app.post('/api/connections/:id/role', authMiddleware, (req: AuthRequest, res) => {
  const { id } = req.params;
  const { role } = req.body;
  
  if (!role || !['viewer', 'editor', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role. Must be viewer, editor, or admin' });
  }
  
  // Verify user has permission to modify this connection
  const connection = db.prepare('SELECT * FROM family_connections WHERE id = ?').get(id) as any;
  if (!connection) {
    return res.status(404).json({ error: 'Connection not found' });
  }
  
  // SECURITY (tessa-hb-security-001 F5): only the connection's own family
  // member may set a role. The removed branch granted ANY authenticated user
  // access whenever the TARGET connection's row role read 'admin' (and the
  // senior always failed the family_member check) — an authorization
  // inversion reading the very row it was guarding. Fail closed; the generic
  // 403 body is unchanged.
  if (!req.user || req.user.id !== connection.family_member_id) {
    return res.status(403).json({ error: 'Access denied' });
  }
  
  try {
    const stmt = db.prepare('UPDATE family_connections SET role = ? WHERE id = ?');
    const result = stmt.run(role, id);
    
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Connection not found' });
    }
    
    res.json({ success: true, role });
  } catch (error: any) {
    logger.error('Failed to update role', error);
    res.status(500).json({ error: 'Failed to update role' });
  }
});

// Check-in API - Protected route
app.post(['/api/checkin', '/api/v1/checkin'], authMiddleware, checkinLimiter, (req: AuthRequest, res) => {
  try {
    const user = req.user!;
    const { status = 'okay', message = '' } = req.body;
    const timestamp = new Date().toISOString();

    if (user.role === 'senior') {
      // SENIOR path: record a check-in activity for themselves
      if (req.body.userId && req.body.userId !== user.id) {
        return res.status(403).json({ error: 'You can only check in for yourself' });
      }

      const id = `${user.id}-checkin-${Date.now()}`;
      db.prepare(
        'INSERT INTO activity_events (id, user_id, type, value) VALUES (?, ?, ?, ?)'
      ).run(id, user.id, 'checkin', JSON.stringify({ status, message }));

      const checkInData = {
        id,
        userId: user.id,
        status,
        message,
        timestamp
      };

      // Notify all connected family members
      const connections = db.prepare(
        'SELECT family_member_id FROM family_connections WHERE senior_id = ?'
      ).all(user.id);
      connections.forEach((conn: any) => {
        emitFamilyUpdate(conn.family_member_id, {
          type: 'checkin',
          data: checkInData
        });
      });
      emitCheckInNotification(user.id, checkInData);

      // bob-hb-checkin-001 (RC1): family-device FCM push for senior check-ins.
      // Fire-and-forget: a push failure must never fail the check-in write.
      if (FCM_PUSH_EVENT_TYPES.has('checkin')) {
        void pushAlertToFamilyDevices(db, user.id, 'checkin', { status, message });
      }

      // Auto-resolve any pending check-in requests for this senior
      db.prepare(`
        UPDATE alerts
        SET acknowledged = 1, acknowledged_at = ?
        WHERE user_id = ? AND type = 'checkin_request' AND acknowledged = 0
      `).run(timestamp, user.id);

      return res.status(201).json({
        success: true,
        checkinId: id,
        userId: user.id,
        status,
        message,
        timestamp
      });
    }

    if (user.role === 'family') {
      // FAMILY path: create a pending check-in request for the connected senior
      if (status !== 'pending') {
        return res.status(400).json({ error: 'Family check-ins must use status: pending' });
      }

      // Resolve the requested senior for this family member. bob-hb-routing-feed-01
      // (T1) bug fix: the family view passes the tapped senior, but this route
      // used to always pick the MOST RECENT family connection — with two
      // connected seniors the push went to the wrong senior. Now: an explicit
      // selection (body.senior_id or body.seniorId) is honored when it matches
      // one of the caller's connections; a request naming an unconnected senior
      // fails closed (403); a request with no selection keeps the legacy
      // newest-connection fallback, with a warning rail line so fallbacks stay
      // visible in production logs.
      const requestedSeniorId =
        typeof req.body?.senior_id === 'string' && req.body.senior_id.trim()
          ? req.body.senior_id.trim()
          : typeof req.body?.seniorId === 'string' && req.body.seniorId.trim()
            ? req.body.seniorId.trim()
            : null;

      const connections = db.prepare(`
        SELECT id, senior_id FROM family_connections
        WHERE family_member_id = ?
        ORDER BY created_at DESC
      `).all(user.id) as Array<{ id: string; senior_id: string }>;

      if (connections.length === 0) {
        return res.status(403).json({
          error: 'No connected senior found. You must be connected to a senior to request a check-in.'
        });
      }

      let seniorId: string;
      if (requestedSeniorId) {
        const selected = connections.find((connection) => connection.senior_id === requestedSeniorId);
        if (!selected) {
          return res.status(403).json({ error: 'Not connected to the requested senior.' });
        }
        seniorId = selected.senior_id;
      } else {
        // Legacy behavior: most recent family connection wins.
        seniorId = connections[0].senior_id;
        logger.warn(
          'checkin_request: no senior selection, falling back to newest family connection',
          { familyUserId: user.id, seniorId, connectionCount: connections.length },
        );
      }

      // bob-hb-checkin-001 (senior push): resolve the requester's display name
      // once, for the FCM notification copy.
      const requester = db
        .prepare('SELECT display_name FROM users WHERE id = ?')
        .get(user.id) as { display_name?: string } | undefined;

      const requestId = `${user.id}-request-${Date.now()}`;

      // bob-hb-routing-feed-01 (T2): echo the display name of the targeted
      // senior so the client (and QA) can prove the FCM push went to the
      // intended senior, not just to "a" senior.
      const targetedSenior = db
        .prepare('SELECT display_name FROM users WHERE id = ?')
        .get(seniorId) as { display_name?: string } | undefined;
      const seniorName = targetedSenior?.display_name ?? null;

      db.prepare(`
        INSERT INTO alerts (id, senior_id, user_id, type, level, message, data, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        requestId,
        seniorId,
        seniorId,
        'checkin_request',
        'info',
        message || 'A family member requested a check-in.',
        JSON.stringify({ requestedBy: user.id }),
        timestamp
      );

      emitAlertNotification(seniorId, {
        type: 'checkin_request',
        requestId,
        seniorId,
        requestedBy: user.id,
        message: message || 'A family member requested a check-in.',
        timestamp
      });

      // bob-hb-checkin-001 (R3): mirror the request into activity_events so it
      // appears on the family timeline. BE002 widened the type CHECK to accept
      // 'checkin_request'.
      db.prepare(
        'INSERT INTO activity_events (id, user_id, type, value) VALUES (?, ?, ?, ?)',
      ).run(
        requestId,
        user.id,
        'checkin_request',
        JSON.stringify({
          request_id: requestId,
          senior_id: seniorId,
          requester_id: user.id,
          status: 'pending',
          message,
          timestamp
        })
      );

      // bob-hb-checkin-001 (senior push): FCM push to the senior's OWN device
      // tokens. Fire-and-forget: a push failure must never fail the write.
      void pushCheckInRequestToSeniorDevices(db, seniorId, requester?.display_name, message);

      return res.status(201).json({
        success: true,
        seniorId,
        seniorName,
        requestId,
        message: message || 'A family member requested a check-in.',
        timestamp
      });
    }

    return res.status(403).json({ error: 'Check-in is only available for seniors and family members' });
  } catch (error) {
    logger.error('Check-in error', error);
    res.status(500).json({ error: 'Failed to record check-in' });
  }
});

// Fetch pending check-in requests for a senior (senior or connected family)
app.get('/api/v1/checkin/requests/:seniorId', authMiddleware, (req: AuthRequest, res) => {
  try {
    const user = req.user!;
    const { seniorId } = req.params;

    // Verify access: senior themselves, or a connected family member
    if (user.id !== seniorId) {
      const connection = db.prepare(`
        SELECT 1 FROM family_connections
        WHERE senior_id = ? AND family_member_id = ?
      `).get(seniorId, user.id);
      if (!connection) {
        return res.status(403).json({ error: 'Access denied to these check-in requests' });
      }
    }

    const requests = db.prepare(`
      SELECT id, user_id as seniorId, type, level, message, data, created_at as createdAt
      FROM alerts
      WHERE user_id = ? AND type = 'checkin_request' AND acknowledged = 0
      ORDER BY created_at DESC
    `).all(seniorId);

    res.status(200).json({ success: true, requests });
  } catch (error) {
    logger.error('Fetch check-in requests error', error);
    res.status(500).json({ error: 'Failed to fetch check-in requests' });
  }
});

// Resolve (dismiss/fulfill) a pending check-in request
app.post('/api/v1/checkin/requests/:id/resolve', authMiddleware, (req: AuthRequest, res) => {
  try {
    const user = req.user!;
    const { id } = req.params;
    const timestamp = new Date().toISOString();

    const request = db.prepare(`
      SELECT * FROM alerts WHERE id = ? AND type = 'checkin_request'
    `).get(id) as { user_id: string } | undefined;

    if (!request) {
      return res.status(404).json({ error: 'Check-in request not found' });
    }

    if (user.id !== request.user_id) {
      const connection = db.prepare(`
        SELECT 1 FROM family_connections
        WHERE senior_id = ? AND family_member_id = ?
      `).get(request.user_id, user.id);
      if (!connection) {
        return res.status(403).json({ error: 'Access denied to resolve this request' });
      }
    }

    db.prepare(`
      UPDATE alerts SET acknowledged = 1, acknowledged_at = ? WHERE id = ?
    `).run(timestamp, id);

    res.status(200).json({ success: true, resolvedRequestId: id, timestamp });
  } catch (error) {
    logger.error('Resolve check-in request error', error);
    res.status(500).json({ error: 'Failed to resolve check-in request' });
  }
});

// Push Notification Endpoints - Protected routes
app.post('/api/notifications/register', authMiddleware, (req: AuthRequest, res) => {
  const userId = req.user!.id; // From token, not body (authMiddleware guarantees user is set)
  const { subscription } = req.body;
  
  if (!subscription) {
    return res.status(400).json({ error: 'Missing required field: subscription' });
  }
  
  if (!subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    return res.status(400).json({ error: 'Invalid subscription format' });
  }
  
  try {
    const id = `${userId}-${Date.now()}`;
    db.prepare(`
      INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      id,
      userId,
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth
    );
    
    res.status(201).json({ success: true, subscriptionId: id });
  } catch (error: any) {
    if (error.code === 'SQLITE_CONSTRAINT') {
      return res.status(409).json({ error: 'Subscription already exists' });
    }
    res.status(500).json({ error: 'Failed to register subscription' });
  }
});

// bob-hb-fcm-001: FCM device-token registration. The Android app (expo-
// notifications getDevicePushTokenAsync) posts its FCM token here after login.
// Upsert on fcm_token (UNIQUE) so re-registration refreshes ownership; tokens
// are opaque to this route beyond length/format sanity. Token values are
// treated as credentials: never logged, never echoed in responses.
app.post('/api/v1/device-tokens', authMiddleware, (req: AuthRequest, res) => {
  const userId = req.user!.id;
  const { fcm_token, platform } = req.body ?? {};

  if (!fcm_token || typeof fcm_token !== 'string') {
    return res.status(400).json({ error: 'Missing required field: fcm_token' });
  }
  if (fcm_token.length > 4096) {
    return res.status(413).json({ error: 'fcm_token too long' });
  }
  const platformValue = typeof platform === 'string' && platform.trim() ? platform.trim() : 'android';

  const existing = db
    .prepare('SELECT id FROM device_tokens WHERE fcm_token = ?')
    .get(fcm_token) as { id: string } | undefined;

  try {
    if (existing) {
      // Same device re-registering (login on another account, token refresh):
      // re-bind to the current user and touch updated_at.
      db.prepare(
        'UPDATE device_tokens SET user_id = ?, platform = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
      ).run(userId, platformValue, existing.id);

      // bob-hb-routing-feed-01 (T3): exactly one live row per (user_id,
      // platform) — drop platform-mate rows now that this token owns the
      // slot, so stale reinstall-time tokens stop piling up as silently dead
      // push targets.
      const pruned = db
        .prepare('DELETE FROM device_tokens WHERE user_id = ? AND platform = ? AND id != ?')
        .run(userId, platformValue, existing.id);
      if (pruned.changes > 0) {
        logger.info('Device token re-bound: pruned superseded rows for platform', {
          userId,
          platform: platformValue,
          pruned: pruned.changes,
        });
      }

      return res.status(200).json({ success: true, id: existing.id });
    }
    // House-style id (mirrors the web-push register route) — no crypto import needed here.
    const id = `fcm-${userId}-${Date.now()}`;
    db.prepare(
      'INSERT INTO device_tokens (id, user_id, fcm_token, platform, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)'
    ).run(id, userId, fcm_token, platformValue);

    // bob-hb-routing-feed-01 (T3): exactly one live row per (user_id, platform).
    // Reinstalls mint brand-new FCM tokens, so every registration used to add a
    // fresh row while the previous rows went silently dead — deliveries then
    // attempted every stale token on every send. Prune the superseded rows.
    const pruned = db
      .prepare('DELETE FROM device_tokens WHERE user_id = ? AND platform = ? AND id != ?')
      .run(userId, platformValue, id);
    if (pruned.changes > 0) {
      logger.info('Device token registered: pruned superseded rows for platform', {
        userId,
        platform: platformValue,
        pruned: pruned.changes,
      });
    }

    return res.status(201).json({ success: true, id });
  } catch (error) {
    logger.error('Device token registration error', error);
    return res.status(500).json({ error: 'Failed to register device token' });
  }
});

app.get('/api/notifications/subscriptions/:userId', authMiddleware, (req: AuthRequest, res) => {
  const { userId } = req.params;
  
  // Users can only view their own subscriptions
  if (req.user && req.user.id !== userId) {
    return res.status(403).json({ error: 'Access denied' });
  }
  
  const subscriptions = db.prepare(
    'SELECT id, endpoint, created_at FROM push_subscriptions WHERE user_id = ?'
  ).all(userId);
  
  res.json(subscriptions);
});

// Pattern Analysis API - Protected routes
app.get('/api/pattern/:userId', authMiddleware, (req: AuthRequest, res) => {
  const { userId } = req.params;
  
  // Users can only view their own pattern, or family can view their senior's
  if (req.user && req.user.id !== userId) {
    const connection = db.prepare(
      'SELECT * FROM family_connections WHERE senior_id = ? AND family_member_id = ?'
    ).get(userId, req.user.id);
    
    if (!connection) {
      return res.status(403).json({ error: 'Access denied' });
    }
  }
  
  try {
    const score = analyzeWellness(db, userId);
    res.json(score);
  } catch (error) {
    res.status(500).json({ error: 'Failed to analyze pattern' });
  }
});

app.post('/api/pattern/:userId/record', authMiddleware, (req: AuthRequest, res) => {
  const { userId } = req.params;
  
  // Users can only record their own score
  if (req.user && req.user.id !== userId) {
    return res.status(403).json({ error: 'Access denied' });
  }
  
  try {
    const score = recordDailyScore(db, userId);
    res.json({ score });
  } catch (error) {
    res.status(500).json({ error: 'Failed to record daily score' });
  }
});

app.get('/api/alerts/:userId', authMiddleware, (req: AuthRequest, res) => {
  const { userId } = req.params;
  
  // Users can only view their own alerts, or family can view their senior's
  if (req.user && req.user.id !== userId) {
    const connection = db.prepare(
      'SELECT * FROM family_connections WHERE senior_id = ? AND family_member_id = ?'
    ).get(userId, req.user.id);
    
    if (!connection) {
      return res.status(403).json({ error: 'Access denied' });
    }
  }
  
  try {
    const alerts = checkForAlerts(db, userId);
    res.json({ alerts });
  } catch (error) {
    res.status(500).json({ error: 'Failed to check for alerts' });
  }
});

// Start server
server.listen(PORT, () => {
  logger.info('Wellness Check API running', { port: PORT, url: `http://localhost:${PORT}` });
  logger.info('Health check endpoint', { url: `http://localhost:${PORT}/health` });
  logger.info('WebSocket server ready');
  logger.info('Auth routes registered', { routes: ['/api/auth/register', '/api/auth/login'] });
});
