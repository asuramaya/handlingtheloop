// A set's owner takes their set home as audio. The set is a recipe (commands, not sound), so the
// file is made the only way that is faithful to it: replay the set on this device and record what
// comes out of the master, in real time (operator, 2026-12-17: "record the set should be exportable
// to the maker of the set"). An offline render of a recipe would be a second engine; this is the
// one the listeners hear.
//
// ★ COMPRESSED, IN CHUNKS. A set runs for an hour; as raw PCM that is ~700 MB held in the tab. The
// recorder encodes as it goes (Opus where the browser has it, AAC on Safari) and hands over a chunk
// every few seconds, so the tab holds the encoded file only (~115 MB an hour at 256 kbps).

/** Encoded formats in preference order, with the file extension each produces. */
export const EXPORT_FORMATS = [
  { mime: "audio/webm;codecs=opus", ext: "webm" },
  { mime: "audio/ogg;codecs=opus", ext: "ogg" },
  { mime: "audio/mp4;codecs=mp4a.40.2", ext: "m4a" },
  { mime: "audio/mp4", ext: "m4a" },
] as const;
export const EXPORT_BITRATE = 256_000;

/** The first export format this browser can record, or null when it can record none. */
export function pickExportFormat(isTypeSupported?: (t: string) => boolean): { mime: string; ext: string } | null {
  if (typeof isTypeSupported !== "function") return null;
  for (const f of EXPORT_FORMATS) {
    try {
      if (isTypeSupported(f.mime)) return f;
    } catch {
      /* an unknown type is a "no" */
    }
  }
  return null;
}

/** A file name from the set's title: what the owner called it, safe on every filesystem. */
export function exportFileName(title: string, ext: string): string {
  const base = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${base || "set"}.${ext}`;
}

export interface SetRecording {
  /** Stop and hand back the file (null when nothing was captured). */
  finish: () => Promise<Blob | null>;
  /** Stop and throw the recording away. */
  cancel: () => void;
  /** Hold / continue (the set was paused / resumed): a pause leaves no silence in the file. */
  pause: () => void;
  resume: () => void;
  ext: string;
}

/** Start recording a stream. Null when the browser cannot record audio at all. */
export function recordStream(stream: MediaStream): SetRecording | null {
  if (typeof MediaRecorder === "undefined") return null;
  const fmt = pickExportFormat((t) => MediaRecorder.isTypeSupported(t));
  let rec: MediaRecorder;
  try {
    rec = fmt ? new MediaRecorder(stream, { mimeType: fmt.mime, audioBitsPerSecond: EXPORT_BITRATE }) : new MediaRecorder(stream);
  } catch {
    return null;
  }
  const chunks: Blob[] = [];
  // How long the file is: recording time, not counting pauses (it becomes the WebM's Duration).
  let activeMs = 0;
  let since: number | null = performance.now();
  const lap = () => {
    if (since != null) activeMs += performance.now() - since;
    since = null;
  };
  const done = (): Promise<Blob | null> => {
    lap();
    return chunks.length ? withDuration(new Blob(chunks, { type }), activeMs) : Promise.resolve(null);
  };
  rec.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  rec.start(5000); // a chunk every 5 s: the encoded file builds up as it goes
  const type = rec.mimeType || fmt?.mime || "audio/webm";
  return {
    ext: fmt?.ext ?? (type.includes("mp4") ? "m4a" : "webm"),
    finish: () =>
      new Promise((resolve) => {
        if (rec.state === "inactive") return void done().then(resolve);
        rec.onstop = () => void done().then(resolve);
        rec.stop();
      }),
    pause: () => {
      if (rec.state === "recording") {
        rec.pause();
        lap();
      }
    },
    resume: () => {
      if (rec.state === "paused") {
        rec.resume();
        since = performance.now();
      }
    },
    cancel: () => {
      rec.ondataavailable = null;
      if (rec.state !== "inactive") rec.stop();
      chunks.length = 0;
    },
  };
}

/** Hand a finished file to the browser as a download. Local only: nothing is uploaded. */
export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ── WebM duration ──────────────────────────────────────────────────────────────────────────────
// ★ A BROWSER'S WEBM HAS NO LENGTH. MediaRecorder streams the file, so it never goes back to write
// the Segment's Duration: players then show no length and many can't seek it (seen 2026-12-17:
// ffprobe "duration=N/A" on an exported set). The Info element sits in the first few hundred bytes,
// so the fix is to add a Duration child to it and rewrite its size; the Segment's own size is
// "unknown" in a streamed file, so growing Info by 11 bytes moves nothing that is indexed.

const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;

/** An EBML variable-length integer at `at`: its value and byte width (null past the end / invalid). */
function readVint(b: Uint8Array, at: number, keepMarker: boolean): { value: number; width: number } | null {
  if (at >= b.length) return null;
  const first = b[at];
  let width = 1;
  while (width <= 8 && !(first & (0x80 >> (width - 1)))) width++;
  if (width > 8 || at + width > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> width);
  for (let i = 1; i < width; i++) value = value * 256 + b[at + i];
  return { value, width };
}

function readUint(b: Uint8Array, at: number, len: number): number {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + b[at + i];
  return v;
}

/** The head of a WebM file with a Duration written into its Info, and where in the original that
 *  patched head ends (the rest of the file follows unchanged). Null when the bytes are not a
 *  streamed WebM we understand, or when it already has a duration: then leave the file alone. */
export function patchWebmDuration(head: Uint8Array, durationMs: number): { head: Uint8Array<ArrayBuffer>; resumeAt: number } | null {
  // EBML header, then the Segment.
  const ebmlId = readVint(head, 0, true);
  const ebmlSize = ebmlId && readVint(head, ebmlId.width, false);
  if (!ebmlId || !ebmlSize || ebmlId.value !== 0x1a45dfa3) return null;
  let at = ebmlId.width + ebmlSize.width + ebmlSize.value;
  const segId = readVint(head, at, true);
  const segSize = segId && readVint(head, at + segId.width, false);
  if (!segId || !segSize || segId.value !== ID_SEGMENT) return null;
  at += segId.width + segSize.width;
  // The Segment's children, up to Info.
  while (at < head.length) {
    const id = readVint(head, at, true);
    const size = id && readVint(head, at + id.width, false);
    if (!id || !size) return null;
    const dataAt = at + id.width + size.width;
    const end = dataAt + size.value;
    if (id.value !== ID_INFO) {
      at = end;
      continue;
    }
    if (end > head.length) return null;
    let scale = 1_000_000; // ns per timecode unit (the WebM default)
    for (let c = dataAt; c < end; ) {
      const cid = readVint(head, c, true);
      const csize = cid && readVint(head, c + cid.width, false);
      if (!cid || !csize) return null;
      const cdata = c + cid.width + csize.width;
      if (cid.value === ID_DURATION) return null; // already has one
      if (cid.value === ID_TIMECODE_SCALE) scale = readUint(head, cdata, csize.value) || scale;
      c = cdata + csize.value;
    }
    // Duration: float64, in timecode units.
    const dur = new Uint8Array(11);
    dur.set([0x44, 0x89, 0x88]);
    new DataView(dur.buffer).setFloat64(3, (durationMs * 1_000_000) / scale);
    const payload = size.value + dur.length;
    // Info's id, then its new size as an 8-byte vint (always wide enough), then old payload + Duration.
    const out = new Uint8Array(dataAt - size.width + 8 + payload);
    out.set(head.subarray(0, at + id.width), 0);
    let o = at + id.width;
    out[o] = 0x01;
    for (let i = 7, v = payload; i >= 1; i--, v = Math.floor(v / 256)) out[o + i] = v & 0xff;
    o += 8;
    out.set(head.subarray(dataAt, end), o);
    out.set(dur, o + size.value);
    return { head: out, resumeAt: end };
  }
  return null;
}

/** The file with its duration written in (WebM only; anything else comes back as it was). */
export async function withDuration(blob: Blob, durationMs: number): Promise<Blob> {
  if (!blob.type.includes("webm") || !(durationMs > 0)) return blob;
  const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
  const p = patchWebmDuration(head, durationMs);
  return p ? new Blob([p.head, blob.slice(p.resumeAt)], { type: blob.type }) : blob;
}
