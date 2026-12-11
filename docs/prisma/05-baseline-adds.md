---
title: Baseline adds (per-change specification)
type: reference
audience: the engineers who write the baseline add pull requests, and the owner who decided the calls
status: built on the baseline branch
last-reviewed: 2026-12-08
---

# Baseline adds (per-change specification)

The columns the cutover baseline adds, with proposed names and types. How to read an entry, how the live numbers were taken and the owner's calls are in [`03-baseline-changes-overview.md`](./03-baseline-changes-overview.md). AD-01 to AD-04 are **built on the `feat/cutover-baseline` branch** and reach `dev` with it on cutover day; what was built, and the four places it differs from this spec, are in [`../decisions/2026-12-09-baseline-adds.md`](../decisions/2026-12-09-baseline-adds.md). The entries below are kept as the specification they were built from.

Each add had to earn its place: before proposing a column, the entry shows that the fact is not already stored. Names follow the meaning of the fact (`prisma/AGENTS.md`, rules 7 and 8): `buyerGstin`, not `gstin`; `gatewayOrderId`, not `providerOrderId` for a gateway's order id. The collection UI for the new address is a follow-up issue for the enterprise session, as the owner decided; it is not part of these entries.

| Id    | Add                                                  | New columns | Renames | Owner decision     |
| ----- | ---------------------------------------------------- | ----------- | ------- | ------------------ |
| AD-01 | Registered address on `OrganizationTaxInfo`          | 4           | 0       | Decided 8 December |
| AD-02 | Buyer and supplier snapshot on `OrganizationInvoice` | 10          | 1       | Decided 8 December |
| AD-03 | Typed gateway order on `WalletTopUp`                 | 2           | 2       | Accepted item      |
| AD-04 | `PayoutAccount.fundAccountValidationId`              | 1           | 0       | Accepted item (P3) |

Totals: 17 new columns, 3 renames, 3 new unique constraints and 1 new CHECK.

## What an Indian GST tax invoice must say

These are the requirements AD-01 and AD-02 meet. They are taken from the CGST Rules, 2017 as published by the Central Board of Indirect Taxes and Customs (CBIC), and from the GST e-invoice portal. Clause letters are those of the CBIC consolidated Rules (1 June 2021 edition at `cbic-gst.gov.in`); the lettering has moved with later amendments, so the clause **content** is what to check against the current text on `taxinformation.cbic.gov.in`.

| Requirement                                                                                                                                                                                                                  | Source                                                                                                | Where it lands                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| The supplier's name, address and GSTIN                                                                                                                                                                                       | Rule 46 clause (a)                                                                                    | `supplierName`, `supplierAddress`, `supplierGstin` (AD-02)                                                                       |
| A consecutive serial number of at most sixteen characters, in one or more series, using letters, numerals, hyphen and slash, unique for a financial year                                                                     | Rule 46 clause (b); the same wording in Rule 53(1A)(c) for credit and debit notes                     | The 16-character limit on the four document-number columns (AC-C1)                                                               |
| The recipient's name, address and GSTIN (or Unique Identity Number), if registered                                                                                                                                           | Rule 46 clause (d); Rule 53(1A)(e) for a credit or debit note                                         | `buyerLegalName`, `buyerAddressLine1`, `buyerAddressLine2`, `buyerCity`, `buyerPincode`, `buyerGstin` (AD-02), copied from AD-01 |
| The recipient's name, address, delivery address and the name of the State and its code, if the recipient is **un-registered** and the taxable supply is ₹50,000 or more (and, on request, below that)                        | Rule 46 clauses (e) and (f); Rule 53(1A)(f)                                                           | The same columns; `buyerStateCode` carries the code                                                                              |
| Place of supply with the name of the State, for inter-State supply                                                                                                                                                           | Rule 46 clause (n)                                                                                    | `OrganizationInvoice.placeOfSupply` (already stored)                                                                             |
| Whether tax is payable on reverse charge                                                                                                                                                                                     | Rule 46 clause (p)                                                                                    | `OrganizationInvoice.reverseCharge` (already stored)                                                                             |
| For a credit or debit note: the serial number and date of the corresponding tax invoice                                                                                                                                      | Rule 53(1A)(g)                                                                                        | `CreditNote.invoice` and its `invoiceNumber`, `issuedAt` (already stored)                                                        |
| An e-invoice reported to the Invoice Registration Portal carries the buyer's GSTIN, legal name, place of supply, address line 1, location, pincode and state as mandatory fields; address line 2 and trade name are optional | The IRIS IRP "Notified E-invoice Schema" page on the GST e-invoice portal, which marks these with `*` | The address columns of AD-01 and the snapshot of AD-02 feed `BuyerDtls` in `lib/compliance/irp-payload.ts`                       |

Sources read for this page, all on 8 December 2026:

- CBIC, Central Goods and Services Tax Rules, 2017, Part A (Rules), 1 June 2021 edition: `https://cbic-gst.gov.in/pdf/01062021-CGST-Rules-2017-Part-A-Rules.pdf` (Rule 46 and Rule 53).
- CBIC tax repository, Rule 46: `https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter6/rule46_v1.00.html` (the search result pointing at the current text; the page's certificate did not verify from this session, so it was **not read** and the clause wording above comes from the 2021 PDF).
- GST e-invoice portal, notified e-invoice schema: `https://einvoice6.gst.gov.in/content/notified-e-invoice-schema/` (field names and the mandatory marks).

**Not verified from an official source:** the maximum lengths and the format of the e-invoice fields (the page lists names and mandatory marks only), the PIN-code format, and the current turnover threshold above which an organisation's invoices must be reported to the portal (the portal page read says ₹10 crore from 1 October 2022, while the schema comment in `prisma/schema.prisma` records ₹5 crore; they were not reconciled). Before the columns are sized, take the lengths from the schema file on the e-invoice portal and the threshold from the chartered accountant. The proposed caps below are the audit's and are marked "to confirm".

## AD-01. Registered address on `OrganizationTaxInfo`

**What and where.** Model `OrganizationTaxInfo` (table `OrganizationTaxInfo`, key `organizationId`). Four new nullable columns, placed beside `legalName`, `gstin` and `gstStateCode`:

| Field                    | Type                       | Meaning                                                                                                                                   |
| ------------------------ | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `registeredAddressLine1` | `String? @db.VarChar(100)` | First line of the address on the organisation's GST registration or, when unregistered, its principal place of business (to confirm: 100) |
| `registeredAddressLine2` | `String? @db.VarChar(100)` | Optional second line                                                                                                                      |
| `registeredCity`         | `String? @db.VarChar(50)`  | The IRP "location" (`Loc`) (to confirm: 50)                                                                                               |
| `registeredPincode`      | `String? @db.VarChar(6)`   | Six-digit PIN                                                                                                                             |

**Why a fact not stored.** No organisation address exists anywhere in the schema: `Organization`, `OrganizationTaxInfo` and `BillingAccount` have none (`git grep -ni "address\|pincode" prisma/schema.prisma` finds only `User.address`, the consumer and supplier invoice snapshots and unrelated vendor text). `lib/compliance/irp-payload.ts` builds `BuyerDtls` with `Gstin`, `LglNm`, `Pos` and `Stcd` only, so every upload would fail the portal's mandatory-field check once e-invoicing is switched on.

**The state column the owner listed.** The decision names "state code" among the address columns. This spec adds none: `OrganizationTaxInfo.gstStateCode` (`String? @db.VarChar(2)`) already holds the organisation's GST state, `app/api/organizations/[orgId]/route.ts` derives it from the GSTIN prefix when there is one, and `lib/compliance/state-codes.ts` (`numericStateCode`) turns it into the numeric code the portal wants. A second state column on the same row could disagree with it. The owner decided this on 8 December: reuse `gstStateCode`, no second column. One related defect is left for the owner to widen: `gstStateCode` holds either alpha (`KA`, as seeds `14a` write it) or numeric (`29`) values, and every consumer normalises through `numericStateCode`; a baseline CHECK `"gstStateCode" ~ '^[0-9]{2}$'` plus a numeric-only write would end that, at the cost of the seeds and the patch route changing to numeric. That is not in the audit; it is listed as an alternative, not proposed.

**Writers and readers.** None today. Writers to add: the organisation patch route (`app/api/organizations/[orgId]/route.ts`: the Zod patch schema and `buildTaxInfoUpsert`) and, later, the enterprise follow-up's form. Readers to add: `createOrgInvoice` (`lib/payments/billing/create-org-invoice.ts`), the monthly rollup (`lib/payments/billing/invoice-rollup.ts`) and `jobs/billing/generate-subscription-invoices.ts` copy the fields into AD-02's snapshot at issue time; nothing else reads the live address.

**Live data.** `OrganizationTaxInfo`: 10 rows. `gstin` is set on 2 of them; the other 8 are unregistered buyers whose invoices need the address under Rule 46 clause (e) once a supply reaches ₹50,000. `gstStateCode` is set on 8 of the 10 (6 numeric such as `29`, 2 alpha such as `KA`), and `legalName` on none, so `buyerLegalName` falls back to `Organization.name` on every seeded organisation today. `Organization` has 10 rows, none with an address.

**Baseline edit.**

```prisma
model OrganizationTaxInfo {
  // …existing fields…
  registeredAddressLine1 String? @db.VarChar(100)
  registeredAddressLine2 String? @db.VarChar(100)
  registeredCity         String? @db.VarChar(50)
  registeredPincode      String? @db.VarChar(6)
}
```

```sql
-- prisma/sql/check-constraints.sql
ALTER TABLE "OrganizationTaxInfo" ADD CONSTRAINT "organization_tax_info_address_complete"
  CHECK (
    ("registeredAddressLine1" IS NULL) = ("registeredCity" IS NULL)
    AND ("registeredCity" IS NULL) = ("registeredPincode" IS NULL)
    AND ("registeredPincode" IS NULL OR "registeredPincode" ~ '^[1-9][0-9]{5}$')
  );
```

The CHECK makes the address all-or-nothing, so a half-filled address can never reach an invoice. (The PIN pattern is the usual Indian form, six digits without a leading zero; it is not taken from an official source here, see above.)

**Code change.** Add the four fields to the organisation patch schema and to `buildTaxInfoUpsert`; add a refusal `ORG_ADDRESS_REQUIRED` in `createOrgInvoice` beside the existing `GST_STATE_REQUIRED`, raised when an invoice is issued (not when it is drafted) and the organisation has no complete address; a draft may be created without one, and the issue step takes the snapshot (AD-02). Recommendation: require it for every issued organisation invoice, because Rule 46 clause (d) needs the address of a registered recipient and clause (e) that of an unregistered one above ₹50,000, and one rule is simpler to explain than two. Alternative: require it only for registered buyers and for supplies of ₹50,000 (5,000,000 paise) or more. Seed `14a-create-organizations.ts` must be extended to write an address for each seeded organisation (Wipro Limited, IIT Madras and the others), or no seeded invoice can issue.

**Risk.** Issuing an invoice starts to fail for an organisation with no address. That is the intent, and the refusal text must tell the owner of the organisation where to add it, which is why the form follow-up must ship before the first real invoice. The CHECK rejects a PATCH that sends line 1 without a city.

**Proof.** `create-org-invoice-address.test.ts` **(new)**: an organisation without an address cannot issue (`ORG_ADDRESS_REQUIRED`), with a complete address it can. `baseline-integrity-checks.db.test.ts` **(new)** inserts a half-filled address and a `012345` pincode and expects `organization_tax_info_address_complete` to refuse both.

## AD-02. Buyer and supplier snapshot on `OrganizationInvoice`

**What and where.** Model `OrganizationInvoice` (table `OrganizationInvoice`). It mirrors what `ConsumerInvoice` already stores (`supplierName`, `supplierGstin`, `supplierAddress`, `supplierStateCode`, `buyerName`, `buyerAddress`, `buyerStateCode`), with the buyer address split into the parts the portal needs.

| Field               | Type                      | Meaning                                                                                                   |
| ------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `buyerGstin`        | `String? @db.VarChar(15)` | **Rename** of today's `gstin`. The buyer's GSTIN, null for an unregistered buyer                          |
| `buyerLegalName`    | `String?`                 | The recipient's legal name on the day of issue: `OrganizationTaxInfo.legalName`, else `Organization.name` |
| `buyerAddressLine1` | `String?`                 | From AD-01                                                                                                |
| `buyerAddressLine2` | `String?`                 | From AD-01                                                                                                |
| `buyerCity`         | `String?`                 | From AD-01                                                                                                |
| `buyerPincode`      | `String? @db.VarChar(6)`  | From AD-01                                                                                                |
| `buyerStateCode`    | `String? @db.VarChar(2)`  | The numeric GST state code of the buyer, normalised by `numericStateCode`                                 |
| `supplierName`      | `String?`                 | `COMPANY_INFO.name` on the day of issue                                                                   |
| `supplierGstin`     | `String? @db.VarChar(15)` | The platform's GSTIN (`PLATFORM_GSTIN`) on the day of issue                                               |
| `supplierAddress`   | `String?`                 | `COMPANY_INFO.registeredAddress` on the day of issue                                                      |
| `supplierStateCode` | `String? @db.VarChar(2)`  | The supplier's numeric state code                                                                         |

That is 10 new columns and 1 rename. All ten are **nullable in the schema and required at issue**. A `DRAFT` invoice can be created for an organisation that has no address yet (it has no `issuedAt`), so a draft carries whatever the organisation has at creation, possibly nothing. The snapshot is taken again, in full, in the same update that moves the invoice to `ISSUED` (the two callers of `transitionOrgInvoice` that issue a draft: the invoice `PATCH` route and the issue helper in `create-org-invoice.ts`), and a CHECK then guarantees every issued invoice has all ten. A draft is never printed as a tax invoice.

```sql
-- prisma/sql/check-constraints.sql
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "organization_invoice_parties_complete"
  CHECK (
    "issuedAt" IS NULL
    OR ("buyerLegalName" IS NOT NULL AND "buyerAddressLine1" IS NOT NULL AND "buyerCity" IS NOT NULL
        AND "buyerPincode" IS NOT NULL AND "buyerStateCode" IS NOT NULL
        AND "supplierName" IS NOT NULL AND "supplierGstin" IS NOT NULL
        AND "supplierAddress" IS NOT NULL AND "supplierStateCode" IS NOT NULL)
  );
```

`buyerGstin` and `buyerAddressLine2` stay optional at issue: an unregistered buyer has no GSTIN, and a second line is optional on the portal.

**Why the facts are not already stored.** The invoice stores only the buyer's `gstin`. The PDF route (`app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pdf/route.ts`) re-renders after its cache window with the **live** `Organization.name`, the **live** `OrganizationTaxInfo.gstin` (not the invoice's own `gstin`) and today's `getPlatformSupplier()` identity. The IRP uploader (`jobs/compliance/irp-uploader.ts`) takes `candidate.organization.taxInfo?.gstin` from the live organisation as well, while filtering on the invoice's own `gstin`. The credit-note PDF route (`credit-notes/[creditNoteId]/pdf/route.ts`) does the same. So an issued tax invoice can change after it is issued. `ConsumerInvoice` already avoids this by snapshotting at issue time; the organisation invoice has nothing.

**Worked example.** Wipro Limited (seeded organisation `wipro`, GSTIN `29AABCW1234K1Z5`, Karnataka) is invoiced on Tuesday 2 February 2027 at 10:30 IST for a ₹1,00,000 programme fee (10,000,000 paise). The supplier is in Haryana (state code `06`) and the buyer in Karnataka (`29`), so the supply is inter-State: IGST at 18 percent is ₹18,000 (1,800,000 paise) and the total is ₹1,18,000 (11,800,000 paise). The number is `WIPRO-2026-001` (fiscal year 2026 runs April 2026 to March 2027), 14 characters, within the 16 allowed. On 1 March 2027 the organisation renames itself in billing settings. Today the January or February PDF, once its cache expires, is re-rendered with the new name while the stored IRN was computed on the old one, so the printed document and the portal record disagree. With the snapshot, the PDF and the IRP payload read `buyerLegalName` from the row and print the name as issued.

**Writers and readers.**

- **Writers (all three minters):** `createOrgInvoice` (`lib/payments/billing/create-org-invoice.ts`), the monthly rollup `lib/payments/billing/invoice-rollup.ts` and `jobs/billing/generate-subscription-invoices.ts`. Each already reads the organisation's `taxInfo`; each adds the address and `legalName` to its select and copies them. All three build the supplier from `getPlatformSupplier()` (`lib/pdf/supplier.ts`), which returns `name`, `gstin` and `address`; the state code is `numericStateCode(supplier.gstin, null) ?? REGISTERED_OFFICE.stateCode`, exactly as `lib/payments/billing/consumer-invoice.ts` computes it.
- **Readers to move onto the snapshot:** the invoice PDF route and the credit-note PDF route (both print live data today), `jobs/compliance/irp-uploader.ts` (the `BuyerDtls` buyer), `lib/compliance/irp-payload.ts` (`IrpPayloadBuyer` gains `address1`, `address2`, `location`, `pincode`, and `BuyerDtls` gains `Addr1`, `Addr2`, `Loc`, `Pin`), `jobs/compliance/gst-outward-register-export.ts` (already reads `inv.gstin` as `buyerGstin`; it reads `note.invoice?.gstin` for credit notes, so its select changes to `buyerGstin`), and the invoice export route.
- **The credit note.** Rule 53(1A) puts the same supplier and recipient particulars on a credit note. Recommendation: `CreditNote` keeps no copy and reads them through its `invoice` relation, which is immutable once issued. This holds only while `CreditNote.invoiceId` is set; live, the one credit note has it, and the relation is `SetNull`, so the baseline should make it `Restrict` (AC-F, D-items) or the credit note needs its own snapshot. Alternative: copy the same eleven columns onto `CreditNote`. Choose before the pull request.

**Live data.** `OrganizationInvoice`: 6 rows; `gstin` is set on 5 of the 6 (so one invoice has no buyer GSTIN at all and prints as to an unregistered buyer). `CreditNote`: 1 row, `invoiceId` set. No existing row has a snapshot, which is irrelevant after the reseed.

**Baseline edit.**

```prisma
model OrganizationInvoice {
  // rename: gstin → buyerGstin   (no @map after the cutover: the column is born as "buyerGstin")
  buyerGstin        String? @db.VarChar(15)
  buyerLegalName    String?
  buyerAddressLine1 String?
  buyerAddressLine2 String?
  buyerCity         String?
  buyerPincode      String? @db.VarChar(6)
  buyerStateCode    String? @db.VarChar(2)
  supplierName      String?
  supplierGstin     String? @db.VarChar(15)
  supplierAddress   String?
  supplierStateCode String? @db.VarChar(2)
  // CHECK organization_invoice_parties_complete: all ten are set once issuedAt is
}
```

The filter in `irp-uploader.ts` (`gstin: { not: null }`) becomes `buyerGstin: { not: null }`; the invoice-number `@db.VarChar(16)` is AC-C1.

**Code change.** The three minters, the two PDF routes, the IRP uploader and payload, the register export, the invoice export route, the types the compiler flags in the invoice list and detail UIs, and the seeds. (`app/dashboard/organization/[orgId]/settings/GeneralPanel.tsx` shows `OrganizationTaxInfo.gstin`, a different field, and is unchanged.) The webhook payload `invoice.issued` is unchanged by this add.

**Risk.** The PDF's `org: { name, gstin }` and `supplier` inputs change shape, so the PDF renderers' props change; the compiler finds them. A bug where a minter copies the **live** `taxInfo.gstin` into `buyerGstin` while the address comes from another read would reintroduce the mix; the three minters should share one helper (`snapshotInvoiceParties(tx, orgId)` in `lib/payments/billing/`) so the snapshot is one read, one copy.

**Proof.** `org-invoice-snapshot.test.ts` **(new)**: issue an invoice for a seeded organisation, change `Organization.name`, `OrganizationTaxInfo.legalName`, the address and the GSTIN, change `COMPANY_INFO.name` through a mocked module, then render the PDF input, build the IRP payload and export the register row, and assert every output still carries the issue-day values. The three minters each get a case asserting the eleven columns are written. The existing `__tests__/enterprise/irp-payload.test.ts`, `irp-payload-crn.test.ts` and `__tests__/compliance/irp-b2b-scope.test.ts` are extended to assert `Addr1`, `Loc` and `Pin` are populated.

## AD-03. Typed gateway order on `WalletTopUp`

**What and where.** Model `WalletTopUp` (table `WalletTopUp`).

| Field                                      | Type              | Change                                                                                                     |
| ------------------------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `providerOrderId` → `clientIdempotencyKey` | `String @unique`  | **Rename.** It holds our own idempotency key (`we_<uuid>`), not a provider order id                        |
| `providerPaymentId` → `gatewayPaymentId`   | `String? @unique` | **Rename and unique.** The gateway payment id set on confirm; reconcile looks it up and nothing indexes it |
| `gatewayOrderId`                           | `String? @unique` | **New.** The Razorpay `order_…` id, set when the order is minted                                           |
| `orderMintClaimId`                         | `String?`         | **New.** The claim token that is today packed into `notes` as `claim_id=…`                                 |

`notes` goes back to a human note.

**Why a fact not stored.** The Razorpay order id exists only inside the free-text `notes` as `razorpay_order=<id>`. The state already exists; this types it. `notes` also carries the `pending` and `claiming` placeholders and a `claiming_at` timestamp.

**Writers and readers of `notes` as data.**

- `app/api/organizations/[orgId]/billing-account/wallet/top-ups/route.ts` writes `razorpay_order=pending`, then a claim string `client_key=…;razorpay_order=claiming;claiming_at=…;claim_id=…`, then `razorpay_order=<order id>`; it compares and swaps on `notes` as a compare-and-set, and reads it back with `parseMintedOrderId`.
- `lib/api/organizations/wallet.ts`: `parseMintedOrderId` and `initiateTopUp`.
- `lib/payments/webhooks/capture-rail.ts` finds the top-up for a captured order with `where: { notes: { contains: "razorpay_order=<id>" } }`, a `LIKE '%…%'` scan, and then re-checks the match with `parseMintedOrderId`.
- `scripts/cleanup/cleanup-abandoned-org-top-ups.ts` filters on `notes: { contains: "razorpay_order=order_" }`.

The `providerOrderId` readers are in `app/api/organizations/[orgId]/billing-account/wallet/route.ts`, the `top-ups/[topUpId]` route and its `verify` route, `lib/payments/webhooks/capture-rail.ts` (`walletEntryOrderId: topUp.providerOrderId`) and `lib/api/organizations/wallet.ts`; 13 production files in all.

**Live data.** `WalletTopUp`: 5 rows. Two have `razorpay_order=` in `notes`. None of the five `providerOrderId` values starts with `we_` (seed values), so the live rows do not show the code's format. No two rows share a `providerPaymentId`. The capture lookup scan therefore only ever sees a handful of rows today; it is a correctness and a growth problem, not a current slowness.

**Baseline edit.**

```prisma
model WalletTopUp {
  clientIdempotencyKey String  @unique
  gatewayOrderId       String? @unique
  gatewayPaymentId     String? @unique
  orderMintClaimId     String?
  // notes: a human note only
}
```

**Code change.**

1. The top-up route: the claim compare-and-set moves from `notes` to `orderMintClaimId` (`updateMany({ where: { id, status: "PENDING", orderMintClaimId: null }, data: { orderMintClaimId: claimId } })`), the mint stamps `gatewayOrderId`, and reuse answers from `gatewayOrderId`. Takeover of a claim that was never completed is preserved as it works today and not given an age limit: the claim compare-and-set matches on the claim value the retry last read (now `orderMintClaimId`, or null for a placeholder), so a retry with the same client key can take over a row whose claimant died before stamping `gatewayOrderId`, and `scripts/cleanup/cleanup-abandoned-org-top-ups.ts` reaps rows that never complete. Whether to add an age limit (for example, derived from `updatedAt` with a constant beside the route) is a question for the builder to raise with the owner; this spec adds none, and the claim path was not re-read line by line. The `typeof prisma.walletTopUp?.updateMany === "function"` guards in that file are runtime duck-typing on a typed client (root `AGENTS.md` section 4.1) and are deleted in the same rewrite.
2. `capture-rail.ts`: `findUnique({ where: { gatewayOrderId: orderId } })`; delete `parseMintedOrderId`.
3. `cleanup-abandoned-org-top-ups.ts`: filter on `gatewayOrderId: { not: null }`.
4. Seeds write `gatewayOrderId` for confirmed top-ups.

**Risk.** Money path: a capture that cannot find its top-up is parked, not credited. The lookup becomes exact and indexed, which removes a way to match the wrong row, but a misplaced rename leaves captures unmatched; the existing `ParkedCapture` handling is the safety net, and the tests below prove the two routes agree. The `claiming_at` timestamp inside the claim string is read nowhere else; `updatedAt` serves any staleness need. This is a Sonnet-plus-review money change.

**Proof.** `wallet-topup-capture-by-order.test.ts` **(new)**, with the existing `__tests__/enterprise/sweep-orphaned-topup-captures.test.ts`, `wallet-doors.test.ts` and `__tests__/payments/topup-verify-row-ownership.test.ts` updated for the renamed columns: a capture webhook finds its top-up by `gatewayOrderId` with no `notes` text; a second order with a similar id string does not match; two concurrent mints for one key yield one `gatewayOrderId`; a second row with the same `gatewayPaymentId` is refused (`baseline-integrity-checks.db.test.ts` **(new)**).

## AD-04. `PayoutAccount.fundAccountValidationId`

**What and where.** Model `PayoutAccount` (table `PayoutAccount`): `fundAccountValidationId String? @unique @db.VarChar(32)`, the RazorpayX validation id (`fav_…`) returned by the reverse penny drop. Priority P3 in the audit, accepted.

**Why a fact not stored.** `settleReversePennyDrop` in `lib/payments/payouts/reverse-penny-drop.ts` takes the validation id as an argument and serialises overlapping re-polls with a Redis lock named `rpd:settle:<validationId>`; its comment says the schema has no column for it, so the lock is the claim, and a re-poll finds the created account by the masked tail and IFSC. The validation id is also the bank-ownership proof.

**Writers and readers.** None for a column. After the add, `settleReversePennyDrop` stamps it when it creates the account and re-polls look it up; the Redis lock stays (it serialises the work, the column makes the claim durable). The `VarChar(32)` cap is the audit's and no vendor publishes a maximum (the vendor-id rule in AC-C): treat it as a sanity cap, to confirm.

**Live data.** `PayoutAccount`: 64 rows. All 64 `ifscCode` values that exist are 11 characters.

**Baseline edit.** The one column, with its unique. A second RazorpayX validation for the same id is then impossible at the database.

**Code change.** `reverse-penny-drop.ts` (stamp on create, look up on re-poll) and its tests.

**Risk.** The vendor boundary is the only place this duplicates something, so a unique constraint is the right guard. If RazorpayX reuses a validation id across accounts, the unique refuses the second; the vendor contract says it does not.

**Proof.** `reverse-penny-drop-validation-id.test.ts` **(new)**: a replayed poll for one validation id returns the existing account and creates no second one. `baseline-integrity-checks.db.test.ts` **(new)** for the unique.

## Deprecated & Superseded Approaches

- **Reading the buyer's identity from live organisation data at render time.** Superseded by the snapshot (AD-02); the three live reads named above are deleted, not kept as a fallback.
- **Packing the gateway order id, a claim token and a timestamp into `WalletTopUp.notes`.** Superseded by AD-03. The `razorpay_order=pending` and `claiming` placeholders and `parseMintedOrderId` are deleted with it.
- **`OrganizationInvoice.gstin` as the buyer's GSTIN.** Renamed `buyerGstin`; the old name remains only in the dated audit and in the `jobs/compliance/irp-uploader.ts` filter until the baseline pull request changes it.
- **A Redis lock as the only claim on a penny-drop validation.** Superseded by the unique column (AD-04); the lock stays for serialisation only.
