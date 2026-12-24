import { vi } from "vitest";
import { standingRead } from "./expert-standing.vt";

/** The transaction client an allocation of one 1:1 request writes through, with a verified expert. */
export function allocationTx() {
  return {
    $queryRaw: standingRead(),
    consultation: {
      findUnique: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    expertProfile: {
      findFirst: vi.fn().mockResolvedValue({ id: "consultant-profile-1" }),
    },
    collaborator: { findMany: vi.fn().mockResolvedValue([]) },
    // Allocation records the participant edge and status history inside the CAS helpers.
    appointmentWaitlist: { findFirst: async () => null },
    appointmentParticipant: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
    appointment: {
      // The earnings-hold recompute reads the wrapper; none is paid here.
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      // No originating appointment, so the created rows carry no policy version.
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "apt-1", occurrences: [] }),
      update: vi.fn().mockResolvedValue({ id: "apt-1", occurrences: [] }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    appointmentOccurrence: {
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
    },
    $executeRaw: vi.fn().mockResolvedValue(1),
  };
}
