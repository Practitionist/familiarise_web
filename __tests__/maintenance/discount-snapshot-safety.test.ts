/** @vitest-environment node */
import { beforeEach, expect, it, vi } from "vitest";
const get = vi.hoisted(() => vi.fn());
const set = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
const findMany = vi.hoisted(() => vi.fn());
const updateMany = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return { count: 1 };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    discountCode: {
      findMany: (...args: unknown[]) => findMany(...args),
      updateMany: (...args: unknown[]) => updateMany(...args),
    },
  },
}));
vi.mock("../../lib/redis", () => ({
  __esModule: true,
  default: {
    get: (...args: unknown[]) => get(...args),
    set: (...args: unknown[]) => set(...args),
    del: (...args: unknown[]) => del(...args),
  },
}));
import {
  pauseDiscountCodes,
  restoreDiscountCodes,
} from "../../actions/maintenance/pause-discount-codes";

// Maintenance state is production state; other deploys skip the write.
process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";

beforeEach(() => vi.clearAllMocks());
it("preserves the first snapshot through concurrent repeated pauses", async () => {
  let snapshot: string | null = null;
  set.mockImplementation(
    async (_key: string, value: string, options: { nx: boolean }) => {
      if (options.nx && snapshot !== null) return null;
      snapshot = value;
      return "OK";
    },
  );
  get.mockImplementation(async () => snapshot);
  findMany
    .mockResolvedValueOnce([{ id: "original" }])
    .mockResolvedValueOnce([{ id: "new-code" }]);
  await Promise.all([pauseDiscountCodes(), pauseDiscountCodes()]);
  expect(snapshot).toBe('["original"]');
  for (const [args] of updateMany.mock.calls)
    expect(args).toMatchObject({ where: { id: { in: ["original"] } } });
});
it("retains corrupt snapshots and refuses restoration", async () => {
  get.mockResolvedValue('{"not":"ids"}');
  await expect(restoreDiscountCodes()).rejects.toThrow();
  expect(updateMany).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});
it("retains the snapshot when a database restore fails", async () => {
  get.mockResolvedValue('["original"]');
  findMany.mockResolvedValue([]);
  updateMany.mockRejectedValueOnce(new Error("database unavailable"));
  await expect(restoreDiscountCodes()).rejects.toThrow("database unavailable");
  expect(del).not.toHaveBeenCalled();
});
