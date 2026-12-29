import { describe, expect, it } from "vitest";
import { createSongClock, play } from "../clock/songClock";
import { TakeLooper } from "./takeLooper";
import { MAX_TAKE_EVENTS, decodeRepeat, decodeTakeOp, encodeRepeat, encodeTakeOp, type TakeOp, unpackEvents } from "./takeWire";

// 120 BPM, 4/4: a bar is 2000 ms, a 1/16 125 ms. Both boards follow the same deck clock (the room's
// sync keeps a follower's deck on the anchor's), so they share it here.
const CLOCK = play(createSongClock({ bpm: 120 }), 0, 0);

/** Two boards joined by a wire with `latencyMs` of delay, on one shared time. */
function room(latencyMs = 40) {
  let now = 0;
  const wakes: (() => void)[] = [];
  const inflight: { at: number; to: TakeLooper; arg: string }[] = [];
  const voices = new Map<TakeLooper, { pad: number; ms: number; cancelled: boolean }[]>();
  const board = (author: string, peer: () => TakeLooper) => {
    const list: { pad: number; ms: number; cancelled: boolean }[] = [];
    const l: TakeLooper = new TakeLooper({
      nowMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playPad: (pad, ctx) => {
        const v = { pad, ms: Math.round(ctx * 1000), cancelled: false };
        list.push(v);
        return () => {
          v.cancelled = true;
        };
      },
      author,
      // The real path: op → board intent arg (a STRING) → the peer decodes it.
      onOp: (op: TakeOp) => inflight.push({ at: now + latencyMs, to: peer(), arg: encodeTakeOp(op) }),
      setInterval: (fn) => {
        wakes.push(fn);
        return wakes.length - 1;
      },
      clearInterval: (h) => {
        wakes[h as number] = () => {};
      },
    });
    voices.set(l, list);
    l.setClock(CLOCK);
    return l;
  };
  const a: TakeLooper = board("a", () => b);
  const b: TakeLooper = board("b", () => a);
  const deliver = () => {
    for (let i = 0; i < inflight.length; ) {
      const m = inflight[i];
      if (m.at <= now) {
        inflight.splice(i, 1);
        const op = decodeTakeOp(m.arg);
        if (op) m.to.apply(op);
      } else i++;
    }
  };
  return {
    a,
    b,
    at: (ms: number) => {
      while (now < ms) {
        now = Math.min(ms, now + 5);
        deliver();
        for (const w of wakes) w();
      }
    },
    heard: (l: TakeLooper, pad?: number) => (voices.get(l) ?? []).filter((v) => !v.cancelled && (pad === undefined || v.pad === pad)).map((v) => v.ms),
  };
}

describe("takeWire codec — ops survive the trip as a board intent's scalar arg", () => {
  it("round-trips every op, ids with ':' included", () => {
    const ops: TakeOp[] = [
      { t: "rec", startTick: 3840, loopTicks: 7680 },
      { t: "hit", ev: { id: "dev9:12", pad: 9, tick: 480, velocity: 100 } },
      { t: "del", ids: ["a:1", "b:7"] },
      { t: "mode", phase: "overdub" },
      { t: "clear" },
    ];
    for (const op of ops) expect(decodeTakeOp(encodeTakeOp(op))).toEqual(op);
  });
  it("a malformed message decodes to null, never throws", () => {
    for (const bad of [undefined, 3, "", "rec|x|1", "rec|0|0", "hit||1|2|3", "mode|loud", "nope"]) expect(decodeTakeOp(bad)).toBeNull();
  });
  it("note repeat's hold round-trips; a bad division is refused", () => {
    expect(decodeRepeat(encodeRepeat(9, "1/16T", 58))).toEqual({ pad: 9, division: "1/16T", swing: 58 });
    expect(decodeRepeat("9|1/5|50")).toBeNull();
  });
});

describe("a take crosses the room: both boards hear the same loop", () => {
  it("REC on A lays the SAME loop on B; A's hit plays on both, from the next pass", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(300);
    expect(r.b.loop).toEqual(r.a.loop);
    expect(r.b.phase).toBe("armed");
    r.at(2250);
    r.a.strike(3); // A's trigger sounded it on both boards (the `sample` intent); this records it
    r.at(6500);
    expect(r.heard(r.a, 3)).toEqual([4250, 6250]);
    expect(r.heard(r.b, 3)).toEqual([4250, 6250]); // not 2250 + latency: B already sounded that one
  });

  it("★ two performers record into ONE take — ids never collide, both boards hold both hits", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(2250);
    r.a.strike(1);
    r.at(2500);
    r.b.strike(2); // the co-DJ on the same deck plays along
    r.at(4600);
    const ids = (l: TakeLooper) => l.events.map((e) => e.id).sort();
    expect(ids(r.a)).toEqual(["a:0", "b:0"]);
    expect(ids(r.b)).toEqual(ids(r.a));
    expect(r.heard(r.a)).toEqual(r.heard(r.b));
  });

  it("UNDO on A removes exactly A's take on B (ids cross, not take numbers)", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(2250);
    r.a.strike(1);
    r.at(4100);
    r.a.overdub(); // a new take
    r.a.strike(2);
    r.at(4300);
    r.a.undo(); // removes only the overdub's hit
    r.at(4400);
    expect(r.b.events.map((e) => e.pad)).toEqual([1]);
    expect(r.a.events.map((e) => e.pad)).toEqual([1]);
  });

  it("a retracted repeat and a CLEAR reach the other board", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(2250);
    const id = r.a.strike(4, 100, 2300) as string;
    r.at(2290);
    r.a.retract(id); // released before it sounded
    r.at(2400);
    expect(r.b.events).toEqual([]);
    r.a.strike(5);
    r.at(2500);
    r.a.clear();
    r.at(2600);
    expect(r.b.phase).toBe("empty");
  });

  it("★ a LATE JOINER converges from the snapshot and hears the loop from its next pass", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(2250);
    r.a.strike(6);
    r.at(2750);
    r.a.strike(7);
    r.at(5000);
    // A fresh board joins: it gets no live ops, only the anchor's board snapshot.
    let now = 5000;
    const heard: number[] = [];
    let wake: (() => void) | undefined;
    const c = new TakeLooper({
      nowMs: () => now,
      toCtxTime: (ms) => ms / 1000,
      playPad: (_pad, ctx) => void heard.push(Math.round(ctx * 1000)),
      author: "c",
      setInterval: (fn) => ((wake = fn), 1),
      clearInterval: () => (wake = undefined),
    });
    c.setClock(CLOCK);
    const snap = r.a.snapshot("vid1");
    expect(snap?.events.split(";")).toHaveLength(2);
    c.applySnapshot(snap);
    while (now < 8100) {
      now += 25;
      wake?.();
    }
    expect(heard).toEqual([6250, 6750, 8250, 8750]); // queued up to the 1 s lookahead past 8100
    // Applying the same snapshot again changes nothing (idempotent).
    c.applySnapshot(snap);
    expect(c.events).toHaveLength(2);
  });

  it("an op applied twice (redelivery, replay over a snapshot) is a no-op", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(2250);
    r.a.strike(3);
    r.at(2400);
    const ev = r.b.events[0];
    r.b.apply({ t: "hit", ev: { id: ev.id, pad: ev.pad, tick: ev.tick, velocity: ev.velocity } });
    expect(r.b.events).toHaveLength(1);
  });

  it("★ a repeat hit recorded AHEAD of its sound reaches the peer early — and the peer does not play it twice", () => {
    // Note repeat records a hit when it is PLANNED (up to the LIVE lookahead before it sounds). The
    // peer runs the same held repeat off its own deck, so it voices that hit itself; the recorded
    // copy arriving before that moment must not schedule a second voice on top of it.
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(2300);
    r.a.strike(4, 100, 2375); // planned 75 ms ahead; reaches B at 2340, before it sounds
    r.at(4500);
    expect(r.heard(r.b, 4)).toEqual([4375]); // its next pass only — never 2375
  });

  // The anchor republishes the whole board (takes included) at most every 1.5 s, and a snapshot is at
  // least a round trip old when it lands — so live ops routinely OVERTAKE it. These run after the REC's
  // own grace has passed, so the snapshot is genuinely applied, not skipped.
  it("★ RACE: an older snapshot neither erases a hit that arrived live nor resurrects one deleted live", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(3500);
    r.a.strike(1);
    r.at(3600);
    const id2 = r.a.strike(2) as string;
    r.at(3650);
    const stale = r.a.snapshot("v") as NonNullable<ReturnType<TakeLooper["snapshot"]>>; // has 1 and 2
    const older = { ...stale, events: stale.events.split(";").slice(0, 1).join(";") }; // only 1
    r.at(3700);
    r.b.applySnapshot(older); // built before hit 2 reached B
    expect(r.b.events.map((e) => e.pad).sort()).toEqual([1, 2]);
    r.a.retract(id2);
    r.at(3800);
    r.b.applySnapshot(stale); // built before the delete
    expect(r.b.events.map((e) => e.pad)).toEqual([1]);
  });

  it("once the grace has passed, the snapshot is the truth (it converges a board that missed ops)", () => {
    const r = room();
    r.at(100);
    r.a.record(1);
    r.at(3500);
    r.a.strike(1);
    r.at(3600);
    const snap = r.a.snapshot("v") as NonNullable<ReturnType<TakeLooper["snapshot"]>>;
    r.at(7000);
    r.b.apply({ t: "hit", ev: { id: "ghost:1", pad: 9, tick: 0, velocity: 100 } }); // an op A never had
    r.at(10100); // grace over
    r.b.applySnapshot(snap);
    expect(r.b.events.map((e) => e.id)).toEqual(r.a.events.map((e) => e.id));
  });

  it("a take holds at most MAX_TAKE_EVENTS; packed, two full takes fit far under the room's value cap", () => {
    const r = room();
    r.at(100);
    r.a.record(8);
    r.at(2100);
    let n = 0;
    while (r.a.strike(n % 16, 100, 2100 + n) !== null) n++;
    expect(n).toBe(MAX_TAKE_EVENTS);
    expect(r.a.full).toBe(true);
    const bytes = JSON.stringify({ A: r.a.snapshot("dQw4w9WgXcQ"), B: r.a.snapshot("dQw4w9WgXcQ") }).length;
    expect(bytes).toBeLessThan(64 * 1024); // the cap is 128 KiB for the WHOLE board
    expect(unpackEvents(r.a.snapshot("v")?.events)).toHaveLength(MAX_TAKE_EVENTS);
  });
});


describe("putting a take back (the host's restore point)", () => {
  const was = { vid: "v", startTick: 3840, loopTicks: 3840, phase: "recording" as const, events: "a1,3,0,100;a2,5,960,80" };
  it("crosses whole, as one string", () => {
    expect(decodeTakeOp(encodeTakeOp({ t: "put", take: was }))).toEqual({ t: "put", take: was });
    expect(decodeTakeOp("put|v|x|3840|idle|")).toBeNull();
    expect(decodeTakeOp("put||0|3840|idle|")).toBeNull();
  });
  it("both boards end on the old loop, playing and not recording, whatever a guest did to it", () => {
    const r = room();
    r.a.putBack(was);
    r.at(500);
    r.b.clear(); // the guest drops it…
    r.at(1000);
    expect(r.a.loop).toBeNull();
    r.a.putBack(was); // …the host puts it back
    r.at(1500);
    for (const l of [r.a, r.b]) {
      expect(l.loop).toEqual({ startTick: 3840, loopTicks: 3840 });
      expect(l.events.map((e) => e.id)).toEqual(["a1", "a2"]);
      expect(l.phase).toBe("playing");
    }
    r.b.applySnapshot(null); // a board snapshot from before the restore, arriving late
    expect(r.b.loop).not.toBeNull();
    r.a.putBack(null);
    r.at(2000);
    expect([r.a.loop, r.b.loop]).toEqual([null, null]);
  });
  it("a board emptied to join a room takes the host's loop at once", () => {
    const r = room();
    r.b.putBack({ ...was, vid: "mine", events: "m1,0,0,100" });
    r.at(100);
    r.b.replaceSnapshot(null);
    r.b.applySnapshot(was);
    expect(r.b.events.map((e) => e.id)).toEqual(["a1", "a2"]);
  });
  it("a board still loading the track keeps it when the track lands", () => {
    const r = room();
    r.b.setTrack("other");
    r.a.putBack(was);
    r.at(100);
    r.b.setTrack(null); // emptied for the load
    r.b.setTrack("v");
    expect(r.b.events).toHaveLength(2);
    r.b.setTrack(null); // and an eject still drops it
    expect(r.b.loop).toBeNull();
  });
});
