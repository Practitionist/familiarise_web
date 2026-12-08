# ADR: The cutover baseline enums and the payout instant flag

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`); this record covers AC-A4 to AC-A7 and AC-A9 of `docs/prisma/06-baseline-accepted-items.md` as built, and the choices the build had to make.
- **Date**: 2026-12-09
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md`; `docs/api/wire-change-ledger.md` section 6.4; tracker #3265

## Context

Five columns held a closed vocabulary as free text, so a typo stored a new spelling instead of failing. The database is rebuilt at the cutover, so none of this carries a backfill: each is schema, code, seed and tests together on `feat/cutover-baseline`.

## Decisions

| Entry | Now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A4    | `PlatformVideoConfig`'s three columns are `VideoResolution` (`P480`, `P720`, `P1080`, mapped to the text `480p`, `720p`, `1080p`). The CHECK `platform_video_config_values` is deleted. Each column's own allowed subset (no 480p recording) stays in `lib/stream/video-quality.ts`, which still falls back per field to the default when a row holds a value outside its subset. An identifier cannot start with a digit, so the code keeps the keys `"480p"` and so on and maps at the two places that touch the column: `getPlatformVideoConfig` and the staff PATCH. The wire does not change. |
| A5    | `WebhookEvent.provider` is `WebhookProvider` (`RAZORPAY`, `RAZORPAYX`, `STREAM`, `RESEND`), and `logWebhookEvent` takes one. Only `RAZORPAY` and `STREAM` are written today (the audit's "26 call sites" is two: the Razorpay route and the Stream receipt); the other two are in the spec and cost nothing to carry.                                                                                                                                                                                                                                                                              |
| A6    | `Lead.sourceCategory` is `LeadSource` (`ENTERPRISE`, `TEAM_TRAINING`). The contact route maps its form category (`enterprise`, `team-training`, unchanged on the wire) to it, and no other category opens a lead, so the old `""` is gone. The admin list shows a label.                                                                                                                                                                                                                                                                                                                           |
| A7    | `ExpertPayout.kind` (`"INSTANT"` or NULL) is `isInstant Boolean @default(false)`. The admin payout list returns `isInstant` instead of `kind`; its `kind=INSTANT` query parameter is unchanged.                                                                                                                                                                                                                                                                                                                                                                                                    |
| A9    | `Referral.qualifyingAction` is `ReferralQualifyingAction?` (`FIRST_PAID_BOOKING`, `FIRST_PAID_BOOKING_RECEIVED`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Not here: AC-A3 (`Meeting.endedReason`, about 85 files and a sidecar CHECK), AC-A1 and AC-A8 (the types-and-enums pull request already assigned), AC-B1 (`Refund.endsSeat`, money) and AC-D2 (the discount-code split, money). They are separate pull requests.

## Deprecated & Superseded Approaches

- **A free-text column held to a vocabulary by a CHECK or a constant list** (`platform_video_config_values`): the enum is the one guard, and a Zod subset covers what an enum cannot say.
- **`kind: "INSTANT" | null`**: a boolean says what it is, and a batch payout is `false`, not an absence.
- **An empty string for "no source"**: the lead is not created.
