// Run-once guards for the schema "ensure" helpers. They mirror the migrations at runtime (CREATE IF
// NOT EXISTS, ALTER ... ADD COLUMN that fails harmlessly when it exists), which is cheap once and
// wasteful on every request: /api/usage and /api/identify are hot paths, and each ensure is several
// D1 round trips. Keyed per database binding, so a worker isolate pays once and a test's fresh
// in-memory database still gets its schema.
const done = new WeakMap<object, Set<string>>();

/** True if `key` already ran for this database (and marks it as run otherwise). */
export function onceFor(db: object, key: string): boolean {
  let s = done.get(db);
  if (!s) done.set(db, (s = new Set()));
  if (s.has(key)) return true;
  s.add(key);
  return false;
}
