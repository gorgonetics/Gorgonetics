/**
 * The app's database layer, backed by `node:sqlite`, for the headless
 * impacts runs. Same shims as `tests/measure/baseBounds.measure.ts`: the
 * study code runs unmodified, and only the Tauri plugins underneath it are
 * replaced. A run file wires these in with `vi.mock(…, () => import(…))`.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

let sqlite: DatabaseSync | null = null;

/** The database every mocked call goes to. */
export function useDatabase(db: DatabaseSync): void {
  sqlite = db;
}

function current(): DatabaseSync {
  if (!sqlite) throw new Error('nodeSqlite: useDatabase() was not called');
  return sqlite;
}

/** tauri-plugin-sql takes positional values; node:sqlite rejects undefined and booleans. */
const bind = (values: unknown[] = []): SQLInputValue[] =>
  values.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : (v as SQLInputValue)));

function run(sql: string, values?: unknown[]) {
  const { changes, lastInsertRowid } = current()
    .prepare(sql)
    .run(...bind(values));
  return { rowsAffected: Number(changes), lastInsertId: Number(lastInsertRowid) };
}

/** Stands in for `@tauri-apps/plugin-sql`. */
export const pluginSql = {
  default: {
    load: async () => ({
      select: async (sql: string, values?: unknown[]) =>
        current()
          .prepare(sql)
          .all(...bind(values)),
      execute: async (sql: string, values?: unknown[]) => run(sql, values),
      close: async () => {},
    }),
  },
};

/** Stands in for `@tauri-apps/api/core`: only the transaction command is used. */
export const apiCore = {
  invoke: async (command: string, args: { statements: Array<{ sql: string; params: unknown[] }> }) => {
    if (command !== 'db_execute_transaction') throw new Error(`unexpected command ${command}`);
    const db = current();
    db.exec('BEGIN');
    try {
      const results = args.statements.map((s) => {
        const r = run(s.sql, s.params);
        return { rows_affected: r.rowsAffected, last_insert_id: r.lastInsertId };
      });
      db.exec('COMMIT');
      return results;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  },
};
