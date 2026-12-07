// Shared by the structure lab scripts: load a decoded track (raw stereo float32le @ 44.1 kHz).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AudioLike } from "../../src/htl/analysis/analyze";

export const SR = 44100;

export function load(dir: string, id: string): AudioLike {
  const buf = readFileSync(join(dir, `${id}.f32`));
  const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength >> 2);
  const n = all.length >> 1;
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    l[i] = all[2 * i];
    r[i] = all[2 * i + 1];
  }
  return { sampleRate: SR, length: n, numberOfChannels: 2, getChannelData: (c) => (c ? r : l) };
}
