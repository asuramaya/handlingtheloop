// STRUCTURE LAB — run the app's own analyser (analysis/analyze.ts → beats.ts → structure.ts) offline on
// decoded tracks, to see which get phrases and which don't, and why.
//
//   npx tsx scripts/structurelab/run.ts <pcm dir>
//
// <pcm dir> holds <videoId>.f32 (raw stereo float32le @ 44.1 kHz, interleaved) and manifest.json
// ([{id, kind, title}]). Prints one line per track: sections found, their letters, their bar lengths.
import { readFileSync } from "node:fs";
import { load as loadFrom } from "./lib";
import { join } from "node:path";
import { detectBeatgrid } from "../../src/htl/analysis/analyze";

const dir = process.argv[2];
const only = process.argv[3];
const man: { id: string; kind: string; title: string }[] = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const load = (id: string) => loadFrom(dir, id);


let got = { bad: 0, ok: 0 };
for (const m of man) {
  if (only && m.id !== only) continue;
  const g = detectBeatgrid(load(m.id));
  const ph = g?.phrases ? Array.from(g.phrases) : [];
  const barS = g ? (60 / g.bpm) * (g.beatsPerBar ?? 4) : 0;
  const lens = ph.map((t, i) => Math.round(((ph[i + 1] ?? (g?.lastSound ?? t)) - t) / barS));
  if (ph.length) got[m.kind as "bad" | "ok"]++;
  console.log(`${m.kind.padEnd(3)} ${m.id}  bpm ${g?.bpm.toFixed(1)}  sections ${String(ph.length).padStart(2)}  ${(g?.phraseLabels ?? []).join("")}  [${lens.join(" ")}]  ${m.title.slice(0, 50)}`);
}
console.log(`phrases found: ${got.bad}/${man.filter((m) => m.kind === "bad").length} of the failing, ${got.ok}/${man.filter((m) => m.kind === "ok").length} of the control`);
