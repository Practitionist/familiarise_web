/**
 * @vitest-environment node
 */

/**
 * The schedule route reads only the signed-in expert's own earnings, by the
 * profile the session carries, and is never cached.
 */

import { expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/data/consultant-earnings-schedule", () => ({
  readEarningsSchedule: vi.fn(async () => []),
}));

import { getSession } from "@/lib/auth-server";
import { readEarningsSchedule } from "@/lib/data/consultant-earnings-schedule";
import { GET } from "@/app/api/consultant/earnings/schedule/route";

const session = getSession as Mock;
const read = vi.mocked(readEarningsSchedule, { deep: true });

it("answers the session's own profile, uncached, with the live flag", async () => {
  session.mockResolvedValue({ user: { id: "u1", expertProfileId: "ep1" } });
  const res = await GET();
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(read).toHaveBeenCalledWith("ep1", expect.any(Date));
  expect(await res.json()).toEqual({ rows: [], livePayoutsEnabled: false });
});

it("refuses a visitor and a user with no expert profile", async () => {
  session.mockResolvedValue(null);
  expect((await GET()).status).toBe(401);
  session.mockResolvedValue({ user: { id: "u2" } });
  expect((await GET()).status).toBe(404);
});
