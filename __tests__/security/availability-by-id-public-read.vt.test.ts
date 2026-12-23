/**
 * @vitest-environment node
 */

/**
 * The by-id availability reads are public: a signed-out caller is told which
 * profile a row belongs to and its schedule type, never the owner's user id.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
type ProfileSelect = Record<string, boolean>;
interface ByIdRead {
  where: { id: string };
  include: { expertProfile: { select: ProfileSelect } };
}

const PROFILE: Record<string, string> = vi.hoisted(() => ({
  id: "0193a8b2-5c4e-7abc-8def-0123456789aa",
  userId: "user-internal-id",
  scheduleType: "CUSTOM",
}));

/** What Prisma returns for the read: the row, with only the profile columns the select names. */
const mockRowWithProfile = vi.hoisted(() =>
  vi.fn(async function ({ where, include }: ByIdRead) {
    return {
      id: where.id,
      expertProfileId: PROFILE.id,
      expertProfile: Object.fromEntries(
        Object.keys(include.expertProfile.select).map((key) => [
          key,
          PROFILE[key],
        ]),
      ),
    };
  }),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    availabilityWindowCustom: {
      findUnique: (args: ByIdRead) => mockRowWithProfile(args),
    },
    availabilityWindowWeekly: {
      findUnique: (args: ByIdRead) => mockRowWithProfile(args),
    },
  },
}));
vi.mock("../../lib/auth-server", () => ({ getSession: async () => null }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { GET as customWindow } from "@/app/api/scheduling/availability/custom/[id]/route";
import { GET as weeklyWindow } from "@/app/api/scheduling/availability/weekly/[id]/route";

const ROW_ID = "0193a8b2-5c4e-7abc-8def-0123456789ab";

describe.each([
  ["custom", customWindow],
  ["weekly", weeklyWindow],
])("GET /api/scheduling/availability/%s/[id], signed out", (_kind, handler) => {
  beforeEach(() => {
    mockRowWithProfile.mockClear();
  });

  it("answers with the profile id and schedule type, and no user id", async () => {
    const res = await handler(new NextRequest("http://localhost/api/x"), {
      params: Promise.resolve({ id: ROW_ID }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).data.expertProfile).toEqual({
      id: PROFILE.id,
      scheduleType: "CUSTOM",
    });
    expect(text).not.toContain("userId");
    expect(text).not.toContain(PROFILE.userId);
  });

  it("does not read the owner's user id", async () => {
    await handler(new NextRequest("http://localhost/api/x"), {
      params: Promise.resolve({ id: ROW_ID }),
    });
    const [{ include }] = mockRowWithProfile.mock.calls[0];
    expect(include.expertProfile.select).not.toHaveProperty("userId");
  });
});
