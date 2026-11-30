import type { NoticeAction, RestoreNotice, DeckKey } from "../App/restoreState";

// What the boot restore could not do, said where it can be seen, each with the one action that can
// fix it (see App/restoreState.ts). Same placement and shape as the crash-guard question: not a toast,
// because a toast goes away before a phone user has looked up; not a modal, because the board works
// underneath. Deck notices can be put away; the audio notice leaves when the audio works.
export function RestoreNotices({
  notices,
  onAction,
  onDismiss,
}: {
  notices: RestoreNotice[];
  onAction: (a: NoticeAction) => void;
  onDismiss: (deck: DeckKey) => void;
}) {
  if (!notices.length) return null;
  return (
    <div className="crash-prompts restore-notices" role="status" aria-live="polite">
      {notices.map((n) => (
        <div key={n.key} className="crash-prompt restore-notice" data-notice={n.key}>
          <div className="crash-prompt-title">{n.title}</div>
          <div className="crash-prompt-body">{n.body}</div>
          <div className="crash-prompt-actions">
            {n.dismiss && (
              <button type="button" className="crash-prompt-decline" onClick={() => onDismiss(n.dismiss!)}>
                Dismiss
              </button>
            )}
            <button type="button" className="crash-prompt-accept" onClick={() => onAction(n.action)}>
              {n.actionLabel}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
