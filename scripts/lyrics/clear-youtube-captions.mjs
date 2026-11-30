#!/usr/bin/env node
// CLEAR THE POOLED YOUTUBE CAPTIONS (operator, 2026-11-19: "clear them out and take out youtube
// lyrics"). YouTube captions are no longer a lyrics source: nothing reads or writes the D1
// `captions` table any more (see migrations/0007_captions.sql — the table and its migration STAY as
// schema). This empties it, and removes any `lyrics` pool row whose model is not LRCLIB-derived
// (aligned / estimated / lrclib; there were 0 such rows on 2026-11-19, the read side ignores them
// anyway — counted here so the operator sees it).
//
// FOR THE OPERATOR TO RUN. It shells out to wrangler against the configured D1 (htl-db).
//   node scripts/lyrics/clear-youtube-captions.mjs --dry-run            # production, counts only (read-only)
//   node scripts/lyrics/clear-youtube-captions.mjs --execute            # production, deletes
//   add --local (and --persist-to <dir>) to point at a local wrangler state instead of --remote.
// With neither --dry-run nor --execute it prints this help and does nothing.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const has = (k) => process.argv.includes(`--${k}`);
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const DB = arg("db", "htl-db");
const dry = has("dry-run");
const exec = has("execute");
if (dry === exec) {
  console.log("usage: node scripts/lyrics/clear-youtube-captions.mjs (--dry-run | --execute) [--local [--persist-to dir]] [--db htl-db]");
  process.exit(dry && exec ? 2 : 0);
}
const where = has("local") ? ["--local", ...(arg("persist-to") ? ["--persist-to", arg("persist-to")] : [])] : ["--remote"];
const POOL_MODELS = "('aligned','estimated','lrclib')";

function d1(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, ...where, "--json", "--command", sql], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return JSON.parse(out.slice(out.indexOf("[")));
}

const count = () =>
  d1(`SELECT (SELECT COUNT(*) FROM captions) AS captions, (SELECT COUNT(*) FROM lyrics WHERE model NOT IN ${POOL_MODELS}) AS non_lrclib_lyrics`)[0].results[0];

const before = count();
console.log(`${DB} (${where.join(" ")}): ${before.captions} pooled YouTube caption rows; ${before.non_lrclib_lyrics} lyrics rows with a non-LRCLIB model`);
if (dry) {
  console.log("--dry-run: nothing deleted. Re-run with --execute to delete them.");
  process.exit(0);
}
d1(`DELETE FROM captions; DELETE FROM lyrics WHERE model NOT IN ${POOL_MODELS};`);
const after = count();
console.log(`deleted. now: ${after.captions} caption rows, ${after.non_lrclib_lyrics} non-LRCLIB lyrics rows (schema kept).`);
