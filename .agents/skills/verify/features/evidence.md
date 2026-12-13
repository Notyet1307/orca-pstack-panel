# Progress and evidence

## Sub-features

Worktree stages, member state, chronology, Gate alerts, receipt summaries and TSV decision rows.

## How to get to it (user POV)

Open the sidebar from the right activity bar. Expand a worktree in 总览 and switch through 轮次流 and 证据 & 指标.

## Driving it with Orca

Run `bash scripts/verify.sh` to exercise the worker with synthetic receipts, state changes and missing permissions. See `src/evidence.test.ts` and `src/worker.test.ts`. Capture dark and light narrow sidebars using the skill and check that labels remain readable. Verify that an empty project shows unknown data.

## Gotchas

HTML panels have no scenario engine or CLI actions in Orca 1.4.308. Use desktop captures for real visual evidence and the fixtures for synthetic Gate data. Watch-PR links and ready markers lack timestamps and sort after dated events.
