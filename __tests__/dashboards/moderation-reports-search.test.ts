/**
 * @vitest-environment node
 */

/**
 * #997 secondary findings — the staff moderation queue used to fetch every
 * PENDING report and substring-search on every keystroke client-side. Pins
 * that the route now accepts a `search` param and filters server-side over
 * the same fields (reason, reporter name, target user name; a whole report id) the
 * old client-side filter checked.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { GET } from "../../app/api/staff/moderation/reports/route";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import prisma from "@/lib/prisma";

vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    moderationReport: {
      findMany: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
  },
}));

const mockedAuth = requireBackofficeSurface as Mock;
const mockedFindMany = prisma.moderationReport.findMany as Mock;
const mockedCount = prisma.moderationReport.count as Mock;
const mockedGroupBy = prisma.moderationReport.groupBy as Mock;

function req(url: string) {
  return new Request(url) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedAuth.mockResolvedValue({
    session: { user: { id: "staff-1", role: "STAFF" } },
  });
  mockedFindMany.mockResolvedValue([]);
  mockedCount.mockResolvedValue(0);
  mockedGroupBy.mockResolvedValue([]);
});

describe("GET /api/staff/moderation/reports — search", () => {
  it("omits the OR clause when no search term is given", async () => {
    await GET(
      req("http://localhost/api/staff/moderation/reports?status=PENDING"),
    );
    const where = mockedFindMany.mock.calls[0][0].where;
    expect(where.OR).toBeUndefined();
  });

  it("filters server-side over reason/description/contentText/reporter-name/target-name", async () => {
    await GET(
      req(
        "http://localhost/api/staff/moderation/reports?status=PENDING&search=spam",
      ),
    );
    const where = mockedFindMany.mock.calls[0][0].where;
    expect(where.status).toBe("PENDING");
    expect(where.OR).toEqual([
      { reason: { contains: "spam", mode: "insensitive" } },
      { description: { contains: "spam", mode: "insensitive" } },
      { contentText: { contains: "spam", mode: "insensitive" } },
      { reportedBy: { name: { contains: "spam", mode: "insensitive" } } },
      { targetUser: { name: { contains: "spam", mode: "insensitive" } } },
    ]);
  });

  it("403s when the caller isn't privileged", async () => {
    mockedAuth.mockResolvedValue({
      error: new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
      }),
    });
    const res = await GET(req("http://localhost/api/staff/moderation/reports"));
    expect(res.status).toBe(403);
    expect(mockedFindMany).not.toHaveBeenCalled();
  });
});
