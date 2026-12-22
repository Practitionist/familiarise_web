import type { Tx } from "@/lib/prisma";

type DeliveringDb = Pick<Tx, "appointment" | "expertProfile">;

/** A payment that makes its payer and host organization parties to a booking. */
export const CAPTURED_PAYMENT_WHERE = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
} as const;

export interface BookingParties {
  /** Consultant seats, plan consultants and accepted PRESENTER collaborators; crew never. */
  deliveringIds: Set<string>;
  /** Organizations hosting delivery through the booking's captured payments. */
  hostOrganizationIds: Set<string>;
}

/**
 * The people who deliver each booking, read in two queries for the whole
 * batch. Pure reads: pass `prisma` outside a transaction, `tx` inside one.
 */
export async function deliveringPartiesByAppointment(
  db: DeliveringDb,
  appointmentIds: readonly string[],
): Promise<Map<string, BookingParties>> {
  const result = new Map<string, BookingParties>();
  if (appointmentIds.length === 0) return result;
  const plan = { expertProfileId: true } as const;
  const groupPlan = {
    ...plan,
    collaborators: {
      where: { status: "ACCEPTED" as const, tier: "PRESENTER" as const },
      select: { expertProfileId: true },
    },
  };
  const bookings = await db.appointment.findMany({
    relationLoadStrategy: "join",
    where: { id: { in: [...new Set(appointmentIds)] } },
    select: {
      id: true,
      participants: {
        where: {
          role: "EXPERT",
          status: { in: ["CONFIRMED", "ATTENDED"] },
        },
        select: { userId: true },
      },
      consultation: { select: { consultationPlan: { select: plan } } },
      mentorship: { select: { mentorshipPlan: { select: plan } } },
      webinar: { select: { webinarPlan: { select: groupPlan } } },
      class: { select: { classPlan: { select: groupPlan } } },
      payments: {
        where: CAPTURED_PAYMENT_WHERE,
        select: { hostOrganizationId: true },
      },
    },
  });
  const profileIdsOf = (booking: (typeof bookings)[number]) =>
    [
      booking.consultation?.consultationPlan.expertProfileId,
      booking.mentorship?.mentorshipPlan.expertProfileId,
      booking.webinar?.webinarPlan.expertProfileId,
      booking.class?.classPlan.expertProfileId,
      ...(booking.webinar?.webinarPlan.collaborators ?? []).map(
        (c) => c.expertProfileId,
      ),
      ...(booking.class?.classPlan.collaborators ?? []).map(
        (c) => c.expertProfileId,
      ),
    ].filter((profileId): profileId is string => Boolean(profileId));
  const allProfileIds = [...new Set(bookings.flatMap(profileIdsOf))];
  const profiles = allProfileIds.length
    ? await db.expertProfile.findMany({
        where: { id: { in: allProfileIds }, deletedAt: null },
        select: { id: true, user: { select: { id: true } } },
      })
    : [];
  const profileUser = new Map(
    profiles.flatMap((p) => (p.user ? [[p.id, p.user.id] as const] : [])),
  );
  for (const booking of bookings) {
    const deliveringIds = new Set(booking.participants.map((p) => p.userId));
    for (const profileId of profileIdsOf(booking)) {
      const userId = profileUser.get(profileId);
      if (userId) deliveringIds.add(userId);
    }
    result.set(booking.id, {
      deliveringIds,
      hostOrganizationIds: new Set(
        booking.payments.flatMap((p) =>
          p.hostOrganizationId ? [p.hostOrganizationId] : [],
        ),
      ),
    });
  }
  return result;
}
