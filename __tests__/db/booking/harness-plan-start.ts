/** A mentorship plan whose expert is open only on chosen days of their own calendar. */
import type { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { zoneDayBoundaries } from "../../../lib/booking/feasibility";
import { HOUR_MS, seedHost } from "./harness";

const ZONE = "Asia/Kolkata";
/** Days of the expert's calendar from today, `[0]` being today's midnight in India. */
export const days = zoneDayBoundaries(Date.now(), ZONE, 130);
export const dayStart = (day: number) => new Date(days[day]).toISOString();
export const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A five-a-week, four-week plan (₹7,500) of an expert whose only open hours are 10:00–11:00 on `openDays`. */
export async function plan(openDays: number[], pricePaise = 750_000) {
  const host = await seedHost();
  await prisma.user.update({
    where: { id: host.userId },
    data: { timezone: ZONE },
  });
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED", scheduleType: "CUSTOM" },
  });
  const hourOn = (day: number) => ({
    startsAt: new Date(days[day] + 10 * HOUR_MS),
    endsAt: new Date(days[day] + 11 * HOUR_MS),
  });
  const open = (more: number[]) =>
    prisma.availabilityWindowCustom.createMany({
      data: more.map((day) => ({
        expertProfileId: host.expertProfileId,
        ...hourOn(day),
      })),
    });
  await open(openDays);
  const { id: planId } = await prisma.mentorshipPlan.create({
    data: {
      title: "Five a week",
      pricePaise: BigInt(pricePaise),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 5,
      durationInMonths: 1,
      durationInWeeks: 4,
      sessionDurationInHours: 1,
      totalSessions: 20,
    },
  });
  return {
    host,
    planId,
    open,
    /** The expert edits the offering; its price stays. */
    edit: (data: Prisma.MentorshipPlanUpdateInput) =>
      prisma.mentorshipPlan.update({ where: { id: planId }, data }),
    close: (day: number) =>
      prisma.availabilityWindowCustom.deleteMany({
        where: {
          expertProfileId: host.expertProfileId,
          startsAt: hourOn(day).startsAt,
        },
      }),
  };
}
