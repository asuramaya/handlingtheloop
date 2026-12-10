/* tslint:disable */
/* eslint-disable */

/**
 * AcoustID-compatible Chromaprint fingerprint (compressed, URL-safe base64, no pad)
 * of interleaved i16 PCM. Returns null on too-short/failed input.
 */
export function fingerprint(samples: Int16Array, sample_rate: number, channels: number): string | undefined;

/**
 * The server's own fingerprint of an encoded file (MP4/AAC): decode the first `max_seconds`,
 * downmix, fingerprint. Null when the file cannot be decoded or is under 10 s — the caller then
 * identifies from the catalogues alone, never from a client's fingerprint.
 */
export function fingerprint_encoded(bytes: Uint8Array, max_seconds: number): string | undefined;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly fingerprint: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly fingerprint_encoded: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
