import type { DatabaseSync } from 'node:sqlite';

export type SqliteMigration = (db: DatabaseSync) => void;

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function applyMigrations(db: DatabaseSync, migrations: readonly SqliteMigration[]): void {
  const row = db.prepare('PRAGMA user_version').get();
  const current = row ? Number(row.user_version) : 0;
  if (!Number.isInteger(current) || current < 0) {
    throw new Error(`Invalid SQLite schema version: ${String(row?.user_version)}`);
  }
  if (current > migrations.length) {
    throw new Error(
      `Database schema version ${current} is newer than this version of Beluga (supports up to ${migrations.length}).`,
    );
  }
  for (let version = current; version < migrations.length; version += 1) {
    const migrate = migrations[version];
    const nextVersion = version + 1;
    withTransaction(db, () => {
      migrate(db);
      db.exec(`PRAGMA user_version = ${nextVersion}`);
    });
  }
}
