# ADR: Deleting your own account is an erasure request that the sweep finishes

- **Status**: Proposed, waiting for the owner's review; the owner approved decisions 7 and 8 on 2026-12-11. Built on the cutover baseline after the outbox work of #3332.
- **Date**: 2026-12-11
- **Related**: issue #3364 "Self-service account deletion never retries failed vendor cleanup"; [one `OutboxStatus` for every outbox](../jobs/05-outboxes-and-owed-work.md#why-one-outboxstatus); [the deletion policy](../enterprise/40-compliance-and-data/02-deletion-policy.md).

## Context

A person can be erased through two doors. An admin processes an erasure request, or the person presses "Delete account", which calls `DELETE /api/user/[id]`. Copies of the person's data live with Stream (messages and calls), Novu (the notification profile), Razorpay (saved cards and bank details) and file storage, and each of them can be down at that moment.

The admin's door handled that: every vendor step is a row under the request (`VendorErasureOutbox`, `StreamRevocationOutbox`), and the `drain-vendor-revocations` job retries it. The person's own door opened no request, so no row was written and a step that failed was never tried again.

It also treated two kinds of account differently. An account with records we must keep was scrubbed in place. An account with none had its row deleted at once, and with it the profile, the certificates and the products that said where the person's files were. Those files, and any Razorpay customer or bank contact, were never deleted.

## Decision

1. **The person's own deletion opens an erasure request**, inside the scrub's transaction, already `IN_PROGRESS`, or takes over their open one (`openSelfServiceRequestTx`). Taking it over is one conditional write that holds the request's row until the scrub commits. If an admin's rejection lands first, that write matches nothing and the deletion opens a request of its own, so cleanup is never staged under a rejected one. If the rejection comes second it is refused, because only a `PENDING` request can be rejected. The request and the scrub commit together or not at all, so a booking that refuses the deletion leaves no request behind.
2. **Both kinds of account take the same path.** The person is scrubbed at once, and the sweep finishes the vendors.
3. **The account row goes last.** A self-service scrub stages one more step, `ACCOUNT` (`lib/compliance/erasure/account-removal.ts`). The sweep runs it once no other step is owed, because the rows under the account are the only index to the files. It keeps the pseudonymous row when money, tax, support or booking history hangs off it, when a plan of theirs still carries files, when a row under it is also somebody else's record (a review, an organisation's membership, a co-host's event, our decision to verify them), or when a foreign key refuses the delete. A person whose click an admin's erasure overtakes gets the step too, on the admin's request.
4. **The request outlives the account.** `ErasureRequest.userId` becomes nullable and is set to null when the row goes, so the evidence that the erasure happened stays. The request's notes carry the start of the pseudonym, which the consent records carry too.
5. **The answer says what is true**: `202`, the request's status and a plain list of what is still being removed. Repeating the call answers the same and changes nothing.
6. **An admin sees these requests like any other**, labelled "Deleted by the account holder". The actions become a retry, because nothing waits on a decision, and a person who is already erased can no longer be rejected.
7. **Complaints survive the account.** A privacy complaint the person made, and a report against them that nobody has decided, keep the pseudonymous row in place. Their foreign keys cascade, so the removal locks the account row and counts them before it deletes: a report being filed at that moment is either counted or refused. The same holds for a report against one of their products.
8. **An erasure deletes the covers of the person's own plans and products**, through either door. A cover can be their portrait and its bucket is public. It goes even when other people bought the product; their purchase stays as the retention rules say. A cover that an organisation owns, or that belongs to a plan sharing a material with an organisation, stays. The files are part of the `STORAGE` step, so a failure is retried and the request does not complete before a listing finds the folders empty.
9. **A row that stays keeps no profile of the person.** Every erasure, through either door, deletes the work history, education, certificates, achievements and unfinished onboarding answers, and clears the text and links on both profiles. The old hard delete removed these by cascade, and a row kept for an organisation's plan would otherwise have held on to them. The full list is in [the privacy page](../compliance/02-dpdp-and-privacy.md#what-an-erasure-does-to-each-table-under-an-account). A test compares the list with the database's own catalog, so a new table or text column fails it until someone decides.
10. **Tax identity goes with nothing to tax.** PAN, GSTIN and Udyam numbers, with their encrypted and last-four copies, are deleted when the expert has no earning, payout or TDS record, and no payment whose earning is still to be posted. Otherwise the tax records need them.
11. **The referral code is switched off.** It starts with four letters of the person's name, or is a word they chose. An unused one is deleted. One that a referral points at becomes random and inactive, and the referral and its rewards stay.
12. **The person's own words on bookings go, and evidence stays.** The rule, and the one for plans nobody booked, is on [the privacy page](../compliance/02-dpdp-and-privacy.md#what-an-erasure-does-to-each-table-under-an-account).
13. **A report the person filed about somebody else survives until it is decided**, like a report against them, and so does its text. The decision then clears the text.
14. **Support evidence files stay for the evidence purge.** The scrub does not delete them, so there is one rule about which cases still need their files. A file on a case that closed recently therefore outlives the erasure by up to 180 days.
15. **A settled request detaches from the account.** Only a request that is open or owes a step makes the removal wait, and none keeps the row for ever.
16. **Words on bookings are cleared after the scrub, under the bookings' locks.** Clearing them inside the scrub would have needed those locks while holding the account row, in the opposite order to every writer of a case, refund or report.

## Example

Asha has no bookings. She deletes her account at 10:00 while file storage is down. Her name, email and sign-in are gone at 10:00, and the answer lists her files among what is still being removed. The sweep tries storage again after one minute, five minutes and so on, and storage is back by 10:30. The closing check cannot run before 13:00, because an upload that began before 10:00 could still land. At 13:30 it finds nothing, the sweep removes the account row in the same run, and the request is completed with no user.

## Consequences

- The account row of a person with nothing to keep now lives about three hours longer, with no identity on it.
- A booked plan of an erased expert shows the placeholder image, and a bought product shows none.
- A report decided after the removal leaves the row in place; nothing looks at it again.
- The door no longer answers 409 `ERASURE_BLOCKED_RETAINED_RECORDS`. That refusal asked the person to try again and promised an in-place erasure, and for an expert with a saved payout account it repeated forever. Such an account is now erased in place straight away.
- A passkey is deleted with the other sign-in methods. Only operators have one, and their row now outlives the click too.

## Deprecated & Superseded Approaches

- **Deleting the row at the door.** It loses the index to the files before they are gone. Copying every file path into the step's payload would have kept it immediate, at the price of a second deletion path that nothing else uses.
- **Never deleting the row.** It needs no schema change, but it keeps a row, its ratings and its plan texts for a person nothing requires us to keep anything about.
- **Deleting the request with the row.** It needs no nullable column, but leaves no evidence of the erasure.
- **A column that says "self-service".** The `ACCOUNT` step already says it.
