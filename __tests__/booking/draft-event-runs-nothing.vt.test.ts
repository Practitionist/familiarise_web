/**
 * @vitest-environment node
 */

/**
 * A draft webinar or class holds its sessions confirmed, and is still not an
 * event: no job reminds anyone of it, judges it, voids it for an outage or
 * offers it for a maintenance cancel. Each reader runs its own query.
 */
import { describe, expect, it, vi } from "vitest";
const mockDb: { current: Record<string, Record<string, unknown>> } = vi.hoisted(
  () => ({
    current: {},
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_t, name: string) => mockDb.current[name] }),
}));

import { enumerateIncident } from "@/lib/booking/platform-incidents";
import { previewRemediation } from "@/lib/maintenance-remediation";
import { reminderStillDue } from "@/lib/notifications/reminder-due";
import type { PrismaLike } from "@/lib/prisma";
import { undecidedSlotWhere } from "@/scripts/appointments/auto-complete-appointments";
import { hasAppointmentReminderWork } from "@/scripts/appointments/send-appointment-reminders";
import { eventAppointment, occupancyDb } from "../fixtures/draft-hold-world.vt";

const HOUR = 3_600_000;
const NOW = new Date("2030-06-12T10:00:00.000Z");
const hoursAway = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

/** One confirmed hour of a class or webinar of `status`, `hours` from now. */
const eventAt = (
  kind: "class" | "webinar",
  status: "DRAFT" | "SCHEDULED",
  hours: number,
) =>
  eventAppointment({
    id: "event",
    kind,
    status,
    sessions: [{ startsAt: hoursAway(hours), endsAt: hoursAway(hours + 1) }],
  });

const never = () => false;

const READERS: Array<
  [
    reader: string,
    hours: number,
    seen: (db: ReturnType<typeof occupancyDb>) => Promise<boolean>,
  ]
> = [
  [
    "the reminder run",
    24,
    (db) => hasAppointmentReminderWork(db as unknown as PrismaLike, NOW, never),
  ],
  [
    "a staged reminder's last check",
    24,
    (db) =>
      reminderStillDue(
        db as unknown as PrismaLike,
        "event-session-1",
        hoursAway(24).getTime() / 1000,
      ),
  ],
  [
    "the outcome sweep, no-shows and completion included",
    -3,
    async (db) =>
      (await db.appointmentOccurrence.findFirst({
        where: undecidedSlotWhere(NOW),
      })) !== null,
  ],
  [
    "an incident's void pass",
    -3,
    async (db) => {
      const rows = vi.fn(async (args: { where: object }) => {
        seen = (await db.appointmentOccurrence.findMany(args as never)).length;
        return [];
      });
      let seen = 0;
      mockDb.current = {
        appointmentOccurrence: { findMany: rows },
      };
      await enumerateIncident(
        { id: "incident", startsAt: hoursAway(-3), endsAt: hoursAway(-2) },
        { limit: 10, now: NOW, pastDeadline: never } as never,
        {} as never,
      );
      return seen > 0;
    },
  ],
  [
    "a maintenance cancel's preview",
    3,
    async (db) => {
      let seen = 0;
      mockDb.current = {
        maintenanceWindow: { findFirst: async () => ({ id: "window" }) },
        appointment: {
          findMany: async (args: never) => {
            seen = (await db.appointment.findMany(args)).length;
            return [];
          },
        },
      };
      await previewRemediation(
        {
          windowId: "window",
          startsAt: hoursAway(3).toISOString(),
          endsAt: hoursAway(4).toISOString(),
        } as never,
        "admin",
      ).catch(() => undefined);
      return seen > 0;
    },
  ],
];

describe.each(READERS)("%s", (_reader, hours, seen) => {
  it.each(["class", "webinar"] as const)(
    "reads a published %s's session and never a draft's",
    async (kind) => {
      const over = (status: "DRAFT" | "SCHEDULED") =>
        seen(occupancyDb([eventAt(kind, status, hours)]));
      await expect(over("SCHEDULED")).resolves.toBe(true);
      await expect(over("DRAFT")).resolves.toBe(false);
    },
  );
});
