/** @vitest-environment node */
/** Only the expert, or a platform operator, reads how much of their open hours a session length fits. */
import { beforeEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  user: { id: "u-1", role: "USER", expertProfileId: "ep-1" } as Record<
    string,
    unknown
  >,
  windows: [] as { startsAt: Date; endsAt: Date }[],
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: world.user } }),
  isPrivileged: (role: string) => role === "ADMIN",
  forbiddenResponse: () => new Response(null, { status: 403 }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: {
      findUnique: async () => ({
        scheduleType: "CUSTOM",
        user: { timezone: "Asia/Kolkata" },
        availabilityWindowsWeekly: [],
        availabilityWindowsCustom: world.windows,
      }),
    },
    appointmentOccurrence: { findMany: async () => [] },
  },
}));

import { GET } from "../../app/api/dashboard/consultant/[consultantId]/open-hours/route";

const HOUR = 3_600_000;
const read = (query = "sessionMinutes=60") =>
  GET(new Request(`https://x.test/?${query}`), {
    params: Promise.resolve({ consultantId: "ep-1" }),
  });

beforeEach(() => {
  world.user = { id: "u-1", role: "USER", expertProfileId: "ep-1" };
  world.windows = [];
});

it("answers none without open hours", async () => {
  expect(await (await read()).json()).toEqual({
    hasHours: false,
    sessionsAWeek: 0,
  });
});

it("counts the days in the best week that hold a session of that length", async () => {
  const start = Math.ceil((Date.now() + 48 * HOUR) / HOUR) * HOUR;
  world.windows = [0, 24].map((later) => ({
    startsAt: new Date(start + later * HOUR),
    endsAt: new Date(start + (later + 1) * HOUR),
  }));
  expect(await (await read()).json()).toEqual({
    hasHours: true,
    sessionsAWeek: 2,
  });
  expect(await (await read("sessionMinutes=180")).json()).toEqual({
    hasHours: true,
    sessionsAWeek: 0,
  });
});

it("refuses another expert, and a session length that is not one", async () => {
  expect((await read("sessionMinutes=0")).status).toBe(400);
  world.user = { id: "u-2", role: "USER", expertProfileId: "ep-2" };
  expect((await read()).status).toBe(403);
});
