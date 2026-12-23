/**
 * @vitest-environment node
 */

// Invariant: the expert named on an organisation's mentorship plan drops its
// sessions only while an active expert of that organisation.

import { expect, it, vi } from "vitest";
const mockPlanSession = vi.hoisted(() => vi.fn());
const mockActiveExpertCount = vi.hoisted(() => vi.fn());
const mockClock = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => {
  const tx = {
    appointmentOccurrence: {
      findUnique: (...a: unknown[]) => mockPlanSession(...a),
    },
    orgMembership: { count: (...a: unknown[]) => mockActiveExpertCount(...a) },
    $queryRaw: (...a: unknown[]) => mockClock(...a),
  };
  return {
    __esModule: true,
    default: { $transaction: (run: (db: typeof tx) => unknown) => run(tx) },
  };
});
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: (_id: string, run: () => unknown) => run(),
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (run: () => unknown) => run(),
}));

import {
  dropSessionToPlan,
  SessionDropForbiddenError,
} from "@/lib/booking/session-drop";

/** A session of a plan that has ended, so an admitted caller stops at the plan check. */
const sessionOn = (organizationId: string | null) => ({
  id: "occ-1",
  appointmentId: "apt-1",
  appointment: {
    organizationId,
    mentorship: {
      id: "men-1",
      status: "COMPLETED",
      mentorshipPlan: { expertProfileId: "cp-host", organizationId },
    },
  },
});

const drop = () =>
  dropSessionToPlan({
    appointmentId: "apt-1",
    occurrenceId: "occ-1",
    actorUserId: "u-expert",
    expertProfileId: "cp-host",
    acceptsStrike: false,
  });

it("refuses the named expert of an organisation's plan once no longer its active expert, before any clock read or write", async () => {
  mockPlanSession.mockResolvedValue(sessionOn("org-x"));
  mockActiveExpertCount.mockResolvedValue(0);

  await expect(drop()).rejects.toBeInstanceOf(SessionDropForbiddenError);
  expect(mockActiveExpertCount).toHaveBeenCalledWith({
    where: {
      organizationId: "org-x",
      expertProfileId: "cp-host",
      status: "ACTIVE",
      persona: "EXPERT",
    },
  });
  expect(mockClock).not.toHaveBeenCalled();
});

it("admits the named expert while an active expert of the organisation", async () => {
  mockPlanSession.mockResolvedValue(sessionOn("org-x"));
  mockActiveExpertCount.mockResolvedValue(1);

  await expect(drop()).rejects.toMatchObject({ code: "SESSION_NOT_DROPPABLE" });
  expect(mockActiveExpertCount).toHaveBeenCalledTimes(1);
});

it("admits an independent expert on their own plan with no membership read", async () => {
  mockPlanSession.mockResolvedValue(sessionOn(null));

  await expect(drop()).rejects.toMatchObject({ code: "SESSION_NOT_DROPPABLE" });
  expect(mockActiveExpertCount).not.toHaveBeenCalled();
});
