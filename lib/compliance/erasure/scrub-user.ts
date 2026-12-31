/**
 * DPDP §12 right-to-erasure scrub pipeline.
 *
 * What gets erased
 * ----------------
 *   User.name        → "Erased User <8-char-hash>"
 *   User.email       → "erased-<hash>@erased.invalid"
 *   User.image, profileDisplayImage, phone, address, bio, linkedinUrl,
 *   dateOfBirth → NULL
 *   User.erasedAt    → now()
 *   User.pseudonymousId → sha256(userId + ERASURE_SALT)
 *
 *   OrgMembership[].status   → ERASED (every active row across every org)
 *   Collaborator.status   → REMOVED (every PENDING/ACCEPTED row, #1580)
 *   ExpertProfile.headline / videoIntroUrl → NULL, deletedAt → now()
 *   Profile files (avatar, display image, cover, intro video, certificate
 *   files, verification documents, departing plans' materials) → deleted;
 *   see ./profile-files.ts
 *   LearnerProfile.goals → NULL
 *   Trial.notes and Consultation.requestNotes the learner wrote → NULL
 *
 *   BetterAuth Session + Account rows → hard-deleted (forces sign-out
 *   across every device immediately; SSO accounts are dropped too).
 *   SessionAccessLog.userId → NULL; IP, user agent and times stay until the
 *   180-day prune (CERT-In Directions, a legal obligation under DPDP s.17).
 *
 *   NewsletterMailingListMember rows (by userId or address) → deleted. Queued
 *   EmailOutbox rows → DEAD_LETTER `policy:recipient_erased`, subject and
 *   bodies redacted; every EmailOutbox row's recipient → an `erased:` digest;
 *   every EmailBatchOutbox loses the address. EmailSuppression stays so the
 *   address remains unmailable.
 *
 *   AppointmentWaitlist and WindowBackupInterest rows → deleted.
 *   MeetingPresence.userId → an `erased:` pseudonym prefix; the intervals stay
 *   three years for no-show and refund disputes.
 *   ExpertReview and DigitalProductReview text and their revisions' text → NULL,
 *   shown without a name; the rating stays, so no score moves. Their replies as
 *   the expert or seller → NULL.
 *   Referral.ipHash and userAgent of the referred user → NULL.
 *
 *   PayoutAccount holder name, bank name, last-4, IFSC, UPI id and the bank's
 *   registered name → NULL; an administrator's name-check reason → "Erased";
 *   the RazorpayX fund account and contact are deactivated, and the
 *   buyer's Razorpay saved-card tokens are deleted (#1771 rows 1 and 5).
 *
 * What survives intact (per Indian IT Act §44AA / §92 retention rules
 * and per the financial-records carve-out in DPDP §12):
 *
 *   Payment* (payerVpaHash and payerPhoneHash too, until their two-year
 *   window), OrganizationInvoice, OrganizationPayout,
 *   WalletEntry, FundingLedgerEntry, SettlementLedgerEntry, Refund,
 *   ExpertPayout, TDSRecord, and the PayoutAccount rzp ids those rows
 *   reference. Two retention clocks govern them: Income-tax Rule 6F(5)
 *   keeps books for six years from the end of the relevant assessment
 *   year, and CGST Act s.36 keeps GST records for seventy-two months from
 *   the due date of that year's annual return.
 *
 * Why pseudonymousId rather than NULL on every PII field
 * ------------------------------------------------------
 * Investigations after erasure (financial fraud, regulatory queries)
 * still need a way to correlate audit-log rows that reference the user
 * without exposing the original identifiers. The pseudonymous id is a
 * one-way deterministic hash — same id every time, never reversible.
 *
 * Idempotency
 * -----------
 * If `User.erasedAt IS NOT NULL`, the function rewrites only what the
 * review scrub owns (idempotent), retries the vendor legs and returns the
 * existing `pseudonymousId`. Safe to call multiple times.
 *
 * Webhook fan-out
 * ---------------
 * Emits `member.removed` per affected organization so
 * webhook-subscribed downstreams see the deprovisioning. The
 * dispatching is fire-and-forget inside the same transaction so a
 * rollback (e.g. constraint violation we didn't anticipate) takes the
 * webhook rows with it.
 */

import { createHash } from "node:crypto";
import type { ErasureVendor, Prisma } from "@prisma/client";
import type { Db, PrismaLike, Tx } from "@/lib/prisma";
import {
  purgeDigitalProductSurfaces,
  purgeExpertSurfaces,
  purgeOrgSurfaces,
  purgeReviewSurfaces,
} from "@/lib/data/public-cache";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { assertAnotherAdminStays } from "@/lib/auth/operator-role";
import { verificationsOf } from "@/lib/auth/account-lifecycle";
import { revokeAllUserSessions } from "@/lib/auth/session-revoke";
import {
  detachSessionAccessLogs,
  stampSessionEnds,
  type EndedSessions,
} from "@/lib/auth/session-access-log";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { endMemberPlaces } from "@/lib/api/organizations/seat-count";
import { endCollaborationsForUser } from "@/lib/collaborators/ending";
import { sendOwedCohostEmails } from "@/lib/collaborators/notifications";
import type { PlanRef } from "@/lib/collaborators/team";
import type { OwedCohostEmails } from "@/lib/email/senders/collaborators";
import { reportSentryError } from "@/lib/observability/report";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import { scrubStringValue } from "@/lib/observability/sentry-scrubber";
import { nextRetryAt } from "@/lib/retry/backoff";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import { paidParticipant } from "@/lib/booking/participants";
import { LIVE_SLOT_WHERE } from "@/lib/booking/cancellation-scope";
import {
  checkActiveAppointments,
  type ActiveAppointmentsResult,
} from "@/lib/booking/active-appointments";
import { eraseUserSessionDocuments } from "@/lib/documents/document-erasure";
import {
  purgeErasedCreatorFiles,
  scrubDigitalProductsTx,
} from "@/lib/digital-products/erasure";
import {
  anonymiseOwnReviewsTx,
  productsShowingTheirWords,
  scrubPresenceTx,
} from "./kept-records";
import { markChatDirty } from "@/lib/stream/chat-channel/dirty-mark";
import { scrubMailFootprintTx } from "./mail-footprint";
import { noteNoticeAddressTx } from "./notices";
import {
  oneToOneAppointmentOf,
  oneToOneRecordingOf,
} from "./one-to-one-bookings";
import {
  clearBookingWords,
  scrubUnbookedPlansTx,
  scrubUnbookedWordsTx,
} from "./own-words";
import { scrubProfileRecordsTx } from "./profile-records";
import {
  claimOpenRequestTx,
  openSelfServiceRequestTx,
} from "./request-completion";
import { LATE_WRITE_WINDOW_MS, storedFilesConfirmableAt } from "./storage-hold";
import {
  runStreamDeletionStep,
  type StreamPrincipalCalls,
} from "./stream-deletion";
import { retireReferralCodeTx, scrubTaxIdentityTx } from "./tax-and-referral";
import { recordVendorStep, type VendorStepOutcome } from "./vendor-step";
import {
  abortUserUploadsTx,
  releaseErasedUserUploads,
  retryErasedUserUploads,
} from "@/lib/storage/multipart-upload";
import {
  purgeProfileFiles,
  retryProfileFiles,
  scrubProfileFilesTx,
  type ErasedProfileFiles,
} from "./profile-files";
import { NULLED_REFERRAL_SIGNALS } from "@/lib/compliance/signal-retention";
import { scrubSupportPiiTx } from "@/lib/support/erasure";

export interface ScrubResult {
  /// True iff this call performed the scrub. False means the user was
  /// already erased on a prior call (idempotency path).
  scrubbed: boolean;
  pseudonymousId: string;
  affectedOrganizationIds: string[];
  /// #1771 row 5 — Razorpay/RazorpayX steps that failed; each is also a system event.
  vendorFailures: string[];
}

/**
 * Deterministic pseudonym derivation. The salt is read at call time
 * so the `ERASURE_SALT` env can be rotated without code change in an
 * emergency — old erasures are NOT re-keyed (their pseudonymousId is
 * locked in at scrub time and stored on the User row).
 */
export function derivePseudonym(userId: string): string {
  const salt = process.env.ERASURE_SALT;
  // #1584 P1-ER01 — in production a pseudonym keyed on the public fallback is
  // reversible by anyone with the source; refuse rather than scrub with it.
  if (!salt && process.env.NODE_ENV === "production") {
    throw Object.assign(new Error("ERASURE_SALT is not configured"), {
      httpStatus: 500,
      code: "ERASURE_SALT_MISSING",
    });
  }
  return createHash("sha256")
    .update(`${userId}.${salt ?? "familiarise-erasure-fallback"}`)
    .digest("hex");
}

export interface MoneyInFlight {
  /** ExpertPayout rows in PENDING/APPROVED/PROCESSING for the user's profile. */
  expertPayouts: number;
  /** ExpertEarnings not yet paid out — every non-terminal status matures into money owed. */
  unsettledEarnings: number;
  /** ISSUED/OVERDUE OrganizationInvoice rows on orgs where the user is the only OWNER. */
  orgInvoicesAsSoleOwner: number;
  /** Disputes still contested on the user's payments. */
  liveDisputes: number;
}

/**
 * #1598 P4-P0-05 — money that cannot be settled once the identity behind it
 * is gone. The predicate shape mirrors the org wind-down gate
 * (app/api/organizations/[orgId]/route.ts); the process route refuses with
 * ERASURE_BLOCKED_MONEY_IN_FLIGHT while any count is non-zero.
 */
export async function moneyInFlightForUser(
  db: Db,
  userId: string,
): Promise<MoneyInFlight> {
  const [expertPayouts, unsettledEarnings, liveDisputes, soleOwned] =
    await Promise.all([
      db.expertPayout.count({
        where: {
          expertProfile: { userId },
          status: { in: ["PENDING", "APPROVED", "PROCESSING"] },
        },
      }),
      db.expertEarnings.count({
        where: {
          expertProfile: { userId },
          status: {
            in: ["PENDING", "PENDING_TRUST", "HELD", "READY", "BATCHED"],
          },
        },
      }),
      db.dispute.count({
        where: {
          payment: { userId },
          status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
        },
      }),
      soleOwnedOrganizations(db, userId, { includeInactive: true }),
    ]);

  const orgInvoicesAsSoleOwner =
    soleOwned.length > 0
      ? await db.organizationInvoice.count({
          where: {
            organizationId: { in: soleOwned.map((o) => o.id) },
            status: { in: ["ISSUED", "OVERDUE"] },
          },
        })
      : 0;

  return {
    expertPayouts,
    unsettledEarnings,
    orgInvoicesAsSoleOwner,
    liveDisputes,
  };
}

export interface LiveBookings {
  /** Consultations still pending, approved or awaiting payment. */
  activeConsultations: number;
  /** Plans still pending, approved or awaiting payment. */
  activeMentorships: number;
  /** Trials scheduled or awaiting payment. */
  activeTrials: number;
  /** Class or webinar seats on an event with a session ahead or under way. */
  activeEventSeats: number;
  /** Class or webinar seats held by a checkout whose order is unpaid and still inside its window. */
  openSeatOrders: number;
}

const ACTIVE_BOOKING_STATUSES = [
  "PENDING",
  "APPROVED",
  "APPROVED_PENDING_PAYMENT",
] as const;

/**
 * Bookings the user still holds as a learner. Erasure never cancels a booking:
 * the self-serve delete and the admin process route both refuse with
 * ERASURE_BLOCKED_ACTIVE_BOOKINGS until each is cancelled or left through its
 * own door, because a scrubbed learner cannot sign in to attend or cancel.
 */
export async function liveBookingsForUser(
  db: PrismaLike,
  userId: string,
  now: Date = new Date(),
): Promise<LiveBookings> {
  const [
    activeConsultations,
    activeMentorships,
    activeTrials,
    activeEventSeats,
    openSeatOrders,
  ] = await Promise.all([
    db.consultation.count({
      where: {
        requestedBy: { userId },
        status: { in: [...ACTIVE_BOOKING_STATUSES] },
      },
    }),
    db.mentorship.count({
      where: {
        requestedBy: { userId },
        status: { in: [...ACTIVE_BOOKING_STATUSES] },
      },
    }),
    db.trial.count({
      where: {
        learnerProfile: { userId },
        status: { in: ["SCHEDULED", "AWAITING_PAYMENT"] },
      },
    }),
    db.appointment.count({
      where: {
        deletedAt: null,
        OR: [{ webinarId: { not: null } }, { classId: { not: null } }],
        participants: {
          some: { ...paidParticipant(userId), role: "LEARNER" },
        },
        // Until the session ends: a learner in a session under way is still seated.
        occurrences: { some: { ...LIVE_SLOT_WHERE, endsAt: { gt: now } } },
      },
    }),
    // A capture can still confirm this seat, so it blocks until it is paid,
    // released, or its payment window passes.
    db.appointment.count({
      where: {
        deletedAt: null,
        OR: [{ webinarId: { not: null } }, { classId: { not: null } }],
        participants: {
          some: {
            userId,
            role: "LEARNER",
            status: "HELD",
            payment: {
              is: {
                paymentStatus: "PENDING",
                OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
              },
            },
          },
        },
      },
    }),
  ]);
  return {
    activeConsultations,
    activeMentorships,
    activeTrials,
    activeEventSeats,
    openSeatOrders,
  };
}

/** The removal rule's open bookings, plus the sessions under way that rule stops counting at their start. */
export type HostedBookings = ActiveAppointmentsResult & {
  breakdown: ActiveAppointmentsResult["breakdown"] & {
    /** Live sessions that have started and not ended, on a webinar the user hosts or a webinar or class they co-host. */
    sessionsUnderWay: number;
    /** Ended webinar or class sessions they host or co-host whose attendance the outcome sweep has not classified. */
    sessionsAwaitingOutcome: number;
    /** Free extra sessions they host or co-host that have not been closed, whatever their class or mentorship has become. */
    extraSessions: number;
  };
};

/** "1 session under way", "2 sessions under way"; null for none. */
const sessionPhrase = (count: number, state: string) =>
  count > 0
    ? `${count} ${count === 1 ? "session" : "sessions"} ${state}`
    : null;

/**
 * Bookings the user still hosts or co-hosts as an expert; null with no expert
 * profile. Both erasure doors refuse with ERASURE_BLOCKED_ACTIVE_APPOINTMENTS
 * while any is open: a scrubbed expert cannot sign in to deliver or cancel.
 */
export async function hostedBookingsForUser(
  db: PrismaLike,
  userId: string,
  now: Date = new Date(),
): Promise<HostedBookings | null> {
  const profile = await db.expertProfile.findFirst({
    where: { userId },
    select: { id: true },
  });
  if (!profile) return null;
  const acceptedCoHost = {
    collaborators: {
      some: { expertProfileId: profile.id, status: "ACCEPTED" as const },
    },
  };
  const hostsOrCoHosts = {
    OR: [{ expertProfileId: profile.id }, acceptedCoHost],
  };
  const [open, sessionsUnderWay, sessionsAwaitingOutcome, extraSessions] =
    await Promise.all([
      checkActiveAppointments(profile.id, db, "removal", now),
      // The removal rule counts a hosted webinar while `startsAt >= now` and a
      // co-hosted session while `startsAt > now`. Each arm here starts where that
      // one stops, on the same `now`, and runs until the session ends.
      db.appointmentOccurrence.count({
        where: {
          ...LIVE_SLOT_WHERE,
          endsAt: { gt: now },
          OR: [
            {
              startsAt: { lt: now },
              appointment: {
                deletedAt: null,
                webinar: { webinarPlan: { expertProfileId: profile.id } },
              },
            },
            {
              startsAt: { lte: now },
              appointment: {
                deletedAt: null,
                OR: [
                  { webinar: { webinarPlan: acceptedCoHost } },
                  { class: { classPlan: acceptedCoHost } },
                ],
              },
            },
          ],
        },
      }),
      // Classified means moved off SCHEDULED by the outcome sweep, about an hour after the end; until
      // then the verdict reads the hosts' presence, which the scrub would take their id off.
      db.appointmentOccurrence.count({
        where: {
          deletedAt: null,
          isTentative: false,
          completionStatus: "SCHEDULED",
          endsAt: { lte: now },
          appointment: {
            deletedAt: null,
            OR: [
              { webinar: { webinarPlan: hostsOrCoHosts } },
              { class: { classPlan: hostsOrCoHosts } },
            ],
          },
        },
      }),
      db.appointmentOccurrence.count({
        where: {
          deletedAt: null,
          isTentative: false,
          completionStatus: "SCHEDULED",
          appointment: {
            deletedAt: null,
            extraOf: {
              is: {
                OR: [
                  { class: { classPlan: hostsOrCoHosts } },
                  {
                    mentorship: {
                      mentorshipPlan: { expertProfileId: profile.id },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    ]);
  const held = sessionsUnderWay + sessionsAwaitingOutcome + extraSessions;
  const details = [
    open.details,
    sessionPhrase(sessionsUnderWay, "under way"),
    sessionPhrase(
      sessionsAwaitingOutcome,
      "ended and awaiting the attendance check",
    ),
    extraSessions > 0
      ? `${extraSessions} extra ${extraSessions === 1 ? "session" : "sessions"} not finished`
      : null,
  ];
  return {
    hasActive: open.hasActive || held > 0,
    total: open.total + held,
    breakdown: {
      ...open.breakdown,
      sessionsUnderWay,
      sessionsAwaitingOutcome,
      extraSessions,
    },
    details: details.filter(Boolean).join(", ") || undefined,
  };
}

/** True when the user still holds any live booking. */
export function hasLiveBookings(counts: LiveBookings): boolean {
  return Object.values(counts).some((n) => n > 0);
}

/** What on the booking side still blocks an erasure: what the user hosts, else what they hold as a learner. */
export type ErasureBookingBlock =
  | { kind: "hosted"; hosted: HostedBookings }
  | { kind: "held"; held: LiveBookings };

/**
 * The one booking-side question of an erasure, asked by both doors before the
 * scrub and again by the scrub on its own transaction; null when nothing blocks.
 */
export async function erasureBookingBlock(
  db: PrismaLike,
  userId: string,
): Promise<ErasureBookingBlock | null> {
  const hosted = await hostedBookingsForUser(db, userId);
  if (hosted?.hasActive) return { kind: "hosted", hosted };
  const held = await liveBookingsForUser(db, userId);
  return hasLiveBookings(held) ? { kind: "held", held } : null;
}

/** The scrub found a booking the door's check did not see; its transaction rolled back, so nothing was scrubbed. */
export class ErasureBlockedByBookingsError extends Error {
  constructor(readonly block: ErasureBookingBlock) {
    super("Erasure is blocked by a live booking");
    this.name = "ErasureBlockedByBookingsError";
  }
}

/** The scrub found the user the only active owner of an organisation; its transaction rolled back, so nothing was scrubbed. */
export class ErasureBlockedBySoleOwnerError extends Error {
  constructor(readonly organizations: SoleOwnerOrganization[]) {
    super("Erasure is blocked by an organisation with no other owner");
    this.name = "ErasureBlockedBySoleOwnerError";
  }
}

/** The live bookings in words, for a refusal: "1 plan, 2 class or webinar seats". */
export function describeLiveBookings(counts: LiveBookings): string {
  const part = (n: number, one: string, many: string) =>
    n > 0 ? [`${n} ${n === 1 ? one : many}`] : [];
  return [
    ...part(counts.activeConsultations, "consultation", "consultations"),
    ...part(counts.activeMentorships, "plan", "plans"),
    ...part(counts.activeTrials, "trial", "trials"),
    ...part(
      counts.activeEventSeats,
      "class or webinar seat",
      "class or webinar seats",
    ),
    ...part(
      counts.openSeatOrders,
      "class or webinar seat awaiting payment",
      "class or webinar seats awaiting payment",
    ),
  ].join(", ");
}

/**
 * Delete the user's Novu subscriber, and be honest about what that proves.
 *
 * `deleteSubscriber` never throws and never rejects. It resolves `true` both
 * when the remote delete succeeded AND when Novu is not configured at all —
 * the two are indistinguishable from its return value, and that is the trap: a
 * deployment that lost `NOVU_KEY` would report a clean erasure while an earlier
 * deployment's subscriber still held the email address and push tokens.
 *
 * So "not configured" is checked here rather than inferred. It is reported as
 * a failure because that is what it is: the vendor copy is of unknown state,
 * and an erasure that cannot confirm a processor's copy is gone has not
 * discharged its duty.
 *
 * Re-runnable by design: Novu deletion is idempotent, so calling this again on
 * an already-erased user is the retry path for a previously unconfirmed delete.
 */
export async function offboardNotificationVendor(
  userId: string,
): Promise<string[]> {
  const { isNovuConfigured } = await import("@/lib/novu/client");
  if (!isNovuConfigured()) {
    return [
      "novu: not configured in this runtime — cannot confirm the vendor copy " +
        "was deleted; verify manually and re-run once NOVU_KEY is restored",
    ];
  }
  const { deleteSubscriber } = await import("@/lib/novu/subscriber");
  if (await deleteSubscriber(userId)) return [];
  return ["novu: subscriber deletion not confirmed — re-run required"];
}

/**
 * Revokes the person's Stream tokens and freezes their one-to-one chats, before Stream deletes them.
 * The freeze is attempted even when the revoke fails; either failure throws, so the step retries both.
 */
async function prepareStreamPrincipalDeletion(userId: string): Promise<void> {
  const { getStreamChatClient, isExpectedStreamError, isStreamConfigured } =
    await import("@/lib/stream-client");
  if (!isStreamConfigured()) {
    throw new Error(
      "Stream is not configured — cannot confirm principal deletion",
    );
  }
  const failures: unknown[] = [];
  try {
    await getStreamChatClient().revokeUserToken(userId, new Date());
  } catch (err) {
    if (!isExpectedStreamError(err)) failures.push(err);
  }
  try {
    const { freezeOneToOneChats } =
      await import("@/lib/stream/erased-user-chats");
    await freezeOneToOneChats(userId);
  } catch (err) {
    failures.push(err);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new Error(
      failures
        .map((f) => (f instanceof Error ? f.message : String(f)))
        .join("; "),
    );
  }
}

/** Asks Stream to hard-delete the user and their messages; the task Stream runs, null when it holds no such user. */
export async function deleteStreamPrincipal(
  userId: string,
): Promise<string | null> {
  const { getStreamChatClient, isExpectedStreamError } =
    await import("@/lib/stream-client");
  try {
    const { task_id } = await getStreamChatClient().deleteUsers([userId], {
      user: "hard",
      messages: "hard",
    });
    return task_id ?? null;
  } catch (err) {
    if (!isExpectedStreamError(err)) throw err;
    return null;
  }
}

/** The STREAM step's calls: revoke and freeze, then delete. */
export const streamPrincipalCalls: StreamPrincipalCalls = {
  prepare: prepareStreamPrincipalDeletion,
  remove: deleteStreamPrincipal,
};

async function deleteStreamRecordingCopy(rec: {
  streamCallId: string | null;
  streamRecordingId: string | null;
}): Promise<boolean> {
  const { deleteStreamRecordingCopy: remove } =
    await import("@/lib/stream/recording-stream-delete");
  const result = await remove(rec);
  return result.success;
}

/** Deletes a recording's R2 objects. A runtime that cannot list them fails, because it cannot prove them gone. */
async function deleteErasedRecordingAssets(
  rec: { id: string; storagePath: string | null },
  vendorFailures: RunFailureReporter,
): Promise<void> {
  const { isR2Configured } = await import("@/lib/storage/r2-client");
  if (!isR2Configured()) {
    throw new Error("R2 is not configured; recording files cannot be checked");
  }
  const { deleteRecordingAssets } =
    await import("@/lib/stream/recording-storage");
  const assets = await deleteRecordingAssets(rec, vendorFailures);
  if (!assets.success) {
    throw new Error(
      assets.error ?? "Failed to delete recording object from storage",
    );
  }
}

async function purgeSingleUserRecordingOnErasure(
  db: Db,
  recordingId: string,
  eligible: Prisma.RecordingWhereInput,
  now: Date,
  vendorFailures: RunFailureReporter,
): Promise<void> {
  // Stop transfer publication and capture the assets from the same row version.
  const claimSelect = {
    id: true,
    storagePath: true,
    streamCallId: true,
    streamRecordingId: true,
    removedAt: true,
  } satisfies Prisma.RecordingSelect;
  // A live row is stamped removed at the claim, so a recording_ready racing the vendor deletes is absorbed.
  const [live] = await db.recording.updateManyAndReturn({
    where: { ...eligible, id: recordingId, status: { not: "EXPIRED" } },
    data: { status: "EXPIRED", recordingUrl: null, removedAt: now },
    select: claimSelect,
  });
  const [rec] = live
    ? [live]
    : await db.recording.updateManyAndReturn({
        where: { ...eligible, id: recordingId, status: "EXPIRED" },
        data: { recordingUrl: null },
        select: claimSelect,
      });
  if (!rec) return;

  const streamCopyGone = await deleteStreamRecordingCopy(rec);
  // Any vendor failure throws with the pointers still on the row for the retry.
  await deleteErasedRecordingAssets(
    { id: rec.id, storagePath: rec.storagePath },
    vendorFailures,
  );
  if (!streamCopyGone) {
    throw new Error("Stream copy of the recording was not confirmed deleted");
  }

  const cleared = await db.recording.updateMany({
    where: {
      id: rec.id,
      status: "EXPIRED",
      storagePath: rec.storagePath,
      streamRecordingId: rec.streamRecordingId,
    },
    data: {
      storagePath: null,
      thumbnailUrl: null,
      streamRecordingId: null,
      removedAt: rec.removedAt ?? now,
    },
  });
  if (cleared.count === 0) {
    const current = await db.recording.findUnique({
      where: { id: rec.id },
      select: {
        status: true,
        storagePath: true,
        streamRecordingId: true,
      },
    });
    if (
      current?.status === "EXPIRED" &&
      current.storagePath === null &&
      current.streamRecordingId === null
    ) {
      return;
    }
    throw new Error("Recording asset pointers changed during erasure");
  }
}

/** Withdraw every recording consent the user granted. */
async function declineRecordingConsentsOnErasure(
  db: Db,
  userId: string,
  now: Date,
): Promise<void> {
  if (db.recordingConsent?.updateMany) {
    await db.recordingConsent.updateMany({
      where: { userId, decision: "GRANTED" },
      data: { decision: "DECLINED", decidedAt: now },
    });
  }
}

/** Past Stream's 14-day copy retention, with a day to spare. */
const STREAM_COPY_LOOKBACK_MS = 15 * 24 * 60 * 60 * 1000;

/**
 * Deletes whatever Stream still lists for the user's recent 1:1 sessions: on every call of the
 * session, a reopened room's earlier ones included, and any file no `Recording` row names.
 */
async function eraseStreamCallCopies(
  db: Db,
  userId: string,
  now: Date,
): Promise<string[]> {
  if (!db.meeting?.findMany) return [];
  const since = { gte: new Date(now.getTime() - STREAM_COPY_LOOKBACK_MS) };
  const meetings = await db.meeting.findMany({
    where: {
      occurrence: { appointment: oneToOneAppointmentOf({ id: userId }) },
      OR: [
        { occurrence: { endsAt: since } },
        { endedAt: since },
        { recordingStartedAt: since },
        { recordings: { some: { recordedAt: since } } },
      ],
    },
    select: {
      appointmentOccurrenceId: true,
      streamCallId: true,
      recordings: { select: { streamCallId: true } },
    },
  });
  if (!Array.isArray(meetings) || meetings.length === 0) return [];
  const { deleteStreamCallCopies, listSessionCallIds } =
    await import("@/lib/stream/recording-stream-delete");
  const failures: string[] = [];
  const callIds = new Set<string>();
  for (const meeting of meetings) {
    callIds.add(meeting.streamCallId);
    for (const { streamCallId } of meeting.recordings) {
      if (streamCallId) callIds.add(streamCallId);
    }
    try {
      for (const id of await listSessionCallIds(
        meeting.appointmentOccurrenceId,
      )) {
        callIds.add(id);
      }
    } catch (error_) {
      failures.push(
        `${meeting.streamCallId}: calls not listed (${error_ instanceof Error ? error_.message : String(error_)})`,
      );
    }
  }
  for (const callId of callIds) {
    const { success, error } = await deleteStreamCallCopies(callId);
    if (!success) failures.push(`${callId}: ${error ?? "not confirmed"}`);
  }
  return failures;
}

/** Recording prefixes checked in R2 at once. */
const RECORDING_PREFIX_CONCURRENCY = 10;

async function cleanupUserRecordingsOnErasure(
  db: Db,
  userId: string,
  now: Date,
): Promise<string[]> {
  const failures: string[] = [];
  const errors: unknown[] = [];
  // Storage-vendor failures report once per erasure run, not once per object.
  const vendorFailures = createRunFailureReporter("compliance");
  try {
    if (db.recording?.findMany) {
      const eligible: Prisma.RecordingWhereInput = {
        OR: [
          // FAILED rows are claimed too: a later recording_ready could promote one.
          { status: { not: "EXPIRED" } },
          {
            status: "EXPIRED",
            OR: [
              { storagePath: { not: null } },
              { streamRecordingId: { not: null } },
            ],
          },
        ],
        ...oneToOneRecordingOf({ id: userId }),
      };
      const read = await db.recording.findMany({
        where: oneToOneRecordingOf({ id: userId }),
        select: {
          id: true,
          status: true,
          storagePath: true,
          streamRecordingId: true,
        },
      });
      const recordings = Array.isArray(read) ? read : [];
      const notConfirmed = (id: string, cause: unknown) => {
        failures.push(
          `recording_storage:${id}: deletion not confirmed — re-run required`,
        );
        errors.push(cause);
      };
      const isCleared = (rec: (typeof recordings)[number]) =>
        rec.status === "EXPIRED" && !rec.storagePath && !rec.streamRecordingId;
      const cleared = recordings.filter(isCleared);
      for (const { id } of recordings.filter((rec) => !isCleared(rec))) {
        await purgeSingleUserRecordingOnErasure(
          db,
          id,
          eligible,
          now,
          vendorFailures,
        ).catch((error_) => notConfirmed(id, error_));
      }
      // A cleared row names no file, but a copy can still have landed under its prefix.
      for (let i = 0; i < cleared.length; i += RECORDING_PREFIX_CONCURRENCY) {
        await Promise.all(
          cleared
            .slice(i, i + RECORDING_PREFIX_CONCURRENCY)
            .map(({ id }) =>
              deleteErasedRecordingAssets(
                { id, storagePath: null },
                vendorFailures,
              ).catch((error_) => notConfirmed(id, error_)),
            ),
        );
      }
    }

    const streamFailures = await eraseStreamCallCopies(db, userId, now);
    if (streamFailures.length > 0) {
      failures.push(
        `recording_stream: ${streamFailures.length} call(s) not confirmed empty at Stream — re-run required`,
      );
      errors.push(new Error(streamFailures[0]));
    }

    await declineRecordingConsentsOnErasure(db, userId, now);
  } catch (error_) {
    failures.push(
      "recording_cleanup: could not complete recording erasure — re-run required",
    );
    errors.push(error_);
  }
  vendorFailures.flush();
  if (errors.length > 0) {
    reportSentryError(errors[0], {
      subsystem: "compliance",
      op: "scrubUser.cleanupUserRecordingsOnErasure",
      extra: {
        userId,
        failures: failures.slice(0, 20),
        causes: errors.slice(0, 20).map((e) => {
          const message = e instanceof Error ? e.message : String(e);
          return scrubStringValue(message).slice(0, 300);
        }),
        failed: errors.length,
      },
    });
  }
  return failures;
}

/** Records one vendor step's outcome on the request, when there is one; never throws. */
async function settleVendorErasureOutbox(
  prisma: Db,
  erasureRequestId: string | null,
  vendor: ErasureVendor,
  vendorRef: string,
  outcome: VendorStepOutcome,
  now: Date,
): Promise<void> {
  if (!erasureRequestId || !prisma.vendorErasureOutbox?.findUnique) return;
  const key = { erasureRequestId, vendor, vendorRef };
  await recordVendorStep(prisma, key, outcome, now).catch((error_) =>
    reportSentryError(error_, {
      subsystem: "compliance",
      op: "scrubUser.settleVendorErasureOutbox",
      extra: key,
    }),
  );
}

function outcomeOf(failures: string[]): VendorStepOutcome {
  return failures.length > 0
    ? { kind: "failed", error: failures.join("; ") }
    : { kind: "sent" };
}

/**
 * The STORAGE step's outcome for a deletion pass that began at `startedAt`. A clean pass counts as
 * SENT only when it began after every write older than the erasure had ended; until then it is held.
 */
async function storedFilesOutcome(
  db: Db,
  userId: string,
  failures: string[],
  startedAt: Date,
  stagedAt?: Date,
): Promise<VendorStepOutcome> {
  if (failures.length > 0) return outcomeOf(failures);
  try {
    const until = await storedFilesConfirmableAt(db, userId, stagedAt);
    if (startedAt >= until) return { kind: "sent" };
    return {
      kind: "held",
      until,
      reason: `Stored files deleted; checked again after ${until.toISOString()}, when no upload or recording copy begun before the erasure can still arrive`,
    };
  } catch (error_) {
    return {
      kind: "failed",
      error: `stored files: the final check could not be timed (${error_ instanceof Error ? error_.message : String(error_)})`,
    };
  }
}

/** What the stored-file pass reads of the erased person's row. */
type ErasedRow = {
  image: string | null;
  profileDisplayImage: string | null;
  pseudonymousId: string | null;
};

async function retryErasedUserVendorCleanup(
  prisma: Db,
  userId: string,
  erased: ErasedRow,
): Promise<string[]> {
  const now = new Date();
  const vendorFailures = await offboardNotificationVendor(userId);
  const activeRequest = prisma.erasureRequest?.findFirst
    ? await prisma.erasureRequest.findFirst({
        where: { userId, status: { in: ["PENDING", "IN_PROGRESS"] } },
        orderBy: { requestedAt: "desc" },
        select: { id: true },
      })
    : null;
  if (activeRequest?.id) {
    await settleVendorErasureOutbox(
      prisma,
      activeRequest.id,
      "NOVU",
      userId,
      outcomeOf(vendorFailures),
      now,
    );
    vendorFailures.push(
      ...(await settleStreamDeletion(prisma, userId, activeRequest.id, now)),
    );
  }
  const filesStartedAt = new Date();
  const fileFailures = await retryErasedUserStoredFiles(prisma, userId, erased);
  if (activeRequest?.id) {
    await settleVendorErasureOutbox(
      prisma,
      activeRequest.id,
      "STORAGE",
      userId,
      await storedFilesOutcome(prisma, userId, fileFailures, filesStartedAt),
      now,
    );
  }
  vendorFailures.push(...fileFailures);
  return vendorFailures;
}

/** The retry sweep's STORAGE step, staged at `stagedAt`: one deletion pass and the outcome to record for it. */
export async function redriveErasedUserStoredFiles(
  prisma: Db,
  userId: string,
  stagedAt?: Date,
): Promise<VendorStepOutcome> {
  const startedAt = new Date();
  const erased = await prisma.user.findUnique({
    where: { id: userId },
    select: { image: true, profileDisplayImage: true, pseudonymousId: true },
  });
  const failures = await retryErasedUserStoredFiles(
    prisma,
    userId,
    erased ?? { image: null, profileDisplayImage: null, pseudonymousId: null },
  );
  return storedFilesOutcome(prisma, userId, failures, startedAt, stagedAt);
}

/**
 * Deletes an erased user's remaining stored files (recordings, session documents,
 * product files, profile files, staged uploads) and their words on bookings, and
 * takes their id off presence rows a late attendance settlement wrote; the
 * failures feed the STORAGE erasure step's outcome. A file on a support case is
 * evidence: the evidence purge deletes it once the case is past retention. Safe
 * to repeat: each pass re-reads what is left, and an object already gone counts
 * as deleted.
 */
async function retryErasedUserStoredFiles(
  prisma: Db,
  userId: string,
  { pseudonymousId, ...images }: ErasedRow,
): Promise<string[]> {
  const now = new Date();
  const presenceFailures = await scrubPresenceTx(
    prisma,
    userId,
    pseudonymousId ?? derivePseudonym(userId),
  ).then(
    () => [],
    () => ["presence: call presence rows not all re-keyed — re-run required"],
  );
  const recordingFailures = await cleanupUserRecordingsOnErasure(
    prisma,
    userId,
    now,
  );
  const documentFailures = await eraseUserSessionDocuments(prisma, userId, now);
  const wordFailures = await clearBookingWords(prisma, userId);
  const productFileFailures = await purgeErasedCreatorFiles(
    prisma,
    userId,
    now,
  );
  const profileFileFailures = await retryProfileFiles(prisma, userId, images);
  const uploadFailures = await retryErasedUserUploads(prisma, userId);
  return [
    ...presenceFailures,
    ...recordingFailures,
    ...documentFailures,
    ...wordFailures,
    ...productFileFailures,
    ...profileFileFailures,
    ...uploadFailures,
  ];
}

/** Records the scrub's own attempt on one of its request's Stream revocation rows. */
async function settleErasureRevocation(
  prisma: Db,
  key: {
    erasureRequestId: string;
    planType: "WEBINAR" | "CLASS";
    planId: string;
  },
  error: string | null,
  now: Date,
): Promise<void> {
  if (!prisma.streamRevocationOutbox?.updateMany) return;
  await prisma.streamRevocationOutbox
    .updateMany({
      // A failure never downgrades a row the retry sweep already settled SENT.
      where: { ...key, ...(error ? { status: { not: "SENT" } } : {}) },
      data: error
        ? {
            status: "RETRY",
            attempts: 1,
            lastError: error,
            nextRetryAt: nextRetryAt(1, now),
          }
        : { status: "SENT", attempts: 1, completedAt: new Date() },
    })
    .catch((error_) =>
      reportSentryError(error_, {
        subsystem: "compliance",
        op: "scrubUser.settleRevocationOutbox",
        extra: key,
      }),
    );
}

/** One attempt at the request's STREAM step, recorded on it; the failure line when it failed. */
async function settleStreamDeletion(
  prisma: Db,
  userId: string,
  erasureRequestId: string | null,
  now: Date,
): Promise<string[]> {
  if (!erasureRequestId || !prisma.vendorErasureOutbox?.findUnique) return [];
  let outcome: VendorStepOutcome;
  try {
    outcome = await runStreamDeletionStep(
      prisma,
      { erasureRequestId, userId },
      now,
      streamPrincipalCalls,
    );
  } catch (error_) {
    const cause = error_ instanceof Error ? error_.message : String(error_);
    reportSentryError(new Error(`${cause} on erasure`), {
      subsystem: "compliance",
      op: "scrubUser.streamPrincipalDeletion",
      extra: { userId },
    });
    outcome = outcomeOf([cause]);
  }
  await settleVendorErasureOutbox(
    prisma,
    erasureRequestId,
    "STREAM",
    userId,
    outcome,
    now,
  );
  return outcome.kind === "failed"
    ? ["stream: principal deletion not confirmed — re-run required"]
    : [];
}

export interface SoleOwnerOrganization {
  id: string;
  name: string;
  slug: string;
}

export async function soleOwnedOrganizations(
  db: PrismaLike,
  userId: string,
  options?: { includeInactive?: boolean },
): Promise<SoleOwnerOrganization[]> {
  const owned = await db.orgMembership.findMany({
    where: {
      userId,
      role: "OWNER",
      status: "ACTIVE",
      organization: options?.includeInactive
        ? { deletedAt: null }
        : {
            deletedAt: null,
            status: { not: "DEACTIVATED" },
          },
    },
    select: {
      organizationId: true,
      organization: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
    },
  });
  if (owned.length === 0) return [];

  const otherOwnerGroups = await db.orgMembership.groupBy({
    by: ["organizationId"],
    where: {
      organizationId: { in: owned.map((o) => o.organizationId) },
      role: "OWNER",
      status: "ACTIVE",
      userId: { not: userId },
    },
    _count: true,
  });
  const orgIdsWithCoOwner = new Set(
    otherOwnerGroups.map((g) => g.organizationId),
  );

  return owned
    .filter((row) => !orgIdsWithCoOwner.has(row.organizationId))
    .map((row) => ({
      id: row.organization.id,
      name: row.organization.name,
      slug: row.organization.slug,
    }));
}

export async function soleOwnerOrganizationsForUser(
  db: PrismaLike,
  userId: string,
): Promise<SoleOwnerOrganization[]> {
  return soleOwnedOrganizations(db, userId);
}

/** True when any money-in-flight count is non-zero. */
export function hasMoneyInFlight(counts: MoneyInFlight): boolean {
  return Object.values(counts).some((n) => n > 0);
}

/** What the public pages show of a user: their expert page, organisation pages and reviews. */
export type PublicFootprint = {
  profileId: string | null;
  orgSlugs: string[];
  hasReviews: boolean;
};

/** Read while the profile and membership rows still exist; the soft-delete scrub keeps them, a hard delete does not. */
export async function readPublicFootprint(
  db: Db,
  userId: string,
): Promise<PublicFootprint> {
  const profile = await db.expertProfile?.findFirst?.({
    where: { userId },
    select: { id: true },
  });
  const memberships =
    (await db.orgMembership?.findMany?.({
      where: { userId },
      select: { organization: { select: { slug: true } } },
    })) ?? [];
  const reviewCount =
    (await db.expertReview?.count?.({
      where: {
        OR: [{ learnerProfile: { userId } }, { expertProfile: { userId } }],
      },
    })) ?? 0;
  return {
    profileId: profile?.id ?? null,
    orgSlugs: memberships.map((m) => m.organization.slug),
    hasReviews: reviewCount > 0,
  };
}

/** After the erasure commits: one purge for the expert, programs, product, review and organisation surfaces that showed the user. */
export function purgePublicFootprint(footprint: PublicFootprint): void {
  if (footprint.hasReviews) purgeReviewSurfaces(footprint.profileId);
  else if (footprint.profileId) purgeExpertSurfaces(footprint.profileId);
  if (footprint.orgSlugs.length > 0) purgeOrgSurfaces(...footprint.orgSlugs);
}

/** The step that removes the account row, due once no file from before the erasure can still arrive. */
const accountStep = (now: Date) => ({
  vendor: "ACCOUNT" as const,
  nextRetryAt: new Date(now.getTime() + LATE_WRITE_WINDOW_MS),
  lastError: "Removed once every other step is confirmed",
});

/**
 * Stages the removal of the account row for a person whose own deletion another erasure overtook,
 * on their open request or a new one. Safe to repeat. The locks are taken in the scrub's order.
 */
async function stageAccountRemoval(
  prisma: Db,
  userId: string,
  pseudonymousId: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const held = await tx.$queryRaw<
      unknown[]
    >`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    if (held.length === 0) return;
    const request = await openSelfServiceRequestTx(tx, userId, pseudonymousId);
    const steps = [
      { vendor: "NOVU" as const },
      { vendor: "STREAM" as const },
      { vendor: "STORAGE" as const },
      accountStep(new Date()),
    ];
    await tx.vendorErasureOutbox.createMany({
      data: steps.map((step) => ({
        ...step,
        erasureRequestId: request.id,
        vendorRef: userId,
      })),
      skipDuplicates: true,
    });
  });
}

/** A membership read under its row lock: one the erasure ends, or a co-owner's. */
type LockedMembership = {
  id: string;
  organizationId: string;
  role: string;
  status: string;
  isCoOwner: boolean;
};

const isActiveOwner = (m: LockedMembership) =>
  m.role === "OWNER" && m.status === "ACTIVE";

/**
 * The user's live memberships, locked until the scrub commits together with every active owner of an
 * organisation the user owns, so no co-owner leaves, is demoted or is erased between the owner check and
 * the commit. One statement takes them all by id, the order `assertNotLastOwner` uses. Lock order: the
 * user row, then these rows, then the expert profile; docs/compliance/02-dpdp-and-privacy.md names the doors that take them the other way round.
 */
async function lockErasableMemberships(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  userId: string,
): Promise<LockedMembership[]> {
  const owned = await tx.$queryRaw<{ organizationId: string }[]>`
    SELECT "organizationId" FROM "OrgMembership"
    WHERE "userId" = ${userId}::uuid AND "role" = 'OWNER' AND "status" = 'ACTIVE'`;
  const ownedIds = owned.map((m) => m.organizationId);
  const locked = await tx.$queryRaw<LockedMembership[]>`
    SELECT "id", "organizationId", "role"::text AS "role", "status"::text AS "status",
      "userId" <> ${userId}::uuid AS "isCoOwner"
    FROM "OrgMembership"
    WHERE ("userId" = ${userId}::uuid AND "status" IN ('PENDING', 'ACTIVE', 'SUSPENDED'))
      OR ("organizationId" = ANY(${ownedIds}::uuid[]) AND "role" = 'OWNER' AND "status" = 'ACTIVE')
    ORDER BY "id"
    FOR UPDATE`;
  const own = locked.filter((m) => !m.isCoOwner);
  if (
    own.some((m) => isActiveOwner(m) && !ownedIds.includes(m.organizationId))
  ) {
    throw new PromotedMeanwhileError();
  }
  return own;
}

/** What the erasure was started for no longer holds; its transaction rolled back, so nothing was scrubbed. */
export class ErasureNoLongerAppliesError extends Error {}

/** The person was made an admin, or an organisation's owner, after the scrub read them as anything else. */
class PromotedMeanwhileError extends Error {}

interface ScrubOptions {
  selfService?: boolean;
  requestId?: string;
  /** Judged in the scrub's transaction once the account row is locked; false rolls back with ErasureNoLongerAppliesError. */
  onlyIf?: (tx: Tx) => Promise<boolean>;
}

/** The scrub is dozens of statements, each a round trip to another region, so the 5 s default could cut it off. */
const SCRUB_TRANSACTION = { timeout: 20_000 };

// #780 — extended client, not bare PrismaClient, so the itx client passed to
// dispatchWebhookEvent satisfies PrismaLike.
//
// `selfService` is the account holder's own deletion: the scrub opens the erasure
// request itself, in its transaction, and stages the removal of the account row.
// `requestId` is the request an operator processes: the scrub claims it, and rolls
// back with `ErasureRequestClosedError` when it is no longer open.
export async function scrubUser(
  prisma: Db,
  userId: string,
  options: ScrubOptions = {},
): Promise<ScrubResult> {
  try {
    return await scrubAsRead(prisma, userId, options);
  } catch (error) {
    if (!(error instanceof PromotedMeanwhileError)) throw error;
    // Nothing was written; the next run reads the new role and takes its locks in order.
    return scrubUser(prisma, userId, options);
  }
}

async function scrubAsRead(
  prisma: Db,
  userId: string,
  { selfService = false, requestId, onlyIf }: ScrubOptions,
): Promise<ScrubResult> {
  const existing = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      role: true,
      erasedAt: true,
      pseudonymousId: true,
      razorpayCustomerId: true,
      image: true,
      profileDisplayImage: true,
    },
  });
  if (!existing) {
    throw Object.assign(new Error("User not found"), { httpStatus: 404 });
  }
  if (existing.erasedAt && existing.pseudonymousId) {
    // Idempotency for the LOCAL scrub: the pseudonymous row is already
    // committed, so there is nothing left to rewrite here. Return the existing
    // pseudonym so callers can still react (e.g. audit "we processed the
    // request" for compliance trail).
    //
    // The VENDOR legs are still re-attempted. They are idempotent, and a
    // previous run may have failed to reach a processor — a network error, a
    // credential that was briefly wrong, or a Novu deployment that had lost
    // its key. Returning `vendorFailures: []` here without retrying meant a
    // transient failure was permanent: re-running the erasure reported a
    // clean success and the processor kept the data forever. This is the
    // retry path for exactly that.
    if (selfService) {
      await stageAccountRemoval(prisma, userId, existing.pseudonymousId);
    }
    // Idempotent: an erasure that ran before these rules left review text, replies and reasons, and no chat mark.
    await prisma.$transaction(async (tx) => {
      await anonymiseOwnReviewsTx(tx, userId);
      await markChatDirty(tx, [{ scope: "USER", scopeId: userId }]);
    });
    const vendorFailures = await retryErasedUserVendorCleanup(prisma, userId, {
      image: existing.image,
      profileDisplayImage: existing.profileDisplayImage,
      pseudonymousId: existing.pseudonymousId,
    });
    purgePublicFootprint(await readPublicFootprint(prisma, userId));
    for (const product of await productsShowingTheirWords(prisma, userId)) {
      purgeDigitalProductSurfaces(product);
    }
    return {
      scrubbed: false,
      pseudonymousId: existing.pseudonymousId,
      affectedOrganizationIds: [],
      vendorFailures,
    };
  }

  const pseudonymousId = derivePseudonym(userId);
  const shortHash = pseudonymousId.slice(0, 8);
  const scrubbedEmail = `erased-${pseudonymousId.slice(0, 16)}@erased.invalid`;
  const now = new Date();

  // Read and locked inside the transaction, so each records the status its write replaces.
  let memberships: LockedMembership[] = [];
  let affectedOrganizationIds: string[] = [];
  // #1771 row 5 — bank data is reference-only: the rzp ids stay for the
  // payout and TDS rows, and the vendor objects are deactivated after commit.
  const payoutAccounts = await prisma.payoutAccount.findMany({
    where: { expertProfile: { userId } },
    select: { id: true, razorpayContactId: true, razorpayFundAccId: true },
  });
  const hasRazorpayWork =
    Boolean(existing.razorpayCustomerId) ||
    payoutAccounts.some((a) =>
      Boolean(a.razorpayContactId || a.razorpayFundAccId),
    );

  // The plans whose revocation the erasure request's outbox owns.
  let collaborationsRemoved: PlanRef[] = [];
  // The collaborator intents written when no request owns an outbox.
  let collaboratorIntents: { ref: PlanRef; generation: Date }[] = [];
  let owedCohostEmails: OwedCohostEmails[] = [];
  let productsToPurge: Awaited<ReturnType<typeof scrubDigitalProductsTx>> = [];
  let abortedUploads: Awaited<ReturnType<typeof abortUserUploadsTx>> = [];
  let profileFiles: ErasedProfileFiles | undefined;
  let erasureRequestId: string | null = null;
  let endedSessions: EndedSessions[] = [];
  await prisma.$transaction(async (tx) => {
    if (onlyIf) {
      // All but an invitation that would spare the account references its row, so a writer has committed or waits.
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      if (!(await onlyIf(tx))) throw new ErasureNoLongerAppliesError();
    }
    // Before the person's own row is written, because the lock takes the admins' rows in order.
    const wasAdmin = existing.role === "ADMIN";
    if (wasAdmin) await assertAnotherAdminStays(tx, userId);
    const { role } = await tx.user.update({
      // The address the steps below scrub; one changed since the read rolls back for the next run.
      where: { id: userId, email: existing.email },
      data: {
        name: `Erased User ${shortHash}`,
        email: scrubbedEmail,
        image: null,
        profileDisplayImage: null,
        phone: null,
        address: null,
        bio: null,
        linkedinUrl: null,
        dateOfBirth: null,
        lastSignInAt: null,
        gender: null,
        twoFactorEnabled: false,
        chatUnreadAt: null,
        chatSeenAt: null,
        // city + country stay populated for geographic compliance
        // reporting (the regulator may need "how many users in IN
        // exercised erasure last quarter") — they don't identify the
        // individual.
        erasedAt: now,
        pseudonymousId,
      },
    });
    // Their row is held now, too late to take the admins' rows in order.
    if (role === "ADMIN" && !wasAdmin) throw new PromotedMeanwhileError();
    // With `erasedAt`, so a chat reconcile that read the person before this commit runs their chats again.
    await markChatDirty(tx, [{ scope: "USER", scopeId: userId }]);
    memberships = await lockErasableMemberships(tx, userId);
    affectedOrganizationIds = [
      ...new Set(memberships.map((m) => m.organizationId)),
    ];
    const soleOwned = memberships.some(isActiveOwner)
      ? await soleOwnerOrganizationsForUser(tx, userId)
      : [];
    if (soleOwned.length > 0) {
      throw new ErasureBlockedBySoleOwnerError(soleOwned);
    }

    // The expert profile leaves sale before the booking gate: a sale holding the
    // profile's share lock commits first and is counted; a later one reads `deletedAt`.
    await tx.expertProfile.updateMany({
      where: { user: { id: userId } },
      data: {
        headline: null,
        description: null,
        experience: null,
        mentoringStyle: null,
        languages: [],
        toolsAndTechnologies: [],
        websiteUrl: null,
        twitterUrl: null,
        githubUrl: null,
        videoIntroUrl: null,
        deletedAt: new Date(),
      },
    });

    // Read while the user's and profile's rows are held, so a booking that committed
    // since the door's check is refused here and the scrub rolls back.
    const block = await erasureBookingBlock(tx, userId);
    if (block) throw new ErasureBlockedByBookingsError(block);

    if (memberships.length > 0) {
      await tx.orgMembership.updateMany({
        where: { id: { in: memberships.map((m) => m.id) } },
        data: { status: "ERASED" },
      });
      // ERASED is terminal: a place left live would keep counting against the
      // programme's caps and on the licence bill.
      await endMemberPlaces(
        tx,
        memberships.map((m) => m.id),
        now,
      );
    }

    // Always, and by owner rather than the ids read before: the expert row above waited on any
    // payout write, so an account saved during the erasure is scrubbed too.
    await tx.payoutAccount.updateMany({
      where: { expertProfile: { userId } },
      data: {
        accountHolderName: null,
        bankName: null,
        accountNumberLast4: null,
        ifscCode: null,
        upiId: null,
        bankRegisteredName: null,
        pendingValidationId: null,
        pendingValidationAt: null,
      },
    });
    // An administrator's free text may quote names; the decision, who made it and when stay as the money record.
    await tx.payoutAccount.updateMany({
      where: { expertProfile: { userId }, nameDecisionReason: { not: null } },
      data: { nameDecisionReason: "Erased" },
    });

    await tx.learnerProfile.updateMany({
      where: { userId },
      data: {
        aboutMe: null,
        goals: null,
        preferredLanguage: null,
        skillsToDevelop: [],
        careerStage: null,
        budgetPreference: null,
      },
    });
    await scrubUnbookedWordsTx(tx, userId);
    await scrubUnbookedPlansTx(tx, userId);
    await scrubProfileRecordsTx(tx, userId);
    await scrubTaxIdentityTx(tx, userId);
    await retireReferralCodeTx(tx, userId);
    await scrubSupportPiiTx(tx, userId);
    productsToPurge = await scrubDigitalProductsTx(tx, userId, now);
    // A verify that commits later loses its ABORTED session's claim, so it creates no recording and publishes no product file.
    abortedUploads = await abortUserUploadsTx(tx, userId);
    const othersUploads = abortedUploads.filter(
      (upload) => upload.uploadedById && upload.uploadedById !== userId,
    );
    if (othersUploads.length > 0) {
      const { stageRecordingUploadClosedNotice } =
        await import("@/lib/storage/upload-closed-notice");
      for (const upload of othersUploads) {
        await stageRecordingUploadClosedNotice(tx, upload, {
          outcome: "refused",
          code: "RECORDING_DECLINED",
        });
      }
    }
    // The avatar URLs come from the read before this transaction; a later swap stays in the listed folder.
    profileFiles = await scrubProfileFilesTx(tx, userId, {
      image: existing.image,
      profileDisplayImage: existing.profileDisplayImage,
    });
    // Matched by the pre-erasure address, which the user update above replaces.
    await scrubMailFootprintTx(tx, { userId, email: existing.email });
    await scrubPresenceTx(tx, userId, pseudonymousId);
    await anonymiseOwnReviewsTx(tx, userId);
    // Users are scrubbed, not deleted, so the cascade on these never fires.
    await tx.appointmentWaitlist.deleteMany({ where: { userId } });
    await tx.windowBackupInterest.deleteMany({ where: { userId } });
    // The referred user's apply-time IP hash and user agent; payer hashes stay for their two-year window.
    await tx.referral.updateMany({
      where: { referredUserId: userId },
      data: NULLED_REFERRAL_SIGNALS,
    });

    // The request being processed owns an outbox: every Stream revocation the
    // scrub owes is a durable row in this transaction, before the side effect
    // is attempted. The post-commit attempt completes the row and the retry
    // sweep drains whatever it could not.
    const request = selfService
      ? await openSelfServiceRequestTx(tx, userId, pseudonymousId)
      : await claimOpenRequestTx(tx, userId, requestId);
    erasureRequestId = request?.id ?? null;
    // The account's address is scrubbed above; the completion notice goes to the one read before.
    if (request) await noteNoticeAddressTx(tx, request.id, existing.email);
    const ownsRevocationOutbox = Boolean(
      erasureRequestId && tx.streamRevocationOutbox?.createMany,
    );

    // An erased expert leaves every team, as a banned one does. Their
    // access is recorded in the outbox when the scrub has one; otherwise each
    // ending writes the collaborator intent.
    const endedCollaborations = await endCollaborationsForUser(tx, userId, {
      endedByUserId: null,
      ownRevocationQueue: ownsRevocationOutbox,
    });
    owedCohostEmails = endedCollaborations.flatMap(
      (ended) => ended.notices.learnerEmails ?? [],
    );
    if (ownsRevocationOutbox) {
      collaborationsRemoved = endedCollaborations.map((ended) => ended.ref);
    } else {
      collaboratorIntents = endedCollaborations.flatMap((ended) =>
        ended.revocationGeneration
          ? [{ ref: ended.ref, generation: ended.revocationGeneration }]
          : [],
      );
    }

    if (erasureRequestId && ownsRevocationOutbox) {
      await tx.streamRevocationOutbox.createMany({
        data: collaborationsRemoved.map(({ planType, planId }) => ({
          erasureRequestId: erasureRequestId as string,
          planType: (planType === "webinar" ? "WEBINAR" : "CLASS") as
            "WEBINAR" | "CLASS",
          planId,
        })),
        skipDuplicates: true,
      });
    }

    if (erasureRequestId && tx.vendorErasureOutbox?.createMany) {
      const vendorStages: Pick<
        Prisma.VendorErasureOutboxCreateManyInput,
        "vendor" | "payload" | "nextRetryAt" | "lastError"
      >[] = [{ vendor: "NOVU" }, { vendor: "STREAM" }, { vendor: "STORAGE" }];
      if (hasRazorpayWork) {
        vendorStages.push({
          vendor: "RAZORPAY",
          payload: {
            customerId: existing.razorpayCustomerId ?? null,
            payoutAccounts: payoutAccounts.map((a) => ({
              id: a.id,
              razorpayContactId: a.razorpayContactId,
              razorpayFundAccId: a.razorpayFundAccId,
            })),
          },
        });
      }
      if (selfService) {
        vendorStages.push(accountStep(now));
      }
      // A step another scrub of this request already settled keeps its status.
      const requestId = erasureRequestId;
      await tx.vendorErasureOutbox.createMany({
        data: vendorStages.map((stage) => ({
          ...stage,
          erasureRequestId: requestId,
          vendorRef: userId,
        })),
        skipDuplicates: true,
      });
    }

    // Hard-delete sessions + accounts so SSO and password-based logins
    // both break immediately.
    endedSessions = (await revokeAllUserSessions(tx, userId)).ended;
    await detachSessionAccessLogs(tx, userId);
    await tx.account.deleteMany({ where: { userId } });
    await tx.verification.deleteMany({ where: verificationsOf(userId) });
    // Sign-in secrets the account rows do not cover.
    await tx.passkey.deleteMany({ where: { userId } });
    await tx.twoFactor.deleteMany({ where: { userId } });

    // Withdraw all active DPDP ConsentArtifact rows while preserving their
    // monotonic 7-year audit retention window (DPDP §6(4)-(6) + §12) and
    // stamping subjectPseudonymousId on the user's consent artifacts.
    const subjectPseudonymousId = pseudonymousId;
    const consentRetainedUntil = new Date(now);
    consentRetainedUntil.setUTCFullYear(
      consentRetainedUntil.getUTCFullYear() + 7,
    );
    await tx.consentArtifact?.updateMany({
      where: {
        userId,
        withdrawnAt: null,
        auditRetainedUntil: { lt: consentRetainedUntil },
      },
      data: {
        withdrawnAt: now,
        auditRetainedUntil: consentRetainedUntil,
        subjectPseudonymousId,
      },
    });
    await tx.consentArtifact?.updateMany({
      where: { userId, withdrawnAt: null },
      data: {
        withdrawnAt: now,
        subjectPseudonymousId,
      },
    });
    await tx.consentArtifact?.updateMany({
      where: { userId, subjectPseudonymousId: null },
      data: { subjectPseudonymousId },
    });

    // Audit row (under SYSTEM — the actor is the platform, the target
    // is the user). One row per affected org so per-org audit pulls
    // see the event.
    for (const orgId of affectedOrganizationIds) {
      const orgMembership = memberships.find((m) => m.organizationId === orgId);
      // The status this erasure replaced with ERASED: a reader tells a departure before it from the erasure itself.
      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          targetOrgMembershipId: orgMembership?.id ?? null,
          category: "SYSTEM",
          action: AUDIT_ACTIONS.SYSTEM.USER_ERASURE_PROCESSED,
          description: `Erased user ${pseudonymousId.slice(0, 12)} per DPDP §12`,
          details: {
            pseudonymousId,
            erasedAt: now.toISOString(),
            previousStatus: orgMembership?.status ?? null,
          },
        },
      });

      // Fan webhook events so integrators see the deprovisioning.
      // The data payload uses pseudonymousId — never the raw userId or
      // email — to keep with the erasure semantics.
      await dispatchWebhookEvent({
        prisma: tx,
        organizationId: orgId,
        eventType: "member.removed",
        payload: {
          orgMembershipId: orgMembership?.id,
          role: orgMembership?.role,
          previousStatus: orgMembership?.status,
          pseudonymousId,
          source: "dpdp_erasure",
          erasedAt: now.toISOString(),
        },
      });
    }
  }, SCRUB_TRANSACTION);

  // First after the commit, since the other person can write to a one-to-one chat until it is frozen;
  // the STREAM step below repeats this, and owns its retry and its failure report.
  if (erasureRequestId) {
    await prepareStreamPrincipalDeletion(userId).catch(() => undefined);
  }

  // After commit, so a failed access-log write never fails the erasure.
  await stampSessionEnds(endedSessions, { forgetUser: true });

  // A learner whose class is over may still have an extra session of it, whose room follows the account.
  const { revokeAccountSeatRooms } =
    await import("@/lib/stream/access-revocation");
  await revokeAccountSeatRooms(userId);

  // Stream revocation is best-effort after commit; the rows are REMOVED either
  // way, and each attempt settles its outbox row SENT, or RETRY for the sweep.
  for (const { planType, planId } of collaborationsRemoved) {
    let error: string | null = null;
    try {
      // Lazy: the scrub needs Stream only when a collaboration was flipped.
      // The erasure's own outbox row owns the retry, so the drive is unbudgeted.
      const { driveCollaboratorRevocation } =
        await import("@/lib/stream/collaborator-access");
      error = await driveCollaboratorRevocation(
        { planType, planId },
        userId,
        Number.POSITIVE_INFINITY,
      );
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    if (error) {
      reportSentryError(new Error(`${error} on erasure`), {
        subsystem: "compliance",
        op: "scrubUser.revokeCollaboratorAccess",
        extra: { planType, planId },
      });
    }
    if (!erasureRequestId) continue;
    await settleErasureRevocation(
      prisma,
      {
        erasureRequestId,
        planType: planType === "webinar" ? "WEBINAR" : "CLASS",
        planId,
      },
      error,
      now,
    );
  }

  // Without an outbox of its own the scrub drives each collaborator intent
  // once; an attempt that fails leaves the intent owed to the retry sweep.
  if (collaboratorIntents.length > 0) {
    try {
      const { revokeCollaboratorAccess } =
        await import("@/lib/stream/access-revocation");
      for (const { ref, generation } of collaboratorIntents) {
        await revokeCollaboratorAccess(ref, userId, generation);
      }
    } catch (caught) {
      reportSentryError(caught, {
        subsystem: "compliance",
        op: "scrubUser.revokeCollaboratorAccess",
      });
    }
  }

  // The seat holders' bell committed with the scrub; their email is its copy.
  if (owedCohostEmails.length > 0) {
    await sendOwedCohostEmails(owedCohostEmails, "scrubUser");
  }

  const principalFailures = await settleStreamDeletion(
    prisma,
    userId,
    erasureRequestId,
    now,
  );
  const recordingFailures = await cleanupUserRecordingsOnErasure(
    prisma,
    userId,
    now,
  );

  const paymentFailures = await offboardPaymentVendors(prisma, {
    userId,
    razorpayCustomerId: existing.razorpayCustomerId,
    payoutAccounts,
  });
  if (hasRazorpayWork) {
    await settleVendorErasureOutbox(
      prisma,
      erasureRequestId,
      "RAZORPAY",
      userId,
      outcomeOf(paymentFailures),
      now,
    );
  }

  const documentFailures = await eraseUserSessionDocuments(prisma, userId, now);
  const wordFailures = await clearBookingWords(prisma, userId);
  // After commit: a cached listing would keep their products, and a reviewed product's page their name.
  for (const product of productsToPurge) purgeDigitalProductSurfaces(product);
  const productFileFailures = await purgeErasedCreatorFiles(
    prisma,
    userId,
    now,
  );

  const uploadFailures = await releaseErasedUserUploads(abortedUploads, userId);
  const profileFileFailures = await purgeProfileFiles(
    prisma,
    userId,
    profileFiles,
  );

  const fileFailures = [
    ...recordingFailures,
    ...documentFailures,
    ...wordFailures,
    ...productFileFailures,
    ...uploadFailures,
    ...profileFileFailures,
  ];
  if (erasureRequestId) {
    // This pass began with the erasure, so a clean one is always held for the window.
    await settleVendorErasureOutbox(
      prisma,
      erasureRequestId,
      "STORAGE",
      userId,
      await storedFilesOutcome(prisma, userId, fileFailures, now),
      now,
    );
  }
  const vendorFailures = [
    ...paymentFailures,
    ...principalFailures,
    ...fileFailures,
  ];

  const notificationFailures = await offboardNotificationVendor(userId);
  await settleVendorErasureOutbox(
    prisma,
    erasureRequestId,
    "NOVU",
    userId,
    outcomeOf(notificationFailures),
    now,
  );
  vendorFailures.push(...notificationFailures);

  // Last, so a purge failure cannot skip the steps above. The scrub has committed: the profile
  // is soft-deleted and the memberships erased, so the pages that showed this user are cleared now.
  purgePublicFootprint(await readPublicFootprint(prisma, userId));

  return {
    scrubbed: true,
    pseudonymousId,
    affectedOrganizationIds,
    vendorFailures,
  };
}

/**
 * #1771 rows 1 and 5 — after commit, like the Stream revocations: delete the
 * buyer's saved-card tokens, then deactivate every RazorpayX fund account and
 * contact. A failure never aborts the scrub; it becomes a system event and a
 * `vendorFailures` entry. The Customer column is cleared only once its tokens
 * are gone and its PII is overwritten, so the reference survives for a retry.
 */
export async function offboardPaymentVendors(
  prisma: Db,
  input: {
    userId: string;
    razorpayCustomerId: string | null;
    payoutAccounts: {
      razorpayContactId: string | null;
      razorpayFundAccId: string | null;
    }[];
  },
): Promise<string[]> {
  const failures: string[] = [];
  const attempt = async (step: string, run: () => Promise<unknown>) => {
    try {
      await run();
      return true;
    } catch (err) {
      failures.push(step);
      await recordSystemErrorSafe({
        category: "COMPLIANCE",
        summary: `Erasure could not complete ${step}`,
        err,
        context: { userId: input.userId, step },
      });
      return false;
    }
  };

  const customerId = input.razorpayCustomerId;
  if (customerId) {
    const razorpay = await import("@/lib/payments/core/razorpay");
    const deleted = await attempt(`razorpay_tokens:${customerId}`, () =>
      razorpay.deleteRazorpayCustomerTokens(customerId),
    );
    // Owner decision 2026-09-25 — the Customer cannot be deleted, so its PII is overwritten.
    const overwritten =
      deleted &&
      (await attempt(`razorpay_customer_pii:${customerId}`, () =>
        razorpay.eraseRazorpayCustomerPii(customerId, input.userId),
      ));
    if (overwritten) {
      await attempt("razorpay_customer_column", () =>
        prisma.user.update({
          where: { id: input.userId },
          data: { razorpayCustomerId: null },
        }),
      );
    }
  }

  const fundAccountIds = input.payoutAccounts.flatMap((a) =>
    a.razorpayFundAccId ? [a.razorpayFundAccId] : [],
  );
  const contactIds = Array.from(
    new Set(
      input.payoutAccounts.flatMap((a) =>
        a.razorpayContactId ? [a.razorpayContactId] : [],
      ),
    ),
  );
  if (fundAccountIds.length === 0 && contactIds.length === 0) return failures;

  const { getRazorpayPayoutsService } =
    await import("@/lib/payments/payouts/razorpay-payouts");
  for (const id of fundAccountIds) {
    await attempt(`razorpayx_fund_account:${id}`, () =>
      getRazorpayPayoutsService().deactivateFundAccount(id),
    );
  }
  for (const id of contactIds) {
    await attempt(`razorpayx_contact:${id}`, () =>
      getRazorpayPayoutsService().deactivateContact(id),
    );
  }
  return failures;
}
