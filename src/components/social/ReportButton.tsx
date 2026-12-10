// Report a person or a live room to the moderators (operator, 2026-12-09: "report on profiles +
// rooms"). Before this only a chat line could be reported from the app. The server route already
// took all three kinds; a `handle` resolves to the account so a moderator can act on it.
// One tap asks, the second sends — an inline confirm, never a browser dialog.
import { useState } from "react";
import { fileReport } from "@htl/account";

export function ReportButton({ kind, handle, className = "block-btn" }: { kind: "user" | "room"; handle: string; className?: string }) {
  const [state, setState] = useState<"idle" | "asking" | "sending" | "sent" | "failed">("idle");
  const what = kind === "room" ? `@${handle}'s room` : `@${handle}`;
  if (state === "sent") return <span className="report-done">Reported. Thanks.</span>;
  if (state === "asking" || state === "sending" || state === "failed") {
    const send = async () => {
      setState("sending");
      const ok = await fileReport({ kind, handle, room: kind === "room" ? handle : undefined });
      setState(ok ? "sent" : "failed");
    };
    return (
      <span className="report-ask">
        <span>{state === "failed" ? "Could not send. Try again?" : `Report ${what} to the moderators?`}</span>
        <button className={className} disabled={state === "sending"} onClick={() => void send()}>
          Report
        </button>
        <button className={className} disabled={state === "sending"} onClick={() => setState("idle")}>
          Cancel
        </button>
      </span>
    );
  }
  return (
    <button className={className} onClick={() => setState("asking")}>
      Report
    </button>
  );
}
