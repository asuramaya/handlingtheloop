# Calm UI — the reading behind it, and the checklist

Written 2026-12-15, after the operator called the sample editor "cluttered" twice and asked
for the redesign to be grounded in design reading ("read up on design a little, its
cluttered"; then "save the sourced material"). This file is the sources, summarised in our
own words, and what each one means for this app. The first surface it was applied to is the
sample editor (`src/components/SampleEditor.tsx`, `src/styles/sample.css`, PR #26).

The operator's own standing rules (same layout on phone and desk, touch-sized, nothing clips,
no scroll, taps act at once, no instruction text in readouts) still come first; this adds the
*why* for "less clutter".

## The sources

### Grouping: space before borders
- **Nielsen Norman Group, "Proximity Principle in Visual Design"** —
  <https://www.nngroup.com/articles/gestalt-proximity/>.
  Elements placed close together are seen as one group, and this cue is strong enough to
  override others such as shared colour or shape. Whitespace alone can make the groups of a
  layout clear, and doing it that way lowers visual complexity. Their worked example takes the
  borders off a phone filter menu: the groups still read, and the screen gets quieter.
- **Nielsen Norman Group, "The Principle of Common Region"** —
  <https://www.nngroup.com/articles/common-region/>.
  A boundary (a box, a card, a background) is a strong grouping cue, worth it when one group
  holds several *kinds* of element or when spacing can't be changed. Borders are often added
  "just in case", and the result is busy. Their test: can this grouping be shown just by
  adding or removing space?
- **Adobe XD Ideas, "Proximity in design"** —
  <https://xd.adobe.com/ideas/principles/web-design/proximity-in-design-principles>.
  On small screens spacing gets squeezed, and the relationships it carried can break; check
  the groups at the narrowest size, not only the widest.
- **MIT 6.813 User Interface Design, layout lecture** —
  <https://web.mit.edu/6.813/www/sp18/classes/14-layout>. Background on alignment, grouping
  and white space as layout tools.

### Density: fewer boxes, less shown at once
- **Appian SAIL design system, "Avoiding Clutter"** —
  <https://docs.appian.com/suite/help/25.1/sail/ux-avoiding-clutter.html>.
  Boxes nested inside boxes add clutter and make a screen harder to read. Show less-used
  information only when it is asked for (progressive disclosure).

### Hierarchy: one loud thing
- **Refactoring UI (Adam Wathan, Steve Schoger)** — <https://refactoringui.com/> and
  **"7 Practical Tips for Cheating at Design"** —
  <https://medium.com/refactoring-ui/7-practical-tips-for-cheating-at-design-40c736799886>.
  - Use fewer borders; separate with space, a background shift or a shadow instead.
  - Actions form a pyramid: usually one primary, a couple of secondary, a few tertiary.
    Style them by that rank, not all alike.
  - A destructive action that is not the page's main purpose can be a quiet link, as long as
    it has a way back (a confirm or an undo).
  - Emphasis can come from quieting the neighbours instead of boosting the element.
  - De-emphasise text with a lighter colour or smaller size, not a thin weight; on coloured
    backgrounds tint grey text toward the background's hue rather than plain grey.

### A music-tool reference
- **Koala Sampler (Elf Audio)** — Engadget, 2019:
  <https://www.engadget.com/2019/03/07/koala-sampler/>; Sound On Sound review:
  <https://www.soundonsound.com/reviews/elf-audio-koala-sampler>.
  A pad sampler built on the idea that most samplers are too fussy: the per-sample editor
  keeps a small set (trim, pitch, pan, volume, attack/release, tone) and leaves deeper
  features out of the first view. Reviewers still asked for undo, because one swipe could
  delete a sample. That supports the quiet-destructive-action rule only together with a way back.

## The checklist (apply per surface)

1. **Boxes.** For every border or tinted tile, ask whether space alone shows the group
   (NN/g's test). If yes, remove it. Never a box inside a box: a menu is already one.
2. **Rows.** Count the rows of controls. Can two short rows become one line? Push the
   rarely changed ones to the line's end, or behind a chip that opens in place.
3. **One primary.** Name the one action the surface is for (in the sample editor: ▶). It alone
   is filled/lit. Secondary choices are plain words with ▾; toggles are grey off, accent on.
4. **Destructive is quiet.** ✕ / clear / delete are grey until hover or press, and have an
   undo or confirm.
5. **Labels short.** One word where one word works (Pitch, Fine, Gain), muted and small; the
   value is the hero.
6. **Colour means something.** Colour marks state (on, routed, recording), not decoration;
   off-state colour is faint (the stem dots: faint rings off, filled on).
7. **Check narrow.** Re-measure at the smallest phone: no scroll, nothing past the edge, the
   groups still read.

## Applied so far

| Surface | Commit | What changed |
|---|---|---|
| Sample editor | 2987fab (PR #26) | Knob tiles removed (outline only under the hand); Reverse + Sync moved into the chip line as two words; chips are words, not pills; ▶ the only lit button; ✕ grey until hover; length out of the name row |
