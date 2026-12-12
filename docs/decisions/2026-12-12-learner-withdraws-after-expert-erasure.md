# ADR: A learner can withdraw a file waiting for review after the expert's erasure

- **Status**: Accepted by the owner on 12 December 2026.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: `docs/documents/README.md` (Guards, One party resolver, Account erasure); `.claude/skills/compliance/SKILL.md`; issue #3428 "Documents: after an erasure a learner cannot withdraw or ask to remove a file still waiting for review"

## Context

Once either party of a booking is erased, the booking takes no new file: the upload URL, a commit and an expert's reply file are refused with `DOCUMENTS_CLOSED`. The learner's withdrawal of a file still waiting for review went through the same guard (`requireWritableParty`), so after the expert's erasure the learner could not take back their own file. The removal request does not help either, because it refuses a thread whose latest learner version is still `PENDING`. The file stayed until the retention purge or until support removed it, even though nobody else could see it and nobody was left to review it.

## Decision

1. Once a booking's expert is erased, the learner can still withdraw their own file that is waiting for review. The erased expert has nothing left to review, so the withdrawal does not depend on the expert's account.
2. Every other guard stays. Only the learner of the booking can withdraw, and only the latest learner version while it is `PENDING`. The booking must still be confirmed, not cancelled, and inside its upload window, exactly as for a booking whose expert is active.
3. The learner's own erasure still closes the withdrawal, and the expert's deletion of a shared file is still refused once the learner is erased.
4. `documentWithdrawalRefusal` in `lib/documents/document-party.ts` decides it. The `DELETE` route applies it through `requireRemovingParty` in `lib/documents/upload-pipeline.ts`, and the workspace offers the withdraw action from it through the `withdrawable` flag that `buildThreadViews` takes beside `writable`.

**Worked example.** Charlotte Brown books a consultation with Grace Anderson that ends on Monday 4 January 2027 at 11:00 IST, so its upload window closes on Wednesday 3 February 2027 at 11:00 IST. Charlotte uploads `notes.pdf` on 5 January, and it waits for review. Grace's account is erased on 6 January. On 7 January Charlotte opens the booking's documents: no upload area is shown, because the booking takes no new file, but `notes.pdf` still offers Withdraw. She withdraws it, and the row is tombstoned with `USER_REQUEST`. Had Grace approved the file before her erasure, it would not be withdrawable, and Charlotte would ask for its removal instead.

## Alternatives considered

- **Accept a removal request on a pending file in a booking closed by erasure.** It sends the file to support for a decision that has only one answer, and it keeps the file until someone acts.
- **Leave the file until the retention purge.** It keeps a file the learner wants gone for up to the whole retention period.

## Consequences

A withdrawal tombstones a row and adds no file, so it does not reopen what the erasure closed: the upload URL, commits and reply files stay refused. The workspace of a booking closed by the expert's erasure still shows the read-only notice, and the withdraw action appears only on the learner's pending files.
