import { readFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import pg from "pg";
import { PGlite } from "@electric-sql/pglite";
import { config } from "./config.ts";

export type Row = Record<string, any>;
export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Real Postgres when DATABASE_URL is set, embedded Postgres (PGlite) otherwise. Same SQL for both. */
export async function openDb(target: { url?: string; dir?: string } = {}): Promise<Db> {
  const db = target.url ? openPg(target.url) : await openPglite(target.dir);
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  for (const statement of schema.replace(/--.*$/gm, "").split(";")) {
    if (statement.trim()) await db.query(statement);
  }
  return db;
}

function openPg(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 }); // TLS follows sslmode in the URL
  pool.on("error", (error) => console.error("idle postgres client:", error.message));
  pool.on("connect", (client) => client.on("error", () => {})); // a connection lost mid-transaction fails that query, not the whole process
  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows as any,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({ query: async (sql, params) => (await client.query(sql, params)).rows as any });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function openPglite(dir?: string): Promise<Db> {
  if (dir) mkdirSync(dir, { recursive: true });
  const lite = await PGlite.create(dir ? { dataDir: dir } : {});
  return {
    query: async (sql, params) => (await lite.query(sql, params)).rows as any,
    tx: (fn) =>
      lite.transaction((t) => fn({ query: async (sql, params) => (await t.query(sql, params)).rows as any })) as any,
    close: () => lite.close(),
  };
}

export const openDefaultDb = () => openDb({ url: config.databaseUrl, dir: config.dataDir });
