---
title: Rare account cases
type: reference
audience: support staff, admins and engineers working on accounts
status: live
last-reviewed: 2026-12-30
---

# Rare account cases

This page answers one question: what is our rule when something unusual happens to a person or an organisation, and does the product do it, or do we do it by hand?

The rules are decisions of the owner of Familiarise, taken on 30 December 2026. A lawyer still has to review cases 1 and 5.

| Case                                                     | Our rule                                                            | In the product?                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------- |
| 1. An organisation's only owner dies or leaves           | Staff transfer the organisation against company documents           | **No code.** An engineer has to do it, with a record  |
| 2. A personal account whose email is on a company domain | It stays the person's own                                           | Yes                                                   |
| 3. Somebody comes back after deleting their account      | They get a new, empty account                                       | Yes                                                   |
| 4. We restore the database from a backup                 | Every deletion made since the backup is run again                   | **No code.** By hand, before the site opens again     |
| 5. An expert dies                                        | Upcoming bookings are refunded; earned money goes to the legal heir | **No code for the heir.** Cancelling refunds as usual |
| 6. An expert was verified long ago                       | We check the verification again every 2 years                       | **No code.** Nothing reminds us                       |

## 1. The only owner is gone

The last active owner cannot leave, be removed or be erased while the organisation is active, so this is about somebody who no longer answers. A colleague writes to support. We ask for documents that show who may act for the company, such as a board resolution, and compare them with the organisation's registered details.

**Example.** On 2 March 2027 the finance head of a school writes that its owner died. We ask for the resolution that names her successor before anybody gets access.

No screen makes somebody an owner except another owner. If the owner is only locked out, [they get back in first](./sso-identity-removal.md#when-the-only-owner-is-the-one-locked-out).

## 2. A personal account on a company domain

The account, its bookings and its payments belong to the person, also when the company turns on its own sign-in later. With enforcement on, the person has to sign in through the company from then on, and [joins the organisation](./sso.md). What they booked for themselves stays theirs.

An address on such a domain [cannot be changed by the person](./email-change.md#1-the-change).

## 3. Coming back after deletion

Erasure replaces the address on the old account, so the same address can sign up again. Nothing connects the two: old bookings, reviews and credits do not come back, and we cannot bring them back.

## 4. After a restore

A backup holds accounts that people have deleted since. Restoring it brings their data back, so those deletions have to be run again before the site opens.

The staff log and the erasure requests of the lost days are gone with the old database. So the list has to come from somewhere else: the "Your account has been erased" emails, while Resend still keeps them. Production [has no automatic backup](../deployment/database-environment-facts.md) until its plan changes, so this applies to a backup taken by hand.

## 5. An expert dies

Staff cancel the upcoming bookings, which refunds the learners in full. Money already earned is paid to the legal heir, after we have seen the documents a lawyer tells us to ask for. Until then, an admin pauses the expert's payouts.

The account is not erased while money is owed.

## 6. Checking an expert again

An expert verified on 5 January 2027 is due again on 5 January 2029. Nothing in the product stores or shows that date, so this needs a list outside the product until somebody builds it.

## Where in code

- Cases 1 and 3: `lib/compliance/erasure/scrub-user.ts` (`ErasureBlockedBySoleOwnerError`, the replaced address).
- Case 2: `lib/sso/enforce-session.ts`, `lib/sso/jit-membership.ts`.

## Deprecated & Superseded Approaches

None.
