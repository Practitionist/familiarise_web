/**
 * Publishing a consultation reads the expert's real open hours: a 2-hour plan
 * against 60-minute windows is saved with a warning, the same plan against a
 * 2-hour window or saved as a draft is not, and neither is ever refused.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost, type SeededHost } from "./harness";

const mockSession = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
}));
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () =>
    mockSession.current ? { user: mockSession.current } : null,
}));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock(
  "../../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../../fixtures/content-validation-stub.vt")
    >("../../fixtures/content-validation-stub.vt"),
);

import { POST } from "../../../app/api/plans/consultations/route";
import { PUT } from "../../../app/api/plans/consultations/[consultationPlanId]/route";

/** Custom windows of `hours` each, on three days in the coming week. */
async function openWindows(host: SeededHost, hours: number) {
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { scheduleType: "CUSTOM" },
  });
  for (const day of [3, 4, 5]) {
    const startsAt = futureAt(day, 9);
    await prisma.availabilityWindowCustom.create({
      data: {
        expertProfileId: host.expertProfileId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + hours * HOUR_MS),
      },
    });
  }
}

const planBody = (host: SeededHost, status: "PUBLISHED" | "DRAFT") => ({
  expertProfileId: host.expertProfileId,
  title: "Career strategy session",
  description: "A focused conversation about your next career move.",
  durationInHours: 2,
  pricePaise: 300_000,
  language: "English",
  topics: ["Career planning"],
  learningOutcomes: ["A written plan for the next quarter"],
  status,
});

async function publish(host: SeededHost, status: "PUBLISHED" | "DRAFT") {
  mockSession.current = { id: host.userId };
  const res = await POST(
    new NextRequest("http://localhost/api/plans/consultations", {
      method: "POST",
      body: JSON.stringify(planBody(host, status)),
    }),
  );
  return {
    status: res.status,
    body: (await res.json()) as {
      data: { id: string };
      feasibilityWarnings?: { code: string }[];
    },
  };
}

it("warns when a 2-hour plan is published against 60-minute windows", async () => {
  const host = await seedHost();
  await openWindows(host, 1);

  const res = await publish(host, "PUBLISHED");

  expect(res.status).toBe(201);
  expect(res.body.feasibilityWarnings?.map((w) => w.code)).toEqual([
    "SESSION_LONGER_THAN_WINDOWS",
  ]);
});

it("does not warn when a 2-hour window is open", async () => {
  const host = await seedHost();
  await openWindows(host, 2);

  const res = await publish(host, "PUBLISHED");

  expect(res.status).toBe(201);
  expect(res.body.feasibilityWarnings).toEqual([]);
});

it("does not warn for a draft, and warns when that draft is published", async () => {
  const host = await seedHost();
  await openWindows(host, 1);

  const draft = await publish(host, "DRAFT");
  expect(draft.status).toBe(201);
  expect(draft.body.feasibilityWarnings).toEqual([]);

  const res = await PUT(
    new NextRequest(
      `http://localhost/api/plans/consultations/${draft.body.data.id}`,
      { method: "PUT", body: JSON.stringify({ status: "PUBLISHED" }) },
    ),
    { params: Promise.resolve({ consultationPlanId: draft.body.data.id }) },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    feasibilityWarnings?: { code: string }[];
  };
  expect(body.feasibilityWarnings?.map((w) => w.code)).toEqual([
    "SESSION_LONGER_THAN_WINDOWS",
  ]);
});

it.each([
  ["ended yesterday", -20 * HOUR_MS],
  ["started an hour ago", -HOUR_MS],
])(
  "warns when the only 2-hour window %s, with less than a session still ahead",
  async (_when, startOffsetMs) => {
    const host = await seedHost();
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { scheduleType: "CUSTOM" },
    });
    const startsAt = new Date(
      Math.floor((Date.now() + startOffsetMs) / (30 * 60_000)) * 30 * 60_000,
    );
    await prisma.availabilityWindowCustom.create({
      data: {
        expertProfileId: host.expertProfileId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 2 * HOUR_MS),
      },
    });

    const res = await publish(host, "PUBLISHED");

    expect(res.status).toBe(201);
    expect(res.body.feasibilityWarnings?.map((w) => w.code)).toEqual([
      "SESSION_LONGER_THAN_WINDOWS",
    ]);
  },
);
