// THE DAW LAYER'S SWITCH (operator, 2026-12-28: "keep the daw layer turned off and set aside in the main
// branch as a dead end that we might touch later but is off and not deployed with the main site").
//
// OFF, the build has none of it: the song's transport, tracks, launcher, warp, automation and export, the
// sounds shelf, and the server's /api/library. The pads' kit is not part of it (kitBoard.ts).
//
// To work on it: `HTL_DAW=1 npx vite build` (or `vite`). The Worker reads the same name from wrangler.jsonc.
// Its unit tests run either way. What it is and how it was built: docs/daw-layer.md.
declare const __HTL_DAW__: boolean | undefined;

export const DAW_LAYER: boolean = typeof __HTL_DAW__ !== "undefined" && __HTL_DAW__ === true;
