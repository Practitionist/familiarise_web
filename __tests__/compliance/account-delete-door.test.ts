/**
 * @vitest-environment node
 */

/**
 * The account holder's own delete button: what refuses it, and that its answer
 * is true when the scrub fails before or after its commit. The erasure itself is
 * proven on Postgres (__tests__/db/self-service-deletion.db.test.ts).
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockScrub = vi.hoisted(() => vi.fn());
type Block = { kind: "held"; held: Record<string, number> };
const mockBookingBlock = vi.hoisted(() =>
  vi.fn(async (): Promise<null | Block> => null),
);
vi.mock("../../lib/compliance/erasure/scrub-user", () => ({
  erasureBookingBlock: () => mockBookingBlock(),
  ErasureBlockedByBookingsError: class extends Error {
    constructor(readonly block: Block) {
      super("blocked");
    }
  },
  ErasureBlockedBySoleOwnerError: class extends Error {
    constructor(readonly organizations: unknown[]) {
      super("blocked");
    }
  },
  hasMoneyInFlight: () => false,
  moneyInFlightForUser: vi.fn(async function () {
    return {};
  }),
  scrubUser: (...args: unknown[]) => mockScrub(...args),
  soleOwnerOrganizationsForUser: vi.fn(async () => []),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "me-1", role: "USER" } },
    };
  }),
}));
vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
const mockUnerased = vi.hoisted(() => vi.fn(async () => false));
vi.mock("../../lib/compliance/erasure/live-owner", () => ({
  isUnerasedUser: () => mockUnerased(),
}));
const mockRequests = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: vi.fn(async function () {
        return { id: "me-1" };
      }),
    },
    erasureRequest: { findMany: () => mockRequests() },
  },
}));

import { NextRequest } from "next/server";
import { DELETE } from "@/app/api/user/[id]/route";
import {
  ErasureBlockedByBookingsError,
  ErasureBlockedBySoleOwnerError,
} from "@/lib/compliance/erasure/scrub-user";

const del = () =>
  DELETE(new NextRequest("http://localhost/api/user/me-1"), {
    params: Promise.resolve({ id: "me-1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mockScrub.mockResolvedValue({ vendorFailures: [] });
  mockUnerased.mockResolvedValue(false);
  mockRequests.mockResolvedValue([
    {
      vendorErasureRetries: [{ vendor: "STORAGE" }, { vendor: "STREAM" }],
      streamRevocationRetries: [{ kind: "ERASURE_REVOKE" }],
    },
  ]);
});

it("erases as self-service and says what is still being removed, each thing once", async () => {
  const res = await del();

  expect(mockScrub).toHaveBeenCalledWith(expect.anything(), "me-1", {
    selfService: true,
  });
  expect(res.status).toBe(202);
  expect(await res.json()).toMatchObject({
    status: "IN_PROGRESS",
    pending: ["your files and recordings", "your messages and call history"],
  });
});

it("answers 200 and names nothing once no request is open", async () => {
  mockRequests.mockResolvedValue([]);

  const res = await del();

  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ status: "COMPLETED", pending: [] });
});

it("never calls an erasure that committed a failure", async () => {
  mockScrub.mockRejectedValue(new Error("vendor SDK threw"));

  expect((await del()).status).toBe(202);
});

it("answers 500 when the erasure rolled back", async () => {
  mockScrub.mockRejectedValue(new Error("database down"));
  mockUnerased.mockResolvedValue(true);

  expect((await del()).status).toBe(500);
});

it("refuses a learner who still holds a class or webinar seat, with nothing erased", async () => {
  mockBookingBlock.mockResolvedValueOnce({
    kind: "held",
    held: { activeEventSeats: 1 },
  });

  const res = await del();

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "ERASURE_BLOCKED_ACTIVE_BOOKINGS",
    counts: { activeEventSeats: 1 },
  });
  expect(mockScrub).not.toHaveBeenCalled();
});

it("tells a learner with a seat checkout still awaiting payment to finish it or let it lapse", async () => {
  mockBookingBlock.mockResolvedValueOnce({
    kind: "held",
    held: { openSeatOrders: 1 },
  });

  const res = await del();

  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("still awaiting payment");
});

it("refuses when a booking lands after the check and the scrub rolls back", async () => {
  mockUnerased.mockResolvedValue(true);
  mockScrub.mockRejectedValue(
    new ErasureBlockedByBookingsError({
      kind: "held",
      held: { activeConsultations: 1 },
    } as never),
  );

  const res = await del();

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "ERASURE_BLOCKED_ACTIVE_BOOKINGS",
  });
});

it("names the organisation when its other owner left while the account was being erased", async () => {
  const organizations = [{ id: "org-1", name: "Acme", slug: "acme" }];
  mockScrub.mockRejectedValue(
    new ErasureBlockedBySoleOwnerError(organizations),
  );
  mockUnerased.mockResolvedValue(true);

  const res = await del();

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "ERASURE_BLOCKED_SOLE_ORG_OWNER",
    organizations,
  });
});
