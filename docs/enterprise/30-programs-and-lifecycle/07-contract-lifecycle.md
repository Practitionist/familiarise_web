---
title: Contract lifecycle
type: reference
band: 30-programs-and-lifecycle
audience: engineers changing contracts, their jobs or their terms
status: live
last-reviewed: 2026-12-27
---

# Contract lifecycle

How does a contract start, change and end? A `Contract` is the term under which a sponsor buys: programmes hang from it, a licence fee may be billed on it, and checkout funds a booking only while it is `ACTIVE` and in term. Seats are on [cycle engine and rollover](08-cycle-engine-and-rollover.md) and programmes on [programmes](02-programs.md). Organisation-funded money is refused while `PLATFORM_GSTIN` is unset, so every example assumes it is set.

## States

Look for the three ways in and out of `ACTIVE`.

```mermaid
stateDiagram-v2
  accTitle: Contract status
  accDescr: A contract is created as a draft or already active. A draft is signed or deleted. An active contract expires at term end or renewal, or is terminated early or by amendment.
  [*] --> DRAFT: create
  [*] --> ACTIVE: create as signed, supersede
  DRAFT --> ACTIVE: PATCH status (signing)
  DRAFT --> [*]: DELETE
  ACTIVE --> EXPIRED: term end, or renewal
  ACTIVE --> TERMINATED: PATCH status, or amendment supersede
  EXPIRED --> [*]
  TERMINATED --> [*]
```

Every move is a conditional update on the current status (`transitionContract()`, or a claim in the job or route), so a stale move matches nothing, and each writes a `CONTRACT` audit row. Signing sends a `contract.signed` webhook. An empty `effectiveTo` means open-ended: it never expires. A billing account has **one `ACTIVE` contract at a time** (`contract_one_active_per_billing_account_idx`), and `effectiveTo` must be after `effectiveFrom` (`contract_effective_order`).

## Creating and signing

`POST /api/organizations/[orgId]/contracts` needs `contracts.manage` (`OWNER`) on an `ACTIVE` sponsor. The dashboard form and the API do not share defaults.

| Field              | API default | New contract form                                       |
| ------------------ | ----------- | ------------------------------------------------------- |
| `status`           | `DRAFT`     | `ACTIVE`, or `DRAFT` while another contract is in force |
| `effectiveFrom`    | now         | today, at 00:00 IST                                     |
| `paymentTermsDays` | 30          | 30; hidden on `WALLET`                                  |
| `autoRenew`        | on          | off                                                     |

`autoRenew` decides more than renewal: with it off, [every seat closes at its own period end](08-cycle-engine-and-rollover.md#when-a-period-ends).

| Refusal                 | When                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 403 `LICENCE_SET_BY_US` | A licence fee, model or cycle in the request, or a `LICENSE` account ([who sets up a licence](#only-familiarise-sets-up-a-licence))         |
| 400                     | A billing account or purchase order of another organisation                                                                                 |
| 409 `PO_REQUIRED`       | Signing without a purchase order when the organisation requires one. The new, draft and renew forms choose one                              |
| 500                     | A second `ACTIVE` contract on the account. The create and sign routes do not translate the index violation, so the dashboard offers neither |

## Only Familiarise sets up a licence

We pay the experts whatever the licence costs, so the fee is ours to agree. An owner or finance can't choose a licence when creating an organisation or changing how it pays, can't write a fee, model or cycle, can't add a contract on a `LICENSE` account and can't start a draft on one. Each is refused with 403 `LICENCE_SET_BY_US`, and the pages say "Ask us". Contracts without a licence, and renewing or changing one on the same fee, model and cycle, stay theirs.

A platform admin does it on the organisation page, through `PATCH /api/admin/organizations/[orgId]/billing-account` with `licence` (`model`, `cycle`, `feePaise`) and a `reason` (`invoices.manage`, step-up, one ops-log row and the organisation's activity log). A change also sends `expectedContractId`, the licence's contract as the form showed it, and a set-up sends none; if another licence is in force by then, the answer is 409 `LICENCE_CHANGED` and nothing changes:

| The organisation           | What happens                                                                                                                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Has had no licence         | It moves to `LICENSE` once [nothing is open](../00-foundations/03-funding-and-programs.md#what-blocks-a-change), and gets a signed contract and its `BillingSubscription`               |
| Has a licence in force     | An amendment from today with the new fee. The [days used](#days-used-before-a-change) are invoiced first, on the figure sent as `licenceBillPaise`. The same fee is `LICENCE_UNCHANGED` |
| Had a licence that is over | A new signed contract takes the account's one subscription, with the new terms, a fresh billing clock and nobody counted yet ([what it refuses](#a-new-licence-after-one-has-ended))    |

A draft licence contract written before this rule can only be deleted; then the admin sets the licence up.

### A new licence after one has ended

A billing account has one `BillingSubscription`, so the new licence takes over the row, by compare-and-set on it as read. The old contract keeps its invoices. No day is lost or billed twice:

| Refusal                             | When                                                                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 409 `LICENCE_ALREADY_SET_UP`        | The old licence's contract is not `EXPIRED` or `TERMINATED` (a draft licence counts)                                                                   |
| 409 `LICENCE_DAYS_NOT_INVOICED`     | Days of the old term are on no invoice; the message names them. A job bills them, or an admin [raises the invoice by hand](#an-invoice-raised-by-hand) |
| 409 `LICENCE_DAYS_ALREADY_INVOICED` | The new start falls before the last day already invoiced                                                                                               |

## Changing terms

**Terms lock** once a contract is not `DRAFT`, or has an invoice, or has a seat that has not ended (`isContractTermsLocked()`). A `PATCH` of `effectiveFrom`, `effectiveTo`, `paymentTermsDays` or `terms` then answers 409 `CONTRACT_TERMS_LOCKED`. `billingAccountId` and `rateCardId` are not accepted by `PATCH` at all. `autoRenew`, `purchaseOrderId` and `signedAt` stay editable, although on an ended contract nothing reads `autoRenew`, and the dashboard says so.

## Superseding

`POST .../contracts/[contractId]/supersede` writes a successor with the new terms and retires the old one. Omitted fields carry over. The successor is inserted as a draft first, because the index refuses a second `ACTIVE` contract.

```mermaid
sequenceDiagram
  accTitle: Supersede transaction
  accDescr: The route checks the old contract, invoices the licence days used, inserts the successor as a draft, claims the old one, promotes the successor, then moves programmes and the subscription.
  participant O as Owner
  participant R as Route
  participant D as Postgres
  O->>R: supersede (AMENDMENT or RENEWAL)
  R->>D: check old ACTIVE and its purchase order
  opt the licence fee changes
    R->>D: claim the licence clock, invoice the days used
  end
  R->>D: insert successor as DRAFT
  R->>D: claim old, set its end status
  alt claim lost
    R-->>O: 409, all rolled back
  else claim won
    R->>D: successor to ACTIVE
    R->>D: move programmes and subscription
    R-->>O: 201
  end
```

| `reason`    | Successor starts                                  | Successor ends by default      | Old becomes  | Extra                                 |
| ----------- | ------------------------------------------------- | ------------------------------ | ------------ | ------------------------------------- |
| `AMENDMENT` | now                                               | the old `effectiveTo`          | `TERMINATED` | Accrued bookings are invoiced at once |
| `RENEWAL`   | now, or on the old `effectiveTo` if it has passed | [one term](#one-term) after it | `EXPIRED`    |                                       |

The old contract closes in the same transaction, so **a successor may not start in the future** (400 `FUTURE_START`); bookings carry on without a break.

### One term

A renewal, by hand or by itself, runs as long as the term it renews (`renewedEnd()` in `lib/enterprise/contract-term.ts`):

- **Whole India calendar months** renew for the same number of months, so a year stays a year across a leap year and a monthly term keeps its day. Month ends work as they do for [periods](08-cycle-engine-and-rollover.md#months-are-counted-in-india): 31 January to 28 February, then to 31 March. A contract with a licence also keeps the day its licence started, so a year that began on 29 February ends on the 28th, and on the 29th again in a leap year: its days and its licence periods never part.
- **Anything else** renews for the same length in days.

A contract renewed early spans more than one term, so the next renewal measures from the replaced contract's end.

**Moves:** every programme (with its seats), and the licence subscription, which only the platform's door re-prices. **Stays:** invoices, rate cards owned by the old contract, and the free-form `terms`. The old row records `supersededByContractId`, which is unique, with `supersededAt` and the reason.

It refuses a contract that is not `ACTIVE` (409 `CONTRACT_NOT_ACTIVE`) or already superseded (409 `CONTRACT_ALREADY_SUPERSEDED`), and an organisation that requires a purchase order when the successor would have no active, unexpired one (409 `PO_REQUIRED`). `purchaseOrderId` may name another of the organisation's orders, which must be active and unexpired (409 `PO_NOT_ACTIVE`; 400 for another organisation's); omitted, the old one carries over. It runs **no terminate guard**: an amendment ends the old contract even with live seats or unpaid invoices, and the invoices keep their `contractId`.

### Why terms are superseded and not edited

**Enforced by** the term lock and the unique `supersededByContractId`.

Invoices were issued under the old terms, so editing them would rewrite what those bills meant. A successor keeps each term's invoices with the term that raised them.

| Considered                        | Why not                                                   |
| --------------------------------- | --------------------------------------------------------- |
| Edit the dates and rates in place | Issued invoices would point at terms that no longer exist |

**Example.** Wipro moves from 60 to 45 days of payment terms mid-term. An `AMENDMENT` ends the old contract as `TERMINATED`, the Engineer Leadership programme and its seats move to the successor, and any invoice already raised stays on the old row.

## Term end

Checkout stops sponsoring at `effectiveTo` itself, whatever the jobs do. The organisation stays online, and booked sessions go ahead.

**Expiry** (`expire-contracts`, hourly from 03:35 to 19:35 UTC, 10 contracts a run) takes `ACTIVE` contracts that ended by 03:00 UTC that day. A contract with `autoRenew` on that no renewal has claimed gets one day's grace. In one Serializable transaction it sets `EXPIRED`, invoices [the licence's last days](#the-end-of-a-term), sets the programmes `EXPIRED`, closes `ACTIVE` and `PAUSED` seats (one still running ends now) and frees their billed seats, and writes one audit row per seat. Owners and maintainers are told.

**Renewal** (`auto-renew-contracts`, at :15) copies an ended `autoRenew` contract into a successor one term long, starting at the old end. In one Serializable transaction it inserts the successor as `DRAFT`, expires the old contract with `supersessionReason` `RENEWAL`, makes the successor `ACTIVE`, and moves the programmes (with their seats) and the licence subscription. It [invoices the old term's last period](#the-end-of-a-term) first and restarts the billing clock at the new term. It claims the contract by stamping `autoRenewedAt`, so a second run skips it. It runs before the cycle job (:20), so a seat ending with the term rolls onto the successor instead of closing. It takes 10 contracts a run, so when more end on one day, the cycle job can close the seats of those still waiting. It does not check the purchase order.

For a term ending Thursday 1 April 2027 at 00:00 IST (31 March 18:30 UTC), with `autoRenew` on:

| When (IST)              | What happens                                                         |
| ----------------------- | -------------------------------------------------------------------- |
| Thursday 1 April, 00:00 | Members can no longer book on the organisation                       |
| Thursday 1 April, 08:45 | Renewal writes the successor, and members' programmes move to it     |
| Thursday 1 April, 08:50 | The cycle job rolls seats whose next period fits inside the new term |

Nothing warns that a contract is about to end. Only a licence subscription sends a reminder, seven days before an invoice date, so note the date elsewhere.

## Licence fee and the term

The fee on a `BillingSubscription` is billed **after** each period, and only while the contract is `ACTIVE` and in term on an `ACTIVE` organisation ([invoices](../../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md)). Therefore:

- The last period ends with the term, and [is invoiced then](#the-end-of-a-term).
- An early renewal leaves the billing clock as it is: the running period is invoiced once, at its own end, under the successor and at the successor's fee. An amendment that keeps the fee, the model and the cycle does the same (`licencePeriodCarriesOn()`), so it raises no extra invoice.
- Any other amendment, a renewal of a term that has already ended, and a manual end [invoice the days used](#days-used-before-a-change) first.
- **Renew a licence contract while it is `ACTIVE`.** No organisation can add a contract on the account, so after a licence has ended only the platform can [set up the next one](#a-new-licence-after-one-has-ended).

A manual `TERMINATED` or `EXPIRED` edit ends the subscription and zeroes its seat count. The expiry job leaves it.

### The end of a term

Whatever of a licence is not yet invoiced when its term ends is invoiced on that contract, by the same writer and on the same amounts as [the days used before a change](#days-used-before-a-change): whole periods as whole lines, and a last period the term cuts short by its days. A run of periods a job missed goes on one invoice, a line each.

Three jobs can reach an ended term, and whichever claims the licence clock first bills it:

| Job                              | When it bills                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `generate-subscription-invoices` | The contract ran out (`ACTIVE` or `EXPIRED`) and the clock has not reached its end |
| `auto-renew-contracts`           | It carries the licence on: the old term's last days, on the old contract           |
| `expire-contracts`               | It ends the contract, before the seats close, so a per-person fee counts them      |

Each invoices inside its own transaction, so a run that fails leaves neither an invoice nor a moved clock, and the next run tries again. The organisation must be `ACTIVE`, as for any licence invoice.

**When it cannot be invoiced** (no GST registration, or the organisation is suspended) the days stay open:

- A term that ran out keeps "The last licence period isn't invoiced yet" blocking a new way of paying, and the licence job bills it once it can.
- A contract ended by hand with days left open is billed by the same job, once it can be invoiced.
- A renewal carries the billing clock on instead of restarting it, and the running period is billed later under the successor, at the same fee.

A per-person fee charges the whole rate for each person who held a place for the whole period, and [by the day](09-ended-places-and-closing.md#one-rule-for-joining-and-leaving) for each one who joined or left in it. A period with neither [passes without an invoice](09-ended-places-and-closing.md#a-period-nobody-held-a-place-in).

**Example.** A yearly fee of ₹12,00,000.00 on a term from 1 January 2027 to 1 January 2028. On 1 January 2028 the licence job invoices ₹12,00,000.00 plus 18% GST for 1 January to 31 December, and moves the clock to 1 January 2028. The expiry job then ends the contract and finds nothing to bill.

### An invoice raised by hand

A platform admin's invoice (`POST /api/admin/organizations/[orgId]/invoices`, `invoices.manage`) counts as licence days only when it names the contract and the days (`contractId`, `billingCycleStart`, `billingCycleEnd`, the end day not included). The invoice window on the organisation page asks for them on a licence organisation. Those days are then left out of every later licence invoice, and an invoice for days already invoiced answers 409 `LICENCE_DAYS_ALREADY_INVOICED`. An invoice with no days is for something else and changes nothing. A suspended organisation can be invoiced [only this way](09-ended-places-and-closing.md#before-the-organisation-closes).

Cancelling a draft of licence days gives them back to billing, and the licence job bills them again. This holds after the contract has ended too, so days used are never lost with a draft. Once a later period has started, or a new contract or licence has taken over, the days would never come back, so the answer is 409 and the draft stays. **One licence period has one live automatic invoice**, which the database enforces (`organization_invoice_one_per_licence_period`). Voiding an issued licence invoice, automatic or by hand, writes off the days the clock has passed; days it has not passed are billed again. To correct one, void it and raise a new invoice naming the same days.

Before this billing is first released, [check for hand invoices without days](../50-operations/02-runbooks.md#before-licence-term-billing-is-first-released).

### Days used before a change

`settleUsedLicence()` (`lib/payments/billing/used-licence.ts`) invoices them in the transaction that replaces or ends the contract, on the old contract and its payment terms, through the writer the licence job uses: GST, purchase order, number, journal, webhook and owners' notice, plus an `INVOICE_GENERATED` audit row.

**The amount** for each period, before tax, is `fee × days used ÷ days in the period`, rounded once, half up, to a paisa.

- Days are whole India days. The day of the change belongs to the new terms, and the day a contract is ended is not charged. A term that ran out is used up to its end.
- The fee is the flat fee, or the rate for the days each place was held ([one rule](09-ended-places-and-closing.md#one-rule-for-joining-and-leaving)).
- A period that ended before the licence job reached it is billed whole, as its own line.
- Days already on an invoice for the account's contracts, [one raised by hand](#an-invoice-raised-by-hand) included, are not billed again. The new terms' first period starts after the invoiced days that run on from the change without a gap; an invoice for later days leaves the days before it billable, and its own days are left out when their period is billed.

**Example.** A flat ₹3,10,000.00 a month, from 1 January 2027, is changed on 13 January. Twelve of 31 days are ₹1,20,000.00, and with 18% GST the invoice is ₹1,41,600.00. The new fee's first period starts on 13 January.

**Once.** The licence clock moves past those days by a compare-and-set on the terms as read, the same claim the licence job makes, and the invoices already raised are read under it. So of two requests, or a request and a job, one bills a day; the other changes nothing.

**The figure is agreed first.** `GET .../contracts/[contractId]` returns `licenceBill` to whoever may change the contract, the page shows it, and the request sends its total back as `licenceBillPaise`. Any other amount, or none when something is owed, answers 409 `LICENCE_BILL_CHANGED` with the right `licenceBill`.

| Case                                                    | What happens                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| No purchase order covers it, or the address is missing  | The invoice waits as a `DRAFT` for the platform to issue                                           |
| GST registration is missing                             | A new fee is refused (403 `GST_REGISTRATION_REQUIRED`). Ending is allowed and leaves the days open |
| A per-person licence nobody used in the period is ended | No invoice, and the days pass, so nothing stays open                                               |

Ending by hand needs every seat to be over first, so a per-person licence's last invoice is usually made of ended places only.

## Terminating

`PATCH` with `status: "TERMINATED"` ends a live contract early. Look for the two guards.

```mermaid
flowchart TD
  accTitle: Terminate guards
  accDescr: Only an active contract can be terminated, and only when no seat is still running and no invoice under it is issued or overdue.
  A["PATCH TERMINATED"] --> B{"ACTIVE?"}
  B -->|"no"| X["409<br/>ILLEGAL_TRANSITION"]
  B -->|"yes"| C{"Any seat not<br/>yet ended?"}
  C -->|"yes"| Y["409, cancel<br/>the seats first"]
  C -->|"no"| D{"ISSUED or OVERDUE<br/>invoice under it?"}
  D -->|"yes"| Z["409 CONTRACT_HAS_<br/>OUTSTANDING_INVOICES"]
  D -->|"no"| E["Used licence days invoiced,<br/>TERMINATED,<br/>programmes EXPIRED"]
```

The guards cost an operator some steps. Without them a member would hold an allowance with no contract under it, and money owed would lose its term. A `DRAFT` invoice has billed nothing, so it does not block. **A `PATCH` to `EXPIRED` runs neither guard** and closes live seats at once. The dashboard offers only Terminate.

**Example.** Wipro's owner terminates the seeded contract. It answers 409: three seats still run, to 1 January. The owner cancels each seat, which frees it and tells the member, and tries again. The seeded invoice is a `DRAFT`, so it passes. The contract becomes `TERMINATED` and the Engineer Leadership programme `EXPIRED`.

`DELETE` removes only a `DRAFT` with no programmes, with any rate cards it owns. Anything signed is terminated instead, so the audit trail stays.

## Who may call what

| Route under `/api/organizations/[orgId]/contracts` | Verb              | Needs                                                                  |
| -------------------------------------------------- | ----------------- | ---------------------------------------------------------------------- |
| list and `[contractId]`                            | `GET`             | `contracts.read` (`OWNER`, `MAINTAINER`, `BILLING_ADMIN`) on a sponsor |
| list                                               | `POST`            | `contracts.manage` (`OWNER`), `ACTIVE` sponsor                         |
| `[contractId]`                                     | `PATCH`, `DELETE` | the same                                                               |
| `[contractId]/supersede`                           | `POST`            | the same                                                               |

## Where in code

| What                      | Where                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Routes and request shapes | `app/api/organizations/[orgId]/contracts/`, `schemas/contracts.ts`                                                                  |
| Lock and allowed moves    | `lib/enterprise/config-lock.ts`, `lib/enterprise/transitions.ts`                                                                    |
| Renewal and expiry        | `jobs/contracts/auto-renew-contracts.ts`, `jobs/contracts/expire-contracts.ts`                                                      |
| Closing seats             | `closeContractSeats()` in `lib/api/organizations/seat-count.ts`                                                                     |
| Licence billing           | `jobs/billing/generate-subscription-invoices.ts`, `lib/payments/billing/licence-invoice.ts`, `used-licence.ts`, `licence-places.ts` |
| Writers                   | `lib/enterprise/create-contract.ts`, `lib/enterprise/replace-contract.ts`, `lib/enterprise/set-up-licence.ts`                       |
| Dashboard                 | `app/dashboard/organization/[orgId]/contracts/`                                                                                     |

## Deprecated & Superseded Approaches

- Editing a signed contract's terms in place, or a `Contract.kind` column. A successor records why it replaced the old one; `TERMINATION_REPLACEMENT` is a reason nothing writes.
- GitHub Actions workflows for the contract jobs. The ticker runs them.
- Expiring a contract's programmes on supersede or renewal. They move to the successor.
