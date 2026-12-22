import { NextRequest, NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { liveParticipant } from "@/lib/booking/participants";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { applyRateLimit, streamApiLimiter } from "@/lib/rate-limit";
import {
  isDmChannelIdEligible,
  resolveVerifiedBookingContextTitle,
} from "@/lib/stream/dm-eligibility";
import {
  bookingTagQuerySchema,
  pickSessionAnchor,
} from "@/lib/stream/booking-tag";
import { streamLogger } from "@/lib/stream-logger";

const collaboratorSelect = {
  where: {
    status: "ACCEPTED" as const,
    expertProfile: { deletedAt: null },
  },
  select: {
    status: true,
    tier: true,
    expertProfile: { select: { userId: true } },
  },
};

const planSelect = {
  title: true,
  expertProfile: { select: { userId: true } },
};

const tagAppointmentSelect = {
  id: true,
  appointmentType: true,
  occurrences: {
    where: { ...liveOccurrenceWhere, isTentative: false },
    select: { startsAt: true, endsAt: true },
  },
  participants: {
    where: liveParticipant(),
    select: { userId: true, role: true },
  },
  consultation: {
    select: {
      status: true,
      requestedBy: { select: { userId: true } },
      consultationPlan: { select: planSelect },
    },
  },
  mentorship: {
    select: {
      status: true,
      requestedBy: { select: { userId: true } },
      mentorshipPlan: { select: planSelect },
    },
  },
  webinar: {
    select: {
      status: true,
      webinarPlan: {
        select: { ...planSelect, collaborators: collaboratorSelect },
      },
    },
  },
  class: {
    select: {
      status: true,
      classPlan: {
        select: { ...planSelect, collaborators: collaboratorSelect },
      },
    },
  },
};

const notFound = () =>
  NextResponse.json({ error: "Not found" }, { status: 404 });

/** The other person of a DM pair the caller is one of, from the channel's own record. */
async function dmCounterparty(
  channelId: string,
  userId: string,
): Promise<string | null> {
  const dm = await prisma.chatChannel.findUnique({
    where: { streamChannelId: channelId },
    select: { kind: true, userLowId: true, userHighId: true },
  });
  if (dm?.kind !== "DIRECT") return null;
  if (dm.userLowId === userId) return dm.userHighId;
  if (dm.userHighId === userId) return dm.userLowId;
  return null;
}

/**
 * The verified booking behind a DM message tag. Answers only when both people in
 * the DM are parties to the appointment and the DM is one the pair may open.
 */
export async function GET(request: NextRequest) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;

  const limited = await applyRateLimit(
    streamApiLimiter,
    `booking-tag:${userId}`,
  );
  if (limited) return limited;

  const parsed = bookingTagQuerySchema.safeParse(
    Object.fromEntries(request.nextUrl.searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid query" }, { status: 400 });
  }
  const { appointmentId, cid } = parsed.data;
  const channelId = cid.slice(cid.indexOf(":") + 1);

  try {
    // Independent reads: the appointment in one joined query, the DM's members from Stream.
    const [appt, counterpartyUserId] = await Promise.all([
      prisma.appointment.findFirst({
        where: { id: appointmentId, deletedAt: null },
        select: tagAppointmentSelect,
        relationLoadStrategy: "join",
      }),
      dmCounterparty(channelId, userId),
    ]);
    if (!appt || !counterpartyUserId) return notFound();

    const title = resolveVerifiedBookingContextTitle(
      appt,
      userId,
      counterpartyUserId,
    );
    if (!title) return notFound();
    if (!(await isDmChannelIdEligible(userId, counterpartyUserId, channelId))) {
      return notFound();
    }

    return NextResponse.json({
      title,
      kind: appt.appointmentType,
      ...pickSessionAnchor(appt.occurrences, new Date()),
    });
  } catch (error) {
    streamLogger.warn("Booking tag lookup failed", {
      userId,
      appointmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: "Booking details are unavailable right now." },
      { status: 503 },
    );
  }
}
