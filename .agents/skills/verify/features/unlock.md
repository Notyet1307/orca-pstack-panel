# Confirm a circuit unlock

## Sub-features

Collapsing a worktree retains its current stage. A coordinator can initiate confirmation-only circuit unlock from the focus card's `circuit` root-cause bar (single solid `#b91c1c` `申请解锁` button when `canOfferUnlock` is true; never inside queue rows) or from the on-demand evidence inspector's `.inspector-evidence-actions`. The timed `<dialog id="unlock-dialog">` cancels cleanly on `Escape`, resets `#unlock-action` to `premise-reset` on close/reopen, and validates visible grapheme length (`isUnlockReasonVisiblyValid` in `src/unlock-ui.ts` / `src/views/lg-fusion-model.ts`) so zero-width characters (`8×\u200B`) and short ZWJ emoji clusters (`3×👨‍👩‍👧‍👦`) cannot bypass the 8-character requirement.

## How to get to it (user POV)

Choose Pstack Swarm while the same project's primary worktree is focused. When a child worktree trips the circuit breaker, review the root cause and click `申请解锁` either directly in the focus card's crimson root-cause bar or after opening `核对证据` in the evidence inspector/drawer. The dialog shows the project, worktree, full HEAD, unlock quota, and latest failure summary before confirmation.

## Driving it with Orca

Run `bash scripts/verify.sh`. The real Worker tests in `src/unlock.test.ts` use linked Git metadata, an isolated metrics file and a mock process covering stale HEAD, stale project/worktree identity, concurrent submission, forged requests, expired approval, cancellation, default and explicit actions, and mismatched audit metrics. `src/lg-fusion-model.test.ts` tests `isUnlockReasonVisiblyValid` and `countVisibleUnlockGraphemes`.

Run `node scripts/verify-drive.mjs` (`drive-unlock.mjs`) for the synthetic HTML journey. It checks both themes, focus-card and evidence-drawer unlock entry points (with zero `.unlock-offer` buttons in queue rows), `Escape` cancellation, blocking blank / `8×\u200B` / `3×👨‍👩‍👧‍👦` reasons, resetting `#unlock-action` on reopen, and one keyboard submission per theme using each supported action. The delayed requests in the same fixture cover run, project and stream switches during preparation, confirmation and cancellation, including returning to the same worktree with a new dialog open. Capture actual desktop appearance separately with the skill's `plugin shot` commands.

## Gotchas

The mock page injects a synthetic bridge with no Worker, filesystem credentials or executable path. Use it for all unlock interaction proofs. The popover avoids the visible unlock buttons and dismisses when the confirmation dialog opens. The `early-circuit` routing journey verifies that Escape closes `#unlock-dialog` first and leaves its evidence drawer open. When `availability === 'unavailable'`, write controls and unlock offers are frozen.
