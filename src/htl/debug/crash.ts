// Crash logs (operator, 2026-11-18: "make the flows and crash logs more accessible and part of the
// flow and routine of operation"). Until now an uncaught error only reached the flight-recorder
// ring, and the ring only reached anyone if the user pressed Send in Settings ▸ Debug — which a user
// whose app just broke rarely does. This sends them by itself, as kind='crash' bug reports the admin
// Bugs tab groups by signature.
//
// What it catches: uncaught errors, unhandled rejections, a worklet that died while running or never
// loaded (read off the ring: workletWatch / AudioEngine already record them), and a tab that went
// down while on screen (lifecycle.ts's verdict for the previous session, reported on this boot).
//
// What keeps it cheap and quiet:
//   • one report per SIGNATURE per page session (the same error in a render loop is one row),
//   • at most SESSION_CAP reports a session and DEVICE_DAY_CAP a day per device (localStorage),
//   • the server caps each signature at 50 a day across every device as well,
//   • messages and stacks are scrubbed (emails, query strings, long tokens) and capped; no account
//     is attached, no description from the user, the ring tail only (last RING_TAIL events),
//   • never in a dev build, and `localStorage['htl:crashlog'] = '0'` turns it off on a device.
import { dumpRing, onRingEvent } from "./trace";
import { lastExit } from "./lifecycle";
import { submitAutoReport, type AutoReportInput } from "./report";

export const SESSION_CAP = 5;
export const DEVICE_DAY_CAP = 10;
export const RING_TAIL = 60;
const BUDGET_KEY = "htl:crashlog:budget";
const OFF_KEY = "htl:crashlog";

/** Strip what could identify a person from an error message or stack: emails, query strings and
 *  fragments (tokens, invite codes), long opaque tokens, and our own origin (just noise). */
export function scrub(s: string, origin = ""): string {
  let out = s;
  if (origin) out = out.split(origin).join("");
  return out
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/([?#])[^\s"'\\):]*/g, "$1…")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<token>");
}

/** The file part of a stack frame, without the build hash Vite puts in a chunk name
 *  (index-B3x9Kq1a.js → index.js), so one bug keeps one signature across deploys. */
function frameFile(line: string): string | null {
  const m = line.match(/(?:\(|@|at\s)(?:[a-z-]+:\/\/[^/\s)]*)?([^\s()@]*?\.(?:m?js|ts|tsx))(?::\d+)*\)?\s*$/i);
  if (!m) return null;
  const base = m[1].split("/").pop() ?? m[1];
  return base.replace(/-[A-Za-z0-9_]{6,}(?=\.m?js$)/, "");
}

/** Normalise a message so values that vary per occurrence do not split one bug into many. */
function shape(msg: string): string {
  return msg
    .replace(/(["'`]).*?\1/g, "_")
    .replace(/0x[0-9a-f]+/gi, "N")
    .replace(/\d+(\.\d+)?/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** A stable signature for an error: its name, its message's shape and the files of its top three
 *  frames. Not line/column and not function names — minified names and offsets change on every
 *  build, and the admin wants to see ONE signature across the builds it affected. */
export function crashSignature(prefix: string, name: string, message: string, stack: string): string {
  const files = stack
    .split("\n")
    .map(frameFile)
    .filter((f): f is string => !!f)
    .slice(0, 3);
  return `${prefix}:${fnv1a(`${name}|${shape(message)}|${files.join(">")}`)}`;
}

/** Errors that carry no information or are not ours. */
export function isNoise(message: string, filename = ""): boolean {
  if (/^(chrome|moz|safari)(-web)?-extension:/.test(filename)) return true;
  if (/^Script error\.?$/.test(message)) return true; // cross-origin, no detail by design
  if (/ResizeObserver loop/.test(message)) return true; // benign, browser-reported
  if (/^AbortError\b|The (user|operation) aborted/.test(message)) return true; // a cancelled fetch
  return false;
}

export interface CrashDeps {
  send: (r: AutoReportInput) => unknown;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  now: () => number;
  ring: () => Array<Record<string, unknown>>;
  origin?: string;
}

export interface Caught {
  source: "error" | "rejection" | "worklet" | "tab";
  signature: string;
  name: string;
  message: string;
  stack?: string;
  extra?: Array<[string, string]>;
  events?: Array<Record<string, unknown>>;
}

/** The dedupe and the budget, separate from the browser hooks so both are testable. */
export class CrashReporter {
  private seen = new Set<string>();
  private sent = 0;
  constructor(private deps: CrashDeps) {}

  private budgetOk(): boolean {
    const st = this.deps.storage;
    if (!st) return true;
    const day = new Date(this.deps.now()).toISOString().slice(0, 10);
    try {
      const b = JSON.parse(st.getItem(BUDGET_KEY) || "null") as { day: string; n: number } | null;
      const n = b && b.day === day ? b.n : 0;
      if (n >= DEVICE_DAY_CAP) return false;
      st.setItem(BUDGET_KEY, JSON.stringify({ day, n: n + 1 }));
    } catch {
      /* storage blocked: the session cap still holds */
    }
    return true;
  }

  /** Report one failure, if it is new this session and the budgets allow. True if sent. */
  report(c: Caught): boolean {
    if (this.seen.has(c.signature)) return false;
    this.seen.add(c.signature);
    if (this.sent >= SESSION_CAP) return false;
    if (!this.budgetOk()) return false;
    this.sent++;
    const o = this.deps.origin ?? "";
    const message = scrub(c.message, o).slice(0, 500);
    const rows: Array<[string, string]> = [
      ["source", c.source],
      ["name", c.name],
      ["message", message],
      ...(c.extra ?? []).map(([k, v]): [string, string] => [k, scrub(v, o).slice(0, 500)]),
      ["stack", scrub(c.stack ?? "", o).slice(0, 4000)],
    ];
    this.deps.send({
      kind: "crash",
      signature: c.signature,
      description: `${c.name}: ${message}`.slice(0, 600),
      sections: [{ title: "Crash", rows }],
      events: (c.events ?? this.deps.ring()).slice(-RING_TAIL),
    });
    return true;
  }

  error(err: unknown, source: "error" | "rejection", filename = "", line = 0): boolean {
    const e = err instanceof Error ? err : null;
    const name = e?.name || (source === "rejection" ? "UnhandledRejection" : "Error");
    const message = e ? e.message : String(err ?? "");
    if (name === "AbortError" || isNoise(message, filename)) return false;
    const stack = e?.stack ?? (filename ? `at ${filename}:${line}` : "");
    return this.report({
      source,
      signature: crashSignature(source === "error" ? "err" : "rej", name, message, stack),
      name,
      message,
      stack,
      extra: filename ? [["at", `${filename}:${line}`]] : [],
    });
  }

  /** A ring event that means the audio graph broke without throwing anything a caller can catch. */
  ringEvent(e: Record<string, unknown>): boolean {
    if (e.ch === "worklet-dead") {
      const kind = String(e.kind ?? "?");
      return this.report({ source: "worklet", signature: `worklet-dead:${kind}`.slice(0, 64), name: "WorkletDead", message: `the ${kind} worklet processor threw and went silent`, extra: [["where", String(e.where ?? "")]] });
    }
    if (e.ch === "worklet-fail") {
      const name = String(e.name ?? "?");
      return this.report({ source: "worklet", signature: `worklet-fail:${name}`.slice(0, 64), name: "WorkletLoadFailed", message: `addModule failed for the ${name} worklet` });
    }
    return false;
  }
}

let installed: CrashReporter | null = null;

/** Wire the reporter to the page. Call once at boot, after initLifecycle(). */
export function installCrashReporter(): CrashReporter | null {
  if (installed || typeof window === "undefined" || typeof window.addEventListener !== "function") return installed;
  if (import.meta.env?.DEV) return null;
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
    if (storage.getItem(OFF_KEY) === "0") return null;
  } catch {
    storage = null;
  }
  const r = new CrashReporter({
    // A beat later, so the ring holds what happened right after the throw as well.
    send: (rep) => setTimeout(() => void submitAutoReport(rep), 1500),
    storage,
    now: () => Date.now(),
    ring: dumpRing,
    origin: location.origin,
  });
  installed = r;
  window.addEventListener("error", (e) => {
    try {
      r.error(e.error ?? e.message, "error", e.filename ?? "", e.lineno ?? 0);
    } catch {
      /* never let crash reporting crash */
    }
  });
  window.addEventListener("unhandledrejection", (e) => {
    try {
      r.error((e as PromiseRejectionEvent).reason, "rejection");
    } catch {
      /* ignore */
    }
  });
  onRingEvent((e) => r.ringEvent(e));
  // The previous session died on screen (OOM, renderer crash, iOS "a problem occurred"): it could
  // not report itself, so this boot does, with the last events it saved.
  const prev = lastExit();
  if (prev?.kind === "crash") {
    r.report({
      source: "tab",
      signature: "tab-crash",
      name: "TabCrash",
      message: `the previous session ended on screen without unloading, ${prev.uptimeS}s in`,
      extra: [["uptimeS", String(prev.uptimeS)], ["lastState", String(prev.lastState ?? "")]],
      events: prev.tail,
    });
  }
  return r;
}
