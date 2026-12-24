# Decisions live beside what they explain

There are no separate decision files. A decision is a `### Why <the choice>` heading on the page that describes the part, or on the domain's overview when it covers several parts.

```markdown
### Why every change of payout details waits 48 hours

**Decided** 11 December 2026 by the owner. **Enforced by** `payoutAccountHold()` in `lib/payments/payouts/payout-requirements.ts`.

Someone who takes over an account changes the bank details first. The wait gives the real owner time to see the email and freeze payouts. A payee's first account, added before any money is owed, is exempt.

| Considered                                    | Why not                                                                 |
| --------------------------------------------- | ----------------------------------------------------------------------- |
| Skip the wait when the details did not change | Needs a stored hash of the account number and a secret, for a rare case |
| Compare the last four digits, IFSC and bank   | Two accounts at one branch can match, so it proves nothing              |

**Example.** Grace has ₹1,600.00 (160,000 paise) ready. She submits new bank details on Tuesday 12 January at 10:00 IST. Nothing can be paid to them before Thursday 14 January at 10:00 IST; the next weekly batch pays her.

**Look again when** the bank partner can prove that two accounts are the same.
```

- **Five parts:** the choice, what enforces it, at least one rejected option, an example, and what would make you look again. Three to five sentences and a table are usually enough.
- **When a decision changes, edit it in place.** The old rule becomes one line under "Deprecated & Superseded Approaches" if someone could still find traces of it. Git keeps the rest.
- **Never invent a missing part.** When an old record names no rejected option, example or trigger, leave it out and say so in the pull request.
- A decision about how the team works goes on the team's pages. One about prices, legal matters or strategy goes in the private wiki.

**Why not separate records?** Large companies keep every decision as a permanent numbered file. That suits many teams who need an audit trail. For a small team it means a reader must read a page, then several records, and work out which still holds. One page with the present rule and its reason is quicker to read and harder to leave out of date.
