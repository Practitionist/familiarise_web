---
title: Removing an old company sign-in
type: explanation
audience: support staff and engineers working on single sign-on
status: live
last-reviewed: 2026-12-30
---

# Removing an old company sign-in

This page answers one question: a company deleted a person in Okta or Entra and made them again, and now their sign-in is refused with `SSO_ACCOUNT_ALREADY_LINKED`. What do we do?

An account holds one identity per company sign-in. The re-created person has a new id, so it does not match. How sign-in works otherwise is in [SSO](./sso.md).

## Who does what

```mermaid
flowchart TD
  accTitle: Deciding on an old company sign-in
  accDescr: An owner opens a support case. Support checks whether it is the same person. The same person has the old identity removed and signs in again. A different person is refused.
  A["An owner opens a support case<br/>from their own account"] --> B{"Same person?"}
  B -- yes --> C["Support removes the old sign-in<br/>on the person's page, Sign-ins"]
  C --> D["Every device is signed out,<br/>and the person is told by email"]
  D --> E["Their next company sign-in<br/>connects the new identity"]
  B -- no --> F["Refuse: the account belongs<br/>to somebody else"]
```

| Step               | Rule                                                                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The request        | An open support case written by an active owner of that organisation; a resolved or closed one does not count. A maintainer's case, or one staff opened for them, is refused                                                                   |
| The check          | `STAFF` or `ADMIN`, with a fresh sign-in, compares the account's name, last sign-in and number of bookings and payments with what the person says, answers "Is it the same person?" and writes how they checked                                |
| A different person | The answer "no" is refused. The account's own person [deletes it](../compliance/02-dpdp-and-privacy.md) first. They cannot move it to another email, because [an address on a proven domain](./email-change.md#1-the-change) cannot be changed |
| A staff account    | Never. Operators have no company sign-in                                                                                                                                                                                                       |
| The record         | One row in `OpsActionLog` and one in the organisation's audit log. Neither holds an email address                                                                                                                                              |

**Example.** On 4 January 2027 an owner of Acme writes that Priya Anderson's sign-in stopped after a clean-up in Entra. Support calls Priya, who names her last two sessions, and removes the old sign-in. Priya is signed out, signs in with Acme again and finds her bookings as they were.

### When the only owner is the one locked out

There is no exception to the owner's case. The owner first gets back in:

- **Company sign-in not enforced:** with their password, **Forgot password?** or Google.
- **Company sign-in enforced:** those ways are refused for the domain, so an `ADMIN` first [turns enforcement off](./sso.md#3-enforcement-and-deprovisioning), after checking who is asking. The owner signs in with a password or Google and opens the case. Enforcement is turned on again when the company sign-in works.
- **The owner cannot get back in at all:** staff ask for company documents before anything changes hands. No screen transfers an organisation.

### Why the owner cannot do it alone

The account may hold personal bookings and payments, and the company controls who gets an address. A new employee with a reused address would get into the earlier person's account. So the company asks, and we check who it is.

## Where in code

- `lib/sso/unlink-identity.ts`, `app/api/admin/users/[userId]/sso-identity/unlink/route.ts`, `lib/sso/company-sign-in.ts` (the facts shown), `components/dashboard/backoffice/users/CompanySignInPanel.tsx`.
- Tests: "removing a stale identity" in `__tests__/db/enterprise/sso-sign-in.db.test.ts`.

## Deprecated & Superseded Approaches

- **Restoring the deleted person at the vendor** was the only way before this screen. It still works.
