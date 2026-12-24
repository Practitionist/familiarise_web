# ADR: "Send again" keeps an open invitation's link and replaces an expired one

- **Status**: Accepted by the owner on 22 December 2026.
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: [Email](../email/README.md) (Organisation Invitations), [Enterprise API reference](../enterprise/50-operations/01-api-reference.md)

## Context

An organisation invitation carries a link whose token lets the invited person join. The link is valid for 14 days. A manager can send the invitation again, one at a time ("Send again") or for every invitation whose email did not go out ("Send all unsent"). The owner was asked what that does to the link once the 14 days are over.

## Decision

1. **An invitation that has not expired keeps its link.** Sending it again moves the expiry 14 days out. Every email the person already has works, so a second email never makes the first one a dead end.
2. **An expired invitation is replaced.** The person gets a new invitation with its own link, valid for 14 days. The old row is closed as `EXPIRED` and its token is never valid again. "Send all unsent", and "Add people" or an import for the same address, follow the same rule.
3. **The transaction decides, on the row it reads.** `issueInvitation` (`lib/enterprise/invitations.ts`) locks the row inside its Serializable transaction and then moves the expiry only while it is still ahead on the database clock; a row the clock has passed is replaced. Neither the page nor the route before it decides. An invitation the daily cleanup has already marked `EXPIRED` can be sent again too, unless its person has a newer pending one.
4. **Accepting checks the expiry in the claim itself.** `POST /api/organizations/invitations/accept` claims the invitation only while it is `PENDING` and its time has not run out, so a request that read the old link just before it expired or was replaced is refused.
5. **Everyone can see which of the two happened.** The panel's button and its message say "the same link" or "a new link", the API answers `newLink`, and the `INVITE_RESENT` audit row carries `newLink`, `invitationId` and, for a replacement, `replacesInvitationId`.

`__tests__/db/enterprise/invitation-replaced-link.db.test.ts` and `invitation-email-limit.db.test.ts` hold the rule on real Postgres.

## Options not chosen

- **Always a new link.** A second email would break the first one while both are in the person's inbox.
- **Extend the old link after it expired.** The 14 days would then not be a limit, because a link shared or forwarded long ago could become valid again.
- **Refuse, and ask the manager to invite the person anew.** The same result with more clicks.
