/**
 * @vitest-environment node
 */

/**
 * A custom save refused over one window names it by its place in the list the
 * form submitted, so the form can show that window's date and time, even when
 * an earlier window was dropped as a stored date that has ended.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: vi.fn() },
    availabilityWindowCustom: { findMany: vi.fn() },
  },
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { PUT } from "@/app/api/user/consultants/[id]/route";
import { availabilityDigest } from "@/lib/scheduling/availability-digest";

const ID = "0190a000-0000-7000-8000-000000000001";
const DOMAIN = "6f1d8a52-3b8e-4c34-9a55-0b6f3d1c2e10";
const db = prisma as unknown as {
  expertProfile: { findUnique: Mock };
  availabilityWindowCustom: { findMany: Mock };
};

const hour = (startsAt: string) => ({
  startsAt: new Date(startsAt),
  endsAt: new Date(new Date(startsAt).getTime() + 3_600_000),
});
const onTheWire = (window: { startsAt: Date; endsAt: Date }) => ({
  startsAt: window.startsAt.toISOString(),
  endsAt: window.endsAt.toISOString(),
});

const STORED_ENDED = hour("2020-01-06T04:30:00Z");
const STORED_UPCOMING = hour("2999-01-06T04:30:00Z");
const NEW_PAST = hour("2021-03-01T04:30:00Z");
const stored = [STORED_ENDED, STORED_UPCOMING];

const save = (windows: { startsAt: Date; endsAt: Date }[]) =>
  PUT(
    new NextRequest(`http://localhost/api/user/consultants/${ID}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        domainId: DOMAIN,
        subDomainIds: [],
        tagIds: [],
        availability: {
          digest: availabilityDigest({
            scheduleType: "CUSTOM",
            profileZone: "UTC",
            weeklyRows: [],
            customRows: stored,
          }),
          scheduleType: "CUSTOM",
          availabilityWindowsCustom: windows.map(onTheWire),
        },
      }),
    }),
    { params: Promise.resolve({ id: ID }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as Mock).mockResolvedValue({ user: { id: "u-1" } });
  db.expertProfile.findUnique.mockImplementation(
    async ({ select }: { select: Record<string, unknown> }) =>
      "userId" in select
        ? { userId: "u-1" }
        : {
            scheduleType: "CUSTOM",
            user: { timezone: "UTC" },
            availabilityWindowsWeekly: [],
            availabilityWindowsCustom: stored,
          },
  );
  db.availabilityWindowCustom.findMany.mockResolvedValue(stored);
});

it("names a new past window by its place in the submitted list, after a dropped one", async () => {
  const res = await save([STORED_ENDED, STORED_UPCOMING, NEW_PAST]);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "PAST", index: 2 });
});

it("names a new past window that comes first by index 0", async () => {
  const res = await save([NEW_PAST, STORED_ENDED, STORED_UPCOMING]);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "PAST", index: 0 });
});

it("answers the empty refusal with no index once every submitted date was a stored one that ended", async () => {
  const res = await save([STORED_ENDED]);
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body).toMatchObject({
    code: "EMPTY",
    error: "Add at least one availability window",
  });
  expect(body).not.toHaveProperty("index");
});
