import type { CollaboratorType, Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { OUTBOX_DRAINABLE, OUTBOX_OWED } from "@/lib/outbox/status";
import {
  enqueueStreamRevocationRetries,
  intentNotBefore,
  refundTarget,
  type AccessRevocationKind,
  type AccessRevocationTarget,
  type RefundRevocationIntent,
} from "@/lib/stream/revocation-intents";
import {
  getStreamChatClient,
  getStreamVideoClient,
  isExpectedStreamError,
  isStreamConfigured,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { bookingOrgId, getDmChannelId } from "@/lib/stream-utils";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import { withExtraSessions } from "@/lib/booking/extra-sessions";
import {
  accountInStanding,
  liveParticipant,
  paidParticipant,
} from "@/lib/booking/participants";
import { barredFromHosting } from "@/lib/enterprise/membership-guards";
import { MAX_CALL_DURATION_MS } from "@/lib/meetings/duration-cap";
import { endBlocksRejoin } from "@/lib/meetings/end-reasons";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import { planWhere, teamPlanOf, type PlanRef } from "@/lib/collaborators/team";
import {
  driveCollaboratorRevocation,
  teamCallRole,
} from "@/lib/stream/collaborator-access";
import { isDmContextEligible } from "@/lib/stream/dm-eligibility";
import { removeUsersFromEventChannel } from "@/lib/stream/event-channel-service";
import { driveConductCallBlock } from "@/lib/stream/conduct-call-block";
import {
  stopRecordingNow,
  verifyRecordingStart,
} from "@/lib/stream/recording-stop";
import { takeUnconfirmedVoice } from "@/lib/meetings/class-voice";
import type { SweepRun } from "@/lib/stream/live-voices";
import { addSeatHoldersToOpenCalls } from "@/lib/meetings/seat-call-members";
import { markChatDirty } from "@/lib/stream/chat-channel/dirty-mark";

/**
 * Grants a re-admitted seat its rooms back and fences the grant; its chat is the
 * reconciler's, which the mark brings within one run.
 */
async function regrantRooms(
  appointmentId: string,
  userIds: string[],
): Promise<void> {
  try {
    await prisma.$transaction((tx) =>
      markChatDirty(tx, [{ scope: "APPOINTMENT", scopeId: appointmentId }]),
    );
    await addSeatHoldersToOpenCalls(appointmentId, userIds);
  } finally {
    await fenceSeatGrants(appointmentId, userIds);
  }
}

/**
 * Enqueues and never throws: the action that owed the revocation has already
 * committed. Returns the rows' generation, or null when nothing was written.
 */
async function enqueueOrReport(
  targets: AccessRevocationTarget[],
  op: string,
  opts: { nextRetryAt?: Date } = {},
): Promise<Date | null> {
  const nextRetryAt = opts.nextRetryAt ?? new Date();
  try {
    await enqueueStreamRevocationRetries(targets, nextRetryAt);
    return nextRetryAt;
  } catch (error) {
    // A database outage fails every writer at once; one report per window says it.
    captureThrottled(`stream.${op}`, error, {
      subsystem: "stream",
      op,
      extra: { targets: targets.length, kind: targets[0]?.kind },
    });
    return null;
  }
}

/**
 * Marks the writer's own intents done once its drive completed them. Only rows
 * still at the generation it wrote settle; a row re-armed since stays owed.
 */
async function settleIntents(
  kind: AccessRevocationKind,
  planId: string,
  userIds: string[],
  generation: Date | null,
): Promise<void> {
  if (userIds.length === 0 || !generation) return;
  try {
    await prisma.streamRevocationOutbox.updateMany({
      where: {
        erasureRequestId: null,
        kind,
        planId,
        userId: { in: userIds },
        status: { in: [...OUTBOX_DRAINABLE] },
        nextRetryAt: generation,
      },
      data: { status: "SENT", completedAt: new Date() },
    });
  } catch (error) {
    // The rows stay owed; the sweep re-drives them and finds nothing left to remove.
    streamLogger.warn("Could not settle revocation intents", {
      kind,
      planId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** `settleIntents` for seats across appointments, in one write at one generation. */
async function settleSeatIntents(
  seats: { planId: string; userId: string }[],
  generation: Date | null,
): Promise<void> {
  if (seats.length === 0 || !generation) return;
  try {
    await prisma.streamRevocationOutbox.updateMany({
      where: {
        erasureRequestId: null,
        kind: "SEAT_ACCESS_REVOKE",
        status: { in: [...OUTBOX_DRAINABLE] },
        nextRetryAt: generation,
        OR: seats,
      },
      data: { status: "SENT", completedAt: new Date() },
    });
  } catch (error) {
    // The rows stay owed; the sweep re-drives them and finds nothing left to remove.
    streamLogger.warn("Could not settle seat revocation intents", {
      seats: seats.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The pending reason when Stream's keys are missing or refused; the row stays owed, not done. */
export const STREAM_UNCONFIGURED = "Stream not configured";

const UNCONFIGURED_REPORT_INTERVAL_MS = 60 * 60_000;

function reportStreamUnconfigured(): void {
  captureThrottled(
    "stream.revocation.unconfigured",
    new Error("Stream is not configured; access revocations stay owed"),
    { subsystem: "stream", op: "revocation.unconfigured", level: "warning" },
    UNCONFIGURED_REPORT_INTERVAL_MS,
  );
}

class RevocationBudgetSpent extends Error {}

/**
 * Stops waiting on a vendor call once the slice's budget is spent. The call may
 * still land at Stream, so one that settles after the deadline, either way, runs `onLate`.
 */
function withinBudget<T>(
  work: Promise<T>,
  deadlineMs: number,
  onLate?: () => void,
): Promise<T> {
  let timedOut = false;
  const late = () => {
    if (timedOut) onLate?.();
  };
  work.then(late, late);
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    timedOut = true;
    return Promise.reject(new RevocationBudgetSpent());
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new RevocationBudgetSpent());
    }, remainingMs);
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

async function removeFromDm(
  channelId: string,
  userId: string,
  deadlineMs = Number.POSITIVE_INFINITY,
  onLate?: () => void,
): Promise<boolean> {
  try {
    const removal = getStreamChatClient()
      .channel("messaging", channelId)
      .removeMembers([userId]);
    await (Number.isFinite(deadlineMs)
      ? withinBudget(removal, deadlineMs, onLate)
      : removal);
    return true;
  } catch (error) {
    return isExpectedStreamError(error);
  }
}

/** Stream caps chat member updates at 100 users a request; call member updates stay inside the same bound. */
const MEMBER_CHUNK = 100;
/** Rooms read per page while a seat leaves an appointment's calls. */
const CALL_PAGE_SIZE = 50;
/** The request's own slice of a seat revocation; the sweep finishes whatever it leaves. */
const SYNC_SEAT_REVOCATION_BUDGET_MS = 8_000;
/** One sweep attempt's slice; an unfinished row stays owed and resumes on its next attempt. */
const REDRIVE_SEAT_REVOCATION_BUDGET_MS = 20_000;

/** A 1:1 booking in one of these no longer admits anyone to its room or DM. */
const TERMINAL_BOOKING_STATUSES = new Set([
  "CANCELLED",
  "REJECTED",
  "EXPIRED",
  "CONVERTED",
]);

const directPlanSelect = {
  select: {
    organizationId: true,
    expertProfileId: true,
    expertProfile: { select: { userId: true } },
  },
} as const;

const eventPlanSelect = {
  select: {
    id: true,
    organizationId: true,
    expertProfileId: true,
    expertProfile: { select: { userId: true } },
    collaborators: {
      where: {
        status: "ACCEPTED" as const,
        expertProfile: { deletedAt: null },
      },
      select: { tier: true, expertProfile: { select: { userId: true } } },
    },
  },
} as const;

function loadSeatContext(appointmentId: string) {
  return prisma.appointment.findUnique({
    // One joined statement; the default per-relation reads cost one round trip each.
    relationLoadStrategy: "join",
    where: { id: appointmentId },
    select: {
      deletedAt: true,
      organizationId: true,
      occurrences: { select: { expertProfileId: true } },
      extras: {
        select: { occurrences: { select: { expertProfileId: true } } },
      },
      webinar: {
        select: { id: true, status: true, webinarPlan: eventPlanSelect },
      },
      class: { select: { id: true, status: true, classPlan: eventPlanSelect } },
      consultation: {
        select: { status: true, consultationPlan: directPlanSelect },
      },
      mentorship: {
        select: { status: true, mentorshipPlan: directPlanSelect },
      },
      trial: {
        select: {
          status: true,
          expertProfile: { select: { userId: true } },
          mentorshipPlan: { select: { organizationId: true } },
        },
      },
    },
  });
}

type SeatContext = NonNullable<Awaited<ReturnType<typeof loadSeatContext>>>;

function seatEvent(
  ctx: SeatContext,
): { type: "webinar" | "class"; id: string } | null {
  if (ctx.webinar) return { type: "webinar", id: ctx.webinar.id };
  if (ctx.class) return { type: "class", id: ctx.class.id };
  return null;
}

/** The host and presenters a seat holder may share a DM with. */
function seatCounterparts(ctx: SeatContext): string[] {
  return planStaffUserIds(ctx, { presentersOnly: true });
}

/** The plan owner and its accepted collaborators; `presentersOnly` keeps the DM-eligible tier. */
function planStaffUserIds(
  ctx: SeatContext,
  opts: { presentersOnly: boolean },
): string[] {
  const eventPlan = ctx.webinar?.webinarPlan ?? ctx.class?.classPlan;
  const ids = eventPlan
    ? [
        eventPlan.expertProfile?.userId,
        ...eventPlan.collaborators
          .filter((c) => !opts.presentersOnly || c.tier === "PRESENTER")
          .map((c) => c.expertProfile.userId),
      ]
    : [
        ctx.consultation?.consultationPlan.expertProfile.userId ??
          ctx.mentorship?.mentorshipPlan.expertProfile.userId ??
          ctx.trial?.expertProfile.userId,
      ];
  return Array.from(new Set(ids.filter((id): id is string => Boolean(id))));
}

/**
 * Everyone the meeting gate admits as staff: the plan owner, every accepted collaborator and
 * the host of each session, the extra ones included, as `resolveMeetingAccess` grants them.
 * Someone the plan's organisation has suspended is not among them.
 */
async function seatStaffUserIds(ctx: SeatContext): Promise<Set<string>> {
  const staff = new Set(planStaffUserIds(ctx, { presentersOnly: false }));
  const hostProfileIds = Array.from(
    new Set(
      [ctx, ...ctx.extras]
        .flatMap((booking) => booking.occurrences)
        .map((o) => o.expertProfileId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  if (hostProfileIds.length > 0) {
    const hosts = await prisma.user.findMany({
      where: { expertProfile: { id: { in: hostProfileIds } } },
      select: { id: true },
    });
    for (const host of hosts) staff.add(host.id);
  }
  const plan =
    ctx.webinar?.webinarPlan ??
    ctx.class?.classPlan ??
    ctx.consultation?.consultationPlan ??
    ctx.mentorship?.mentorshipPlan;
  for (const id of await barredFromHosting(prisma, plan, [...staff])) {
    staff.delete(id);
  }
  return staff;
}

/** The appointment's staff user ids, so a seat write never replaces the call role their work earns, and the plan it re-checks them on. */
export async function appointmentStaff(
  appointmentId: string,
): Promise<{ staff: Set<string>; plan: PlanRef | null }> {
  const ctx = await loadSeatContext(appointmentId);
  return ctx
    ? { staff: await seatStaffUserIds(ctx), plan: teamPlanOf(ctx) }
    : { staff: new Set(), plan: null };
}

function seatOrganizationId(ctx: SeatContext): string | null {
  return bookingOrgId({
    consultationPlan: ctx.consultation?.consultationPlan,
    mentorshipPlan: ctx.mentorship?.mentorshipPlan ?? ctx.trial?.mentorshipPlan,
    webinarPlan: ctx.webinar?.webinarPlan,
    classPlan: ctx.class?.classPlan,
    appointment: ctx,
  });
}

function bookingStatusOf(ctx: SeatContext): string | null {
  return (
    ctx.webinar?.status ??
    ctx.class?.status ??
    ctx.consultation?.status ??
    ctx.mentorship?.status ??
    ctx.trial?.status ??
    null
  );
}

/**
 * The users the join gate still admits: a paid seat for a group room, a live one for a 1:1.
 * `appointmentId` is the booking that sells the seat, never an extra session's own.
 */
async function admittedSeatHolders(
  appointmentId: string,
  ctx: SeatContext,
  userIds: string[],
): Promise<Set<string>> {
  const status = bookingStatusOf(ctx);
  if (ctx.deletedAt || (status && TERMINAL_BOOKING_STATUSES.has(status))) {
    return new Set();
  }
  const isGroupEvent = Boolean(ctx.webinar || ctx.class);
  const seats = await prisma.appointmentParticipant.findMany({
    where: {
      appointmentId,
      ...(isGroupEvent ? paidParticipant() : liveParticipant()),
      role: "LEARNER",
      userId: { in: userIds },
      user: accountInStanding(),
    },
    select: { userId: true },
  });
  return new Set(seats.map((s) => s.userId));
}

/** The learners of a webinar or class the join gate no longer admits; its staff keep their place whatever seat they held. */
export async function endedSeatHolders(
  appointmentId: string,
): Promise<string[]> {
  const ctx = await loadSeatContext(appointmentId);
  if (!ctx || !seatEvent(ctx)) return [];
  const seats = await prisma.appointmentParticipant.findMany({
    where: { appointmentId, role: "LEARNER" },
    select: { userId: true },
  });
  const userIds = seats.map((seat) => seat.userId);
  const [admitted, staff] = await Promise.all([
    admittedSeatHolders(appointmentId, ctx, userIds),
    seatStaffUserIds(ctx),
  ]);
  return userIds.filter((id) => !admitted.has(id) && !staff.has(id));
}

class PendingRevocations {
  readonly byUser = new Map<string, string>();
  constructor(
    private readonly onLateRemoval: (userIds: string[]) => void = () =>
      undefined,
  ) {}
  add(userIds: Iterable<string>, reason: string): void {
    for (const userId of userIds) {
      if (!this.byUser.has(userId)) this.byUser.set(userId, reason);
    }
  }
  /** What a removal of `userIds` runs if it lands after its budget. */
  lateFor(userIds: string[]): () => void {
    return () => this.onLateRemoval(userIds);
  }
}

async function removeFromSeatDms(
  ctx: SeatContext,
  userIds: string[],
  deadlineMs: number,
  pending: PendingRevocations,
): Promise<void> {
  const counterparts = seatCounterparts(ctx);
  const organizationId = seatOrganizationId(ctx);
  for (const userId of userIds) {
    for (const counterpart of counterparts) {
      if (counterpart === userId) continue;
      const failure = await removeFromSeatDm(
        counterpart,
        userId,
        organizationId,
        deadlineMs,
        pending.lateFor([userId]),
      );
      if (failure) pending.add([userId], failure);
    }
  }
}

/** Returns why the DM is still owed, or null once it is gone or still justified. */
async function removeFromSeatDm(
  counterpart: string,
  userId: string,
  organizationId: string | null,
  deadlineMs: number,
  onLate: () => void,
): Promise<string | null> {
  if (Date.now() >= deadlineMs) return "time budget spent before DM removal";
  try {
    if (await isDmContextEligible(counterpart, userId, organizationId)) {
      return null;
    }
  } catch {
    return "DM eligibility check failed";
  }
  const channelId = getDmChannelId(counterpart, userId, organizationId);
  return (await removeFromDm(channelId, userId, deadlineMs, onLate))
    ? null
    : "DM removal failed";
}

type VideoCall = ReturnType<
  ReturnType<typeof getStreamVideoClient>["video"]["call"]
>;

/** An ended call is sealed at Stream: no call role holds `join-ended-call`. */
async function callHasEnded(
  call: VideoCall,
  deadlineMs: number,
): Promise<boolean> {
  try {
    const { call: state } = await withinBudget(call.get(), deadlineMs);
    return Boolean(state.ended_at);
  } catch {
    return false;
  }
}

/** Returns the users of the chunk who may still join the call. */
async function removeChunkFromCall(
  streamCallId: string,
  chunk: string[],
  deadlineMs: number,
  onLate?: () => void,
): Promise<string[]> {
  const call = getStreamVideoClient().video.call(
    STREAM_CALL_TYPE,
    toCallId(streamCallId),
  );
  try {
    await withinBudget(
      call.updateCallMembers({ remove_members: chunk }),
      deadlineMs,
      onLate,
    );
    return [];
  } catch (error) {
    if (error instanceof RevocationBudgetSpent) return chunk;
    if (isExpectedStreamError(error)) return [];
    return (await callHasEnded(call, deadlineMs)) ? [] : chunk;
  }
}

/** An open seat intent and the room it is confirmed removed up to. */
type SeatCursor = {
  id: string;
  userId: string;
  resumeAfter: string | null;
  updatedAt: Date;
};

/** The users' open seat intents; an unreadable set rescans from the first room. */
async function loadSeatCursors(
  appointmentId: string,
  userIds: string[],
): Promise<SeatCursor[]> {
  try {
    const rows = await prisma.streamRevocationOutbox.findMany({
      where: {
        erasureRequestId: null,
        kind: "SEAT_ACCESS_REVOKE",
        planId: appointmentId,
        userId: { in: userIds },
        status: { in: [...OUTBOX_OWED] },
      },
      select: { id: true, userId: true, resumeAfter: true, updatedAt: true },
    });
    return rows.flatMap((r) => (r.userId ? [{ ...r, userId: r.userId }] : []));
  } catch (error) {
    streamLogger.warn("Could not read seat revocation progress", {
      appointmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Keeps each still-owed user's confirmed room progress for the next attempt.
 * The `updatedAt` match drops it when a writer re-armed the row meanwhile.
 */
async function saveSeatCursors(
  cursors: SeatCursor[],
  reached: Map<string, string | null>,
  pending: PendingRevocations,
): Promise<void> {
  const byCursor = new Map<string, SeatCursor[]>();
  for (const row of cursors) {
    const next = reached.get(row.userId);
    if (!pending.byUser.has(row.userId) || !next || next === row.resumeAfter) {
      continue;
    }
    byCursor.set(next, [...(byCursor.get(next) ?? []), row]);
  }
  await Promise.all(
    Array.from(byCursor, async ([resumeAfter, rows]) => {
      try {
        await prisma.streamRevocationOutbox.updateMany({
          where: {
            status: { in: [...OUTBOX_OWED] },
            OR: rows.map((r) => ({ id: r.id, updatedAt: r.updatedAt })),
          },
          data: { resumeAfter },
        });
      } catch (error) {
        // The rows keep their older cursor and rescan rooms already done.
        streamLogger.warn("Could not save seat revocation progress", {
          rows: rows.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
}

/** Every room the booking's seats open: its own sessions' and its extra sessions'. */
const roomsOf = (appointmentId: string) =>
  ({
    occurrence: { appointment: withExtraSessions({ id: appointmentId }) },
  }) satisfies Prisma.MeetingWhereInput;

/** False when the resume room is gone, so the scan must start over. */
async function roomStillListed(
  appointmentId: string,
  meetingId: string,
): Promise<boolean> {
  const room = await prisma.meeting.findFirst({
    where: { id: meetingId, ...roomsOf(appointmentId) },
    select: { id: true },
  });
  return room !== null;
}

/** Removes the users from one room; anyone it keeps joins `blocked`. */
async function removeFromRoom(
  meeting: { streamCallId: string },
  userIds: string[],
  deadlineMs: number,
  pending: PendingRevocations,
  blocked: Set<string>,
): Promise<void> {
  for (let i = 0; i < userIds.length; i += MEMBER_CHUNK) {
    const chunk = userIds.slice(i, i + MEMBER_CHUNK);
    const kept = await removeChunkFromCall(
      meeting.streamCallId,
      chunk,
      deadlineMs,
      pending.lateFor(chunk),
    );
    pending.add(kept, "call removal failed");
    for (const userId of kept) blocked.add(userId);
  }
}

/**
 * Drops the users from every room the appointment provisioned after their
 * shared resume point, in (createdAt, id) order, and records in `reached` the
 * last room up to which each user is confirmed removed. A Postgres end stamp
 * does not seal a room at Stream, so only Stream's own end excuses one.
 */
async function removeFromRoomsAfter(
  appointmentId: string,
  userIds: string[],
  startAfter: string | null,
  deadlineMs: number,
  pending: PendingRevocations,
  reached: Map<string, string | null>,
): Promise<void> {
  let cursor: string | null;
  try {
    cursor = await resumePoint(appointmentId, startAfter);
  } catch {
    pending.add(userIds, "call lookup failed");
    return;
  }
  if (cursor !== startAfter) advanceReached(userIds, new Set(), null, reached);
  const blocked = new Set<string>();
  for (;;) {
    let page: { id: string; streamCallId: string }[];
    try {
      page = await roomPage(appointmentId, cursor);
    } catch {
      pending.add(userIds, "call lookup failed");
      return;
    }
    // Sequential on purpose: a revocation's Stream writes stay one at a time.
    for (const meeting of page) {
      if (Date.now() >= deadlineMs) {
        pending.add(userIds, "time budget spent before call removal");
        return;
      }
      await removeFromRoom(meeting, userIds, deadlineMs, pending, blocked);
      advanceReached(userIds, blocked, meeting.id, reached);
    }
    const last = page.at(-1);
    if (page.length < CALL_PAGE_SIZE || !last) return;
    cursor = last.id;
  }
}

/** The saved resume room, or null to scan from the first room when it is gone. */
async function resumePoint(
  appointmentId: string,
  startAfter: string | null,
): Promise<string | null> {
  if (!startAfter) return null;
  return (await roomStillListed(appointmentId, startAfter)) ? startAfter : null;
}

/** The booking's rooms after `cursor`, oldest first. */
function roomPage(appointmentId: string, cursor: string | null) {
  return prisma.meeting.findMany({
    where: roomsOf(appointmentId),
    select: { id: true, streamCallId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: CALL_PAGE_SIZE,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
}

/** Moves every user not `blocked` to `roomId`; a blocked user's progress stays put. */
function advanceReached(
  userIds: string[],
  blocked: Set<string>,
  roomId: string | null,
  reached: Map<string, string | null>,
): void {
  for (const userId of userIds) {
    if (!blocked.has(userId)) reached.set(userId, roomId);
  }
}

/**
 * Drops the users from the appointment's rooms, each from its persisted resume
 * point, and saves the progress of anyone still owed for the next attempt.
 */
async function removeFromAppointmentCalls(
  appointmentId: string,
  userIds: string[],
  deadlineMs: number,
  pending: PendingRevocations,
): Promise<void> {
  const cursors = await loadSeatCursors(appointmentId, userIds);
  const startOf = new Map(cursors.map((c) => [c.userId, c.resumeAfter]));
  const groups = new Map<string | null, string[]>();
  for (const userId of userIds) {
    const start = startOf.get(userId) ?? null;
    groups.set(start, [...(groups.get(start) ?? []), userId]);
  }
  const reached = new Map<string, string | null>(startOf);
  for (const [startAfter, group] of groups) {
    await removeFromRoomsAfter(
      appointmentId,
      group,
      startAfter,
      deadlineMs,
      pending,
      reached,
    );
  }
  await saveSeatCursors(cursors, reached, pending);
}

async function removeFromEventChannel(
  ctx: SeatContext,
  userIds: string[],
  deadlineMs: number,
  pending: PendingRevocations,
): Promise<void> {
  const event = seatEvent(ctx);
  if (!event) return;
  try {
    const { failedUserIds } = await withinBudget(
      removeUsersFromEventChannel(event.type, event.id, userIds),
      deadlineMs,
      pending.lateFor(userIds),
    );
    pending.add(failedUserIds, "event channel removal failed");
  } catch {
    pending.add(userIds, "event channel removal interrupted");
  }
}

/**
 * Removes the users the join gate no longer admits from the appointment's event
 * channel, DMs and rooms, chat first. Staff keep their own access whatever seat
 * they also hold. Returns who is still owed, with why.
 */
async function driveSeatRevocation(
  appointmentId: string,
  userIds: string[],
  deadlineMs: number,
  /** Set by the sweep: an owed user the join gate admits again may have lost a grant to an earlier drive. */
  { regrantAdmitted = false }: { regrantAdmitted?: boolean } = {},
): Promise<Map<string, string>> {
  let ctx: SeatContext | null = null;
  const pending = new PendingRevocations((late) => {
    if (ctx) void rearmReadmittedSeats(appointmentId, ctx, late);
  });
  if (!isStreamConfigured()) {
    // No vendor call happened, so the intents stay owed until the keys are back.
    pending.add(userIds, STREAM_UNCONFIGURED);
    reportStreamUnconfigured();
    return pending.byUser;
  }
  let revoked: string[];
  let readmitted: string[];
  try {
    ctx = await loadSeatContext(appointmentId);
    // A deleted appointment took its Meeting rows with it; nothing addressable is left.
    if (!ctx) return pending.byUser;
    const [admitted, staff] = await Promise.all([
      admittedSeatHolders(appointmentId, ctx, userIds),
      seatStaffUserIds(ctx),
    ]);
    revoked = userIds.filter((id) => !admitted.has(id) && !staff.has(id));
    readmitted = regrantAdmitted
      ? userIds.filter((id) => admitted.has(id) && !staff.has(id))
      : [];
  } catch {
    pending.add(userIds, "seat lookup failed");
    return pending.byUser;
  }
  if (revoked.length > 0) {
    // Chat gets at most half the slice, so a stalled chat API never starves the room removals.
    const chatDeadlineMs = Date.now() + (deadlineMs - Date.now()) / 2;
    await removeFromEventChannel(ctx, revoked, chatDeadlineMs, pending);
    await removeFromSeatDms(ctx, revoked, chatDeadlineMs, pending);
    await removeFromAppointmentCalls(
      appointmentId,
      revoked,
      deadlineMs,
      pending,
    );
  }
  await restoreReadmittedSeats(
    appointmentId,
    ctx,
    { removed: revoked, readmitted },
    deadlineMs,
    pending,
  );
  const plan = teamPlanOf(ctx);
  if (plan) {
    // The sweep asks for staff too: an earlier drive may have taken their room and not given it back.
    const lowered = regrantAdmitted ? userIds : revoked;
    try {
      await withinBudget(restoreTeamPlaces(plan, lowered), deadlineMs);
    } catch {
      pending.add(lowered, "team place re-check deferred");
    }
  }
  return pending.byUser;
}

/**
 * Re-checks the users just removed and grants back anyone a rejoin re-admitted
 * while the removal was in flight. A removal left unconfirmed may still land after
 * the grant, so its user stays owed and the sweep's re-drive grants them again.
 */
async function restoreReadmittedSeats(
  appointmentId: string,
  ctx: SeatContext,
  users: { removed: string[]; readmitted: string[] },
  deadlineMs: number,
  pending: PendingRevocations,
): Promise<void> {
  // Only a webinar or class seat can be rejoined; a 1:1 booking's access is never re-granted here.
  if (!ctx.webinar && !ctx.class) return;
  const { removed } = users;
  const regrant = [...users.readmitted];
  if (removed.length > 0) {
    try {
      const admitted = await withinBudget(
        admittedSeatHolders(appointmentId, ctx, removed),
        deadlineMs,
      );
      regrant.push(...removed.filter((id) => admitted.has(id)));
    } catch {
      pending.add(removed, "rejoin re-check deferred");
      return;
    }
  }
  if (regrant.length === 0) return;
  try {
    // Chat follows the seat through the chat reconciler; the rooms are granted back here.
    await withinBudget(regrantRooms(appointmentId, regrant), deadlineMs);
  } catch {
    pending.add(regrant, "rejoin re-grant deferred");
  }
}

/**
 * A removal that landed after its budget may have undone a re-grant, so the gate is read
 * again and an admitted user's intent is re-armed for the sweep. Never throws.
 */
async function rearmReadmittedSeats(
  appointmentId: string,
  ctx: SeatContext,
  userIds: string[],
): Promise<void> {
  let admitted: Set<string>;
  try {
    admitted = await admittedSeatHolders(appointmentId, ctx, userIds);
  } catch {
    // An unreadable gate re-arms: the sweep reads it again before any vendor call.
    admitted = new Set(userIds);
  }
  const owed = userIds.filter((id) => admitted.has(id));
  if (owed.length > 0) await persistSeatRevocation(appointmentId, owed);
  const plan = teamPlanOf(ctx);
  if (plan) await restoreTeamPlaces(plan, userIds);
}

/** Writes intents through the caller's transaction at a fresh generation, which it returns. */
async function enqueueInTx(
  tx: Tx,
  targets: AccessRevocationTarget[],
): Promise<Date> {
  const generation = intentNotBefore();
  await enqueueStreamRevocationRetries(targets, generation, tx);
  return generation;
}

/** One seat intent per distinct user of the appointment. */
function seatTargets(
  appointmentId: string,
  userIds: string[],
): AccessRevocationTarget[] {
  return Array.from(new Set(userIds.filter(Boolean)), (userId) => ({
    kind: "SEAT_ACCESS_REVOKE" as const,
    userId,
    planId: appointmentId,
  }));
}

/**
 * Ends the Stream access an ended seat or booking no longer justifies: the
 * event channel, the host and presenter DMs, and every room the appointment
 * provisioned. Without the `generation` the ending transaction wrote, the
 * obligation is persisted before any lookup or vendor call; it is driven inside
 * the request's budget and `drain-vendor-revocations` owns the rest. A caller
 * with its own request deadline passes `until` (ms epoch): the drive ends by
 * it, and is not started past it. Never throws.
 */
export async function revokeEndedSeatAccess(
  appointmentId: string,
  userIds: string[],
  generation?: Date | null,
  until?: number,
): Promise<void> {
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (ids.length === 0) return;
  const owned = generation ?? (await persistSeatRevocation(appointmentId, ids));
  const syncUntil = Date.now() + SYNC_SEAT_REVOCATION_BUDGET_MS;
  const driveUntil =
    until === undefined ? syncUntil : Math.min(syncUntil, until);
  // Out of time: the persisted intents stay owed for the sweep.
  if (Date.now() >= driveUntil) return;
  let pending: Map<string, string>;
  try {
    pending = await driveSeatRevocation(appointmentId, ids, driveUntil);
  } catch (error) {
    // The intents stay owed; the sweep re-drives them.
    streamLogger.warn("Seat revocation interrupted", {
      appointmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  await settleIntents(
    "SEAT_ACCESS_REVOKE",
    appointmentId,
    ids.filter((id) => !pending.has(id)),
    owned,
  );
}

/**
 * After an account is banned, suspended or erased: takes the user out of every open room a learner
 * seat of theirs opened, whether or not that seat ended too. The intents are persisted first; the
 * drives share `until` (ms epoch), and the sweep owns what they leave. Never throws.
 */
export async function revokeAccountSeatRooms(
  userId: string,
  until?: number,
): Promise<void> {
  const openRoom = {
    occurrences: {
      some: {
        endsAt: { gt: new Date(Date.now() - MAX_CALL_DURATION_MS) },
        meeting: { is: { endedAt: null } },
      },
    },
  } satisfies Prisma.AppointmentWhereInput;
  let bookings: { id: string }[];
  try {
    bookings = await prisma.appointment.findMany({
      where: {
        extraOfAppointmentId: null,
        participants: { some: { userId, role: "LEARNER" } },
        OR: [openRoom, { extras: { some: openRoom } }],
      },
      select: { id: true },
    });
  } catch (error) {
    captureThrottled("stream.account.seatRooms", error, {
      subsystem: "stream",
      op: "account.seatRooms",
    });
    return;
  }
  const generation = await enqueueOrReport(
    bookings.flatMap(({ id }) => seatTargets(id, [userId])),
    "account.persistRevocation",
    { nextRetryAt: intentNotBefore() },
  );
  for (const { id } of bookings) {
    await revokeEndedSeatAccess(id, [userId], generation, until);
  }
}

/**
 * Persists the seat revocation an action owes without driving it, so a caller
 * with slow work left after its commit owns the obligation first. Returns the
 * rows' generation, or null when nothing was written. Never throws.
 */
export async function persistSeatRevocation(
  appointmentId: string,
  userIds: string[],
): Promise<Date | null> {
  const targets = seatTargets(appointmentId, userIds);
  if (targets.length === 0) return null;
  return enqueueOrReport(targets, "seat.persistRevocation", {
    nextRetryAt: intentNotBefore(),
  });
}

/**
 * Writes the seat revocation through the transaction that ends the seats, so both
 * commit or roll back together. Returns the rows' generation, or null when no user is given.
 */
export async function persistSeatRevocationInTx(
  tx: Tx,
  appointmentId: string,
  userIds: string[],
): Promise<Date | null> {
  const targets = seatTargets(appointmentId, userIds);
  return targets.length === 0 ? null : enqueueInTx(tx, targets);
}

const conductTarget = (appointmentId: string, userId: string) => ({
  kind: "CONDUCT_CALL_BLOCK" as const,
  userId,
  planId: appointmentId,
});

/**
 * Writes the conduct block intent through the transaction that removes the
 * attendee or decides their review, so both commit together. Returns its generation.
 */
export async function persistConductBlockInTx(
  tx: Tx,
  appointmentId: string,
  userId: string,
): Promise<Date> {
  return enqueueInTx(tx, [conductTarget(appointmentId, userId)]);
}

/** A fresh conduct block intent, so the sweep repairs a Stream write that went stale. */
async function rearmConductBlock(
  appointmentId: string,
  userId: string,
): Promise<void> {
  await enqueueOrReport(
    [conductTarget(appointmentId, userId)],
    "conduct.rearmBlock",
    { nextRetryAt: intentNotBefore() },
  );
}

/**
 * Drives the conduct block intent its transaction wrote inside the request's
 * budget and settles that generation; the sweep owns the rest. Never throws.
 */
export async function syncConductCallBlock(
  appointmentId: string,
  userId: string,
  generation: Date | null,
): Promise<void> {
  if (!isStreamConfigured()) {
    reportStreamUnconfigured();
    return;
  }
  let error: string | null;
  try {
    error = await driveConductCallBlock(
      appointmentId,
      userId,
      Date.now() + SYNC_SEAT_REVOCATION_BUDGET_MS,
      () => rearmConductBlock(appointmentId, userId),
    );
  } catch (thrown) {
    // The intent stays owed; the sweep re-drives it.
    streamLogger.warn("Conduct block interrupted", {
      appointmentId,
      error: thrown instanceof Error ? thrown.message : String(thrown),
    });
    return;
  }
  if (!error) {
    await settleIntents(
      "CONDUCT_CALL_BLOCK",
      appointmentId,
      [userId],
      generation,
    );
    return;
  }
  await recordIntentFailure(
    "CONDUCT_CALL_BLOCK",
    appointmentId,
    userId,
    error,
    generation,
  );
}

/** Counts a failed drive on the writer's own generation, so ops sees why the intent is still owed. */
async function recordIntentFailure(
  kind: AccessRevocationKind,
  planId: string,
  userId: string,
  error: string,
  generation: Date | null,
): Promise<void> {
  if (!generation) return;
  await prisma.streamRevocationOutbox
    .updateMany({
      where: {
        erasureRequestId: null,
        kind,
        planId,
        userId,
        status: { in: [...OUTBOX_DRAINABLE] },
        nextRetryAt: generation,
      },
      data: { status: "RETRY", attempts: { increment: 1 }, lastError: error },
    })
    .catch(() => undefined);
}

/** How long provisioning waits on Stream to take back an unsaved room's members. */
const UNSAVED_ROOM_RELEASE_BUDGET_MS = 5_000;

/**
 * Removes the members a room was just created with when its Meeting row could not
 * be saved: revocation finds rooms only through Meeting rows. Best effort; never throws.
 */
export async function releaseUnsavedRoom(
  streamCallId: string,
  userIds: string[],
): Promise<void> {
  if (!userIds.some(Boolean)) return;
  try {
    // A room another visit saved keeps it reachable, so its members stay; an ended room no one may rejoin does not.
    const saved = await prisma.meeting.findFirst({
      where: { streamCallId },
      select: { id: true, endedAt: true, endedReason: true },
    });
    if (saved && !endBlocksRejoin(saved)) return;
  } catch {
    // An unreadable row is treated as missing: removal is the safe side.
  }
  await removeNewRoomMembers(streamCallId, userIds);
}

/** Takes the members a provision just added back out of its call, within the release budget. Best effort; never throws. */
export async function removeNewRoomMembers(
  streamCallId: string,
  userIds: string[],
): Promise<void> {
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (ids.length === 0) return;
  const deadlineMs = Date.now() + UNSAVED_ROOM_RELEASE_BUDGET_MS;
  const kept: string[] = [];
  try {
    for (let i = 0; i < ids.length; i += MEMBER_CHUNK) {
      kept.push(
        ...(await removeChunkFromCall(
          streamCallId,
          ids.slice(i, i + MEMBER_CHUNK),
          deadlineMs,
        )),
      );
    }
  } catch {
    kept.push(...ids);
  }
  if (kept.length > 0) {
    streamLogger.warn("Unsaved room kept members it could not remove", {
      streamCallId,
      kept: kept.length,
    });
  }
}

/** A fence that could not read the seats says so; the caller must not treat it as admitted. */
export type SeatGrantFence =
  { verified: true; lost: string[] } | { verified: false };

/**
 * Re-checks users a room was just granted to, and takes the room back from any
 * seat holder whose entitlement ended meanwhile. A revoker that ran between the
 * grant's check and its write saw no membership to remove. When the re-check
 * cannot be read, the grant stays owed to the sweep, which spares staff.
 */
export async function fenceSeatGrants(
  appointmentId: string,
  userIds: string[],
): Promise<SeatGrantFence> {
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (ids.length === 0) return { verified: true, lost: [] };
  let lost: string[];
  try {
    const ctx = await loadSeatContext(appointmentId);
    if (!ctx) return { verified: true, lost: [] };
    const [seatHolders, admitted] = await Promise.all([
      prisma.appointmentParticipant.findMany({
        where: { appointmentId, role: "LEARNER", userId: { in: ids } },
        select: { userId: true },
      }),
      admittedSeatHolders(appointmentId, ctx, ids),
    ]);
    // Client seats only: the host and accepted crew reach the room through their own roles.
    const ended = new Set(
      seatHolders.map((s) => s.userId).filter((id) => !admitted.has(id)),
    );
    const staff = ended.size > 0 ? await seatStaffUserIds(ctx) : ended;
    lost = [...ended].filter((id) => !staff.has(id));
  } catch (error) {
    await persistSeatRevocation(appointmentId, ids);
    captureThrottled("stream.seat.fenceGrant", error, {
      subsystem: "stream",
      op: "seat.fenceGrant",
      extra: { appointmentId, users: ids.length },
    });
    return { verified: false };
  }
  if (lost.length > 0) await revokeEndedSeatAccess(appointmentId, lost);
  return { verified: true, lost };
}

type RefundDrive = { error: string | null };

type RefundedSeat = { userId: string; appointmentId: string };

/**
 * Drops every seat an open seat intent already owes: the sweep never abandons it and
 * the door that wrote it drives it. Every other refunded seat still needs its own.
 */
async function seatsWithoutOpenSeatIntent(
  refunded: RefundedSeat[],
): Promise<RefundedSeat[]> {
  if (refunded.length === 0) return refunded;
  const owed = await prisma.streamRevocationOutbox.findMany({
    where: {
      erasureRequestId: null,
      kind: "SEAT_ACCESS_REVOKE",
      status: { in: [...OUTBOX_OWED] },
      OR: refunded.map((s) => ({ planId: s.appointmentId, userId: s.userId })),
    },
    select: { planId: true, userId: true },
  });
  const owedKeys = new Set(owed.map((r) => `${r.planId}:${r.userId}`));
  return refunded.filter(
    (s) => !owedKeys.has(`${s.appointmentId}:${s.userId}`),
  );
}

/**
 * Turns the refund's REFUNDED seats, stamped in the transaction that wrote this
 * intent, into per-seat intents and drives them; the refund intent is done once they persist.
 */
async function driveRefundRevocation(
  refundId: string,
  deadlineMs: number,
): Promise<RefundDrive> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    select: { paymentId: true },
  });
  if (!refund) return { error: "Refund row not found" };
  const refunded = await prisma.appointmentParticipant.findMany({
    where: { paymentId: refund.paymentId, status: "REFUNDED" },
    select: { userId: true, appointmentId: true },
  });
  const seats = await seatsWithoutOpenSeatIntent(refunded);
  if (seats.length === 0) return { error: null };
  const generation = await enqueueOrReport(
    seats.map((s) => ({
      kind: "SEAT_ACCESS_REVOKE" as const,
      userId: s.userId,
      planId: s.appointmentId,
    })),
    "refund.persistSeatRevocation",
    { nextRetryAt: intentNotBefore() },
  );
  const driven: { planId: string; userId: string }[] = [];
  // One seat at a time, so the Stream writes stay sequential.
  for (const seat of seats) {
    const pending = await driveSeatRevocation(
      seat.appointmentId,
      [seat.userId],
      deadlineMs,
    );
    if (!pending.has(seat.userId)) {
      driven.push({ planId: seat.appointmentId, userId: seat.userId });
    }
  }
  await settleSeatIntents(driven, generation);
  return { error: generation ? null : "Seat revocations not persisted" };
}

/**
 * Persists the access revocation a seat-ending refund owes, reading nothing
 * first, so a caller with a fallible step left after its commit owns it.
 * Returns the row's generation, or null when it was not written. Never throws.
 */
export async function persistRefundRevocation(
  intent: RefundRevocationIntent,
): Promise<Date | null> {
  return enqueueOrReport([refundTarget(intent)], "refund.persistRevocation", {
    nextRetryAt: intentNotBefore(),
  });
}

/**
 * After a refund ends a seat, removes the access the join gate no longer
 * grants. Without the `generation` its transaction wrote, the intent is
 * persisted before any read. Never throws: the refund has already committed.
 */
export async function revokeRefundedSeatAccess(
  intent: RefundRevocationIntent,
  generation?: Date | null,
): Promise<void> {
  const owned = generation ?? (await persistRefundRevocation(intent));
  try {
    const { error } = await driveRefundRevocation(
      intent.refundId,
      Date.now() + SYNC_SEAT_REVOCATION_BUDGET_MS,
    );
    if (!error) {
      await settleIntents(
        "REFUND_ACCESS_REVOKE",
        intent.refundId,
        [intent.payerUserId],
        owned,
      );
    }
  } catch (error) {
    // The refund intent stays owed; the sweep re-drives it.
    streamLogger.warn("Refund seat revocation interrupted", {
      refundId: intent.refundId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The request's own slice of a collaborator revocation; the sweep finishes whatever it leaves. */
const SYNC_COLLABORATOR_REVOCATION_BUDGET_MS = 8_000;

const collaboratorTarget = (ref: PlanRef, userId: string) => ({
  kind: "COLLAB_REVOKE" as const,
  userId,
  planId: ref.planId,
  planType:
    ref.planType === "webinar" ? ("WEBINAR" as const) : ("CLASS" as const),
});

/**
 * Drives the user's place in the plan's rooms, waiting no longer than `deadlineMs`; a change the
 * drive could not settle re-arms the intent. Returns the error to record, or null.
 */
async function driveCollaboratorIntent(
  ref: PlanRef,
  userId: string,
  deadlineMs: number,
): Promise<string | null> {
  try {
    return await withinBudget(
      driveCollaboratorRevocation(ref, userId, deadlineMs, () =>
        persistCollaboratorRevocation(ref, userId),
      ),
      deadlineMs,
    );
  } catch (error) {
    if (error instanceof RevocationBudgetSpent) return "time budget spent";
    throw error;
  }
}

/**
 * Persists the revocation an ended collaboration owes, reading nothing first.
 * Returns the row's generation, or null when it was not written. Never throws.
 */
function persistCollaboratorRevocation(
  ref: PlanRef,
  userId: string,
): Promise<Date | null> {
  return enqueueOrReport(
    [collaboratorTarget(ref, userId)],
    "collaborator.persistRevocation",
    { nextRetryAt: intentNotBefore() },
  );
}

/**
 * Writes the collaborator's revocation intent through the transaction that ends
 * the collaboration or suspends the collaborator, so both commit or roll back together. Returns the row's generation.
 */
export async function persistCollaboratorRevocationInTx(
  tx: Tx,
  ref: PlanRef,
  userId: string,
): Promise<Date> {
  return enqueueInTx(tx, [collaboratorTarget(ref, userId)]);
}

/**
 * Ends the room access an ended or suspended collaboration no longer justifies, and
 * gives it back to someone who holds their place by the time it runs. Without the
 * `generation` the ending transaction wrote, the obligation is persisted before
 * any lookup or vendor call. It is driven inside the request's budget and settles
 * only that generation; `drain-vendor-revocations` owns the rest. Never throws.
 */
export async function revokeCollaboratorAccess(
  ref: PlanRef,
  userId: string,
  generation?: Date | null,
): Promise<void> {
  const owned =
    generation ?? (await persistCollaboratorRevocation(ref, userId));
  if (!isStreamConfigured()) {
    // No vendor call happened, so the intent stays owed until the keys are back.
    reportStreamUnconfigured();
    return;
  }
  let error: string | null;
  try {
    error = await driveCollaboratorIntent(
      ref,
      userId,
      Date.now() + SYNC_COLLABORATOR_REVOCATION_BUDGET_MS,
    );
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    error ||= "collaborator revocation interrupted";
  }
  if (error) {
    // The intent stays owed; the sweep re-drives it.
    streamLogger.warn("Collaborator revocation left owed", { ...ref, error });
    return;
  }
  await settleIntents("COLLAB_REVOKE", ref.planId, [userId], owned);
}

/** A fence that could not read the collaboration says so; the caller must not treat the user as on the team. */
export type CollaboratorGrantFence =
  { verified: true; lost: boolean } | { verified: false };

/**
 * Re-checks a user who was just granted Stream access as a collaborator, and
 * takes it back when the collaboration ended, or was suspended, meanwhile: a revoker that ran
 * between the grant's check and its write saw nothing to remove. When the
 * re-check cannot be read, the grant stays owed to the sweep, which spares
 * anyone still on the team.
 */
export async function fenceCollaboratorGrant(
  ref: PlanRef,
  userId: string,
): Promise<CollaboratorGrantFence> {
  let accepted: boolean;
  try {
    accepted = (await teamCallRole(ref, userId)) !== null;
  } catch (error) {
    await persistCollaboratorRevocation(ref, userId);
    captureThrottled("stream.collaborator.fenceGrant", error, {
      subsystem: "collaborators",
      op: "collaborator.fenceGrant",
      extra: { ...ref },
    });
    return { verified: false };
  }
  if (accepted) return { verified: true, lost: false };
  await revokeCollaboratorAccess(ref, userId);
  return { verified: true, lost: true };
}

/**
 * Re-checks people whose room role was just lowered or taken for their seat's sake, and gives a
 * team role back to anyone who holds a place on the plan's team by now. When the re-check cannot
 * be read, each place stays owed to the sweep. Never throws.
 */
export async function restoreTeamPlaces(
  ref: PlanRef,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return;
  try {
    const team = await prisma.collaborator.findMany({
      where: {
        ...planWhere(ref),
        status: "ACCEPTED",
        expertProfile: { userId: { in: userIds }, deletedAt: null },
      },
      select: { expertProfile: { select: { userId: true } } },
    });
    for (const { expertProfile } of team) {
      // A suspended member's seat is all they hold, so their viewer role stands.
      if (await teamCallRole(ref, expertProfile.userId)) {
        await revokeCollaboratorAccess(ref, expertProfile.userId);
      }
    }
  } catch (error) {
    await enqueueOrReport(
      userIds.map((userId) => collaboratorTarget(ref, userId)),
      "collaborator.restorePlace",
      { nextRetryAt: intentNotBefore() },
    );
    streamLogger.warn("Team place re-check left owed", {
      ...ref,
      users: userIds.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The people a room was just created with, under the booking and the plan their places rest on. */
export interface RoomGrant {
  /** The booking whose seats admit to the room: an extra session's is its class or mentorship. */
  appointmentId: string | null;
  /** Null for a 1:1, whose room has no team. */
  plan: PlanRef | null;
  userIds: string[];
  /** Those named for a place on the plan's team. */
  teamUserIds: string[];
}

/**
 * Re-checks everyone a room was just created with, once its Meeting names it: a seat or team place
 * that ended before then found no room to clear. What cannot be read or taken back stays owed. Never throws.
 */
export async function fenceRoomGrant(grant: RoomGrant): Promise<void> {
  const { appointmentId, plan, userIds, teamUserIds } = grant;
  if (appointmentId) await fenceSeatGrants(appointmentId, userIds);
  if (!plan) return;
  await Promise.all(
    teamUserIds.map((userId) => fenceCollaboratorGrant(plan, userId)),
  );
}

/** Queues an org-member revocation that did not fully land. */
export async function enqueueOrgMemberRevocationRetry(
  orgId: string,
  userId: string,
): Promise<void> {
  await enqueueOrReport(
    [{ kind: "ORG_REVOKE", userId, planId: orgId }],
    "org.member-removal",
  );
}

export interface AccessRevocationRow {
  kind: AccessRevocationKind;
  userId: string;
  planId: string;
  planType: CollaboratorType | null;
  createdAt: Date;
  /** The row's generation; a class voice check acts only while the row still carries it. */
  nextRetryAt?: Date | null;
}

/**
 * Re-drives one queued revocation. Returns the error to record, or null when
 * the access is gone or Postgres has since re-granted it (a seat's Stream access then synced back); without Stream's keys
 * nothing is done and `STREAM_UNCONFIGURED` comes back. A seat, refund,
 * conduct block or collaborator row stops starting Stream work at its slice or
 * at `deadlineMs`, whichever is sooner.
 */
export async function redriveAccessRevocation(
  row: AccessRevocationRow,
  opts: SweepRun = {},
): Promise<string | null> {
  const deadlineMs = Math.min(
    Date.now() + REDRIVE_SEAT_REVOCATION_BUDGET_MS,
    opts.deadlineMs ?? Number.POSITIVE_INFINITY,
  );
  if (!isStreamConfigured()) return STREAM_UNCONFIGURED;
  switch (row.kind) {
    case "COLLAB_REVOKE":
      return redriveCollaboratorRevocation(row, deadlineMs);
    case "EVENT_CHANNEL_REMOVE":
    case "DM_REMOVE":
      // The chat reconciler owns chat membership; a row of these kinds is settled.
      return null;
    case "ORG_REVOKE":
      return redriveOrgRevocation(row);
    case "SEAT_ACCESS_REVOKE": {
      const pending = await driveSeatRevocation(
        row.planId,
        [row.userId],
        deadlineMs,
        { regrantAdmitted: true },
      );
      return pending.get(row.userId) ?? null;
    }
    case "REFUND_ACCESS_REVOKE":
      return (await driveRefundRevocation(row.planId, deadlineMs)).error;
    case "CONDUCT_CALL_BLOCK":
      return driveConductCallBlock(row.planId, row.userId, deadlineMs, () =>
        rearmConductBlock(row.planId, row.userId),
      );
    case "RECORDING_STOP":
      return (await stopRecordingNow(row.planId, deadlineMs))
        ? null
        : "Stream has not confirmed that the recording stopped";
    case "RECORDING_START_CHECK":
      // What it cannot confirm it orders to stop, and that order carries on from here.
      await verifyRecordingStart(row.planId, row.userId);
      return null;
    case "CLASS_VOICE_CHECK":
      return takeUnconfirmedVoice(
        row.planId,
        row.userId,
        row.nextRetryAt ?? null,
        { failures: opts.failures, deadlineMs },
      );
  }
}

async function redriveCollaboratorRevocation(
  row: AccessRevocationRow,
  deadlineMs: number,
): Promise<string | null> {
  if (!row.planType) return "COLLAB_REVOKE row has no plan type";
  const planType = row.planType === "WEBINAR" ? "webinar" : "class";
  return driveCollaboratorIntent(
    { planType, planId: row.planId },
    row.userId,
    deadlineMs,
  );
}

async function redriveOrgRevocation(
  row: AccessRevocationRow,
): Promise<string | null> {
  const rejoined = await prisma.orgMembership.findFirst({
    where: {
      userId: row.userId,
      organizationId: row.planId,
      status: { in: ["ACTIVE", "PENDING"] },
    },
    select: { id: true },
  });
  if (rejoined) return null;
  const { revokeMemberStreamAccess } =
    await import("@/lib/stream/org-access-revocation");
  const outcome = await revokeMemberStreamAccess({
    userId: row.userId,
    orgId: row.planId,
    revokeTokensIssuedBefore: row.createdAt,
  });
  return outcome.complete ? null : outcome.failures.join("; ");
}
