---
title: Organisation scenarios, end to end
type: tutorial
band: 60-scenarios-and-verdicts
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# Organisation scenarios, end to end

One walkthrough for each shape of organisation, using the seeded ones: who pays, what is written, who earns, and what can go wrong.

Two settings decide whether you can reproduce them. Organisation-funded bookings are refused while the platform is not GST-registered, so set `PLATFORM_GSTIN` ([why](../00-foundations/01-overview.md#why-organisations-buy-only-after-gst-registration)). Host earnings exist only with `ENABLE_HOST_ORGS` on. Both are assumed below.

## Five choices that shape an organisation

| Choice            | Values                                     | Where it lives                 |
| ----------------- | ------------------------------------------ | ------------------------------ |
| Capability        | sponsor (`canSponsor`), host (`canHost`)   | `Organization`                 |
| Funding source    | `PERSONAL`, `WALLET`, `INVOICE`, `LICENSE` | the sponsor's `BillingAccount` |
| Programme type    | `LICENSED_SEAT`, `CREDIT_POOL`             | `Program`, under a `Contract`  |
| Overage behaviour | `BLOCK`, `CHARGE_ORG`, `CHARGE_MEMBER`     | the programme's config table   |
| Payout recipient  | `SELF`, `ORGANIZATION`                     | the expert's `OrgMembership`   |

The table leaves out price caps and covered plan types, which narrow a programme further ([funding and programmes](../00-foundations/03-funding-and-programs.md)). The two questions that fix the shape come first.

```mermaid
flowchart TD
  accTitle: Choosing an organisation's shape
  accDescr: Whether an organisation pays for members and whether its experts sell decide if it is a sponsor, a host or both. A sponsor then picks a funding source.
  A{"Pays for members'<br/>sessions?"} -->|"no"| H{"Its experts<br/>sell?"}
  H -->|"no"| N["Refused: needs one<br/>capability"]
  H -->|"yes"| HO["Host:<br/>LearnPro"]
  A -->|"yes"| B{"Its experts<br/>sell too?"}
  B -->|"no"| SP["Sponsor:<br/>Wipro"]
  B -->|"yes"| HY["Both:<br/>IIT Madras"]
  SP --> F{"How does<br/>it pay?"}
  HY --> F
  F --> S["PERSONAL, WALLET,<br/>INVOICE or LICENSE"]
```

## The cast

These are the rows `prisma/seedFiles/14a-create-organizations.ts` writes in the default seed mode. All surnames are Anderson.

| Organisation              | Shape                              | People                                                                                                                           |
| ------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Wipro Limited             | Sponsor, `INVOICE`, seat programme | Samantha (owner); learners Olivia, Patrick, Priya                                                                                |
| IIT Madras                | Both, `WALLET`, credit pool        | Charlotte (owner); salaried professors Andrew, Angela; experts Arjun, Benjamin, Catherine; students Rachel, Raj, Rebecca, Robert |
| LearnPro Academy          | Host, rate card 10 / 10 / 80       | Daniel (owner); experts Aarav, Aditi, Alex, Amit, Ananya                                                                         |
| Arjun Anderson's Coaching | Host                               | Arjun (owner)                                                                                                                    |

Sarah (a learner in no organisation) and Grace (an expert in none) appear as outsiders. A rate card split reads platform / organisation / expert, on the price before GST; each share is rounded down and the organisation takes the remainder. `14c-seed-org-appointments-and-feedback.ts` also writes some finished bookings straight to the database; their amounts carry no GST and are not what checkout computes.

## Wipro: a sponsor billed by invoice

**Setup.** Wipro's billing account is on `INVOICE` with a credit limit of ₹1,00,00,000.00 (1,000,000,000 paise). Its seat programme covers consultations and classes, 12 sessions per seat per period, with `CHARGE_ORG` past that and a price cap of ₹10,000.00 per session. Assume Olivia's seat has used 3, as `14a` leaves it. The seed also writes a purchase order of ₹50,00,000.00 and a `DRAFT` invoice, `WIPRO-2026-0001`, for ₹1,18,000.00; the draft is a fixture and bills none of the bookings below.

**Booking.** Olivia books a ₹4,000.00 consultation with LearnPro's Aarav. GST adds ₹720.00, so the price is ₹4,720.00 (472,000 paise). Nothing is charged: checkout writes the payment `SUCCEEDED`, one `INVOICE_ACCRUAL` leg of the full ₹4,720.00, and moves the seat from 3 sessions used to 4. Two organisations are on the payment, Wipro as sponsor and LearnPro as host.

| Journal `booking:<paymentId>` | Dr ₹ (paise)        | Cr ₹ (paise)        |
| ----------------------------- | ------------------- | ------------------- |
| `ORG_RECEIVABLE(wipro)`       | ₹4,720.00 (472,000) |                     |
| `PLATFORM_FEE`                |                     | ₹400.00 (40,000)    |
| `ORG_PAYABLE(learnpro)`       |                     | ₹400.00 (40,000)    |
| `EXPERT_PAYABLE(aarav)`       |                     | ₹3,200.00 (320,000) |
| `GST_PAYABLE`                 |                     | ₹720.00 (72,000)    |

**Afterwards.** On the 1st of the next month, from 04:00 UTC, the unbilled accrual joins one Wipro invoice, and paying it clears the receivable ([example 3](../../finance/50-b2b/05-worked-examples.md#example-3-the-overage-reaches-the-invoice)). Aarav's and LearnPro's shares follow the normal earnings hold and payout.

**The 13th session.** At 12 of 12 the same ₹4,000.00 booking is over the cap, so the whole ₹4,720.00 (472,000 paise) moves from the `INVOICE_ACCRUAL` leg to an `OVERAGE_INVOICE_ACCRUAL` leg. The total and the journal do not change. For a ₹12,000.00 booking, ₹14,160.00 (1,416,000 paise) with GST, the price cap treats only ₹10,000.00 (1,000,000 paise) as overage, and ₹4,160.00 (416,000 paise) stays on the ordinary leg. The seed gives this programme no surcharge and no ceiling; the API would require a ceiling. [Example 2](../../finance/50-b2b/05-worked-examples.md#example-2-wipros-learner-goes-past-the-cap-invoice-rail) adds both.

**What can go wrong**

- **On a fresh seed, every such booking is refused.** An invoice-funded sponsor needs a verified domain, and the seed creates none (403, `DOMAIN_VERIFICATION_REQUIRED`).
- Unbilled accruals plus open invoices may not pass the credit limit (402, `ORG_CREDIT_LIMIT_REACHED`). A sponsor still `PENDING_VERIFICATION` is also held to ₹50,000.00, and until it pays a first invoice its bookings' earnings wait in `PENDING_TRUST`.
- With `ENABLE_DUNNING_SUSPEND` on, an overdue invoice past its reminders blocks new bookings (402, `BILLING_SUSPENDED_DUNNING`).
- A seat goes only to a member with the learner persona (`SPONSOR_SEAT_ROLE`), and never to the person assigning it (`SPONSOR_SELF`).

## IIT Madras: sponsor and host on one payment

**Setup.** The wallet holds ₹14,70,000.00 (147,000,000 paise) after the full seed. "IIT Student Coaching Pool" covers consultations and mentorships with ₹10,000.00 (1,000,000 paise) per seat, a price cap of ₹5,000.00 per session and `BLOCK`. IIT Madras has no rate card of its own, so the default 10 / 10 / 80 applies.

**Booking.** Raj, assumed to have an unused seat, books a ₹3,000.00 consultation with Angela. She is salaried (`payoutRecipient = ORGANIZATION`), so IIT Madras takes the expert share as well as its own.

Look for the one transaction that both spends the wallet and records what IIT Madras earns.

```mermaid
sequenceDiagram
  accTitle: IIT Madras sponsors a student and hosts the professor
  accDescr: A student books a salaried professor. In one transaction the wallet is debited, the seat meter rises, and the journal records the platform fee, the host share owed back to IIT Madras and GST.
  participant R as Raj
  participant C as Checkout
  participant D as Postgres
  R->>C: book Angela, pay with IIT Madras
  C->>C: member, consent, seat, GST
  C->>D: debit wallet 354,000 paise
  alt short or frozen wallet
    D-->>C: refuse
  else over the pool or price cap
    D-->>C: refuse, debit rolled back
  else covered
    C->>D: WALLET leg, meter +354,000
    C->>D: earnings and booking journal
    C-->>R: confirmed, nothing to pay
  end
```

| Journal `booking:<paymentId>` | Dr ₹ (paise)        | Cr ₹ (paise)        |
| ----------------------------- | ------------------- | ------------------- |
| `WALLET(iit-madras)`          | ₹3,540.00 (354,000) |                     |
| `PLATFORM_FEE`                |                     | ₹300.00 (30,000)    |
| `ORG_PAYABLE(iit-madras)`     |                     | ₹2,700.00 (270,000) |
| `GST_PAYABLE`                 |                     | ₹540.00 (54,000)    |

The wallet falls to ₹14,66,460.00 (146,646,000 paise) and Raj's seat has ₹6,460.00 (646,000 paise) left. IIT Madras spends ₹3,540.00 as sponsor and is owed ₹2,700.00 as host. The two are separate lines and are never netted; the ₹2,700.00 reaches it through an [organisation payout](../../finance/40-payouts/05-org-payouts-and-clawbacks.md). Had Raj chosen Benjamin, who is paid directly, the split would be ₹300.00 (30,000 paise) to the platform, ₹300.00 (30,000 paise) to IIT Madras and ₹2,400.00 (240,000 paise) to Benjamin.

**What can go wrong**

- **A ₹5,000.00 listing is refused.** With GST it costs ₹5,900.00, over the ₹5,000.00 price cap (402, `PROGRAM_SESSION_CAP_REACHED`). The dearest listing that fits is ₹4,237.29.
- A third ₹3,000.00 booking would take the seat to ₹10,620.00, past ₹10,000.00, and is refused the same way. The programme says `MONTHLY`, but the seeded seat runs from 1 January to 1 January, so this budget covers that whole span.
- A short wallet refuses with 402 and a frozen one with 409; the transaction leaves nothing behind.
- Booking Charlotte, who is an owner, is allowed and writes a `RELATED_PARTY_BOOKING` audit row, so finance can see organisation money going to one of its own owners.

A credit pool that only partly covers a booking is worked through in [example 2b](../../finance/50-b2b/05-worked-examples.md#example-2b-a-credit-pool-straddling-its-budget-reference-sponsor).

## LearnPro Academy: a host

**Setup.** LearnPro has no billing account and no programme. It has a rate card, a verified payout account and five experts, each paid directly.

**Booking.** Sarah books a ₹2,000.00 consultation with Aditi and pays ₹2,360.00 (236,000 paise) by card. The payment has no sponsoring organisation, and its `hostOrganizationId` is LearnPro. The journal posts when the capture is confirmed.

| Journal `booking:<paymentId>` | Dr ₹ (paise)        | Cr ₹ (paise)        |
| ----------------------------- | ------------------- | ------------------- |
| `GATEWAY_CLEARING`            | ₹2,360.00 (236,000) |                     |
| `PLATFORM_FEE`                |                     | ₹200.00 (20,000)    |
| `ORG_PAYABLE(learnpro)`       |                     | ₹200.00 (20,000)    |
| `EXPERT_PAYABLE(aditi)`       |                     | ₹1,600.00 (160,000) |
| `GST_PAYABLE`                 |                     | ₹360.00 (36,000)    |

For a salaried expert, the shape a consulting firm wants, `ORG_PAYABLE` would be ₹1,800.00 (180,000 paise) and there would be no expert line: the firm is paid and pays its own people. An operator sets that on the expert's membership ([expert lifecycle](../30-programs-and-lifecycle/03-expert-lifecycle.md)).

**What can go wrong**

- With `ENABLE_HOST_ORGS` off there is no host share: the sale splits like an independent expert's.
- A platform-funded discount code is refused on a hosted expert's sale (`DISCOUNT_NOT_APPLICABLE`), because the host split leaves nothing to fund it from.
- Changing the rate card does not move money already earned. The split is resolved as of the booking time and stamped on the earnings row.
- A webinar or class co-hosted by someone who is not an active expert of the organisation that owns it pays that co-host themself; their own organisation gets a row only on a plan it owns.
- The expert who sells the plan, when at two hosts, earns through the one that owns the plan, and otherwise through the oldest membership. A co-host never falls back to a membership. The next section shows the effect.

## Grace and Arjun: when the organisation layer does nothing

**Grace** belongs to no organisation. Sarah's ₹2,000.00 booking with her has no sponsor, host, seat or organisation earnings. At the 20 % fallback platform fee, with no waiver and no approved fee schedule, the journal is `Dr GATEWAY_CLEARING` ₹2,360.00 (236,000 paise) against `PLATFORM_FEE` ₹400.00 (40,000), `EXPERT_PAYABLE(grace)` ₹1,600.00 (160,000) and `GST_PAYABLE` ₹360.00 (36,000). `resolveOrgSplit` returns nothing, so the organisation code changes nothing here.

**Arjun** looks like a solo expert, and has his own one-person organisation, but the seed also made him an outside expert of IIT Madras, and did so first. A personal plan has no owning organisation, so the oldest host membership wins. The same ₹2,000.00 booking with Arjun therefore credits `ORG_PAYABLE(iit-madras)` with ₹200.00 (20,000 paise), the platform with ₹200.00 and Arjun with ₹1,600.00 (160,000 paise). His own organisation earns from it only when the plan sold is one it owns.

## What happens later

These run on the clock, so none fires right after a seed; move a date into the past to watch one.

| When                           | What happens                                             | Read                                                                                    |
| ------------------------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| A seat's period ends           | It rolls into a new period with zeroed meters, or closes | [cycle engine](../30-programs-and-lifecycle/08-cycle-engine-and-rollover.md)            |
| A contract reaches its end     | A successor contract replaces it, or it expires          | [contract lifecycle](../30-programs-and-lifecycle/07-contract-lifecycle.md)             |
| An invoice passes its due date | Reminders, then an optional block on new bookings        | [invoices and dunning](../../finance/50-b2b/04-invoices-purchase-orders-and-dunning.md) |
| A wallet falls below its floor | An alert only; no money moves                            | [wallet](../../finance/50-b2b/02-wallet-and-top-ups.md)                                 |

## Where in code

| Step                        | File                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| Seeded organisations        | `prisma/seedFiles/14a-create-organizations.ts`, `14c-seed-org-appointments-and-feedback.ts` |
| Sponsor gates               | `lib/payments/checkout/org-funding.ts`                                                      |
| Leg and meter               | `lib/payments/checkout/commit/org-utilization.ts`                                           |
| Host choice, split, journal | `lib/payments/payouts/earnings-service.ts` (`resolveOrgSplit`)                              |
| Rate card                   | `lib/api/organizations/rate-card.ts`                                                        |
| Related-party flag          | `lib/enterprise/related-party.ts`                                                           |

Every posting is defined in [postings](../../finance/20-ledger/04-postings.md). Seeded logins are in [mock credentials](../../team/mock-credentials.md).

## Deprecated & Superseded Approaches

- Walkthroughs built on unseeded organisations (Acme Advisory, Acmeware) were dropped in favour of the seeded ones.
- Multi-collaborator bookings no longer defer their journal; every paid booking posts `booking:<paymentId>` with all shares.
- A licensed booking is not journal-free: it posts one that debits `DISCOUNT`.
- There is no `BLOCKED` overage status; a booking the circuit breaker refuses is rolled back.
- The billing crons are no longer GitHub Actions workflows; the [ticker](../../finance/70-operations/01-scheduled-jobs.md) runs them.
