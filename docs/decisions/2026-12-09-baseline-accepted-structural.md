# ADR: The cutover baseline's end-reason enum, E.164 phones, parsed JSON reads, and honest nulls

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`). This record covers AC-A3, AC-B2, AC-C4, AC-E1 and AC-E6 of `docs/prisma/06-baseline-accepted-items.md` as they were built, and the choices the build had to make.
- **Date**: 2026-12-09
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md`; `docs/api/wire-change-ledger.md` section 6.9; `docs/decisions/2026-12-09-baseline-accepted-types.md`; tracker #3265

## Context

The database is rebuilt at the cutover, so none of these entries carries a backfill. Each one is schema, code, seed and tests together on `feat/cutover-baseline`.

- Three of them make a column say what it holds: the end reason, the recording URL and the plan text.
- One makes a unique column comparable: the phone.
- One replaces casts with parses: the JSON reads.

## Decisions

### A3: `Meeting.endedReason` is the enum `MeetingEndReason`

- **The enum.** It has eleven SCREAMING values, each `@map`ped to the lowercase text the column held (`CALL_ENDED` is stored as `call_ended`).
- **The CHECK.** The sidecar CHECK `meeting_ended_reason_known` is deleted, and so is the constant list `MEETING_END_REASONS`.
- **The code.**
  - `lib/meetings/end-reasons.ts` keys `END_REASON_POLICY` on the generated enum.
  - `meetingEndReasonSchema` is `z.nativeEnum(MeetingEndReason)`.
  - Every writer names `MeetingEndReason.<VALUE>`.

**The raw-SQL trap.** A Prisma read returns the enum value. A raw-SQL read returns the stored label.

- The outcome sweep's room fence (`roomChangedSinceRead` in `lib/booking/session-outcome-sweep.ts`) compares a raw `SELECT … FOR NO KEY UPDATE` with a Prisma read.
- Compared directly, every fence would read "changed" (`call_ended` against `CALL_ENDED`), so no session outcome would ever be written.
- `endReasonFromStored` maps the label back before the compare.
- The schema test pins every `@map` label to the value it maps back to. With the mapping removed, 10 of the sweep's unit tests fail.
- That fence is the only raw read of the column.

### B2: three JSON reads parse instead of casting (no schema change)

- **The Novu outbox drain.** `attemptTrigger` parses `NotificationOutbox.payload` as a flat record of strings, numbers, booleans and nulls. A row that does not parse is dead-lettered as `payload:invalid` without calling Novu. That is not an expected skip, so it is reported.
- **The class-reliability flag.** `isReliabilityClear` (`lib/booking/reliability-flag.ts`) is the one reader of the flag's `SystemEvent.context`. Only `{ cleared: true }` is a clear. It serves `reliabilityFlagDue`, the staff reliability route and the class-series read; the last is a fourth reader that cast the same field, found in the sweep.
- **The needs-human items.** `needsHumanEventFields` parses `paymentId`, `occurrenceId` and `unitPaise` out of the context. A field of the wrong type is null, and a fractional unit price is null.
- **The dispute evidence draft.** `isRazorpayEvidenceDraft` (`lib/payments/dispute-status.ts`) parses `Dispute.evidence` as `{ action: "draft" }`. It replaces the cast in `DisputeDetailPage`.

### C4: every phone is E.164 in a `VarChar(16)` column

- **The helper.** `e164PhoneSchema` lives in `schemas/phone.ts`. It is the old support callback normaliser, moved:
  - a number with no country code is Indian: a mobile in any common spelling, or a landline typed with its trunk `0` (`011 2345 6789`), becomes `+91` and ten digits;
  - an international number starts with `+` or `00` and must be E.164. A bracketed trunk zero after the country code is dropped, so `+44 (0)20 7946 0958` is stored as `+442079460958`;
  - a spelling that could mean two numbers is refused, because asking again is cheaper than storing a wrong number: an unbracketed zero after a country code other than India's (`+44 020 …`), ten digits that are not an Indian mobile, or `00` and ten digits;
  - ten repeated digits are refused.
- **Why not `libphonenumber-js`.** The onboarding form imports this schema, so the library and its per-country data would ship to the browser. The forms need India and a correctly spelled international number, which this covers. The limit is that a foreign number typed in its national form (`020 7946 0958`) reads as Indian.
- **The optional form.** `optionalE164PhoneSchema` reads blank or null as absent.
- **The writers.** Every writer of `User.phone` parses through it:
  - `PUT /api/user/[id]`, which answers 400 `VALIDATION` on `phone`;
  - the onboarding submit and form schemas;
  - organisation onboarding;
  - `schemas/user.ts`.
- **The other columns.** `Lead.phone` (`POST /api/contact`) and `SupportCase.callbackPhone` use the same helper.
- **The width.** All three columns are `@db.VarChar(16)`.
- **The seed.** Seed `1a` writes `+91` mobiles.

### E1: `Recording.recordingUrl` is nullable

The ten writers that stored `""` for "no file at the vendor" now store `null`:

- the expiry paths;
- erasure;
- the decline;
- the failed-recording stub;
- the upload verify;
- the staff delete;
- the org wind-down.

The Stream-copy cleanup filters `recordingUrl: { not: null }`. The transfer claim types the column as nullable, and it already refused a missing URL.

### E6: plan prerequisites and materials have no `"None"` default

- **The schema.** The eight columns lose `@default("None")`.
- **The plan Zod `optionalFreeText`.** It stores blank text, or a plain "None", as `null`. An absent field stays absent, so an edit leaves the column alone. A host who types "None" therefore gets no card and no "Course materials" line, and no reader compares the string.
- **The readers.** `PlanDetailBody` and the class checkout stop treating the string `"None"` as empty.
- **The seeds.** They write `null` where they wrote `"None"`.

## How the spec's wording was read

| Entry | Wording                                                            | Read as                                                                                                                                                                                                                                             |
| ----- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E6    | "the UI renders 'None'"                                            | Null hides the plan page's prerequisites and materials cards, as `"None"` did. The checkout summaries already print "None" for an empty value. A host who types a plain "None" is stored as null, so the writer, not each reader, owns the absence. |
| C4    | "a shared helper in `schemas/`"                                    | `schemas/phone.ts`. `stripCallbackTags` stays in `lib/validation/phone.ts`, and no re-export is kept.                                                                                                                                               |
| A3    | The lib type and the Prisma enum share the name `MeetingEndReason` | The lib type is the generated enum, so there is one list.                                                                                                                                                                                           |

## Deprecated & Superseded Approaches

- **A free-text end reason held to a vocabulary by a CHECK and a constant list.** The enum is the one guard and the one list. Rejected: keeping the CHECK beside the enum, a second guard that says nothing more.
- **Comparing a raw-SQL enum column with a Prisma read.** The stored label and the client value differ once `@map` is used. Rejected: dropping the `@map`s so the label equals the value. The spec keeps the stored text.
- **`as` casts on stored JSON.** A parse says what shape is accepted and what happens otherwise.
- **A phone stored as typed.** The same number in two spellings was two users on a unique column.
- **`""` for "no file" and `"None"` for "nothing to say".** A null says it without a reader special case.
