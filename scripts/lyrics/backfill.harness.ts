// Backfill pass 2, in the page: the app's OWN lyrics pipeline (resolveLyrics → the server lookup →
// the alignment worker → the pool POST), fed a vocal stem that is already shared in R2. Nothing is
// separated here: a track without a shared set is skipped by backfill.mjs before it gets this far.
//
// The deck is the one thing faked, and only the part lyrics ask of it: `vocalPcm(videoId)`, which
// the real Deck answers from its resident neural stem (channel 0). Here it is the shared vocal stem,
// decoded the way the app decodes a downloaded set (htl-Opus via WebCodecs, else WAV).
import { getLyricsDiag, resolveLyrics } from "../../src/htl/lyrics/client";
import type { LyricsLine, LyricsSource } from "../../src/htl/lyrics/types";
import { decodeStemOpus, isOpusStem } from "../../src/htl/stems/opus";

export interface BackfillJob {
  videoId: string;
  title?: string;
  duration?: number;
  /** Stem namespaces to try, in order (the model id first, then pre-rename legacy ids). */
  namespaces: string[];
  sampleRate?: number;
}
export interface BackfillResult {
  videoId: string;
  ns: string | null;
  outcome: "pooled" | "no-stem" | "no-words" | "not-pooled" | "error";
  shown: LyricsSource | null; // the last source the ribbon was handed
  lines: number;
  wordTimed: boolean;
  pooled: { model: string; ver: number } | null;
  offset: number | null;
  confidence: number | null;
  status: string | null; // the last status line the pipeline showed
  ms: number;
  error?: string;
}

async function vocalStem(videoId: string, namespaces: string[]): Promise<{ ns: string; bytes: ArrayBuffer } | null> {
  for (const ns of namespaces) {
    const m = await fetch(`/api/stems?v=${encodeURIComponent(videoId)}&model=${encodeURIComponent(ns)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!(m as { stems?: string[] } | null)?.stems?.includes("vocals")) continue;
    const r = await fetch(`/api/stems?v=${encodeURIComponent(videoId)}&model=${encodeURIComponent(ns)}&s=vocals`);
    if (r.ok) return { ns, bytes: await r.arrayBuffer() };
  }
  return null;
}

async function pooledRow(videoId: string): Promise<{ model: string; ver: number } | null> {
  const j = await fetch(`/api/lyrics?v=${encodeURIComponent(videoId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const t = (j as { transcript?: { model: string; ver: number } | null } | null)?.transcript;
  return t ? { model: t.model, ver: t.ver } : null;
}

async function run(job: BackfillJob): Promise<BackfillResult> {
  const t0 = Date.now();
  const sampleRate = job.sampleRate ?? 48000;
  const out: BackfillResult = { videoId: job.videoId, ns: null, outcome: "error", shown: null, lines: 0, wordTimed: false, pooled: null, offset: null, confidence: null, status: null, ms: 0 };
  try {
    const stem = await vocalStem(job.videoId, job.namespaces);
    if (!stem) {
      out.outcome = "no-stem";
      return out;
    }
    out.ns = stem.ns;
    const ctx = new OfflineAudioContext(1, 1, sampleRate);
    const buf = isOpusStem(stem.bytes) ? await decodeStemOpus(ctx, stem.bytes) : await ctx.decodeAudioData(stem.bytes);
    const pcm = buf.getChannelData(0);
    const deck = { duration: buf.duration, vocalPcm: async (v: string) => (v === job.videoId ? pcm : null) };
    let last: LyricsLine[] = [];
    await resolveLyrics({
      videoId: job.videoId,
      deck: deck as never,
      trackTitle: job.title,
      duration: job.duration || buf.duration,
      enabled: true,
      stemsEnabled: true,
      stemsComing: () => true, // the stem is right here; the first tick takes it
      canSeparate: true,
      sampleRate,
      stale: () => false,
      onCues: (lines, source) => {
        last = lines;
        out.shown = source;
      },
      onStatus: (m) => {
        if (m) out.status = m;
      },
    });
    out.lines = last.length;
    out.wordTimed = last.some((l) => l.words?.length);
    const d = getLyricsDiag(job.videoId);
    if (d && d.onsets) {
      out.offset = d.offset;
      out.confidence = d.confidence;
    }
    if (!(out.shown === "aligned" || out.shown === "estimated")) {
      out.outcome = "no-words";
      return out;
    }
    // The contribution is fire-and-forget in the app; wait for it to land.
    for (let i = 0; i < 40; i++) {
      out.pooled = await pooledRow(job.videoId);
      if (out.pooled && (out.pooled.model === "aligned" || out.pooled.model === "estimated")) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    out.outcome = out.pooled && (out.pooled.model === "aligned" || out.pooled.model === "estimated") ? "pooled" : "not-pooled";
    return out;
  } catch (e) {
    out.error = String((e as Error)?.message ?? e).slice(0, 200);
    return out;
  } finally {
    out.ms = Date.now() - t0;
  }
}

(globalThis as unknown as { lyricsBackfill: typeof run }).lyricsBackfill = run;
