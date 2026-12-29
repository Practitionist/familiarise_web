/**
 * Slot Availability Reconciliation - Core Logic
 *
 * Fixes slot availability inconsistencies:
 * 1. Clears isTentative flag on paid 1:1 slots whose time nobody else holds, and reports the others
 * 2. Detects double-booked slots (overlapping confirmed bookings)
 *
 * This catches cases where:
 * - Payment succeeded but isTentative wasn't cleared
 * - Race condition caused overlapping bookings
 * - System error left slots in inconsistent state
 *
 * This module exports the core reconciliation function.
 * It is imported by:
 * - jobs/reconcile-occurrence-availability.ts (GitHub Actions)
 * - app/api/cleanup/reconcile-occurrence-availability/route.ts (API endpoint)
 *
 * Schedule: Hourly
 */

import prisma from "../../lib/prisma";
import { intervalStartsOf } from "@/lib/appointments/occurrences";
import { liveParticipant } from "@/lib/booking/participants";
import { PaymentStatus, OccurrenceCompletionStatus } from "@prisma/client";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import { AUTO_REFUND_PENDING_PREFIX } from "@/lib/payments/webhooks/auto-refund-marker";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import { reportSentryMessage } from "@/lib/observability/report";
import {
  buildDeadHoldFilter,
  buildOccupiedAppointmentFilter,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";

export interface SlotReconciliationResult {
  success: boolean;
  tentativeFlagsCleared: number;
  doubleBookingsDetected: number;
  doubleBookings: DoubleBookingInfo[];
  errors: string[];
  timestamp: string;
}

interface DoubleBookingInfo {
  expertId: string;
  expertName: string;
  slotTime: string;
  appointments: string[];
}

/**
 * Clear isTentative flag on slots with successful payments
 */
async function clearTentativeOnSuccessfulPayments(): Promise<{
  cleared: number;
  errors: string[];
}> {
  const errors: string[] = [];
  let cleared = 0;

  console.log("🔍 Finding tentative slots with successful payments...");

  // #1424 — the sweep's own predicate, hoisted so the write can repeat it
  // (ADR 21: a sweep restates its money predicate in the WHERE it writes with).
  // The completion from-set is the point: a partial reschedule releases a slot
  // as isTentative=true / completionStatus=RESCHEDULED while leaving the parent
  // APPROVED, so the parent-status guard below does not see it. Stamping such a
  // slot confirmed blocks the expert's calendar for a session nobody will
  // deliver. CANCELLED is excluded for the same reason.
  const CLEARABLE_COMPLETION_STATUSES: OccurrenceCompletionStatus[] = [
    OccurrenceCompletionStatus.SCHEDULED,
    OccurrenceCompletionStatus.COMPLETED,
    OccurrenceCompletionStatus.UNVERIFIED,
  ];
  const LIVE_TENTATIVE_SLOT = {
    isTentative: true,
    deletedAt: null,
    completionStatus: { in: CLEARABLE_COMPLETION_STATUSES },
  };

  try {
    // FIX #623: Find tentative slots with successful payments, but EXCLUDE
    // slots that are tentative due to an in-progress reschedule.
    // The reschedule workflow sets consultation/subscription status back to PENDING
    // while new slots are being selected. We must not clear those prematurely.
    const slotsToFix = await prisma.appointmentOccurrence.findMany({
      where: {
        ...LIVE_TENTATIVE_SLOT,
        appointment: {
          payments: {
            some: {
              paymentStatus: PaymentStatus.SUCCEEDED,
            },
          },
          // FIX #623: Only clear tentative on consultation/subscription appointments
          // where tentative = "payment succeeded but flag wasn't cleared".
          // Webinar/class are intentionally excluded because:
          // 1. Their reschedule marks ALL slots tentative with no status signal
          //    to distinguish "stale payment" from "reschedule-in-progress"
          // 2. Without a reliable discriminator, clearing would break reschedules
          // Trade-off: stale webinar/class tentative slots won't auto-heal here,
          // but that's safer than breaking active reschedules. A future
          // `tentativeReason` column would let us reconcile all event types.
          OR: [
            { consultationId: { not: null } },
            { mentorshipId: { not: null } },
          ],
          NOT: {
            OR: [
              { consultation: { status: "PENDING" } },
              { mentorship: { status: "PENDING" } },
              // A capture parked for auto-refund (a double-booking loser) never confirms its slots.
              {
                payments: {
                  some: {
                    description: { startsWith: AUTO_REFUND_PENDING_PREFIX },
                  },
                },
              },
            ],
          },
        },
      },
      include: {
        appointment: {
          include: {
            payments: { select: { id: true, paymentStatus: true } },
            consultation: { select: { id: true } },
            participants: {
              where: liveParticipant(),
              select: { userId: true, role: true },
            },
          },
        },
      },
    });

    console.log(
      `Found ${slotsToFix.length} tentative slots with successful payments`,
    );

    for (const slot of slotsToFix) {
      console.log(`\nFixing slot ${slot.id}`);
      console.log(`   Appointment: ${slot.appointmentId}`);
      console.log(
        `   Time: ${slot.startsAt.toISOString()} - ${slot.endsAt.toISOString()}`,
      );
    }

    if (slotsToFix.length > 0) {
      // One write per row, repeating the cohort predicate: a row that left the
      // cohort is skipped, and a time someone else holds, on the expert's or the
      // learner's calendar, is reported and left alone. The unconfirmed row
      // already reads as busy, so nobody new takes the time in between.
      const heldByOthers: string[] = [];
      const unchecked: string[] = [];
      for (const slot of slotsToFix) {
        try {
          const time = await timeOnBothCalendars(slot);
          if (time !== "free") {
            (time === "held" ? heldByOthers : unchecked).push(slot.id);
            continue;
          }
          const result = await prisma.appointmentOccurrence.updateMany({
            where: { id: slot.id, ...LIVE_TENTATIVE_SLOT },
            data: { isTentative: false },
          });
          cleared += result.count;
        } catch (error) {
          if (isExclusionViolation(error)) {
            heldByOthers.push(slot.id);
            continue;
          }
          // One failed read or write leaves its own row for the next run.
          const msg = `Failed to confirm paid session ${slot.id}: ${error}`;
          console.error(`❌ ${msg}`);
          errors.push(msg);
        }
      }

      console.log(`✅ Cleared tentative flag on ${cleared} slots`);
      await reportLeftUnconfirmed(
        "paid-time-held",
        "Paid sessions stay unconfirmed: another booking holds their time",
        heldByOthers,
      );
      await reportLeftUnconfirmed(
        "paid-time-unchecked",
        "Paid sessions stay unconfirmed: their time could not be checked, because no expert or learner is on record",
        unchecked,
      );
      const left = heldByOthers.length + unchecked.length + errors.length;
      if (cleared + left < slotsToFix.length) {
        // Not an error: the skipped rows were rescheduled, cancelled or
        // soft-deleted mid-run and will be picked up by the cohort that owns
        // them. Logged so a persistent gap is visible rather than silent.
        console.warn(
          JSON.stringify({
            event: "reconcile_tentative_clear_raced",
            read: slotsToFix.length,
            cleared,
            skipped: slotsToFix.length - cleared - left,
            note: "slots left the cohort between the read and the write",
            timestamp: new Date().toISOString(),
          }),
        );
      }
      return { cleared, errors };
    }

    return { cleared, errors };
  } catch (error) {
    const msg = `Failed to clear tentative flags: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { cleared, errors };
  }
}

/**
 * Whether another live booking of the expert or the learner overlaps this
 * session, read by the rule every booking door uses. A session with a party
 * missing cannot be checked, so it is never called free.
 */
async function timeOnBothCalendars(slot: {
  startsAt: Date;
  endsAt: Date;
  appointmentId: string;
  expertProfileId: string | null;
  appointment: { participants: { userId: string; role: string }[] };
}): Promise<"free" | "held" | "unknown"> {
  const seated = (role: string) =>
    slot.appointment.participants.find((p) => p.role === role)?.userId;
  const learnerUserId = seated("LEARNER");
  const expertUserId =
    seated("EXPERT") ?? (await expertUserIdOf(slot.expertProfileId));
  if (!expertUserId || !learnerUserId) return "unknown";
  const check = await new ScheduleValidationService(prisma).revalidateConflicts(
    intervalStartsOf(slot),
    expertUserId,
    [slot.appointmentId],
    learnerUserId,
    undefined,
    slot.expertProfileId ?? undefined,
  );
  return check.isValid ? "free" : "held";
}

async function expertUserIdOf(
  expertProfileId: string | null,
): Promise<string | undefined> {
  if (!expertProfileId) return undefined;
  const profile = await prisma.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { userId: true },
  });
  return profile?.userId;
}

/** Paid sessions this run left alone: one report per reason, quiet while the same ones stand. */
async function reportLeftUnconfirmed(
  reason: "paid-time-held" | "paid-time-unchecked",
  message: string,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return;
  await reportStandingFinding(
    { key: `reconcile-occurrence-availability:${reason}`, ids, message },
    () =>
      reportSentryMessage(message, {
        subsystem: "bookings",
        op: `reconcile-occurrence-availability.${reason}`,
        level: "warning",
        extra: {
          count: ids.length,
          occurrenceIds: ids.slice(0, DRIFT_SAMPLE_SIZE),
        },
      }),
  );
}

/** Ids carried in a drift report's extras; the count carries the rest. */
const DRIFT_SAMPLE_SIZE = 20;

/**
 * One page of the double-booking scan: future occurrences that still hold
 * their time, by the occupancy rule every availability reader uses, on a
 * booking that is occupied and not a dead hold at `now`.
 */
function readDoubleBookingPage(
  now: Date,
  windowEnd: Date,
  take: number,
  cursor: string | undefined,
) {
  return prisma.appointmentOccurrence.findMany({
    where: {
      // A host-cancelled or CANCELLED session keeps its row and frees its time.
      ...OCCUPYING_OCCURRENCE_WHERE,
      endsAt: { gt: now },
      startsAt: { lt: windowEnd },
      appointment: {
        AND: [
          { OR: buildOccupiedAppointmentFilter() },
          // A lapsed pay-link or checkout no longer holds its time, so a booking made over it is not an overlap.
          { NOT: buildDeadHoldFilter(now) },
          // A request back in PENDING is awaiting approval or being moved; its
          // holds are transient. An APPROVED_PENDING_PAYMENT hold with a live
          // pay-link is unpaid but committed, and its overlaps are findings.
          {
            NOT: {
              OR: [
                { consultation: { status: "PENDING" } },
                { mentorship: { status: "PENDING" } },
              ],
            },
          },
        ],
      },
    },
    // FIX #625: Include all 5 appointment types (not just consultation/subscription)
    // so webinar and class overlaps are also detected. Note: trial sessions
    // typically lack SUCCEEDED payments, so they won't match this query's
    // payment filter — their inclusion here is for expert resolution only.
    include: {
      appointment: {
        include: {
          consultation: {
            include: {
              consultationPlan: {
                include: {
                  expertProfile: {
                    include: {
                      user: { select: { id: true, name: true, email: true } },
                    },
                  },
                },
              },
            },
          },
          mentorship: {
            include: {
              mentorshipPlan: {
                include: {
                  expertProfile: {
                    include: {
                      user: { select: { id: true, name: true, email: true } },
                    },
                  },
                },
              },
            },
          },
          webinar: {
            include: {
              webinarPlan: {
                include: {
                  expertProfile: {
                    include: {
                      user: { select: { id: true, name: true, email: true } },
                    },
                  },
                },
              },
            },
          },
          class: {
            include: {
              classPlan: {
                include: {
                  expertProfile: {
                    include: {
                      user: { select: { id: true, name: true, email: true } },
                    },
                  },
                },
              },
            },
          },
          trial: {
            include: {
              expertProfile: {
                include: {
                  user: { select: { id: true, name: true, email: true } },
                },
              },
            },
          },
        },
      },
    },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take,
    ...pageArgs(cursor),
  });
}

/**
 * Detect double-booked slots (overlapping occupying bookings for the same
 * expert), judged at `now`.
 */
async function detectDoubleBookings(now: Date): Promise<{
  detected: number;
  bookings: DoubleBookingInfo[];
  errors: string[];
}> {
  const errors: string[] = [];
  const doubleBookings: DoubleBookingInfo[] = [];
  const conflictPairKeys: string[] = [];

  console.log("\n🔍 Detecting double-booked slots...");

  try {
    // Future occurrences that hold an expert's time, grouped by expert; the
    // page read states the rule. Window-bound: overlaps surface within the
    // scheduling horizon, and later runs cover later windows.
    const RECONCILE_WINDOW_DAYS = 60;
    const windowEnd = new Date(
      now.getTime() + RECONCILE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );
    // Paged; the id tiebreak keeps the cursor stable across rows that share a
    // startsAt.
    const DOUBLE_BOOKING_PAGE = 500;
    const DOUBLE_BOOKING_MAX_PAGES = 40;
    const confirmedSlots: Awaited<ReturnType<typeof readDoubleBookingPage>> =
      [];
    let page = 0;
    let slotCursor: string | undefined;
    for (;;) {
      const rows = await readDoubleBookingPage(
        now,
        windowEnd,
        DOUBLE_BOOKING_PAGE,
        slotCursor,
      );
      confirmedSlots.push(...rows);
      page += 1;
      if (rows.length < DOUBLE_BOOKING_PAGE) break;
      if (page >= DOUBLE_BOOKING_MAX_PAGES) {
        // Every run restarts at page 0, so a tail past the cap stays unseen
        // until the earlier rows age out of the window; say so once per run.
        console.warn(
          `⚠️ Double-booking scan capped at ${page * DOUBLE_BOOKING_PAGE} slots`,
        );
        reportSentryMessage("Double-booking scan hit its page cap", {
          subsystem: "bookings",
          op: "reconcile-occurrence-availability",
          expected: true,
          level: "warning",
          extra: { scanned: page * DOUBLE_BOOKING_PAGE, windowEnd },
        });
        break;
      }
      slotCursor = nextCursor(rows);
    }

    console.log(`Checking ${confirmedSlots.length} confirmed future slots`);

    // Group slots by expert
    const slotsByExpert = new Map<
      string,
      Array<{
        slot: (typeof confirmedSlots)[0];
        expertId: string;
        expertProfileId: string;
        expertName: string;
      }>
    >();

    for (const slot of confirmedSlots) {
      // Resolve expert from all 5 appointment types
      const {
        consultation,
        mentorship,
        webinar,
        class: classEvent,
        trial,
      } = slot.appointment;

      const expertProfile =
        consultation?.consultationPlan.expertProfile ||
        mentorship?.mentorshipPlan.expertProfile ||
        webinar?.webinarPlan.expertProfile ||
        classEvent?.classPlan.expertProfile ||
        trial?.expertProfile;

      if (!expertProfile) continue;

      const expertId = expertProfile.user.id;
      const expertName = expertProfile.user.name || "Unknown";

      if (!slotsByExpert.has(expertId)) {
        slotsByExpert.set(expertId, []);
      }
      slotsByExpert.get(expertId)!.push({
        slot,
        expertId,
        expertProfileId: expertProfile.id,
        expertName,
      });
    }

    // Check for overlaps within each expert's slots
    for (const [expertId, slots] of Array.from(slotsByExpert.entries())) {
      // Sort by start time
      const sortedSlots = [...slots].sort(
        (a: { slot: { startsAt: Date } }, b: { slot: { startsAt: Date } }) =>
          a.slot.startsAt.getTime() - b.slot.startsAt.getTime(),
      );

      for (let i = 0; i < sortedSlots.length - 1; i++) {
        const current = sortedSlots[i];
        const next = sortedSlots[i + 1];

        // Check if slots overlap
        if (current.slot.endsAt > next.slot.startsAt) {
          // Double booking detected!
          const doubleBooking: DoubleBookingInfo = {
            expertId,
            expertName: current.expertName,
            slotTime: `${current.slot.startsAt.toISOString()} - ${current.slot.endsAt.toISOString()}`,
            appointments: [current.slot.appointmentId, next.slot.appointmentId],
          };

          doubleBookings.push(doubleBooking);
          // #1583 E-P0-06 — a durable row per finding, not a log line and a
          // 207 nobody reads; the run-level Sentry message follows below.
          // Keyed on the unordered occurrence pair (correlationId) so hourly
          // re-runs do not pile up a row per run for the same conflict.
          // Code-point order, not localeCompare: a key derived from ids must not
          // depend on collation.
          const [lo, hi] =
            current.slot.id < next.slot.id
              ? [current.slot.id, next.slot.id]
              : [next.slot.id, current.slot.id];
          const pairKey = `double-booking:${lo}:${hi}`;
          conflictPairKeys.push(pairKey);
          const alreadyRecorded = await prisma.systemEvent.findFirst({
            where: { correlationId: pairKey },
            select: { id: true },
          });
          if (!alreadyRecorded) {
            await recordSystemErrorSafe({
              category: "BOOKING",
              summary: `double-booking detected for expert ${current.expertProfileId}`,
              err: new Error(
                `Overlapping occurrences ${current.slot.id} / ${next.slot.id}`,
              ),
              context: {
                expertProfileId: current.expertProfileId,
                occurrenceIds: [current.slot.id, next.slot.id],
                appointmentIds: doubleBooking.appointments,
                // A webinar's or class's status per side; DRAFT is an unpublished event's placed session.
                eventStatuses: [current, next].map(
                  ({ slot }) =>
                    (slot.appointment.class ?? slot.appointment.webinar)
                      ?.status ?? null,
                ),
              },
              correlationId: pairKey,
            });
          }

          console.log(`\n🚨 DOUBLE BOOKING DETECTED:`);
          console.log(`   Expert: ${current.expertName}`);
          console.log(
            `   Slot 1: ${current.slot.id} (${current.slot.startsAt.toISOString()} - ${current.slot.endsAt.toISOString()})`,
          );
          console.log(
            `   Slot 2: ${next.slot.id} (${next.slot.startsAt.toISOString()} - ${next.slot.endsAt.toISOString()})`,
          );
          console.log(
            `   Appointments: ${current.slot.appointmentId}, ${next.slot.appointmentId}`,
          );
        }
      }
    }

    if (doubleBookings.length === 0) {
      console.log("✅ No double bookings detected");
    } else {
      console.log(
        `\n⚠️ Found ${doubleBookings.length} double booking conflicts`,
      );
      const message = "Double bookings detected by the occurrence reconcile";
      await reportStandingFinding(
        {
          key: "reconcile-occurrence-availability:double-booking",
          ids: conflictPairKeys,
          message,
        },
        () =>
          reportSentryMessage(message, {
            subsystem: "bookings",
            op: "reconcile-occurrence-availability",
            expected: true,
            level: "warning",
            extra: {
              count: doubleBookings.length,
              pairs: conflictPairKeys.slice(0, DRIFT_SAMPLE_SIZE),
            },
          }),
      );
    }

    return {
      detected: doubleBookings.length,
      bookings: doubleBookings,
      errors,
    };
  } catch (error) {
    const msg = `Failed to detect double bookings: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { detected: 0, bookings: [], errors };
  }
}

// Declared return types keep each page's row type from depending on the
// cursor the previous page produced.
function nextCursor(rows: ReadonlyArray<{ id: string }>): string | undefined {
  return rows.length > 0 ? rows[rows.length - 1].id : undefined;
}

function pageArgs(cursor: string | undefined): {
  skip?: number;
  cursor?: { id: string };
} {
  return cursor ? { skip: 1, cursor: { id: cursor } } : {};
}

// One lock at the core, so every entry point shares it. Fail-open: each pass
// is repeat-safe, so a lost lease costs a duplicate read, never a wrong write.
export async function reconcileOccurrenceAvailability(): Promise<SlotReconciliationResult> {
  return withCronLock(
    "reconcile-occurrence-availability",
    { failMode: "open", ttlMs: LONG_JOB_TTL_MS },
    () => reconcileSlotAvailabilityUnlocked(),
  );
}

async function reconcileSlotAvailabilityUnlocked(): Promise<SlotReconciliationResult> {
  const allErrors: string[] = [];

  console.log("🔄 Starting slot availability reconciliation...");

  // Clear tentative flags on successful payments
  const tentativeResult = await clearTentativeOnSuccessfulPayments();
  allErrors.push(...tentativeResult.errors);

  // Detect double bookings, on one clock for the whole scan.
  const doubleBookingResult = await detectDoubleBookings(new Date());
  allErrors.push(...doubleBookingResult.errors);

  // #1319 A9 — the only reader of the shadow participant table until the
  // reader flip: report divergence from the slot↔user join, never repair it.
  await logParticipantDrift();

  // Summary
  console.log("\n📊 Slot Availability Reconciliation Summary:");
  console.log(`   Tentative flags cleared: ${tentativeResult.cleared}`);
  console.log(`   Double bookings detected: ${doubleBookingResult.detected}`);

  if (doubleBookingResult.detected > 0) {
    console.log("\n🚨 MANUAL INTERVENTION REQUIRED:");
    console.log("   Double bookings need to be resolved manually!");
  }

  return {
    // `success` means the run completed; findings ride doubleBookingsDetected,
    // which the HTTP twin reports as 207 and the Actions wrapper exits 1 on. A
    // clean run with findings used to read as a failed run (500), which the
    // ticker would count as a failure.
    success: allErrors.length === 0,
    tentativeFlagsCleared: tentativeResult.cleared,
    doubleBookingsDetected: doubleBookingResult.detected,
    doubleBookings: doubleBookingResult.bookings,
    errors: allErrors,
    timestamp: new Date().toISOString(),
  };
}

/**
 * #1319 A9 / #1554 — AppointmentParticipant is the only roster, so the drift
 * signal is an upcoming appointment with live occurrences and NO live seat:
 * every creation path writes the participant rows in the same transaction, so
 * an empty roster means a writer was missed, which is a bug to fix at the
 * source rather than a row to patch. Detect-only: one report per run when the
 * set has an appointment not already reported inside the standing window.
 */
async function logParticipantDrift(): Promise<void> {
  const windowEnd = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
  const appointments = await prisma.appointment.findMany({
    where: {
      deletedAt: null,
      occurrences: {
        some: {
          endsAt: { gt: new Date() },
          startsAt: { lt: windowEnd },
          deletedAt: null,
          completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
        },
      },
      participants: { none: liveParticipant() },
    },
    select: { id: true, appointmentType: true },
    take: 2000,
  });

  for (const appointment of appointments) {
    console.log(
      JSON.stringify({
        event: "participant_drift",
        appointmentId: appointment.id,
        appointmentType: appointment.appointmentType,
        reason: "no live participant row on an upcoming appointment",
        timestamp: new Date().toISOString(),
      }),
    );
  }
  console.log(
    `   Participant drift: ${appointments.length} upcoming appointment(s) without a live seat`,
  );
  if (appointments.length === 0) return;
  const message = "Upcoming appointments with no live participant row";
  await reportStandingFinding(
    {
      key: "reconcile-occurrence-availability:participant-drift",
      ids: appointments.map((a) => a.id),
      message,
    },
    () =>
      reportSentryMessage(message, {
        subsystem: "bookings",
        op: "reconcile-occurrence-availability.participant-drift",
        level: "warning",
        extra: {
          count: appointments.length,
          appointmentIds: appointments
            .slice(0, DRIFT_SAMPLE_SIZE)
            .map((a) => a.id),
        },
      }),
  );
}
