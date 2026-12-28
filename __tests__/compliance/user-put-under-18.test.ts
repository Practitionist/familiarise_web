/**
 * @vitest-environment node
 */

/**
 * PUT /api/user/[id] applies the 18+ rule to every date-of-birth write: an
 * under-18 date is a typed 400 VALIDATION on `dateOfBirth` and writes nothing.
 */

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
const mockUserUpdate = vi.hoisted(() => vi.fn());
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
vi.mock(
  "../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/profile-files-erasure-stub")
    >("../fixtures/profile-files-erasure-stub"),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { update: (...a: unknown[]) => mockUserUpdate(...a) },
    expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "user_1", role: "LEARNER" } },
    };
  }),
}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/data/user-details", () => ({ getUserDetails: vi.fn() }));
vi.mock("../../utils/onboarding-server", () => ({}));
vi.mock("../../lib/compliance/erasure/scrub-user", () => ({}));
vi.mock("../../lib/novu/subscriber", () => ({}));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));

import { NextRequest } from "next/server";
import { PUT } from "@/app/api/user/[id]/route";
import { UNDER_AGE_MESSAGE } from "@/lib/compliance/age";

const NOW = new Date("2031-03-15T12:00:00Z");

const put = (body: Record<string, unknown>) =>
  PUT(
    new NextRequest("https://x.test/api/user/user_1", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "user_1" }) },
  );

beforeAll(() => {
  // Only Date is faked, years ahead of the real clock; the body stream needs real timers.
  vi.useFakeTimers({
    now: NOW,
    toNotFake: [
      "nextTick",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "queueMicrotask",
    ],
  });
});
afterAll(() => vi.useRealTimers());
beforeEach(() => {
  mockUserUpdate.mockReset().mockResolvedValue({ id: "user_1" });
});

it("refuses a date of birth one day short of 18 and writes nothing", async () => {
  const res = await put({ name: "Asha", dateOfBirth: "2013-03-16" });

  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    error: UNDER_AGE_MESSAGE,
    code: "VALIDATION",
    field: "dateOfBirth",
  });
  expect(mockUserUpdate).not.toHaveBeenCalled();
});

it("accepts an 18th birthday today and writes the parsed date", async () => {
  const res = await put({ dateOfBirth: "2013-03-15" });

  expect(res.status).toBe(200);
  expect(mockUserUpdate).toHaveBeenCalledTimes(1);
  expect(mockUserUpdate.mock.calls[0][0].data.dateOfBirth).toEqual(
    new Date("2013-03-15"),
  );
});

it.each([
  ["098765 43210", "+919876543210"],
  ["011 2345 6789", "+911123456789"],
  ["00 44 20 7946 0958", "+442079460958"],
  ["+44 (0)20 7946 0958", "+442079460958"],
])("stores the phone %s as %s", async (typed, stored) => {
  const ok = await put({ phone: typed });
  expect(ok.status).toBe(200);
  expect(mockUserUpdate.mock.calls[0][0].data.phone).toBe(stored);
});

it("refuses a phone that is not one", async () => {
  const bad = await put({ phone: "12345" });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({
    code: "VALIDATION",
    field: "phone",
  });
  expect(mockUserUpdate).not.toHaveBeenCalled();
});

it.each(["Mars/Base", "+05:30", 330, "A".repeat(65)])(
  "refuses %j as a time zone and writes nothing",
  async (currentTimezone) => {
    const bad = await put({ name: "Asha", currentTimezone });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({
      code: "VALIDATION",
      field: "currentTimezone",
    });
    expect(mockUserUpdate).not.toHaveBeenCalled();
  },
);

it.each([
  ["Asia/Kathmandu", "Asia/Kathmandu"],
  // The form sends "" while no zone is chosen: the stored one stays.
  ["", undefined],
])("takes the time zone %j", async (currentTimezone, stored) => {
  expect((await put({ currentTimezone })).status).toBe(200);
  expect(mockUserUpdate.mock.calls[0][0].data.timezone).toBe(stored);
});

it("clears an optional field sent blank and leaves one that was not sent", async () => {
  expect(
    (await put({ phone: "", address: " ", city: "", bio: "" })).status,
  ).toBe(200);
  expect(mockUserUpdate.mock.calls[0][0].data).toMatchObject({
    phone: null,
    address: null,
    city: null,
    bio: null,
    country: undefined,
    linkedinUrl: undefined,
  });
});

it("keeps the stored phone when the body does not name it", async () => {
  await put({ address: "12 MG Road" });
  const { data } = mockUserUpdate.mock.calls[0][0];
  expect(data.phone).toBeUndefined();
  expect(data.address).toBe("12 MG Road");
});
