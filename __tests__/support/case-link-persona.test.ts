/**
 * @jest-environment node
 */

/**
 * A personal case link opens in the workspace for a workspace account, else
 * in the first persona's tree (expert first), never the tree the role names.
 */

const mockRequireOnboarded = jest.fn();

jest.mock("next/navigation", () => ({
  redirect: (href: string) => {
    throw new Error(`REDIRECT ${href}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
jest.mock("@/lib/auth-guard", () => ({
  requireOnboarded: () => mockRequireOnboarded(),
}));
jest.mock("@/lib/support/case-service", () => ({
  readSupportCaseForViewer: async () => ({
    organizationId: null,
    ownershipScope: "PERSONAL",
  }),
}));

import CaseLink from "@/app/dashboard/support/[caseKey]/page";

const CASE_ID = "0193a4b2-7c1d-7e0f-8a9b-0c1d2e3f4a5b";
const open = () =>
  CaseLink({ params: Promise.resolve({ caseKey: `c_${CASE_ID}` }) });

function signedIn(user: Record<string, unknown>) {
  mockRequireOnboarded.mockResolvedValue({ user: { id: "u1", ...user } });
}

describe("support case link", () => {
  it.each([
    ["LEARNER", "cp-1", "ce-1", "/dashboard/consultant/cp-1"],
    ["CONSULTANT", null, "ce-1", "/dashboard/consultee/ce-1"],
    ["LEARNER", null, "ce-1", "/dashboard/consultee/ce-1"],
  ])(
    "role %s with expert %s and learner %s opens in %s",
    async (role, consultantProfileId, learnerProfileId, tree) => {
      signedIn({ role, consultantProfileId, learnerProfileId });
      await expect(open()).rejects.toThrow(
        `REDIRECT ${tree}/support/requests/c_${CASE_ID}`,
      );
    },
  );

  it("sends a workspace account to its workspace before any persona", async () => {
    signedIn({
      role: "ORG_WORKSPACE",
      orgWorkspaceProfileId: "ow-1",
      consultantProfileId: "cp-1",
    });
    await expect(open()).rejects.toThrow(
      `REDIRECT /dashboard/org-workspace/ow-1/support/requests/c_${CASE_ID}`,
    );
  });
});
