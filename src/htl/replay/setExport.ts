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
  rec.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  rec.start(5000); // a chunk every 5 s: the encoded file builds up as it goes
  const type = rec.mimeType || fmt?.mime || "audio/webm";
  return {
    ext: fmt?.ext ?? (type.includes("mp4") ? "m4a" : "webm"),
    finish: () =>
      new Promise((resolve) => {
        if (rec.state === "inactive") return resolve(chunks.length ? new Blob(chunks, { type }) : null);
        rec.onstop = () => resolve(chunks.length ? new Blob(chunks, { type }) : null);
        rec.stop();
      }),
    pause: () => {
      if (rec.state === "recording") rec.pause();
    },
    resume: () => {
      if (rec.state === "paused") rec.resume();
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
