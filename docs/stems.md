# Stems — the shipped pipeline

Separating a track into **drums / bass / vocals / instruments** in the browser, and
sharing the result so nobody pays for it twice.

> Not to be confused with [engine-stem-paging.md](./engine-stem-paging.md), which is
> a **design that is mostly not built** (a sliding-window OPFS pager). Verified
> 2026-12-07: there is no pager and no SAB ring in `src/htl/stems` or `src/htl/audio`.
> Its two cheap steps did ship (the streaming int16 pack and the mobile byte
> seatbelt), and that file's status header records them. This file describes what
> actually runs.

## The economics, which drive every decision

Separation is expensive and its output is **identical for everyone**. So:

```
want stems?  →  R2 has them?  ── yes ──▶ download (any device, including phones)
                    │ no
                    ▼
             canSeparate()?  ── no ──▶ you don't get stems here, and that is fine
                    │ yes
                    ▼
             separate locally → upload to R2 → everyone after you downloads
```

Before the R2 probe, each device checks its **own IndexedDB copy** (keyed
`videoId:model`), so a refresh decodes from disk and works offline. A partial or
undecodable local set is evicted and logged (`stems.local-evict`), so it is not
re-read on every refresh.

**Phones never separate.** `canSeparate()` gates every entry point: separation is
Chromium + WebGPU only, on a non-mobile UA with at least 4 cores and 4 GB
`deviceMemory`. A phone is a *consumer* of the pool, never a producer, and the UI
never offers it a button it cannot honour.

**In a session, one device separates.** `loadStems` enforces a separation authority
that **denies until the app registers one** (`setSeparationAuthority`, called in
App's first render). The predicate is `maySeparate` in `App.tsx`: a solo rig, or a
connected device with nobody else joined, may separate; the room's anchor may
separate; a public listener never may; any other participant defers. A controlling
remote that cannot get the stems sends `reqStems` and the host separates them.
Concurrent requests for the same (track, model) share one in-flight job
(`inflight` in `index.ts`).

## What runs where

| | |
|---|---|
| `index.ts` | the cache-first flow (local IndexedDB → R2 → separate), `canSeparate()`, the separation-authority gate, in-flight dedupe, the R2 round trip |
| `separate.ts` | main-thread orchestrator: resample the mix to the model's 44.1 kHz, ship PCM to the worker, resample the returned stems back to the deck's rate so they line up **sample-for-sample** with the mix buffer |
| `separator.worker.ts` | the heavy lane — JS STFT → the Demucs core on onnxruntime-web (WebGPU EP, wasm per-op fallback) → JS iSTFT |
| `models.ts` | the model registry: `off` ("Single", the default — no separation, plain mix) and `htdemucs` (~170 MB fp32 core on HuggingFace). `LEGACY_STEM_IDS` maps the pre-rename `htdemucs-onnx` so older caches still resolve. Also the WebGPU probe and the GPU crash guard |
| `modelCache.ts` | keeps the weights in the Cache API (`htl-models-v1`) under the unsigned HF URL; the browser HTTP cache never hits because HF redirects to a fresh signed URL each time |
| `gpuQueue.ts` | app-wide GPU serializer, plus the AUTO "quiet window" hold |
| `opus.ts` | WebCodecs Opus encode/decode with a self-describing `HTO1` header (stored at 48 kHz); WAV fallback |
| `opus.worker.ts` / `opusWorker.ts` | Opus decode off the main thread |
| `stemPack.ts` | streaming int16 packer + level-0 waveform envelope, used in the decode worker on mobile |
| `trace.ts` | crash breadcrumbs (synchronous localStorage writes that survive a tab kill) |
| `fft.ts` | the shared FFT (the analysis chain uses it too) |

**Demucs is the sole engine.** An ONNX/Open-Unmix alternative existed and was
removed (−2260 lines); the ids were renamed at that point, which is what
`LEGACY_STEM_IDS` exists to survive. The fp16 core was dropped the same day
(2026-07-15): one engine, one precision, one cache namespace.

## Three constraints worth knowing before you touch it

**① The GPU is shared with the compositor.** Two heavy WebGPU jobs at once — two
decks separating, or a StrictMode double-fire — thrash occupancy and starve the
browser's own painting, so the deck and waveform stutter. Everything funnels
through **one queue, one heavy job at a time**: jobs finish faster in aggregate
*and* the UI stays smooth. The CPU STFT that builds the waveform pyramid and the
beatgrid is deliberately **not** on this queue — it is a different resource.
While AUTO runs a transition it raises a **hold** (a counter): no new job starts,
and the worker pauses between segments. A job already running is never cut off.

**② Leave cores for audio.** The wasm SIMD thread count is `min(cores − 2, 6)`, so a separation never saturates the CPU and stutters playback.
Playback and controls stay primary; the separation just takes a little longer.
Threads need cross-origin isolation (`SharedArrayBuffer`) — without COI, ORT is
single-threaded anyway, which is why separation is off over plain-HTTP LAN dev
while everything else still works.

**③ iOS on-device GPU is disabled, and the reason is not ours to fix.** Real
iPhone 17 Pro Max / Safari crash-and-reloads the tab on the ORT 1.27 asyncify
build, for every model tried (WebKit #304810 — Asyncify + JSC OMG-JIT). A 2026-08-23
experiment betting the crash was JSEP-specific was disproven on hardware. Only the
**JSPI** build removes the trigger by construction, and that needs iOS 27. Revisit
then, not before. iOS still plays stems separated elsewhere — which is the design,
not a workaround. (`mobileGpuEligible()` returns `false`; as of 2026-12-07 it has not
been revisited.)

**④ A crash is a question at reload, not a silent switch-off.** GPU work arms a
localStorage flag and disarms it afterwards. If a page load finds it still armed,
GPU separation is blocked and App asks on every load while the block stands
(`App/crashPrompt.ts`, 2026-11-01). The user's model setting is no longer changed.

## After separation

The deck's one stretch worklet (`stretchWorklet.ts`) holds the four stems in place
of the mix and runs **one** WSOLA search on their gain-weighted sum, applying the
same offset to all four, so they stay sample-locked. Every device renders its own
stems (a phone does its own DSP on downloaded PCM), and each stem can be claimed by
a different FX **chain** — see [fx-rack.md](./fx-rack.md). On mobile the PCM is
packed to int16 (frame by frame inside the decode worker for Opus stems), and a
**600 MB combined byte budget** across both decks (`MOBILE_STEM_BYTE_BUDGET` in
`useStemPipeline.ts`) declines a second long set to the plain mix instead of letting
the tab die.

## Pooling

Stems live in R2 only, at `s/<model>/<videoId>/<stem>`
(`worker/routes/community.ts`, `/api/stems`; `server/api.ts` serves a disk-backed
`.stem-cache` in plain Vite dev). Unlike analysis and lyrics, **there is no D1 row
and no version field**: the model id *is* the namespace, so a new model means a new
id. The manifest is four HEADs. A PUT is rate-limited, capped at 160 MB
(`MAX_STEM_BYTES`), and refused unless the bytes sniff as audio. GET serves a fixed
opaque content type as an attachment. Writers prefer Opus (about 12× smaller than
WAV) and fall back to WAV for each stem separately. The Library/Search "has stems"
badge comes from a keyspace walk (`stemCachedIds`, memoised for 60 s per isolate).
