/**
 * `sessionsToPlace` through each screen's real query: a stored mentorship is
 * projected through the appointments list's and the booking page's own
 * selects, so a column the count reads and a reader leaves out fails here.
 */
import { describe, expect, it, vi } from "vitest";
import { projectRow } from "../fixtures/prisma-projection";
import {
  THIS_WEEK_1,
  THIS_WEEK_2,
  mentorshipRow,
} from "../fixtures/mentorship-plan-row";

type Row = Record<string, unknown>;
let mockStored: Row = vi.hoisted(() => ({}));
const mockProjected = await vi.hoisted(async () => {
  const { projectRow } = await import("../fixtures/prisma-projection");
  return (args: Row) => projectRow(mockStored, args);
});
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (args: Row) => Promise.resolve([mockProjected(args)]),
      findUnique: (args: Row) => Promise.resolve(mockProjected(args)),
    },
  },
}));
vi.mock("@/lib/appointments/report-anomalies", async () =>
  (
    await vi.importActual<
      typeof import("../fixtures/learner-adapter-mocks.vt")
    >("../fixtures/learner-adapter-mocks.vt")
  ).noAnomaliesModule(),
);

import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { readConsultantAppointmentsPage } from "@/lib/data/consultant-appointments";
import { mapConsultantAppointments } from "@/lib/appointments/map-consultant";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";

// Wednesday 7 October 2026, inside plan week 1.
const NOW = new Date("2026-10-07T06:00:00Z");

/** The row as the expert's appointments list reads and maps it. */
async function onTheList(stored: Row) {
  mockStored = stored;
  const page = await readConsultantAppointmentsPage({
    expertProfileId: "cp-1",
    scope: { kind: "personal" },
    now: NOW,
  });
  // The double answers the live and the past read alike; one copy is the row.
  const [vm] = mapConsultantAppointments(
    { consultantId: "cp-1", appointments: page.rows.slice(0, 1) },
    NOW,
  );
  return vm;
}

/** The row as the expert's booking page reads and maps it. */
async function onTheBookingPage(stored: Row) {
  mockStored = stored;
  const detail = await readAppointmentDetail("appt-1");
  if (!detail) throw new Error("the booking page read nothing");
  return mapAppointmentDetail(detail, "consultant", NOW, "cp-1").vm;
}

describe.each([
  ["the appointments list's query", onTheList],
  ["the booking page's query", onTheBookingPage],
])("sessionsToPlace read through %s", (_, read) => {
  it("counts what this plan week still takes", async () => {
    expect((await read(mentorshipRow([THIS_WEEK_1]))).sessionsToPlace).toBe(1);
  });

  it("reads the sessions sold from the mentorship, not from today's plan", async () => {
    // Two were sold and both are placed; the plan row still says eight.
    const vm = await read(
      mentorshipRow([THIS_WEEK_1, THIS_WEEK_2], { sessionsTotal: 2 }),
    );
    expect(vm.sessionsToPlace).toBe(0);
  });

  it("reads the plan's stored end", async () => {
    const vm = await read(
      mentorshipRow([THIS_WEEK_1], {
        planEndsAt: new Date("2026-10-07T00:00:00Z"),
      }),
    );
    expect(vm.sessionsToPlace).toBe(0);
  });
});
