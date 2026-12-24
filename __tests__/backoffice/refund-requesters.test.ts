/**
 * @vitest-environment node
 */

/**
 * Who started each refund on a list page: stored metadata is free text, so only
 * a value shaped like an id is compared with the user id column.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { user: { findMany: (args: unknown) => mockFindMany(args) } },
}));

import { refundRequesters } from "../../lib/backoffice/refund-requesters";

const ADMIN_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const admin = { id: ADMIN_ID, name: "Asha K", email: "asha@example.test" };

beforeEach(() => {
  vi.clearAllMocks();
  mockFindMany.mockResolvedValue([admin]);
});

it("names the starter of each refund in one read", async () => {
  const requesters = await refundRequesters([
    { id: "r-1", metadata: { initiatedByUserId: ADMIN_ID } },
    { id: "r-2", metadata: { initiatedByUserId: ADMIN_ID.toUpperCase() } },
    { id: "r-3", metadata: { source: "webhook" } },
  ]);
  expect(mockFindMany).toHaveBeenCalledTimes(1);
  expect(mockFindMany.mock.calls[0][0].where).toEqual({
    id: { in: [ADMIN_ID] },
  });
  expect([...requesters]).toEqual([
    ["r-1", admin],
    ["r-2", admin],
  ]);
});

it("never compares a stored value that is not an id with the id column", async () => {
  const requesters = await refundRequesters([
    { id: "r-1", metadata: { initiatedByUserId: "system" } },
    { id: "r-2", metadata: { initiatedByUserId: "cm3k2j1x80000abcd1234efgh" } },
    { id: "r-3", metadata: { initiatedByUserId: ADMIN_ID } },
    { id: "r-4", metadata: "not an object" },
  ]);
  expect(mockFindMany.mock.calls[0][0].where).toEqual({
    id: { in: [ADMIN_ID] },
  });
  expect([...requesters.keys()]).toEqual(["r-3"]);
});

it("reads nothing when no refund names an id-shaped starter", async () => {
  const requesters = await refundRequesters([
    { id: "r-1", metadata: { initiatedByUserId: "system" } },
    { id: "r-2", metadata: null },
  ]);
  expect(requesters.size).toBe(0);
  expect(mockFindMany).not.toHaveBeenCalled();
});
