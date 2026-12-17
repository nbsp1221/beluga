import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { applyMigrations, withTransaction } from '../src/sqlite/services.js';

describe('sqlite services', () => {
  test('applyMigrations runs pending migrations atomically and tracks PRAGMA user_version', () => {
    const db = new DatabaseSync(':memory:');
    try {
      applyMigrations(db, [
        (database) => database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)'),
        (database) => database.exec('ALTER TABLE items ADD COLUMN archived INTEGER DEFAULT 0'),
      ]);
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(2);

      // Re-running with the same list is a no-op.
      applyMigrations(db, [
        () => {
          throw new Error('should not re-run v1');
        },
        () => {
          throw new Error('should not re-run v2');
        },
      ]);
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(2);
    } finally {
      db.close();
    }
  });

  test('applyMigrations rolls back a failed migration and rejects newer schema versions', () => {
    const db = new DatabaseSync(':memory:');
    try {
      applyMigrations(db, [
        (database) => database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY)'),
      ]);

      expect(() =>
        applyMigrations(db, [
          () => undefined,
          (database) => {
            database.exec('INSERT INTO items (id) VALUES (1)');
            throw new Error('boom');
          },
        ]),
      ).toThrow('boom');

      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(1);
      expect(db.prepare('SELECT count(*) AS count FROM items').get()?.count).toBe(0);

      expect(() => applyMigrations(db, [])).toThrow(/newer than this version of Beluga/);
    } finally {
      db.close();
    }
  });

  test('withTransaction commits on success and rolls back on error', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY)');
      const value = withTransaction(db, () => {
        db.exec('INSERT INTO items (id) VALUES (1)');
        return 'ok';
      });
      expect(value).toBe('ok');
      expect(db.prepare('SELECT count(*) AS count FROM items').get()?.count).toBe(1);

      expect(() =>
        withTransaction(db, () => {
          db.exec('INSERT INTO items (id) VALUES (2)');
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
      expect(db.prepare('SELECT count(*) AS count FROM items').get()?.count).toBe(1);
    } finally {
      db.close();
    }
  });
});
