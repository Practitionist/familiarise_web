/**
 * @vitest-environment node
 */

/**
 * The profile read keeps a custom date that has ended out of its body, while
 * the owner's digest still names every stored row, so a save made from that
 * body is compared against the same rows the save reads.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { expertProfile: { findUnique: vi.fn() } },
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { GET } from "@/app/api/user/consultants/[id]/route";
import { readAvailabilityDigest } from "@/lib/scheduling/availability-digest";

const ID = "0190a000-0000-7000-8000-000000000001";
const findUnique = (prisma.expertProfile as unknown as { findUnique: Mock })
  .findUnique;

const custom = (id: string, startsAt: string, endsAt: string) => ({
  id,
  expertProfileId: ID,
  startsAt: new Date(startsAt),
  endsAt: new Date(endsAt),
});
const ENDED = custom(
  "row-ended",
  "2020-01-06T04:30:00Z",
  "2020-01-06T06:30:00Z",
);
const UPCOMING = custom(
  "row-upcoming",
  "2999-01-06T04:30:00Z",
  "2999-01-06T06:30:00Z",
);

let stored: ReturnType<typeof custom>[];

const read = async () => {
  const res = await GET(
    new NextRequest(`http://localhost/api/user/consultants/${ID}`),
    { params: Promise.resolve({ id: ID }) },
  );
  expect(res.status).toBe(200);
  const { data } = (await res.json()) as {
    data: {
      availabilityDigest?: string;
      availabilityWindowsCustom: { id: string }[];
    };
  };
  return data;
};

/** The digest a save computes: the save's own reader over every stored row. */
const digestAtSave = () =>
  readAvailabilityDigest(
    {
      expertProfile: { findUnique },
    } as unknown as Parameters<typeof readAvailabilityDigest>[0],
    ID,
  );

beforeEach(() => {
  vi.clearAllMocks();
  stored = [ENDED, UPCOMING];
  findUnique.mockImplementation(
    async ({ select }: { select: Record<string, unknown> }) =>
      "verificationStatus" in select && !("scheduleType" in select)
        ? { userId: "u-1", verificationStatus: "VERIFIED" }
        : {
            id: ID,
            userId: "u-1",
            scheduleType: "CUSTOM",
            user: { id: "u-1", name: "Ada", image: null, timezone: "UTC" },
            availabilityWindowsWeekly: [],
            availabilityWindowsCustom: stored,
          },
  );
});

describe("GET /api/user/consultants/[id] with an ended custom date", () => {
  it("gives the owner only the dates that have not ended", async () => {
    (getSession as Mock).mockResolvedValue({ user: { id: "u-1" } });
    const data = await read();
    expect(data.availabilityWindowsCustom.map((row) => row.id)).toEqual([
      "row-upcoming",
    ]);
  });

  it("names every stored row in the owner's digest, so the save is not refused as changed", async () => {
    (getSession as Mock).mockResolvedValue({ user: { id: "u-1" } });
    const data = await read();
    expect(data.availabilityDigest).toBe(await digestAtSave());

    stored = [UPCOMING];
    expect(data.availabilityDigest).not.toBe(await digestAtSave());
  });

  it("gives the owner an empty list once every date has ended", async () => {
    (getSession as Mock).mockResolvedValue({ user: { id: "u-1" } });
    stored = [ENDED];
    const data = await read();
    expect(data.availabilityWindowsCustom).toEqual([]);
    expect(data.availabilityDigest).toBe(await digestAtSave());
  });

  it("gives a signed-out reader no ended date and no digest", async () => {
    (getSession as Mock).mockResolvedValue(null);
    const data = await read();
    expect(data.availabilityWindowsCustom.map((row) => row.id)).toEqual([
      "row-upcoming",
    ]);
    expect(data).not.toHaveProperty("availabilityDigest");
  });
});
