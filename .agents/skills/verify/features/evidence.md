# Progress and evidence

## Sub-features

`GOAL` objective summary, collapsible task checklist (`X of Y tasks done`), expandable `Threads` worktree cards with 6-stage pstack pipeline, `Blast-Radius`/review report indicators, TSV decision rows, `The team` cards, and conditional `NEEDS YOU` alerts (`gate1`, `gate2`, `circuit`).

## How to get to it (user POV)

Open `Pstack Swarm` from the right activity bar or open the full-width canvas. Inspect `GOAL`, tasks, and `Threads` on the `Overview` tab; expand any worktree thread card to inspect the 6-stage pipeline, review rounds, failure streak, report fields, and TSV decision rows.

## Driving it with Orca

Run `bash scripts/verify.sh` to exercise worker evidence parsing (`src/evidence.test.ts`, `src/worker.test.ts`) and UI state/safety tests (`src/ui.test.ts`). Drive `.agents/skills/verify/fixtures/drive-swarm-ui.mjs` and `.agents/skills/verify/fixtures/drive-unlock.mjs` for visual and interaction verification across light and dark themes.

## Gotchas

HTML panels have no scenario engine or CLI actions in Orca 1.4.308. Use desktop captures or the synthetic browser fixtures for visual evidence. `NEEDS YOU` alert banners appear only on `Overview` when real Gate 1, Gate 2, or 3-fail circuit breaker alerts exist.
