// The kit's account copy (server/kit.ts): fetch it, and merge this board's kit into it. Fields with their
// stamps, merged per pad by the later stamp on both ends, so devices never clobber each other.
import { isLocalClip } from "@htl/studio/source";
import { padLayers, type BoardPad, type Op } from "@htl/studio/arrangement";

export async function fetchKit(): Promise<Op[] | null> {
  const res = await fetch("/api/kit", { credentials: "same-origin" }).catch(() => null);
  if (!res || !res.ok) return null;
  const j = (await res.json().catch(() => null)) as { ops?: Op[] } | null;
  return Array.isArray(j?.ops) ? j!.ops : null;
}

export async function putKit(ops: readonly Op[]): Promise<boolean> {
  const res = await fetch("/api/kit", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ ops }) }).catch(() => null);
  return !!res?.ok;
}

/** The kit fields worth keeping on the account: not a pad whose sound is a clip only this device has
 *  (`clip:local-…`, not uploaded): another device could never play it. It is sent once it is uploaded. */
export function accountKitOps(ops: readonly Op[]): Op[] {
  return ops.filter((o) => o.value === false || !padLayers(o.value as BoardPad).some((l) => isLocalClip(l.source.videoId)));
}
