/**
 * @vitest-environment node
 */

/**
 * A PATCH's webinarId must name an instance of the plan being edited, an
 * organisation's plan is edited only by an ACTIVE EXPERT member of it, and a
 * sent certificateProvided is stored as false because no certificate is issued.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockTx = {
  chatChannelDirtyMark: { createMany: vi.fn() },
  webinarPlan: { update: vi.fn() },
  webinar: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    findUniqueOrThrow: vi.fn(),
  },
  bookingStatusHistory: { create: vi.fn() },
};

const transaction = vi.hoisted(() => vi.fn());
const memberships: Array<Record<string, string>> = vi.hoisted(() => []);

// The purge helpers revalidate the programs tag, which needs a Next request scope.
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...args: unknown[]) => transaction(...args),
    webinarPlan: { findUnique: vi.fn() },
    expertProfile: { findUnique: vi.fn() },
    webinar: { findFirst: vi.fn() },
    orgMembership: {
      count: vi.fn(
        async ({ where }: { where: Record<string, string> }) =>
          memberships.filter((m) =>
            Object.entries(where).every(([key, value]) => m[key] === value),
          ).length,
      ),
    },
  },
}));

// A published webinar's live run is checked against host and co-host time.

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
}));

vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<typeof import("../fixtures/content-validation-stub")>(
      "../fixtures/content-validation-stub",
    ),
);

vi.mock("../../lib/topics", () => ({
  __esModule: true,
  findOrCreateTopics: vi.fn().mockResolvedValue(["topic-1"]),
  transformNestedPlanTopics: vi.fn((row: unknown) => row),
}));

import "../fixtures/host-slots-free";
import prisma from "@/lib/prisma";
import { PATCH } from "@/app/api/bookings/webinars/crud-with-plan/route";
import { findOrCreateTopics } from "@/lib/topics";

const base = prisma as unknown as Record<string, Record<string, Mock>>;

const PLAN = {
  id: "plan-1",
  pricePaise: 100_000,
  screenShare: "P720",
  expertProfileId: "cp-1",
  expertProfile: { id: "cp-1", userId: "user-1" },
  durationInHours: 1,
  topics: [],
  webinars: [],
};
const WEBINAR = { id: "web-1", status: "SCHEDULED", appointment: null };

function request(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof PATCH>[0];
}

beforeEach(() => {
  transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback(mockTx),
  );
  base.webinarPlan.findUnique.mockResolvedValue(PLAN);
  mockTx.webinarPlan.update.mockResolvedValue(PLAN);
  mockTx.webinar.findUnique.mockResolvedValue(WEBINAR);
});

describe("webinar PATCH scopes webinarId to the plan", () => {
  it("404s a webinarId from another plan without writing", async () => {
    base.webinar.findFirst.mockResolvedValue(null);

    const response = await PATCH(
      request({ id: "plan-1", webinarId: "web-other", title: "Renamed" }),
    );

    expect(response.status).toBe(404);
    expect(base.webinar.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "web-other", webinarPlanId: "plan-1" },
      }),
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  it("updates when the webinarId belongs to the plan", async () => {
    base.webinar.findFirst.mockResolvedValue(WEBINAR);

    const response = await PATCH(
      request({ id: "plan-1", webinarId: "web-1", title: "Renamed" }),
    );

    expect(response.status).toBe(200);
    expect(mockTx.webinarPlan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "plan-1" },
        data: expect.objectContaining({ title: "Renamed" }),
      }),
    );
  });
});

describe("webinar PATCH only moves a plan to a profile the caller owns", () => {
  beforeEach(() => {
    base.webinar.findFirst.mockResolvedValue(WEBINAR);
  });

  it("403s a profile owned by another user without writing", async () => {
    base.expertProfile.findUnique.mockResolvedValue({ userId: "user-2" });

    const response = await PATCH(
      request({ id: "plan-1", expertProfileId: "cp-other" }),
    );

    expect(response.status).toBe(403);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("allows another profile the caller owns", async () => {
    base.expertProfile.findUnique.mockResolvedValue({ userId: "user-1" });

    const response = await PATCH(
      request({ id: "plan-1", expertProfileId: "cp-2" }),
    );

    expect(response.status).toBe(200);
    expect(transaction).toHaveBeenCalled();
  });

  it("skips the ownership lookup when the profile is unchanged", async () => {
    base.expertProfile.findUnique.mockClear();

    const response = await PATCH(
      request({ id: "plan-1", expertProfileId: "cp-1" }),
    );

    expect(response.status).toBe(200);
    expect(base.expertProfile.findUnique).not.toHaveBeenCalled();
  });
});

describe("webinar PATCH moves status only along the publish edge", () => {
  it("refuses to publish a DRAFT that has no time", async () => {
    base.webinar.findFirst.mockResolvedValue({ ...WEBINAR, status: "DRAFT" });
    const response = await PATCH(
      request({ id: "plan-1", webinarId: "web-1", status: "SCHEDULED" }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("EVENT_TIME_INVALID");
    expect(mockTx.webinar.updateMany).not.toHaveBeenCalled();
  });

  it("publishes a DRAFT through the CAS helper, matching DRAFT only", async () => {
    const draft = {
      ...WEBINAR,
      status: "DRAFT",
      appointment: {
        id: "appt-1",
        occurrences: [
          {
            startsAt: new Date("2030-01-01T10:00:00.000Z"),
            endsAt: new Date("2030-01-01T11:00:00.000Z"),
            completionStatus: "SCHEDULED",
            deletedAt: null,
          },
        ],
      },
    };
    base.webinar.findFirst.mockResolvedValue(draft);
    mockTx.webinar.findUnique.mockResolvedValue(draft);
    mockTx.webinar.updateMany.mockResolvedValue({ count: 1 });
    mockTx.webinar.findUniqueOrThrow.mockResolvedValue({
      ...draft,
      status: "SCHEDULED",
    });

    const response = await PATCH(
      request({ id: "plan-1", webinarId: "web-1", status: "SCHEDULED" }),
    );

    expect(response.status).toBe(200);
    expect(mockTx.webinar.updateMany).toHaveBeenCalledWith({
      where: { id: "web-1", status: { in: ["DRAFT"] } },
      data: { status: "SCHEDULED" },
    });
  });
});

describe("webinar PATCH never stores a certificate as offered", () => {
  beforeEach(() => {
    base.webinar.findFirst.mockResolvedValue(WEBINAR);
  });

  it("stores false when PATCH is sent true", async () => {
    const response = await PATCH(
      request({ id: "plan-1", webinarId: "web-1", certificateProvided: true }),
    );
    expect(response.status).toBe(200);
    const data = mockTx.webinarPlan.update.mock.calls[0][0].data;
    expect(data.certificateProvided).toBe(false);
  });

  it("does not write the flag when PATCH omits it", async () => {
    const response = await PATCH(
      request({ id: "plan-1", webinarId: "web-1", title: "Renamed" }),
    );
    expect(response.status).toBe(200);
    const data = mockTx.webinarPlan.update.mock.calls[0][0].data;
    expect("certificateProvided" in data).toBe(false);
  });
});

describe("webinar PATCH on an organisation's plan", () => {
  const member = (status: string) => ({
    organizationId: "org-1",
    expertProfileId: "cp-1",
    persona: "EXPERT",
    status,
  });

  beforeEach(() => {
    memberships.length = 0;
    base.webinar.findFirst.mockResolvedValue(WEBINAR);
    base.webinarPlan.findUnique.mockResolvedValue({
      ...PLAN,
      organizationId: "org-1",
    });
  });

  it.each(["REMOVED", "SUSPENDED"])(
    "refuses the named expert whose membership is %s",
    async (status) => {
      memberships.push(member(status));
      const response = await PATCH(
        request({ id: "plan-1", pricePaise: 99_900, topics: ["new-topic"] }),
      );
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe("NOT_ACTIVE_ORG_EXPERT");
      expect(transaction).not.toHaveBeenCalled();
      expect(findOrCreateTopics).not.toHaveBeenCalled();
    },
  );

  it("lets an active expert member edit", async () => {
    memberships.push(member("ACTIVE"));
    const response = await PATCH(request({ id: "plan-1", title: "Renamed" }));
    expect(response.status).toBe(200);
  });

  it("stores a sent certificate flag as false for an active expert member", async () => {
    memberships.push(member("ACTIVE"));
    const response = await PATCH(
      request({ id: "plan-1", webinarId: "web-1", certificateProvided: true }),
    );
    expect(response.status).toBe(200);
    const data = mockTx.webinarPlan.update.mock.calls[0][0].data;
    expect(data.certificateProvided).toBe(false);
  });

  it("leaves a personal plan to its expert with no membership read", async () => {
    base.webinarPlan.findUnique.mockResolvedValue(PLAN);
    const response = await PATCH(request({ id: "plan-1", title: "Renamed" }));
    expect(response.status).toBe(200);
    expect(base.orgMembership.count).not.toHaveBeenCalled();
  });
});
