// A stand-in for Cloudflare D1 in Node tests: the same calls the Worker uses (prepare, bind,
// all, run, first, batch) on a real SQLite database in memory. D1 itself runs SQLite too;
// the same schema and statements were also checked in Miniflare (VALIDATION.md). With
// { empty: true } the tables are left for the Worker to make, as on a new database.
import { DatabaseSync } from "node:sqlite";
import { SCHEMA } from "../workers/translation/worker.js";

export function createLedger({ empty = false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  if (!empty) for (const sql of SCHEMA) sqlite.exec(sql);
  const ledger = {
    sqlite,
    broken: false, // when true, every call fails like an unreachable database
    prepare(sql) {
      const statement = (args) => ({
        bind: (...values) => statement(values),
        async all() {
          if (ledger.broken) throw new Error("D1_ERROR: unavailable");
          const results = sqlite.prepare(sql).all(...args).map((row) => ({ ...row }));
          return { success: true, results, meta: {} };
        },
        async run() {
          if (ledger.broken) throw new Error("D1_ERROR: unavailable");
          const info = sqlite.prepare(sql).run(...args);
          return { success: true, results: [], meta: { changes: Number(info.changes) } };
        },
        async first() {
          if (ledger.broken) throw new Error("D1_ERROR: unavailable");
          const row = sqlite.prepare(sql).get(...args);
          return row ? { ...row } : null;
        },
        sql, args,
      });
      return statement([]);
    },
    async batch(statements) {
      if (ledger.broken) throw new Error("D1_ERROR: unavailable");
      sqlite.exec("BEGIN");
      try {
        const out = statements.map((s) => ({ success: true, meta: { changes: Number(sqlite.prepare(s.sql).run(...s.args).changes) } }));
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    rows: (sql, ...args) => sqlite.prepare(sql).all(...args).map((row) => ({ ...row })),
  };
  return ledger;
}
