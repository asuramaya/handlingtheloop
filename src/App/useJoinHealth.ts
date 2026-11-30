// useJoinHealth — arms the join-health check (htl/debug/joinHealth.ts) each time this device joins a
// session as a follower, and disarms it on leave. One timer per join; `read` is consulted once, when
// it fires, and always sees the latest render's state.
import { useEffect, useRef } from "react";
import { dumpRing } from "@htl/debug/trace";
import { submitAutoReport } from "@htl/debug/report";
import { watchJoin, type JoinState } from "@htl/debug/joinHealth";

export function useJoinHealth(active: boolean, read: (joinedAt: number) => JoinState): void {
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (!active || import.meta.env?.DEV) return;
    const joinedAt = performance.now();
    const w = watchJoin({
      read: () => readRef.current(joinedAt),
      ring: dumpRing,
      send: (r) => void submitAutoReport(r),
      now: () => performance.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    });
    return w.stop;
  }, [active]);
}
