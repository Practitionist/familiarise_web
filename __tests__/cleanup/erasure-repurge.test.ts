/**
 * @jest-environment node
 */

// The storage reconciler re-purges the folders of users erased in the last two
// days, so an upload whose signed link outlived the erasure's purge is removed.
// Storage and Prisma are mocked; nothing leaves the process.

const NOW = new Date("2026-11-30T03:05:00Z");
const HOUR = 60 * 60 * 1000;

// The in-memory store standing in for Supabase Storage: bucket → object paths.
const store = new Map<string, Set<string>>();
const failRemoveFor = new Set<string>();
const remove = jest.fn(async (bucket: string, paths: string[]) => {
  if (paths.some((p) => [...failRemoveFor].some((u) => p.includes(u)))) {
    return false;
  }
  for (const p of paths) store.get(bucket)?.delete(p);
  return true;
});
/** As Supabase lists: objects directly in the folder, and each sub-folder once with a null id. */
function list(bucket: string, folder: string) {
  const entries = new Map<string, { id: string | null; name: string }>();
  for (const p of store.get(bucket) ?? []) {
    if (!p.startsWith(`${folder}/`)) continue;
    const [name, ...rest] = p.slice(folder.length + 1).split("/");
    entries.set(name, { id: rest.length > 0 ? null : name, name });
  }
  return { data: [...entries.values()], error: null };
}
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => {
    throw new Error("Supabase reached in a test");
  },
}));
jest.mock("../../lib/supabase-storage-core", () => ({
  adminStorage: () => ({
    from: (bucket: string) => ({
      list: async (folder: string) => list(bucket, folder),
    }),
  }),
  removeObjects: (bucket: string, paths: string[]) => remove(bucket, paths),
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
  LONG_JOB_TTL_MS: 1,
}));
const reportSentryError = jest.fn();
const reportSentryMessage = jest.fn();
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
}));

// Users with their erasure time; the query filters them as Postgres would.
let users: { id: string; erasedAt: Date | null }[] = [];
const findManyUsers = jest.fn(
  async (args: {
    where: { erasedAt: { gte: Date } };
    take: number;
    orderBy: { erasedAt: "asc" };
  }) =>
    users
      .filter((u) => u.erasedAt && u.erasedAt >= args.where.erasedAt.gte)
      .sort((a, b) => a.erasedAt!.getTime() - b.erasedAt!.getTime())
      .slice(0, args.take)
      .map((u) => ({ id: u.id })),
);
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findMany: (args: never) => findManyUsers(args) },
    // Erasure has already removed the profile and its plans' rows.
    consultantProfile: { findUnique: jest.fn(async () => null) },
    consultationPlan: { findMany: jest.fn(async () => []) },
    subscriptionPlan: { findMany: jest.fn(async () => []) },
    webinarPlan: { findMany: jest.fn(async () => []) },
    classPlan: { findMany: jest.fn(async () => []) },
  },
}));

import { repurgeRecentlyErased } from "@/scripts/cleanup/reconcile-document-storage";

/** Objects a late PUT can leave for a user: a certificate in its own folder, a verification document, a staged avatar. */
const lateObjects = (userId: string) => ({
  documents: [
    `certifications/${userId}/cert-9/late.pdf`,
    `certifications/${userId}/flat.pdf`,
    `verification/${userId}/late.pdf`,
  ],
  "upload-staging": [`profile-images/avatars/${userId}/late.webp`],
});
function seed(userId: string) {
  for (const [bucket, paths] of Object.entries(lateObjects(userId))) {
    const set = store.get(bucket) ?? new Set<string>();
    for (const p of paths) set.add(p);
    store.set(bucket, set);
  }
}
const left = (userId: string) =>
  [...store.values()].flatMap((s) => [...s]).filter((p) => p.includes(userId));

beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  failRemoveFor.clear();
  users = [];
});

describe("the erasure re-purge arm", () => {
  it("deletes an upload that landed after the first purge, a certification sub-folder included", async () => {
    users = [{ id: "u1", erasedAt: new Date(NOW.getTime() - 3 * HOUR) }];
    seed("u1");
    seed("u9");

    const errors: string[] = [];
    const result = await repurgeRecentlyErased(NOW, errors);

    expect(result).toEqual({ listed: 1, purged: 1, failed: 0 });
    expect(left("u1")).toEqual([]);
    // Nobody else's objects are touched.
    expect(left("u9").sort()).toEqual(
      Object.values(lateObjects("u9")).flat().sort(),
    );
    expect(errors).toEqual([]);
    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it("lists only users erased in the last 48 hours, oldest first and bounded", async () => {
    users = [
      { id: "u-old", erasedAt: new Date(NOW.getTime() - 49 * HOUR) },
      { id: "u-new", erasedAt: new Date(NOW.getTime() - 30 * HOUR) },
      { id: "u-live", erasedAt: null },
    ];
    seed("u-old");
    seed("u-new");

    const result = await repurgeRecentlyErased(NOW, []);

    expect(findManyUsers).toHaveBeenCalledWith({
      where: { erasedAt: { gte: new Date(NOW.getTime() - 48 * HOUR) } },
      orderBy: { erasedAt: "asc" },
      take: 25,
      select: { id: true },
    });
    expect(result).toEqual({ listed: 1, purged: 1, failed: 0 });
    expect(left("u-new")).toEqual([]);
    expect(left("u-old")).toHaveLength(4);
  });

  it("re-purges a user erased just before yesterday's run, whose links outlived that run", async () => {
    // Erased an hour before the previous daily run: that run came before the 2 h links expired.
    users = [{ id: "u1", erasedAt: new Date(NOW.getTime() - 25 * HOUR) }];
    seed("u1");

    const result = await repurgeRecentlyErased(NOW, []);

    expect(result).toEqual({ listed: 1, purged: 1, failed: 0 });
    expect(left("u1")).toEqual([]);
  });

  it("keeps going past a failing purge and reports the run once", async () => {
    users = [
      { id: "u1", erasedAt: new Date(NOW.getTime() - 2 * HOUR) },
      { id: "u2", erasedAt: new Date(NOW.getTime() - HOUR) },
      { id: "u3", erasedAt: new Date(NOW.getTime() - 30 * 60 * 1000) },
    ];
    for (const id of ["u1", "u2", "u3"]) seed(id);
    failRemoveFor.add("u2");

    const errors: string[] = [];
    const result = await repurgeRecentlyErased(NOW, errors);

    expect(result).toEqual({ listed: 3, purged: 2, failed: 1 });
    expect(left("u1")).toEqual([]);
    expect(left("u3")).toEqual([]);
    expect(left("u2")).not.toEqual([]);
    expect(errors).toHaveLength(1);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError.mock.calls[0][1]).toMatchObject({
      op: "reconcile-document-storage.erasure-repurge",
      extra: { failedUsers: ["u2"] },
    });
  });

  it("reports a failed user read once and purges nothing", async () => {
    findManyUsers.mockRejectedValueOnce(new Error("connection reset"));

    const errors: string[] = [];
    const result = await repurgeRecentlyErased(NOW, errors);

    expect(result).toEqual({ listed: 0, purged: 0, failed: 0 });
    expect(errors).toHaveLength(1);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
  });
});
