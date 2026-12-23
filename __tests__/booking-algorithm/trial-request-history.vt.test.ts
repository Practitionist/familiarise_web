/**
 * @vitest-environment node
 */

/**
 * A request after an ended trial adds a row; a held pair, or a lost race to its index, answers 409.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { Prisma, TrialStatus } from "@prisma/client";

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn(),
}));

vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  trialRequestRefusal: vi.fn(async () => null),
  spendTrialRequest: vi.fn(async () => undefined),
}));

vi.mock("../../lib/trials/book-trial", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks.vt")>(
      "../fixtures/trial-request-mocks.vt",
    )
  ).bookTrialModule(),
);
vi.mock("../../lib/trials/schedule-notices", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks.vt")>(
      "../fixtures/trial-request-mocks.vt",
    )
  ).scheduleNoticesModule(),
);
vi.mock("../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks.vt")>(
      "../fixtures/trial-request-mocks.vt",
    )
  ).flushNotificationsModule(),
);

vi.mock("../../utils/appointmentlock", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks.vt")>(
      "../fixtures/trial-request-mocks.vt",
    )
  ).requestCapLockModule(),
);

type TrialRow = {
  id: string;
  status: TrialStatus;
  learnerProfileId: string;
  expertProfileId: string;
  appointmentId: string | null;
  requestedAt: Date;
};

// The pair's stored trials; findFirst applies the route's own where and select.
const stored: TrialRow[] = vi.hoisted(() => []);

vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    trial: {
      findFirst: vi.fn(
        async (args: {
          where: {
            learnerProfileId: string;
            expertProfileId: string;
            status: { in: TrialStatus[] };
          };
          select: { id: true };
        }) => {
          const hit = stored.find(
            (row) =>
              row.learnerProfileId === args.where.learnerProfileId &&
              row.expertProfileId === args.where.expertProfileId &&
              args.where.status.in.includes(row.status),
          );
          return hit ? { id: hit.id } : null;
        },
      ),
      create: vi.fn(),
    },
    mentorshipPlan: { findUnique: vi.fn() },
    expertProfile: { findUnique: vi.fn(async () => null) },
    learnerProfile: { findUnique: vi.fn() },
    orgMembership: { findFirst: vi.fn() },
  };
  // The create runs in the booking transaction.
  db.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  // The expert-standing read under a share lock; no row reads as standing.
  db.$queryRaw = vi.fn(async () => []);
  db.$executeRaw = vi.fn(async () => 0);
  return { __esModule: true, default: db };
});

import prisma from "../../lib/prisma";
import { getSession } from "../../lib/auth-server";
import { POST } from "../../app/api/trials/route";
import { bookTrialInTx, TrialPairHeldError } from "../../lib/trials/book-trial";
import { TRIAL_REQUEST_BLOCKING_STATUSES } from "../../lib/trials/eligibility";

const LEARNER = "consultee-1";
const CONSULTANT = "consultant-1";
const PLAN = "plan-1";

const pickStart = new Date(
  Math.ceil((Date.now() + 3 * 86_400_000) / 3_600_000) * 3_600_000,
);
const pickedSlot = {
  startsAt: pickStart.toISOString(),
  endsAt: new Date(pickStart.getTime() + 30 * 60_000).toISOString(),
};

const mockedSession = getSession as Mock;
const mockedCreate = prisma.trial.create as Mock;

/** P2002 as Prisma 7 with adapter-pg raises it: the index name rides the adapter cause. */
function uniqueViolation(index: string) {
  return new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the constraint: \`${index}\``,
    {
      code: "P2002",
      clientVersion: "7.0.0",
      meta: {
        modelName: "Trial",
        driverAdapterError: {
          cause: {
            originalCode: "23505",
            originalMessage: `duplicate key value violates unique constraint "${index}"`,
            kind: "UniqueConstraintViolation",
            constraint: { index },
          },
        },
      },
    },
  );
}

function storedTrial(status: TrialStatus): TrialRow {
  return {
    id: `trial-${status.toLowerCase()}`,
    status,
    learnerProfileId: LEARNER,
    expertProfileId: CONSULTANT,
    appointmentId: `apt-${status.toLowerCase()}`,
    requestedAt: new Date("2026-11-01T10:00:00.000Z"),
  };
}

function request() {
  return new Request("http://localhost/api/trials", {
    method: "POST",
    body: JSON.stringify({
      learnerProfileId: LEARNER,
      expertProfileId: CONSULTANT,
      mentorshipPlanId: PLAN,
      slot: pickedSlot,
    }),
  }) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  stored.length = 0;
  mockedSession.mockResolvedValue({
    user: {
      id: "user-1",
      role: "LEARNER",
      learnerProfileId: LEARNER,
    },
  });
  (prisma.mentorshipPlan.findUnique as Mock).mockResolvedValue({
    id: PLAN,
    title: "Career Clarity",
    expertProfileId: CONSULTANT,
    trialEnabled: true,
    trialDurationMinutes: 30,
    trialPricePaise: 0,
    visibility: "PUBLIC",
    organizationId: null,
    archivedAt: null,
    expertProfile: {
      maxOpenRequests: null,
      verificationStatus: "VERIFIED",
      deletedAt: null,
      user: { id: "expert-1", name: "Expert" },
    },
  });
  (prisma.learnerProfile.findUnique as Mock).mockResolvedValue({
    id: LEARNER,
    user: { id: "user-1", name: "Learner", email: "l@x.com", image: null },
  });
  mockedCreate.mockResolvedValue({
    id: "trial-1",
    status: TrialStatus.SCHEDULED,
    learnerProfile: { user: { id: "user-1", name: "Learner" } },
    expertProfile: { user: { id: "expert-1", name: "Expert" } },
  });
});

describe("POST /api/trials keeps the pair's history", () => {
  it("creates a new trial after a cancelled one and never writes the earlier row", async () => {
    const earlier = storedTrial(TrialStatus.CANCELLED);
    stored.push(earlier);
    const snapshot = { ...earlier };

    const res = await POST(request());

    expect(res.status).toBe(201);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(stored).toEqual([snapshot]);
    // The trial delegate offers only the read and the insert.
    expect(Object.keys(prisma.trial).sort()).toEqual(["create", "findFirst"]);
  });

  it.each(TRIAL_REQUEST_BLOCKING_STATUSES)(
    "refuses with 409 while an earlier %s trial holds the pair",
    async (status) => {
      stored.push(storedTrial(TrialStatus.CANCELLED), storedTrial(status));

      const res = await POST(request());

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "You have already requested a trial with this consultant",
        code: "TRIAL_ALREADY_REQUESTED",
      });
      expect(mockedCreate).not.toHaveBeenCalled();
    },
  );

  it("answers the same 409 when the insert loses the race to the pair index", async () => {
    mockedCreate.mockRejectedValue(
      uniqueViolation("trial_one_blocking_per_pair_key"),
    );

    const res = await POST(request());

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("TRIAL_ALREADY_REQUESTED");
  });

  it("answers the same 409 when the in-transaction recheck finds the pair held", async () => {
    vi.mocked(bookTrialInTx, { deep: true }).mockRejectedValueOnce(
      new TrialPairHeldError(),
    );

    const res = await POST(request());

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("TRIAL_ALREADY_REQUESTED");
  });

  it("500s on a unique violation of any other constraint", async () => {
    mockedCreate.mockRejectedValue(uniqueViolation("Trial_appointmentId_key"));

    const res = await POST(request());

    expect(res.status).toBe(500);
    expect((await res.json()).code).toBeUndefined();
  });

  it("still 500s on a failure that is not a unique violation", async () => {
    mockedCreate.mockRejectedValue(new Error("connection reset"));

    const res = await POST(request());

    expect(res.status).toBe(500);
    expect((await res.json()).code).toBeUndefined();
  });
});
