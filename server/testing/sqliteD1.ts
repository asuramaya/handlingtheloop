// Test-only: a D1Database over node:sqlite (what D1 is), with the schema built from the migration
// files themselves, plus a tiny in-memory R2. Lets route and SQL tests run the real statements.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "../db/core";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);

/** A fresh in-memory database with every migration applied (or just the named ones). */
export function sqliteD1(only?: string[]): D1Database & { raw: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  const files = (only ?? readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort().map((f) => f.replace(/\.sql$/, "")));
  for (const m of files) db.exec(readFileSync(new URL(`${m}.sql`, MIGRATIONS), "utf8"));
  const plain = (r: unknown) => (r ? { ...(r as object) } : null);
  return {
    raw: db,
    prepare(sql: string) {
      let vals: unknown[] = [];
      const stmt = {
        bind(...v: unknown[]) {
          vals = v.map((x) => (typeof x === "boolean" ? (x ? 1 : 0) : x === undefined ? null : x));
          return stmt;
        },
        async first<T>() {
          return plain(db.prepare(sql).get(...(vals as never[]))) as T | null;
        },
        async all<T>() {
          return { results: db.prepare(sql).all(...(vals as never[])).map((r) => plain(r)) as T[], success: true };
        },
        async run() {
          const r = db.prepare(sql).run(...(vals as never[]));
          return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
        },
      };
      return stmt;
    },
  };
}

/** An in-memory R2 bucket with the subset of the API the server uses. */
export function memoryR2() {
  const objects = new Map<string, { body: string | ArrayBuffer | Uint8Array; size: number; customMetadata?: Record<string, string> }>();
  return {
    objects,
    async get(key: string) {
      const o = objects.get(key);
      if (!o) return null;
      const text = typeof o.body === "string" ? o.body : new TextDecoder().decode(o.body as ArrayBuffer);
      return { text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer, size: o.size, customMetadata: o.customMetadata };
    },
    async put(key: string, body: string | ArrayBuffer | Uint8Array, opts?: { customMetadata?: Record<string, string> }) {
      const size = typeof body === "string" ? new TextEncoder().encode(body).byteLength : (body as ArrayBuffer).byteLength;
      objects.set(key, { body, size, customMetadata: opts?.customMetadata });
      return {};
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list(o: { prefix?: string; limit?: number; cursor?: string } = {}) {
      const keys = [...objects.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).sort();
      return { objects: keys.map((key) => ({ key, size: objects.get(key)!.size, customMetadata: objects.get(key)!.customMetadata })), truncated: false };
    },
  };
}

/** Insert a user row with its NOT NULL columns filled (plus any of `extra`). */
export function addUser(db: DatabaseSync, id: string, extra: Record<string, string | number> = {}): void {
  const cols = { id, email: `${id}@x`, created_at: Date.now(), last_login: Date.now(), ...extra };
  const keys = Object.keys(cols);
  db.prepare(`INSERT INTO users (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(Object.values(cols) as never[]));
}
