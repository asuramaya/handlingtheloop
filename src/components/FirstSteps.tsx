// FIRST STEPS — the song panel's way in (operator, 2026-12-01: "im not sure where to begin arranging or
// composition"). Four steps, each ticking itself off when it has HAPPENED (nothing to read, nothing to
// press "next" on): a record on a deck, a sound in the song, the song played, a second sound on its own
// track — the smallest loop of making something. Then three pointers onward. Close it any time; it
// stays closed on this device.

export interface StepsState {
  /** A deck has a record loaded (the shelf has a deck card). */
  deck: boolean;
  /** The song has at least one clip. */
  clip: boolean;
  /** The song has been played. */
  played: boolean;
  /** Two tracks hold clips. */
  layered: boolean;
}

export function FirstSteps({ s, onClose }: { s: StepsState; onClose: () => void }) {
  const steps: [boolean, string][] = [
    [s.deck, "Load a record on a deck"],
    [s.clip, "Click a sound on the left (or drag it in)"],
    [s.played, "Press ▶ to hear it"],
    [s.layered, "Add a second sound — it gets its own track"],
  ];
  const done = steps.every(([d]) => d);
  const next = steps.findIndex(([d]) => !d);
  return (
    <div className="song-steps" role="note" data-testid="first-steps">
      {done ? (
        <span className="steps-done">
          That’s a song. Next: drag a clip’s right edge to make it longer · ⟳ loop a section · <b>Session</b> to launch clips live · ⤓ export it.
        </span>
      ) : (
        <ol>
          {steps.map(([d, text], i) => (
            <li key={text} className={d ? "done" : i === next ? "next" : ""}>
              <i aria-hidden>{d ? "✓" : i + 1}</i>
              {text}
            </li>
          ))}
        </ol>
      )}
      <button className="steps-close" onClick={onClose} aria-label="Close the first steps">
        ✕
      </button>
    </div>
  );
}
