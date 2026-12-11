---
title: Baseline drops (per-change specification)
type: reference
audience: the engineers who write the baseline drop pull requests
status: planned
last-reviewed: 2026-12-09
---

# Baseline drops (per-change specification)

Every column, model, enum and enum value that the cutover baseline deletes, with the evidence and the work for each. How to read an entry, how the live numbers were taken and the owner's calls are in [`03-baseline-changes-overview.md`](./03-baseline-changes-overview.md). Everything here is **(planned)**.

Two rules apply to every entry. First, a drop and the code that read or wrote the column land in one pull request, because the Prisma client no longer has the field and the compiler fails every leftover. Second, a seed that writes a dropped column changes in the same pull request. Names are Prisma names as of 8 December 2026; the live table is given when it differs.

| Id    | Drop                                                                           | Columns | Models | Owner decision              |
| ----- | ------------------------------------------------------------------------------ | ------- | ------ | --------------------------- |
| DR-01 | Replay resale                                                                  | 14      | 1      | Decided 8 December          |
| DR-02 | The dead tax cluster on `ExpertProfile`, with the cleartext PAN                | 12      | 0      | Decided 8 December          |
| DR-03 | `ExpertProfile.residencyStatus` and the `ResidencyStatus` enum                 | 1       | 0      | Accepted item               |
| DR-04 | Every `currency` column on an INR-only model, and the `Currency` enum          | 24      | 0      | Decided 8 December          |
| DR-05 | The display-currency columns                                                   | 5       | 0      | Decided 8 December          |
| DR-06 | The LUT columns on `ExpertTaxInfo`                                             | 2       | 0      | Decided 8 December          |
| DR-07 | Dead organisation columns                                                      | 9       | 0      | Accepted; one conditional   |
| DR-08 | Organisation payout, invoice and tax-info placeholders                         | 14      | 0      | Accepted item               |
| DR-09 | Booking utilisation and usage-ledger columns                                   | 4       | 0      | Accepted item               |
| DR-10 | Dead columns on compliance, meeting, referral, overage and notification tables | 22      | 0      | Accepted items              |
| DR-11 | `SupportFlowOutcome.helpfulRating`                                             | 1       | 0      | Decided 8 December (call f) |
| DR-12 | Three dead models                                                              | 0       | 3      | Accepted item               |
| DR-13 | Stored derivations and unenforced arrays                                       | 7       | 0      | Decided and accepted        |
| DR-14 | Enum values, two enums moved to TypeScript, the referral reward columns        | 2       | 0      | Accepted items              |

Totals: 117 column entries across the fourteen drops, 116 distinct, because `bankCurrency` is listed in both DR-02 and DR-04 (DR-04 also names `contractCurrency` and `reportingCurrency`, which DR-07 therefore leaves out of its 9); 4 models (`RecordingPurchase`, `RegularTime`, `PlanEndChoice`, `MeetingAttendance`); 15 enum values; 9 enum types removed with their columns or models (`RecordingListingStatus`, `RecordingPurchaseStatus`, `ResidencyStatus`, `Currency`, `ParentEntityType`, `TaxJurisdiction`, `PayoutRailProvider`, `NotificationRoutingMode`, `PlanEndChoiceStatus`); 2 enum types moved to TypeScript (`SupportThreadCategory`, `WalletReason`); and 1 enum merge.

## DR-01. Replay resale

**What.** Model `RecordingPurchase` (table `RecordingPurchase`), the enums `RecordingListingStatus` and `RecordingPurchaseStatus`, and 14 columns on `Recording` (table `Recording`): `listingStatus` (`RecordingListingStatus`, default `DRAFT`), `listPricePaise` (`BigInt?`), `listingTitle` (`String?`), `listingDescription` (`String?`, `@db.Text`), `tags` (`String[]`), `slug` (`String?`, `@unique`), `publishedAt` and `unpublishedAt` (`DateTime?`), `previewClipUrl` (`String?`), `previewClipDuration` (`Int?`), `previewTranscript` (`String?`, `@db.Text`), `previewClipStoragePath` (`String?`), `consentAttestedAt` (`DateTime?`) and `consentAttestedById` (`String?`, with the relation `consentAttestedBy`). Also the back-relations `Recording.purchases`, `User.recordingPurchases` and `User.recordingsConsentAttested`, the index `@@index([listingStatus, publishedAt])`, and the `slug` unique.

**Writers and readers today.** None in production. The money extension map in `lib/prisma-extensions.ts` names `recordingPurchase` (it maps the purchase amount to a number). The recording update route (`app/api/stream/recordings/[recordingId]/route.ts`) destructures `previewClipStoragePath` only to strip it from the mutation response. The sidecar `prisma/sql/check-constraints.sql` names `listingStatus`, `listPricePaise`, `consentAttestedAt` and `consentAttestedById` in `Recording_storage_and_publish_check`. The preview-bucket helper `lib/stream/recording-storage.ts` (`RECORDING_PREVIEWS_BUCKET`) and the registry entry `recordings-previews` in `lib/storage/bucket-policies.ts` serve the preview clips. Tests only: `__tests__/stream/replay-sale-columns-unread.test.ts` pins that nothing else names them; `__tests__/payments/org-owned-product-refund.test.ts` mocks `recordingPurchase`; the fixtures in `recording-batch-sharing`, `recording-operator-access`, `recording-crud-and-consent`, `recordings-read`, `list-recordings-previews`, `RecordingPlayerModal` and `org-scope-payload-allowlist` carry the preview fields. The 2026-11-29 decision record (`docs/decisions/2026-11-29-files-and-media.md`) deleted the routes and says this schema change waits for the contract step, which the baseline is.

**Live data.** `Recording`: 180 rows; `listingStatus` is `DRAFT` on all 180 and every other listed column is null or empty on all 180. `RecordingPurchase`: 0 rows. Storage: the `recordings-previews` bucket does not exist on the shared project and holds no objects.

**Baseline edit.**

```prisma
// remove: model RecordingPurchase, enum RecordingListingStatus, enum RecordingPurchaseStatus
// model Recording: remove the 14 columns, `consentAttestedBy`, `purchases`, and
//   @@index([listingStatus, publishedAt])
// model User: remove `recordingPurchases` and `recordingsConsentAttested`
```

In `prisma/sql/check-constraints.sql`, reduce `Recording_storage_and_publish_check` to its storage arm and rename it `Recording_storage_check`:

```sql
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_storage_check"
  CHECK (
    ("storageType" = 'PLATFORM' AND ("status" = 'EXPIRED' OR "storagePath" IS NOT NULL))
    OR ("storageType" <> 'PLATFORM' AND "status" <> 'AVAILABLE')
  );
```

**Code change.** Delete the `recordingPurchase` entry in `lib/prisma-extensions.ts`; delete the destructure in the recording update route; drop `RECORDING_PREVIEWS_BUCKET`, its delete call in `lib/stream/recording-storage.ts` and the `recordings-previews` entry in `lib/storage/bucket-policies.ts` (update `docs/storage/01-storage-map-and-buckets.md` and the erasure expectations in `__tests__/compliance/erasure-recording-ownership.test.ts` and `__tests__/stream/recording-object-delete.test.ts`); remove the preview fields from the test fixtures above; delete `__tests__/stream/replay-sale-columns-unread.test.ts`. Seeds: remove any listing field the recording seed writes (none was found by `git grep`).

**Risk.** Irreversible for a future resale feature: rebuilding means a new model, and that is the owner's intent. The renamed CHECK must be applied by the migration that creates the table, not by a later push, or `scripts/ci/check-db-sidecars.ts` fails on the old name.

**Proof.** `npx tsc --noEmit`; `baseline-drops-absent.test.ts` **(new)** asserting the three types and 14 columns are absent; `baseline-integrity-checks.db.test.ts` **(new)** inserting an `AVAILABLE` platform recording without a `storagePath` and expecting `Recording_storage_check` to refuse it.

## DR-02. The dead tax cluster on `ExpertProfile`

**Status.** Built on `feat/cutover-baseline` (sub-PR A1). `TdsConsultantInput` is `{ panOnFile?: boolean }`; `createOrgPayoutBatch` no longer writes `OrganizationPayout.dtaaRateApplied`, which DR-08 drops. The new schema test is `__tests__/schema/baseline-drops-money-absent.test.ts`.

**What.** Table `ConsultantProfile`, 12 columns: `tdsLowerRateCert` (`String?`), `tdsLowerRateCertValidFrom` and `tdsLowerRateCertValidTo` (`DateTime?`), `tdsLowerRateCertRateBps` (`Int?`), `tdsSection` (`String?`), `tdsRateBps` (`Int?`), `providerCountry` (`String`, default `"IN"`), `swiftBic`, `ibanOrAccount` and `rbiPurposeCode` (`String?`), `bankCurrency` (`Currency`, default `INR`; dropped by DR-04) and `panNumber` (`String?`, `@db.VarChar(10)`, **cleartext PAN**). The audit counts 11 for the cluster and `panNumber` separately; the owner's note says 11 "including" it. Both mean the same twelve.

**Writers and readers today.** One writer: seed `prisma/seedFiles/14a-create-organizations.ts` writes `tdsSection: "194J"`, `tdsRateBps: 1000` and `providerCountry: "IN"`. No route writes any of the twelve: the tax-information route (`app/api/consultant/tax-info/route.ts`) takes a `panNumber` **request key** but stores it encrypted in `ExpertTaxInfo.panEncrypted` and `panLast4`, so that key stays; only the profile column goes. Readers: the only caller of `computeTdsForPayout` is `computeResidentPayoutTds()` in `lib/payments/payouts/shared-lifecycle.ts`, which passes literal `null` for `panNumber`, `tdsSection`, `tdsRateBps`, `tdsLowerRateCert` and `providerCountry`. `lib/compliance/tds.ts` branches on them (an explicit section override, the Section 197 certificate branch and the DTAA branch that reads `providerCountry` and `lib/compliance/dtaa-rates.json`); those branches are unreachable. `lib/data/consultant-public.ts` lists all twelve in its public-field deny list; `lib/data/consultant-detail.ts`, `lib/data/explore-experts.ts`, `lib/data/explore-programs.ts` and `app/api/admin/earnings/route.ts` only mention them in comments about what never to select. `lib/observability/sentry-scrubber.ts` scrubs the word `panNumber` and stays. The `tdsSection` and `tdsRateBps` hits in `jobs/compliance/tds-26q-draft-export.ts`, `lib/compliance/tds-return.ts`, `lib/payments/tax/tds-service.ts`, `lib/data/consultant-earnings-analytics.ts` and the earnings pages are on `TDSRecord`, not on the profile, and stay.

**Live data.** `ConsultantProfile`: 36 rows. Non-null: `panNumber` 5 (all 10 characters, none with an encrypted twin, because `ConsultantTaxInfo` has 0 rows), `tdsSection` 5 (all `194J`), `tdsRateBps` 5 (all `1000`), `providerCountry` 36 (all `IN`, the default), `bankCurrency` 36 (all `INR`, the default). `tdsLowerRateCert`, its three companions, `swiftBic`, `ibanOrAccount` and `rbiPurposeCode`: 0 of 36.

**Before the baseline.** The five live `panNumber` values were nulled on the live database on 8 December 2026 (5 rows, with the owner's approval); a read-only recheck shows 36 profiles with 0 non-null `panNumber`. The counts above are from before that update. The column drops at the baseline.

**Baseline edit.** Delete the twelve fields from `model ExpertProfile`.

**Code change.**

1. `lib/compliance/tds.ts`: remove the Section 197 branch, the DTAA branch, `DTAA_RATES`, the explicit-section override and the `dtaaRateApplied` field of `TdsComputation`; shrink `TdsConsultantInput` to `{ panOnFile?: boolean }` (the encrypted PAN is on `ExpertTaxInfo`), and keep PAN validation (`isValidPan`), the no-PAN fallback and `computeTdsPaiseFromBps`. Delete `lib/compliance/dtaa-rates.json`.
2. `lib/payments/payouts/shared-lifecycle.ts`: `computeResidentPayoutTds` passes only `panOnFile`.
3. `lib/payments/payouts/org-payout-service.ts`: stop writing `dtaaRateApplied` (DR-08 drops the column).
4. `lib/data/consultant-public.ts`: delete the twelve names from the deny list. Update the comments in the three `lib/data` files and the admin earnings route.
5. Seed `14a-create-organizations.ts`: remove the three writes. `__tests__/enterprise/tds-derivation.test.ts` and `tds-org-payout-input.test.ts`: remove the certificate and DTAA cases.

**Risk.** A real payee with a Section 197 certificate would be withheld at the standard rate. That is what happens today, because nothing can record the certificate: for example, an expert certified at 0.5 percent under Section 197 whose gross is ₹10,000 (1,000,000 paise) is withheld at the 194-O rate. If the owner later plans non-resident or Section 197 support, it is rebuilt on `ExpertTaxInfo` with `@db.Date` dates, not here. Removing the deny-list entries is safe only after the columns are gone, because the entries are what keep a stray `select: true` from leaking them.

**Proof.** `__tests__/enterprise/tds-derivation.test.ts` (updated) must still show the standard 194-O path: a resident payee with a PAN on file and gross ₹10,000 (1,000,000 paise) is withheld at the resolved rate, and without a PAN at the 5 percent no-PAN rate; a **(new)** case asserts `computeTdsForPayout` has no certificate or country input. `baseline-drops-absent.test.ts` **(new)**. `__tests__/security/consultant-projection-profiles.test.ts` and `__tests__/security/route-authz-and-pii.test.ts` already assert the public projections omit these names and keep passing.

## DR-03. `ExpertProfile.residencyStatus` and the `ResidencyStatus` enum

**Status.** In the A2 dry run (with DR-04 and DR-08).

**What.** `ExpertProfile.residencyStatus` (`ResidencyStatus`, default `RESIDENT`, table `ConsultantProfile`) and the enum `ResidencyStatus`. The fact lives on `ExpertTaxInfo.isIndianResident` (`Boolean`, default `true`) and `ExpertTaxInfo.country`.

**Writers and readers today.** No production writer; seed `14a-create-organizations.ts` writes `RESIDENT`. Readers: `lib/collaborators/service.ts` (`getStanding` selects it and also ORs the tax-info flag), `lib/compliance/tds.ts` (type only, removed by DR-02), the deny list in `lib/data/consultant-public.ts` and comments in `lib/data/consultant-detail.ts` and `explore-programs.ts`; `lib/payments/payouts/shared-lifecycle.ts` passes the literal `"RESIDENT"` (removed by DR-02).

**Live data.** 36 rows, all `RESIDENT` (the default); 0 non-default.

**Baseline edit.** Remove the field and the enum.

**Code change.** In `getStanding`, drop the `residencyStatus === "NON_RESIDENT"` test and read `taxInfo.isIndianResident` only. Remove the seed value and the deny-list entry.

**Risk.** None for behaviour: the removed arm can never be true. It does remove one of two homes for a fact, which is the point.

**Proof.** `__tests__/collaborators/` standing tests keep passing with a fixture that has `isIndianResident: false` returning the non-resident outcome; `baseline-drops-absent.test.ts` **(new)**.

## DR-04. Every `currency` column on an INR-only model, and the `Currency` enum

**Status.** In the A2 dry run. Payloads keep `currency: "INR"` from `SETTLEMENT_CURRENCY` (`lib/payments/settlement-currency.ts`, with `withSettlementCurrency` for response rows); see `docs/decisions/2026-12-09-settlement-currency-on-the-wire.md`.

**What.** Settlement is INR only (`assertInrSettlement` in `lib/payments/validation/currency-guards.ts` refuses everything else), and every money column beside these is named `…Paise`, which already says INR. Delete these 22 columns of type `Currency`, plus two more columns on `OrganizationInvoice`, plus the enum:

| Model                                                            | Column                                                                                          |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `Organization`                                                   | `contractCurrency`, `reportingCurrency` (also listed with the dead organisation columns, DR-07) |
| `BillingAccount`                                                 | `currency`                                                                                      |
| `WalletTopUp`                                                    | `currency`                                                                                      |
| `OrganizationEarnings`                                           | `currency`                                                                                      |
| `OrganizationPayout`                                             | `currency`                                                                                      |
| `ConsumerInvoice`                                                | `currency`                                                                                      |
| `PurchaseOrder`                                                  | `currency`                                                                                      |
| `LedgerAccount`                                                  | `currency` (also part of `@@unique([org, expert, kind, currency])`)                             |
| `ExpertProfile`                                                  | `bankCurrency` (also in DR-02)                                                                  |
| `ConsultationPlan`, `MentorshipPlan`, `WebinarPlan`, `ClassPlan` | `priceCurrency`                                                                                 |
| `Payment`                                                        | `currency`                                                                                      |
| `Refund`                                                         | `currency`                                                                                      |
| `Dispute`                                                        | `currency`                                                                                      |
| `ExpertEarnings`                                                 | `currency`                                                                                      |
| `ExpertPayout`                                                   | `currency`                                                                                      |
| `DiscountCode`                                                   | `currency`                                                                                      |
| `ReferralCredit`                                                 | `currency`                                                                                      |
| `OverageEvent`                                                   | `currency`                                                                                      |
| `OrganizationInvoice`                                            | `displayCurrency` (`Currency`, required) and `inrEquivalentPaise` (`BigInt`)                    |

`ParkedCapture.currency` stays: it is a `String` kept as the vendor sent it, because a parked capture is the one place a non-INR code can arrive.

**Writers and readers today.** About 317 files mention a currency name; the compiler is the exhaustive finder. The structure is: gateway order creation (`lib/payments/core/razorpay.ts`, `lib/payments/gateway-router.ts`) reads the stored currency and passes it to `assertInrSettlement`; plan editors and the planner carry `priceCurrency` through `schemas/plans.ts`, `types/consultant.ts`, `types/planner-events.ts` and `components/planner/services/*`; invoicing reads `displayCurrency` (`lib/payments/billing/create-org-invoice.ts` takes it as caller input and refuses anything but `INR` with `CURRENCY_UNSUPPORTED`; `jobs/billing/generate-subscription-invoices.ts` and `invoice-rollup.ts` write it; `lib/pdf/invoice-renderer.tsx` and `credit-note-renderer.tsx` print it); the `invoice.issued` webhook payload carries `displayCurrency`; `app/api/organizations/route.ts` accepts `body.currency` into `contractCurrency` and `reportingCurrency`. Type-only users of the `Currency` type: `lib/data/consultant-payout-detail.ts`, `lib/data/org-member-catalog.ts`, `lib/data/pending-checkout.ts`, `lib/payments/billing/create-org-invoice.ts`, `lib/payments/billing/purchase-order-draw.ts`, `lib/pdf/credit-note-renderer.tsx` and `lib/pdf/statutory-document-frame.tsx`.

**Live data.** Every one of these columns is `INR` on every row: `BillingAccount` 8, `WalletTopUp` 5, `OrganizationEarnings` 0, `OrganizationPayout` 0, `ConsumerInvoice` 14, `PurchaseOrder` 1, `LedgerAccount` 44, `ConsultationPlan` 110, `MentorshipPlan` 141, `WebinarPlan` 171, `ClassPlan` 146, `Payment` 678, `Refund` 333, `Dispute` 15, `ExpertEarnings` 610, `ExpertPayout` 26, `DiscountCode` 5, `ReferralCredit` 10, `OverageEvent` 19, `Organization` 10 (both columns), `ExpertProfile` 36, `OrganizationInvoice.displayCurrency` 6. `inrEquivalentPaise` is non-null on 6 of 6 and equals `totalPaise` on each.

**Baseline edit.** Delete the 24 fields and `enum Currency`. `LedgerAccount`'s unique becomes `@@unique([organizationId, expertProfileId, kind])` (written with whichever profile-id spelling is on `dev`; see the spelling watch). `scripts/ci/check-money-columns.ts` needs no change.

**Code change.**

1. Add one constant, `SETTLEMENT_CURRENCY = "INR"`, in `lib/payments/validation/currency-guards.ts`. `assertInrSettlement` keeps checking a **vendor-supplied** string (`toCurrencyEnum` becomes a plain upper-cased comparison), and the gateway order calls pass the constant, not a stored value.
2. Replace the `Currency` type imports above with `string` or the constant.
3. `createOrgInvoice`: the request schema `CreateOrgInvoiceSchema` in `lib/payments/billing/create-org-invoice.ts` accepts `displayCurrency` today (an enum with a default of `INR`), and the function refuses anything but `INR` with `CURRENCY_UNSUPPORTED`. Do not delete the refusal and leave the schema stripping unknown keys: a request for a `USD` invoice would then silently issue an INR one. In the same pull request make the schema `.strict()`, so a request that still sends `displayCurrency` is a 400 (`unrecognized_keys`), and change the callers (the admin route `app/api/admin/organizations/[orgId]/invoices/route.ts` and any dashboard form) to stop sending it; only then remove `input.displayCurrency` and the refusal. Also remove the field from the integrator-facing payload of `invoice.issued` (a wire change: the mobile app and any webhook subscriber that reads `displayCurrency` must be told; the field was always `INR`) and from the PDF renderers (print `₹` from the constant).
4. Remove `body.currency` handling from `app/api/organizations/route.ts`.
5. Plan editors: remove `priceCurrency` from the plan schemas, the planner services and the offering editor adapters.
6. Seeds: stop writing the columns.

**Risk.** The widest drop by file count. The compiler finds every reader; the risk is in tests that build rows with `currency` and in the one wire payload. A `GBP` row existing on the shared database today (two `Payment.displayCurrencyAtCheckout` values, DR-05) is not a settlement currency and is not affected. If non-INR settlement is ever wanted, it is a deliberate new design with `…Minor` columns, which `prisma/AGENTS.md` rule 7 already requires.

**Proof.** `npx tsc --noEmit`. `__tests__/payments/currency-and-tax-gates.test.ts` (existing, updated to the vendor-string form) shows a `USD` capture is refused; `__tests__/payments/checkout-body-currency.test.ts` and `price-reads-in-inr.test.tsx` lose their `currency` fixtures. **(new)** `baseline-drops-absent.test.ts` asserts `enum Currency` and every column above are gone. The webhook payload test for `invoice.issued` is updated to expect no `displayCurrency`.

## DR-05. The display-currency columns

**Status.** Built on `feat/cutover-baseline` (sub-PR A1). The pending-payments gateway read keeps its explicit `select`, which is tighter than an `include`; only its Decimal note went. The root `AGENTS.md` §2.6 exception stays until DR-08 drops the last `Decimal` columns.

**What.** `Payment.displayCurrencyAtCheckout` (`String?`, `@db.VarChar(3)`), `Payment.exchangeRateAtCheckout` (`Decimal?`, `@db.Decimal(18, 6)`), `Refund.displayCurrency` (`String?`, `@db.VarChar(3)`), `Refund.exchangeRateAtRefund` (`Decimal?`, `@db.Decimal(18, 6)`) and `OrgWorkspaceProfile.currencyDisplayCode` (`String?`; table `org_workspace_profiles`).

**Writers and readers today.** No production writer for the four money-table columns. The only mentions are the Decimal-to-number mapping in `lib/prisma-extensions.ts`, the `PaymentRow` type in `lib/payments/payouts/earnings-service.ts`, and the explicit-select comment in `app/api/dashboard/consultee/[consulteeId]/pending-payments/route.ts`. `currencyDisplayCode` is written and read: `app/api/org-workspace/[orgWorkspaceId]/settings/route.ts` (its schema field, update and select), `lib/data/org-workspace.ts` and `app/dashboard/org-workspace/[orgWorkspaceId]/settings/utils/types.ts`.

**Live data.** `Payment`: 678 rows; `displayCurrencyAtCheckout` non-null on 473 (471 `INR`, 2 `GBP`); `exchangeRateAtCheckout` non-null on 2 (both `0.008219`). `Refund`: 333 rows; `displayCurrency` non-null on 99 (97 `INR`, 2 `GBP`); `exchangeRateAtRefund` non-null on 2 (both `0.008219`). `org_workspace_profiles`: 2 rows, `currencyDisplayCode` null on both. The values are leftovers from an older writer or seed; none of today's code produces them.

**Baseline edit.** Delete the five fields. With `OrganizationPayout.dtaaRateApplied` and `fxRateUsed` (DR-08) and `OrganizationInvoice.taxRate` and `fxRateUsed` (DR-08) also gone, the schema has **no `Decimal` column**.

**Code change.** Remove the entries from `lib/prisma-extensions.ts`, the type fields in `earnings-service.ts`, and the explicit-select workaround in the pending-payments route. Delete the `currencyDisplayCode` setting from the workspace settings route, type and reader. Then delete the exception in the root `AGENTS.md` section 2.6 ("unless its tree selects a `Decimal`") and the matching sentence in `docs/performance/06-database-round-trips-and-join-loading.md`, because no tree can select a `Decimal` any more. That edit belongs in the same pull request as the last Decimal drop, not before.

**Risk.** Removing the AGENTS.md exception while any `Decimal` remains would let a join-loaded read hit the Prisma `Decimal` bug the exception guards; do it last and re-run `git grep -n "Decimal" prisma/schema.prisma` to prove none is left.

**Proof.** `baseline-drops-absent.test.ts` **(new)** also asserts the schema declares no `Decimal`; the pending-payments route test keeps passing without the explicit select.

## DR-06. The LUT columns on `ExpertTaxInfo`

**Status.** Built on `feat/cutover-baseline` (sub-PR A1).

**What.** `ExpertTaxInfo.lutValidUntil` (`DateTime?`) and `lutNumber` (`String?`), table `ConsultantTaxInfo`. The owner re-approved `lutValidUntil` on 8 December; `lutNumber` is its sibling and goes with it. `OrganizationInvoice.lutNumber` is live and stays.

**Writers and readers today.** None for the two columns. The platform's LUT comes from `PLATFORM_LUT_VALID_TILL` in `lib/compliance/lut.ts`. The `lutNumber` hits in `jobs/compliance/irp-uploader.ts`, `lib/compliance/gst.ts`, `lib/compliance/irp-payload.ts` and `lib/payments/billing/create-org-invoice.ts` are the **invoice's** field.

**Live data.** `ConsultantTaxInfo`: 0 rows.

**Baseline edit.** Delete both fields from `model ExpertTaxInfo`.

**Code change.** None beyond the seed if it writes them (it does not).

**Risk.** None.

**Proof.** `baseline-drops-absent.test.ts` **(new)**; the IRP payload tests (`__tests__/compliance/`) still cover the invoice's `lutNumber`.

## DR-07. Dead organisation columns

**What.** On `Organization` (table `organizations`): `isGCC` (`Boolean`, default `false`), `parentCountry` (`String?`), `parentEntityType` (`ParentEntityType?`) with the enum `ParentEntityType`, `aatoAboveEinvoiceThreshold` (`Boolean`, default `false`); `billingContactName`, `billingContactEmail`, `billingContactPhone` and `supportContactName` (`String?`); and `defaultRefundPolicy` (`String?`). The two currency columns the audit lists with them are in DR-04.

**Writers and readers today.** `isGCC`, `parentCountry`, `parentEntityType`, `aatoAboveEinvoiceThreshold`: none anywhere. The four contact columns: the only write is the DPDP scrub that sets them to `null` in `app/api/organizations/[orgId]/route.ts` (the `DELETE` handler and the patch schema). `defaultRefundPolicy`: the same route's patch writes it and its `GET` returns the whole row; `lib/enterprise/audit-describe.ts` only labels it; no screen reads it.

**Live data.** `organizations`: 10 rows. `isGCC` and `aatoAboveEinvoiceThreshold` are `false` on all 10; `parentCountry`, `parentEntityType`, the four contact columns and `defaultRefundPolicy` are null on all 10.

**Baseline edit.** Delete the nine fields and `enum ParentEntityType`.

**Code change.** Remove the contact columns from the patch schema and from the scrub list in `app/api/organizations/[orgId]/route.ts`; remove `defaultRefundPolicy` from the patch schema, the select and the label in `lib/enterprise/audit-describe.ts`.

**Risk.** `defaultRefundPolicy` was the one entry that the mobile repository (#3156) might read. The check on 8 December found it only as a declaration in the mobile repository's own `backend/prisma/schema.prisma` and read by no route or screen, so the drop is unconditional (the owner's call 5). The declaration must be removed from the mobile schema in step with the baseline, or the mobile backend's reads of `organizations` may fail (see "The mobile repository" in `03-baseline-changes-overview.md`). The other eight columns are unread by anything in this repository.

**Proof.** `baseline-drops-absent.test.ts` **(new)**; the organisation route tests (`__tests__/enterprise/`) keep passing without the fields in their fixtures.

## DR-08. Organisation payout, invoice and tax-info placeholders

**Status.** In the A2 dry run; with it the schema declares no `Decimal`, and the root `AGENTS.md` §2.6 exception is removed.

**What.**

- `OrganizationTaxInfo.taxJurisdiction` (`TaxJurisdiction`, default `IN`) and the enum `TaxJurisdiction`.
- `OrgKybVerification.sumsubApplicantId` (`String?`).
- `OrganizationPayout`: `paRouteProvider` (`PayoutRailProvider?`) and the enum `PayoutRailProvider`; `paReferenceId`, `form15caPartCRef`, `form15cbRef`, `rbiPurposeCode`, `firceRef` (`String?`); `fxRateUsed`, `dtaaRateApplied` (`Decimal?`); and `payoutReference` (`String?`).
- `OrganizationInvoice.fxRateUsed` and `taxRate` (`Decimal?`).
- `OrganizationPayoutAccount.accountNumberEncrypted` (`String`).

**Writers and readers today.** `taxJurisdiction`, `sumsubApplicantId`, `paRouteProvider` and `paReferenceId`: none. The cross-border references are named only by the stub module `lib/compliance/form15.ts` (`prepareForm15References` returns nulls and has no caller; `lib/compliance/index.ts` re-exports it) and by `lib/compliance/tds.ts` and `org-payout-service.ts` for `dtaaRateApplied` (DR-02). `payoutReference`: the code builds a webhook payload key named `payoutReference` from `gatewayUtr`; no column is written (this overrules the KEEP row in section 9 of `02`, which read the payload key as the column). `OrganizationInvoice.taxRate`: written by `createOrgInvoice` (`0.18` or `0`) and by the monthly rollup in `lib/payments/billing/invoice-rollup.ts`, read by nothing; the IRP payload back-derives the rate from the amounts. (The audit said the rollup did not write it; it does today.) `accountNumberEncrypted`: `app/api/organizations/[orgId]/payout-account/route.ts` writes the constant `noStoredAccountNumber` on create and update, and `prisma/sql/check-constraints.sql` already says "no longer written"; seed `14a` writes sample values.

**Live data.** `OrganizationPayout`: 0 rows. `OrgKybVerification`: 0 rows. `OrganizationTaxInfo.taxJurisdiction`: 10 of 10 rows hold the default `IN`. `OrganizationInvoice`: 6 rows; `fxRateUsed` null on all; `taxRate` `0.180000` on all 6. `OrganizationPayoutAccount`: 2 rows; `accountNumberEncrypted` holds a base64-encoded sample account number on both (seed data, so it is encoded, not encrypted).

**Baseline edit.** Delete the fields and the two enums `TaxJurisdiction` and `PayoutRailProvider`.

**Code change.** Delete `lib/compliance/form15.ts` and its re-export and the `form15` note in `lib/compliance/index.ts`; remove `tds.dtaaRateApplied` from the `org-payout-service.ts` write; remove the `taxRate` write in `createOrgInvoice` and in `invoice-rollup.ts`; in the payout-account route stop writing the placeholder and drop `accountNumberEncrypted` from the seed and the sidecar comment; keep the webhook payload key but fill it from `gatewayUtr` under its real name.

**Risk.** Low. The invoice `taxRate` is the one write on a live money row, and the IRP payload does not read it.

**Proof.** `__tests__/enterprise/live-payout-submission.test.ts` and `org-payout-redrive-gates.test.ts` (remove the null `payoutReference` fixtures); the IRP payload tests; `baseline-drops-absent.test.ts` **(new)**.

## DR-09. Booking utilisation and usage-ledger columns

**What.** `BookingUtilization.platformBpsAtBooking`, `orgBpsAtBooking` and `consultantBpsAtBooking` (`Int?`), and `UsageLedgerEntry.minutesConsumed` (`Int?`).

**Writers and readers today.** Only the demo seed `prisma/seedFiles/14c-seed-org-appointments-and-feedback.ts` writes them. Nothing reads them: settlement in `lib/payments/payouts/earnings-service.ts` does not name them.

**Live data.** `BookingUtilization`: 20 rows, all three null on all 20. `UsageLedgerEntry`: 66 rows, `minutesConsumed` null on all 66.

**Baseline edit.** Delete the four fields.

**Code change.** Remove the seed writes.

**Risk.** None. The sign convention of `UsageLedgerEntry.priceAtBookingPaise` is separate and is kept (AC-H).

**Proof.** `baseline-drops-absent.test.ts` **(new)**; seed validity is proved by `__tests__/seed/` money-row invariant tests.

## DR-10. Dead columns on compliance, meeting, referral, overage and notification tables

| Model.field (live table)                                                                                                            | Type                           | Writers and readers                                                                                                                                                            | Live (non-null / rows)                         | Code change                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `OrgWorkspaceProfile.notificationRoutingMode` and enum `NotificationRoutingMode`                                                    | enum, default `BELL_AND_EMAIL` | Test only                                                                                                                                                                      | 2 / 2, all default                             | Remove the test mention                                                              |
| `Mentorship.lastRolledAt`, `rollPausedAt` (table `Subscription`)                                                                    | `DateTime?`                    | None                                                                                                                                                                           | 0 / 219                                        | None                                                                                 |
| `Meeting.passcode`, `hostKeys`                                                                                                      | `String?`, `String[]`          | Seeds `6a` and `10b` only                                                                                                                                                      | 1,168 / 1,199 each (seed)                      | Remove from the two seeds                                                            |
| `MeetingPresence.closedByEnd`                                                                                                       | `Boolean`, default `false`     | None; the schema comment already says "Retired: always false"                                                                                                                  | 0 non-default / 27                             | None                                                                                 |
| `Referral.refereeRewardPaidAt`, `referrerRewardPaidAt`                                                                              | `DateTime?`                    | `referrerRewardPaidAt` is written by `lib/referrals/vesting.ts` in the same statement as `vestedAt`, never read; `refereeRewardPaidAt` none                                    | 0 and 1 / 11                                   | Remove the write in `vesting.ts`; `vestedAt` is the fact                             |
| `OverageEvent.lastChargeAttemptAt`, `chargeAttemptCount`, and `@@index([chargeStatus, lastChargeAttemptAt])`                        | `DateTime?`, `Int` default 0   | `chargeAttemptCount` is only touched as `{ increment: 0 }` in `lib/payments/billing/overage-base-carve.ts` and `lib/payments/payouts/shared-lifecycle.ts`, as a row-lock touch | 0 and 0 non-default / 19                       | Replace the lock touch with an `updatedAt` write or `SELECT … FOR UPDATE` (see risk) |
| `WebhookEndpoint.createdByMembershipId`                                                                                             | `String?`                      | Written by `app/api/organizations/[orgId]/webhooks/route.ts`, never read; `OrgAuditLog` already records who created it                                                         | 0 / 0                                          | Remove the write                                                                     |
| `AppointmentDocument.missingDetectedAt`, `PlanMaterial.missingDetectedAt`                                                           | `DateTime?`                    | Set by `scripts/cleanup/reconcile-document-storage.ts`, reset in `app/api/plans/shared/materials-handler.ts`; decisions read `isStorageMissing` only                           | 0 / 74 and 0 / 2                               | Remove the set and the reset                                                         |
| `SsoProvider.samlConfig` (table `ssoProvider`)                                                                                      | `Json?`                        | Named only in `lib/prisma-sso-secret-extension.ts`, whose comment says "nothing writes it"                                                                                     | 0 / 0                                          | Remove the branch in the extension                                                   |
| `AppointmentOccurrence.replacementRefundChosenAt`, `replacementMovedAt`                                                             | `DateTime?`                    | Named only by `occurrence_replacement_stamps_on_miss` in `prisma/sql/check-constraints.sql` and one test                                                                       | 0 / 2,082                                      | Drop with the CHECK (call 3)                                                         |
| `NotificationPreference.pushEnabled`, `mentions`, `directMessages`, `updates`, `marketingEmails` (table `notification_preferences`) | `Boolean`, default `false`     | `schemas/user.ts` says columns no sender reads are not writable; only `app/api/user/privacy/export/route.ts` echoes them                                                       | non-default 0, 45, 41, 36, 1 / 93 (older rows) | Remove from the export route and the schema                                          |
| `PlatformVideoConfig.updatedById`                                                                                                   | `String?`                      | Written by `app/api/admin/video-config/route.ts`; the reader `lib/stream/video-config.ts` selects three quality fields only                                                    | 1 / 1                                          | Remove the write; `OpsActionLog` already audits the change                           |

**Baseline edit.** Delete the 22 columns (counting `hostKeys` and `passcode` as two, the five preference toggles as five), the enum `NotificationRoutingMode`, the overage index, and the CHECK `occurrence_replacement_stamps_on_miss` (the owner's call 3).

**Risk.** The overage entry is the only one with a behaviour: the `{ increment: 0 }` touch exists to take a row lock inside a transaction. A bare `updatedAt` write takes the same lock. Nothing else in this table has a reader. Marketing consent is held on `NewsletterMailingListMember` and `ConsentArtifact`, not on `marketingEmails`, which is why that column is safe to drop even though one row set it.

**Proof.** `baseline-drops-absent.test.ts` **(new)**; the overage settlement tests (`__tests__/payments/`) pass with the lock written as an `updatedAt` touch; `baseline-integrity-checks.db.test.ts` **(new)** proves no CHECK still names a dropped column, by creating the schema from the sidecars alone.

**Correction (9 December): `DataBreach.principalNotificationChannel` and `principalNotificationNote` are reinstated.** The audit found no writer, but the backoffice breach routes now write both when ops records the notice to affected people: `app/api/admin/data-breaches/[breachId]/route.ts` stores the channel and the note, and `app/api/admin/data-breaches/route.ts` lists the channel. They record the mode and content of the notice to Data Principals that DPDP Rule 7(1) requires ([rule 7](https://www.dpdpa.com/dpdparules/rule7.html)), so they have a live writer and a live reader. The baseline keeps both columns exactly as dev declares them (`String?` and `String? @db.Text`), and DR-10 deletes 22 columns, not 24.

## DR-11. `SupportFlowOutcome.helpfulRating`

**What.** `SupportFlowOutcome.helpfulRating` (`Int?`).

**Writers and readers today.** One writer: `rateFlowOutcome()` in `lib/support/deflection.ts` (a compare-and-set on `helpfulRating IS NULL`), called by `POST /api/support/flow-outcomes/[id]/rating` (`app/api/support/flow-outcomes/[id]/rating/route.ts`), which `components/support/PlatformSupportSheet.tsx` and `components/dashboard/shared/support/SessionConversation.tsx` call. No reader. This overrules the KEEP row for it in section 9 of `02`.

**Live data.** `SupportFlowOutcome`: 14 rows, 0 rated.

**Baseline edit.** Delete the field.

**Code change.** Delete `rateFlowOutcome`, the rating route, the two UI call sites and the matching entry in `__tests__/support/route-authz-matrix.test.ts`, and the `helpfulRating: null` fixture. The owner confirmed on 8 December that the prompt goes with the column.

**Risk.** A user-visible rating prompt disappears; the rating route disappears from the route table, so any client that calls it gets a 404 (the mobile repository does not, by the audit's check, but #3156 was not re-checked here).

**Proof.** The route-authz matrix test no longer lists the route; `baseline-drops-absent.test.ts` **(new)**.

## DR-12. Three dead models

| Model (table)                                  | Writers and readers today                                                                                                                                                                       | Live rows | Baseline and code change                                                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `RegularTime`                                  | The accessor appears only in `__tests__/db/booking/train-b-schema.db.test.ts`; its sidecar CHECKs name its columns                                                                              | 0         | Delete the model, its sidecar CHECKs and the test; its `timezone` column is also in the `VarChar(64)` list, which then shrinks |
| `PlanEndChoice` and enum `PlanEndChoiceStatus` | Test only; `EXPERT_DECLINED` appears only in a sidecar CHECK                                                                                                                                    | 0         | Delete the model, enum, CHECK and test                                                                                         |
| `MeetingAttendance`                            | No production writer. Read only by the grandfather arm in `lib/reviews.ts` (whose comment says "Nothing writes those rows now") and deleted by `scripts/cleanup/prune-system-job-executions.ts` | 19        | Delete the model and its back-relations on `Meeting` and `AppointmentOccurrence`, the `lib/reviews.ts` arm and the prune step  |

`MeetingAttendance` has 19 seed rows today, so the review-eligibility arm still matches some; after the reseed it matches none. The grandfather arm is the only behaviour: a review that was allowed because an old attendance row existed is then allowed only by the settled-record path of the 2026-11-22 decision (`docs/decisions/2026-11-22-session-outcomes-from-settled-stream-record.md`).

**Risk.** `MeetingAttendance` is the only one with a reader; the reseed makes the arm dead on arrival. **Proof.** `__tests__/reviews/` eligibility tests drop their attendance-row fixture and keep passing; `baseline-drops-absent.test.ts` **(new)**.

## DR-13. Stored derivations and unenforced arrays

| Field (live table)                                                                                      | Why it goes                                                                                                                                                    | Readers to change                                                                                                                                                                                                           | Live                              | Code change                                    |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------- |
| `ProfileVerificationDocument.fileUrl`, `AppointmentDocument.fileUrl`, `PlanMaterial.fileUrl` (`String`) | Each is a stored derivation of the row's own id. The verification document is first written as `""` and then updated to the path; readers already recompute    | `lib/verification/document-upload.ts` and `review-route.ts`; `lib/documents/upload-pipeline.ts` (`getDocumentViewerUrl`); `app/api/plans/shared/materials-handler.ts` (`getMaterialViewerUrl`) — 12 production files in all | 12 / 12, 74 / 74, 2 / 2 non-empty | Derive at read with the existing helpers       |
| `MentorshipPlan.totalHours`, `ClassPlan.totalHours` (`Float`; tables `SubscriptionPlan`, `ClassPlan`)   | Stored `totalSessions × sessionDuration…`; one writer computes it and another recomputes it, so the two can drift                                              | `app/api/plans/classes/route.ts` (write), `lib/booking/entitlement.ts` (recompute), `ExpertPricing.tsx` (reads the stored value) — 12 files                                                                                 | 0 drifted rows of 141 and 146     | Derive at read; delete the write               |
| `MaintenanceRemediation.appointmentIds` (`String[]`)                                                    | Duplicates the `MaintenanceRemediationItem` rows written in the same transaction, which carry a `(remediationId, appointmentId)` unique; never read back       | `app/api/admin/maintenance/booking-remediation/route.ts` (write)                                                                                                                                                            | 0 rows                            | Remove the array write                         |
| `Program.allowedCategories` (`String[]`) — owner call (a)                                               | Unvalidated strings that are displayed ("in X, Y" on the member's program card) and never enforced at booking, so the card implies a limit that does not exist | `app/api/organizations/[orgId]/programs/route.ts`, `app/dashboard/organization/[orgId]/my-program/page.tsx` and 4 more; no read in `lib/`                                                                                   | 0 of 13 programs have a value     | Remove the field, the card text and the schema |

**Baseline edit.** Delete the seven fields. **Risk.** Low; the only user-visible change is the card text for `allowedCategories`, which is empty on every row. **Proof.** `baseline-drops-absent.test.ts` **(new)**, and for the three `fileUrl` columns a **(new)** case in `__tests__/documents/` that a stored document's viewer path equals the helper's output for its id.

## DR-14. Enum values, two enums moved to TypeScript, the referral reward columns

| Enum and values removed                                                                                                             | Evidence                                                                                                                                                                                                                                                                       | Live                                                                         | Code change                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `SupportCaseEventKind.DUPLICATE_CLOSED`, `NotificationOutboxKind.BROADCAST`, `LedgerTransactionKind.GRANT`                          | No writer                                                                                                                                                                                                                                                                      | —                                                                            | Remove from label tables and docs                                                                             |
| `Platform.ZOOM`, `GOOGLE_MEET`, `MICROSOFT_TEAMS` (the enum shrinks to `STREAM`, `CUSTOM`)                                          | No writer                                                                                                                                                                                                                                                                      | —                                                                            | Remove from switch statements and seeds                                                                       |
| `PaymentGateway.DODO_PAYMENTS`, `CARD` (`STRIPE` stays as a historical label)                                                       | Referenced only by the `UNIMPLEMENTED_GATEWAYS` guard in `lib/payments/constants.ts`, `lib/payments/validation/gateway-guards.ts`, `lib/labels/money-labels.ts`, `app/api/admin/disputes/route.ts` and the `z.enum([...])` in `app/api/organizations/[orgId]/payouts/route.ts` | —                                                                            | Remove from those guards, labels, the `z.enum`, seeds and the money-row invariant test                        |
| `ReferralStatus.QUALIFIED`, `REWARDED`, `FRAUDULENT`                                                                                | Appear only in the read lists of `lib/compliance/signal-retention.ts` and in `lib/labels/backoffice-labels.ts` and `session-labels.ts`                                                                                                                                         | 7 of 11 `Referral` rows are `QUALIFIED` (3) or `REWARDED` (4), seed rows     | Remove from the lists and labels; the reseed drops the rows                                                   |
| `OverageChargeStatus.BLOCKED`                                                                                                       | Every create in `lib/payments/billing/overage-settlement.ts` writes `PENDING`, `ACCRUED` or `CHARGED`; `BLOCKED` is only in `notIn` filters and the transition table                                                                                                           | —                                                                            | Remove from the filters and table                                                                             |
| `NewsletterMailingListMemberSource.LANDING_PAGE`, `BLOG`, `IMPORT`                                                                  | No production writer (BLOG and IMPORT appear in tests only)                                                                                                                                                                                                                    | —                                                                            | Dropped, as the owner decided (call 4)                                                                        |
| `ReferralCode.referrerRewardPaise`, `refereeRewardPaise` (columns; table `ReferralCode`, columns `referrerReward`, `refereeReward`) | Only the Decimal-style map in `lib/prisma-extensions.ts` names them. **`ReferralProgramConfig.referrerRewardPaise` is live and stays**; do not confuse the two                                                                                                                 | 25 of 27 rows non-null (`30000/30000` 7, `50000/20000` 18) — old seed values | Remove the two `ReferralCode` entries from the extension map; keep the `ReferralProgramConfig` ones           |
| Enum **types** `SupportThreadCategory` and `WalletReason`                                                                           | No column uses either. `lib/api/organizations/wallet.ts` imports `WalletReason` as a type, and `schemas/enums.ts` already builds `SupportThreadCategoryEnum` with Zod                                                                                                          | —                                                                            | Replace the `WalletReason` import with a string-literal union exported from `lib/api/organizations/wallet.ts` |
| `WebinarStatus` = `ClassStatus`, merged into `ScheduledEventStatus`                                                                 | Identical value sets (script check against the schema)                                                                                                                                                                                                                         | —                                                                            | Rename in one sweep; keep the `@@map` until the baseline removes it                                           |

**Baseline edit.** Remove each value or enum; where a value is removed the enum's other values are unchanged, and the check constraints that name a removed value (none found for the values above) are edited in the same file.

**Risk.** Enum value removal fails any code path that still compares with the value, at compile time. The one risk of the referral rows is on the shared database before the cutover: removing `QUALIFIED` there would fail the `db push` while 3 rows hold it, which is why this lands only in the baseline.

**Proof.** `npx tsc --noEmit`; `__tests__/seed/money-row-invariants.test.ts` (updated for the gateway values); `baseline-drops-absent.test.ts` **(new)** asserts each value is gone.

## Deprecated & Superseded Approaches

- **Section 9 of `02-schema-freeze-and-migration-cutover.md`** recommended KEEP for `ConsultantProfile.panNumber`, `swiftBic`, `ibanOrAccount`, `rbiPurposeCode`, `OrganizationPayout.payoutReference` and `SupportFlowOutcome.helpfulRating`, because it counted a deny-list mention, a webhook payload key and a rating route as readers. This page supersedes those rows.
- **The replay resale design** (`RecordingPurchase`, listing and preview columns, the `recordings-previews` bucket entry) is superseded by recordings included with the booking (`docs/decisions/2026-11-29-files-and-media.md`). Leftovers are deleted by DR-01, not recorded.
- **Per-currency money columns.** Superseded by INR-only settlement and the `…Paise` naming rule; a column that must hold another currency uses `…Minor` beside a currency code (`ParkedCapture`).
- **`UNIMPLEMENTED_GATEWAYS` as a guard for dead gateways.** The guard exists only because the enum values do; DR-14 deletes the values and the guard together.
