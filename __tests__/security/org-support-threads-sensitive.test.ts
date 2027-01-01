/** @vitest-environment node */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireOrgAccess: vi.fn(async function () {
    return { member: { role: "OWNER" } };
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCase: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    },
  },
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { ORG_SENSITIVE_PERSONAL_CATEGORIES } from "../../lib/support/case-access";
import { GET } from "../../app/api/organizations/[orgId]/support-threads/route";

const db = prisma as unknown as {
  supportCase: { findMany: Mock; count: Mock };
};

const call = (query = "") =>
  GET(
    new NextRequest(
      `https://test/api/organizations/org-1/support-threads${query}`,
    ),
    {
      params: Promise.resolve({ orgId: "org-1" }),
    },
  );

describe("org support triage withholds members' complaints about the org", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists no PERSONAL case in a sensitive category and keeps uncategorised ones", async () => {
    await call();
    // The first read only finds the no-show cases a payer may not learn of yet.
    const [{ where }] = db.supportCase.findMany.mock.calls[1];
    expect(where.AND[1]).toEqual({
      OR: [
        { ownershipScope: { not: "PERSONAL" } },
        { category: null },
        { category: { notIn: [...ORG_SENSITIVE_PERSONAL_CATEGORIES] } },
      ],
    });
    expect(ORG_SENSITIVE_PERSONAL_CATEGORIES).toEqual(
      expect.arrayContaining([
        "ORG_ADMIN_DISPUTE",
        "QUALITY_COMPLAINT",
        "SAFETY_CONCERN",
      ]),
    );
  });

  it("reports withheld complaints as a count with no member identity", async () => {
    db.supportCase.count.mockResolvedValueOnce(4).mockResolvedValueOnce(2);
    const response = await call("?status=OPEN");
    const body = await response.json();

    expect(body.withheld).toEqual({ sensitivePersonal: 2 });
    const withheldWhere = db.supportCase.count.mock.calls[1][0].where;
    expect(withheldWhere.AND[0]).toMatchObject({
      organizationId: "org-1",
      status: "OPEN",
    });
    expect(withheldWhere.AND[1]).toEqual({
      ownershipScope: "PERSONAL",
      category: { in: [...ORG_SENSITIVE_PERSONAL_CATEGORIES] },
    });
    expect(JSON.stringify(body)).not.toContain("member");
  });
});
