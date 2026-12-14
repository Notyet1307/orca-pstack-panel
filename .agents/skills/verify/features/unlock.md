# Confirm a circuit unlock

## Sub-features

Collapsing a worktree retains its current stage. A coordinator can open a timed confirmation for an eligible child, cancel with Escape, and submit only after entering a valid reason and confirming the target.

## How to get to it (user POV)

Choose Pstack Swarm while the same project's primary worktree is focused. On the 280 px sidebar, open `核对证据` from the circuit situation strip to slide out the evidence drawer and select `申请解除熔断` inside the evidence actions (or from the full-width canvas inspector). The dialog gives the project, worktree, full HEAD and the consequence of resetting the failure streak.

## Driving it with Orca

Run `bash scripts/verify.sh`. The real Worker tests in `src/unlock.test.ts` use linked Git metadata, an isolated metrics file and a mock process. They cover stale HEAD, stale project or worktree identity, concurrent submission, forged requests, expired approval, cancellation and indeterminate result.

For the synthetic HTML journey run `bun .agents/skills/verify/fixtures/panel-server.mjs` and note the loopback URL. Pipe three constants `SPACE = null`, `URL` (the printed URL) and `OUTPUT` (absolute audit directory) followed by the text of `fixtures/drive-unlock.mjs` into `ego-browser nodejs`. The script checks both themes, Escape, disabled submit with an empty reason, and one keyboard submission per theme. Finish the printed Ego task space and stop the owned Bun server. Capture actual desktop appearance separately with the skill's `plugin shot` commands.

## Gotchas

The mock page injects a synthetic bridge with no Worker, filesystem credentials or executable path. Use it for all unlock interaction proofs. A true Orca capture shows live read-only desk state. The Kit CLI does not provide an atomic expected-HEAD compare and swap, so an external process can change the checkout between its own checks and the command. The Worker checks again after execution and reports an uncertain result unless the new evidence matches.
