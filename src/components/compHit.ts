// ONE HIT THROUGH THE COMPRESSOR — the path a single drum-like hit takes across the transfer curve,
// for CompViz to draw as a texture over the curve (operator, 2026-11-30: of the time section, "how
// about just sliders/handles no curve, what if it alters the main curve next to it instead", then
// "always but with a different pattern or texture more subtle so its obvious how they interact").
//
// The transfer curve says how far a level is pulled down, not how fast. How fast is the PATH a hit
// takes: with a slow attack its peak rides above the curve (the transient gets through); with a
// slow release the way back down runs below it (the gain is still held down: pumping); lookahead
// pulls the leading edge onto the curve. This runs a test hit through the same gain computer and
// the same ballistics the worklet runs (compWorklet.ts process(): the per-mode attack caps, the
// GLUE/OPTO program releases, LIMIT's release floor, the detector seeing `lookahead` ms ahead), and
// returns points at LOG-SPACED moments — so where the gain moves fast the points spread apart and
// where it moves slowly they bunch up. The spacing is the time.
//
// Not modelled, on purpose: the detector's own smoothing (RMS/peak per mode) and the sidechain
// filter — the test hit is its own detector signal. The picture is the ballistics, not the detector.

export interface HitParams {
  mode: number; // 0 GLUE, 1 FET, 2 OPTO, 3 LIMIT
  attack: number; // ms, the setting
  release: number; // ms, the setting
  look: number; // ms
  auto: boolean;
}
export interface HitDot {
  t: number; // ms from the hit's start (negative: before it, while lookahead is acting)
  inDb: number;
  outDb: number;
  // which ballistics are acting at that moment: the detector is ahead of the hit (`lead`), the
  // gain is coming down (`attack`), or going back up (`release`)
  phase: "lead" | "attack" | "release";
}

// The test hit, in dB: up from the floor in half a millisecond, held 30 ms, then dying away at
// 72 dB/s (an exponential amplitude decay with a 120 ms time constant) back to the floor.
export const HIT_FLOOR = -48;
export const HIT_PEAK = 3;
const RISE = 0.5,
  HOLD = 30,
  DECAY = 0.072; // dB per ms
export const HIT_END = 1600; // ms: long enough for the slowest release to come back
export function hitInput(t: number): number {
  if (t < 0) return HIT_FLOOR;
  if (t < RISE) return HIT_FLOOR + (HIT_PEAK - HIT_FLOOR) * (t / RISE);
  if (t < RISE + HOLD) return HIT_PEAK;
  return Math.max(HIT_FLOOR, HIT_PEAK - (t - RISE - HOLD) * DECAY);
}

/** `gainOf(inDb)` is the static output for an input (the curve CompViz draws), so the target gain
 *  reduction is gainOf(x) - x. Passed in, so this module does not import the component. */
export function simulateHit(gainOf: (inDb: number) => number, p: HitParams, spacing = 1.25): HitDot[] {
  // compWorklet: FET caps the attack at 0.8 ms, LIMIT at 0.5; OPTO fixes it at 10.
  const atk = p.mode === 1 ? Math.min(p.attack, 0.8) : p.mode === 2 ? 10 : p.mode === 3 ? Math.min(p.attack, 0.5) : p.attack;
  const t0 = -p.look;
  const dots: HitDot[] = [];
  let env = 0; // gain reduction, dB (≤ 0), as the worklet's envDb
  let optoSlow = 0;
  let t = t0 - 0.5;
  let nextDot = t0;
  let k = 0;
  while (t < HIT_END) {
    // finer steps near the start, where the fast things happen
    const dt = Math.max(0.005, Math.min(1, (t - t0 + 0.5) * 0.01));
    const det = hitInput(t + p.look); // the detector hears the hit `look` ms early
    const target = Math.min(0, gainOf(det) - det);
    let rel = p.release;
    if (p.mode === 0 && p.auto) rel = p.release * (0.48 + 3.6 * Math.min(1, Math.abs(env) / 10));
    else if (p.mode === 2) {
      // the worklet's 0.00002-per-sample at 48 kHz: a ~1.04 s time constant
      optoSlow += (Math.abs(env) - optoSlow) * (1 - Math.exp(-dt / 1041.7));
      rel = p.release * (0.1 + 4 * Math.min(1, optoSlow / 6));
    } else if (p.mode === 3) rel = Math.max(p.release, 50);
    const attacking = target < env;
    const tau = Math.max(1e-3, attacking ? atk : rel);
    env = target + (env - target) * Math.exp(-dt / tau);
    t += dt;
    if (t >= nextDot) {
      const x = hitInput(t);
      dots.push({ t, inDb: x, outDb: x + env, phase: t < 0 ? "lead" : attacking ? "attack" : "release" });
      k += 1;
      nextDot = t0 + 0.01 * spacing ** k; // log-spaced (CompViz asks for a finer step, to draw a line)
    }
  }
  return dots;
}
