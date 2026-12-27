/**
 * @vitest-environment node
 */

/**
 * The User 360 and organisation pages take their record id from the URL. A
 * segment that is not an id is the tree's not-found, and never reaches a read
 * on an id column.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const NOT_FOUND = vi.hoisted(() => new Error("NEXT_NOT_FOUND"));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw NOT_FOUND;
  },
}));

const mockRequirePage = vi.hoisted(() =>
  vi.fn(async function (_surface: string, _tree: string) {
    return {
      cap: {},
    };
  }),
);
vi.mock("../../lib/auth-guard", () => ({
  requireBackofficePage: (surface: string, tree: string) =>
    mockRequirePage(surface, tree),
}));

const mockReadUser360 = vi.hoisted(() => vi.fn());
vi.mock("../../lib/backoffice/user-360", () => ({
  readUser360: (id: string) => mockReadUser360(id),
}));
const mockReadOrgDetail = vi.hoisted(() => vi.fn());
vi.mock("../../lib/backoffice/org-detail", () => ({
  readOrgDetail: (id: string) => mockReadOrgDetail(id),
}));
vi.mock(
  "../../app/dashboard/(backoffice)/[tree]/users/[userId]/User360Client",
  () => ({ User360Client: () => null }),
);
vi.mock(
  "../../app/dashboard/(backoffice)/[tree]/organizations/[orgId]/OrgDetailClient",
  () => ({ OrgDetailClient: () => null }),
);

import BackofficeOrgDetailPage from "../../app/dashboard/(backoffice)/[tree]/organizations/[orgId]/page";
import BackofficeUser360Page from "../../app/dashboard/(backoffice)/[tree]/users/[userId]/page";

const ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const NOT_IDS = ["not-an-id", "cm3k2j1x80000abcd1234efgh", `${ID}x`];

const userPage = (userId: string) =>
  BackofficeUser360Page({ params: Promise.resolve({ tree: "admin", userId }) });
const orgPage = (orgId: string) =>
  BackofficeOrgDetailPage({
    params: Promise.resolve({ tree: "admin", orgId }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockReadUser360.mockResolvedValue({ profile: { id: ID } });
  mockReadOrgDetail.mockResolvedValue({ id: ID });
});

describe("User 360", () => {
  it.each(NOT_IDS)("answers not-found for %j without a read", async (id) => {
    await expect(userPage(id)).rejects.toBe(NOT_FOUND);
    expect(mockRequirePage).toHaveBeenCalledWith("users.read", "admin");
    expect(mockReadUser360).not.toHaveBeenCalled();
  });

  it("reads the user an id names, and answers not-found when there is none", async () => {
    await expect(userPage(ID)).resolves.toBeTruthy();
    expect(mockReadUser360).toHaveBeenCalledWith(ID);
    mockReadUser360.mockResolvedValue(null);
    await expect(userPage(ID)).rejects.toBe(NOT_FOUND);
  });
});

describe("the organisation page", () => {
  it.each(NOT_IDS)("answers not-found for %j without a read", async (id) => {
    await expect(orgPage(id)).rejects.toBe(NOT_FOUND);
    expect(mockRequirePage).toHaveBeenCalledWith(
      "organizations.manage",
      "admin",
    );
    expect(mockReadOrgDetail).not.toHaveBeenCalled();
  });

  it("reads the organisation an id names, and answers not-found when there is none", async () => {
    await expect(orgPage(ID)).resolves.toBeTruthy();
    expect(mockReadOrgDetail).toHaveBeenCalledWith(ID);
    mockReadOrgDetail.mockResolvedValue(null);
    await expect(orgPage(ID)).rejects.toBe(NOT_FOUND);
  });
});
