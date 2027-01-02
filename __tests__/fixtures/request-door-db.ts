/** The expert as the request route reads them; read through a getter, so a case's edit is seen. */
import { vi } from "vitest";
export interface RequestDoorProfile {
  id: string;
  isAcceptingRequests: boolean;
  verificationStatus: string;
  deletedAt: Date | null;
  bookingMode: "REQUEST" | "INSTANT";
  maxOpenRequests: number | null;
  user: { id: string; name: string };
}

/** A verified expert who takes requests, with no open-request limit. */
export function requestDoorProfile(): RequestDoorProfile {
  return {
    id: "cp_1",
    isAcceptingRequests: true,
    verificationStatus: "VERIFIED",
    deletedAt: null,
    bookingMode: "REQUEST",
    maxOpenRequests: null,
    user: { id: "user_expert", name: "Olivia" },
  };
}

/**
 * The Prisma client `POST /api/scheduling/request-for-approval` reads, for a
 * listed plan of `profile` and the open-request counts its cap compares.
 */
export function requestDoorDb(
  profileOf: () => RequestDoorProfile,
  counts: Record<
    "consultation" | "mentorship" | "trial",
    (...args: unknown[]) => Promise<number>
  >,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const created = () => ({
    id: "req_1",
    requestedAt: new Date(),
    consultationPlan: { title: "Plan", expertProfile: profileOf() },
    requestedBy: { user: { name: "Sam" } },
    appointment: { id: "apt_1", organizationId: null, occurrences: [] },
  });
  const db: Record<string, unknown> = {
    learnerProfile: {
      findUnique: vi.fn(async function () {
        return { id: "cs_1", user: {} };
      }),
    },
    // The requester's own sessions then.
    appointment: { findMany: vi.fn(async () => []) },
    expertProfile: {
      findUnique: vi.fn(async function () {
        return {
          bookingMode: profileOf().bookingMode,
        };
      }),
    },
    consultationPlan: {
      findFirst: vi.fn(async function () {
        return {
          id: "plan_1",
          title: "Plan",
          expertProfileId: profileOf().id,
          visibility: "PUBLIC",
          organizationId: null,
          archivedAt: null,
          // A snapshot: what the route read before its locks.
          expertProfile: { ...profileOf() },
        };
      }),
    },
    consultation: {
      count: (...a: unknown[]) => counts.consultation(...a),
      create: vi.fn(async () => created()),
      findUnique: vi.fn(async () => null),
    },
    mentorship: { count: (...a: unknown[]) => counts.mentorship(...a) },
    trial: { count: (...a: unknown[]) => counts.trial(...a) },
    // The share-locked standing read answers with the profile's own facts.
    $queryRaw: vi.fn(async () => [
      {
        verificationStatus: profileOf().verificationStatus,
        deletedAt: profileOf().deletedAt,
        isAcceptingRequests: profileOf().isAcceptingRequests,
        bookingMode: profileOf().bookingMode,
        maxOpenRequests: profileOf().maxOpenRequests,
        // The same double answers the learner's account read.
        closing: false,
      },
    ]),
    // The expert's request-cap advisory lock.
    $executeRaw: vi.fn(async () => 0),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    ...extra,
  };
  return db;
}
