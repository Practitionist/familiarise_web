// @vitest-environment node
/** Creating the room of an extra session: the class's or mentorship's people, not the extra's own seat copies. */
import { beforeEach, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
const caller = vi.hoisted(() => ({ user: { id: "learner-1", role: "USER" } }));
vi.mock("@/lib/auth-server", () => ({ getSession: async () => caller }));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: { appointmentOccurrence: { findUnique: read } },
}));

import { readSlotForCaller } from "@/lib/meetings/call-provisioning";

const PLAN = {
  title: "Algebra",
  organizationId: null,
  expertProfile: { id: "expert-1", userId: "host-1", user: { name: "Host" } },
  collaborators: [],
};
const NO_KIND = {
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
};
const extra = (classSeats: { id: string }[]) => ({
  id: "occ-1",
  appointmentId: "extra-1",
  expertProfileId: "expert-1",
  appointment: {
    ...NO_KIND,
    appointmentType: "EXTRA_SESSION",
    organizationId: null,
    participants: [{ id: "copy" }],
    extraOf: {
      id: "class-booking",
      participants: classSeats,
      mentorship: null,
      class: { maxParticipants: null, classPlan: PLAN },
    },
  },
});

beforeEach(() => read.mockReset());

it("admits a learner by the seat on the class and carries the class's plan", async () => {
  read.mockResolvedValue(extra([{ id: "seat-1" }]));
  const slot = await readSlotForCaller("occ-1");
  expect(slot?.appointment.class?.classPlan.title).toBe("Algebra");
});

it("refuses a learner whose class seat is gone, whatever the extra's own copy says", async () => {
  read.mockResolvedValue(extra([]));
  expect(await readSlotForCaller("occ-1")).toBeNull();
});
