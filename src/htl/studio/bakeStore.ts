// The production BakeKv: persistence/audioCache's STEM store, under the "bake:" key prefix.
//
// ★ WHY THIS STORE AND NOT A NEW ONE. audioCache's IndexedDB opener is hardened — open deadlines and
// the iOS hang handling in audioCacheHang.test.ts were learned the hard way — and it already exposes
// a generic key -> ArrayBuffer[] store. Reusing it needs no DB_VERSION bump and no schema migration,
// and bakes inherit that hardening instead of re-learning it.
//
// ★ WHY IT CANNOT COLLIDE. Stem keys are `${videoId}:${modelId}` (11-char YouTube ids) and the only
// bulk operation on the store is clearStemBlobsByPrefix("__win:" / a temp prefix) in separate.ts. A
// "bake:<sha256>" key matches neither. A bake is re-derivable cache: if the store is ever cleared,
// the cost is a re-bake, never a wrong sound.

import { deleteStemBlobs, getStemBlobs, putStemBlobs } from "../persistence";
import type { BakeKv } from "./bake";

export const idbBakeKv: BakeKv = {
  get: (key) => getStemBlobs(key),
  put: (key, channels) => putStemBlobs(key, channels),
  delete: (key) => deleteStemBlobs(key),
};
