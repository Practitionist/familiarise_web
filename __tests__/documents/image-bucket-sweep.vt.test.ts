/**
 * @vitest-environment node
 */

/**
 * The public image buckets' orphan sweep in `reconcile-document-storage`:
 * an object in an erased owner's folder that none of that owner's columns
 * names is deleted at any age; any other object only when no row names it and
 * it is older than 7 days, and those ordinary orphans are refused when no row
 * names anything in the bucket or when they are more than half of the rest.
 * Staged uploads older than 24 hours are deleted without a reference lookup.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const SUPABASE = "https://proj.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";

const OLD = "2020-01-01T00:00:00Z";
const YOUNG = new Date().toISOString();
const bucketFiles: Record<string, Array<[string, string]>> = vi.hoisted(
  () => ({}),
);
const missingBuckets = vi.hoisted(() => new Set<string>());
// A listing error other than a missing bucket, by bucket.
const listingErrors: Record<string, Error> = vi.hoisted(() => ({}));
// Nested listings: `bucket` -> folder path -> entries; a folder entry has no metadata.
const bucketTrees: Record<
  string,
  Record<string, Array<{ name: string; created_at?: string; folder?: true }>>
> = vi.hoisted(() => ({}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    storage: {
      from: (bucket: string) => ({
        list: async (path: string) =>
          bucketTrees[bucket]
            ? {
                data: (bucketTrees[bucket][path] ?? []).map((e) => ({
                  name: e.name,
                  created_at: e.created_at,
                  metadata: e.folder ? undefined : {},
                })),
                error: null,
              }
            : missingBuckets.has(bucket)
              ? {
                  data: null,
                  error: Object.assign(new Error("Bucket not found"), {
                    status: 400,
                    statusCode: "404",
                  }),
                }
              : listingErrors[bucket]
                ? { data: null, error: listingErrors[bucket] }
                : {
                    data: path
                      ? []
                      : (bucketFiles[bucket] ?? []).map(
                          ([name, created_at]) => ({
                            name,
                            metadata: {},
                            created_at,
                          }),
                        ),
                    error: null,
                  },
        remove: vi.fn(async function () {
          return { data: [], error: null };
        }),
      }),
    },
  }),
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
  LONG_JOB_TTL_MS: 1,
}));
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReport(...a),
}));
const mockRemoveObjects = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => true),
);
vi.mock("../../lib/supabase-storage-core", () => ({
  removeObjects: (...a: unknown[]) => mockRemoveObjects(...a),
}));

const url = (bucket: string, path: string) =>
  `${SUPABASE}/storage/v1/object/public/${bucket}/${path}`;
const users: Array<{
  image: string | null;
  profileDisplayImage: string | null;
}> = vi.hoisted(() => []);
const orgProfiles: Array<{ logo: string | null; bannerImage: string | null }> =
  vi.hoisted(() => []);
const expertProfiles: Array<{
  coverImagePath: string | null;
  videoIntroPath: string | null;
}> = vi.hoisted(() => []);
// Owners erasure has scrubbed, with the columns their own row still holds;
// any other id is live or has no row.
type OwnerColumns = Partial<Record<string, string>>;
const mockErasedUsers = vi.hoisted(() => new Map<string, OwnerColumns>());
const mockErasedProfiles = vi.hoisted(() => new Map<string, OwnerColumns>());
const mockOwnerRead: { error: Error | null } = vi.hoisted(() => ({
  error: null,
}));
type OwnerRead = {
  where?: { id?: { in: string[] }; erasedAt?: unknown; user?: unknown };
};
const mockErasedOf = vi.hoisted(
  () =>
    async (
      owners: Map<string, OwnerColumns>,
      columns: readonly string[],
      args?: OwnerRead,
    ) => {
      if (mockOwnerRead.error) throw mockOwnerRead.error;
      return (args?.where?.id?.in ?? []).flatMap((id) => {
        const row = owners.get(id);
        return row
          ? [
              {
                id,
                ...Object.fromEntries(columns.map((c) => [c, row[c] ?? null])),
              },
            ]
          : [];
      });
    },
);
vi.mock("../../lib/prisma", () => {
  const none = { findMany: vi.fn(async () => []) };
  return {
    __esModule: true,
    default: {
      appointmentDocument: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(),
      },
      planMaterial: none,
      profileVerificationDocument: none,
      blogSubmissionFile: none,
      supportCaseAttachment: none,
      // The image owners.
      user: {
        findMany: vi.fn(async (args?: OwnerRead) =>
          args?.where?.erasedAt
            ? mockErasedOf(
                mockErasedUsers,
                ["image", "profileDisplayImage"],
                args,
              )
            : users,
        ),
      },
      classPlan: none,
      webinarPlan: none,
      consultationPlan: none,
      mentorshipPlan: none,
      digitalProduct: none,
      orgBrandingProfile: { findMany: vi.fn(async () => orgProfiles) },
      expertProfile: {
        findMany: vi.fn(async (args?: OwnerRead) =>
          args?.where?.user
            ? mockErasedOf(
                mockErasedProfiles,
                ["coverImagePath", "videoIntroPath"],
                args,
              )
            : expertProfiles,
        ),
      },
      certification: none,
    },
  };
});

import {
  planImageBucketSweep,
  planStagingSweep,
  reconcileDocumentStorage,
  resolveImageReferences,
} from "../../scripts/cleanup/reconcile-document-storage";

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const key of Object.keys(bucketFiles)) delete bucketFiles[key];
  missingBuckets.clear();
  for (const key of Object.keys(listingErrors)) delete listingErrors[key];
  users.length = 0;
  orgProfiles.length = 0;
  expertProfiles.length = 0;
  mockErasedUsers.clear();
  mockErasedProfiles.clear();
  mockOwnerRead.error = null;
});

describe("planImageBucketSweep", () => {
  const now = new Date("2026-06-01T00:00:00Z");
  const file = (path: string, createdAt?: string) => ({
    path,
    name: path,
    createdAt: createdAt ? new Date(createdAt) : undefined,
  });
  const listed = [
    file("a/kept.png", OLD),
    file("a/kept2.png", OLD),
    file("a/young.png", "2026-05-30T00:00:00Z"),
    file("a/undated.png"),
    file("a/orphan.png", OLD),
  ];

  it("keeps referenced, young and undated objects and deletes an unreferenced old one", () => {
    expect(
      planImageBucketSweep({
        bucket: "profile-images",
        listed,
        referenced: new Set(["a/kept.png", "a/kept2.png"]),
        erasedOwnerPaths: new Set(),
        now,
      }),
    ).toEqual({ kind: "delete", paths: ["a/orphan.png"] });
  });

  it("deletes nothing when the references resolve to nothing", () => {
    expect(
      planImageBucketSweep({
        bucket: "profile-images",
        listed,
        referenced: new Set(),
        erasedOwnerPaths: new Set(),
        now,
      }).kind,
    ).toBe("refused");
  });

  it("deletes nothing when more than half the bucket looks orphaned", () => {
    expect(
      planImageBucketSweep({
        bucket: "profile-images",
        listed: [
          file("a/1.png", OLD),
          file("a/2.png", OLD),
          file("a/3.png", OLD),
        ],
        referenced: new Set(["a/1.png"]),
        erasedOwnerPaths: new Set(),
        now,
      }).kind,
    ).toBe("refused");
  });
});

describe("planImageBucketSweep beside an erased owner's deletions", () => {
  const now = new Date("2026-06-01T00:00:00Z");
  const file = (path: string, createdAt?: string) => ({
    path,
    name: path,
    createdAt: createdAt ? new Date(createdAt) : undefined,
  });
  const listed = [
    file("avatars/0190a000-0000-7000-8000-000000000001/cur.png", OLD),
    file("avatars/0190a000-0000-7000-8000-000000000002/old.png", OLD),
    file(
      "avatars/0190a000-0000-7000-8000-000000000005/fresh.png",
      "2026-05-31T23:55:00Z",
    ),
  ];

  it("plans the ordinary orphans over the objects that are not erased-owner deletions", () => {
    expect(
      planImageBucketSweep({
        bucket: "profile-images",
        listed,
        referenced: new Set([
          "avatars/0190a000-0000-7000-8000-000000000001/cur.png",
        ]),
        erasedOwnerPaths: new Set([
          "avatars/0190a000-0000-7000-8000-000000000005/fresh.png",
        ]),
        now,
      }),
    ).toEqual({
      kind: "delete",
      paths: ["avatars/0190a000-0000-7000-8000-000000000002/old.png"],
    });
  });

  it("refuses nothing when every listed object is an erased-owner deletion", () => {
    expect(
      planImageBucketSweep({
        bucket: "profile-images",
        listed: [
          file(
            "avatars/0190a000-0000-7000-8000-000000000005/fresh.png",
            "2026-05-31T23:55:00Z",
          ),
        ],
        referenced: new Set(),
        erasedOwnerPaths: new Set([
          "avatars/0190a000-0000-7000-8000-000000000005/fresh.png",
        ]),
        now,
      }),
    ).toEqual({ kind: "delete", paths: [] });
  });

  it("refuses the ordinary orphans when no row names anything, and never plans the erased owner's object", () => {
    expect(
      planImageBucketSweep({
        bucket: "profile-images",
        listed,
        referenced: new Set(),
        erasedOwnerPaths: new Set([
          "avatars/0190a000-0000-7000-8000-000000000005/fresh.png",
        ]),
        now,
      }),
    ).toEqual({
      kind: "refused",
      reason: expect.stringContaining("no row names any of its 2 objects"),
    });
  });
});

describe("reconcileDocumentStorage over an erased owner's unreferenced public files", () => {
  const C = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const G = "11111111-2222-4333-8444-555555555555";
  const minutesAgo = (m: number) =>
    new Date(Date.now() - m * 60_000).toISOString();
  const daysAgo = (d: number) =>
    new Date(Date.now() - d * 86_400_000).toISOString();
  const ownerReads = async (model: "user" | "expertProfile") =>
    (
      (await import("../../lib/prisma")) as unknown as {
        default: Record<typeof model, { findMany: Mock }>;
      }
    ).default[model].findMany.mock.calls.filter(
      ([args]) =>
        args?.where?.erasedAt !== undefined || args?.where?.user !== undefined,
    );
  /** Three avatars rows name, so the bucket is never refused for naming nothing. */
  function referencedAvatars(): Array<[string, string]> {
    const paths = [
      "0190a000-0000-7000-8000-000000000001",
      "0190a000-0000-7000-8000-000000000002",
      "0190a000-0000-7000-8000-000000000003",
    ].map((u) => `avatars/${u}/cur.png`);
    users.push(
      ...paths.map((p) => ({
        image: url("profile-images", p),
        profileDisplayImage: null,
      })),
    );
    return paths.map((p) => [p, OLD]);
  }

  it("deletes a minutes-old avatar copy a commit published before crashing, once its owner is erased", async () => {
    // The commit copied to a fresh key and the process exited before the column swap.
    const crashed = `avatars/0190a000-0000-7000-8000-000000000005/${G}.${C}.png`;
    bucketFiles["profile-images"] = [
      ...referencedAvatars(),
      [crashed, minutesAgo(5)],
    ];
    mockErasedUsers.set("0190a000-0000-7000-8000-000000000005", {});

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [crashed]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-images",
        deleted: 1,
        erasedOwnerDeleted: 1,
        refused: null,
      }),
    );
    // One read resolves every owner folder in the listing, with that owner's own columns.
    expect(await ownerReads("user")).toEqual([
      [
        {
          where: {
            id: {
              in: [
                "0190a000-0000-7000-8000-000000000001",
                "0190a000-0000-7000-8000-000000000002",
                "0190a000-0000-7000-8000-000000000003",
                "0190a000-0000-7000-8000-000000000005",
              ],
            },
            erasedAt: { not: null },
          },
          select: { id: true, image: true, profileDisplayImage: true },
        },
      ],
    ]);
  });

  it("deletes a minutes-old intro video and cover copy of an erased consultant", async () => {
    const intro = `intro/0190a000-0000-7000-8000-000000000008/${G}.${C}.mp4`;
    const cover = `covers/0190a000-0000-7000-8000-000000000008/${G}.${C}.png`;
    bucketFiles["profile-media"] = [
      ["covers/0190a000-0000-7000-8000-000000000006/cur.jpg", OLD],
      ["intro/0190a000-0000-7000-8000-000000000006/cur.mp4", OLD],
      ["covers/0190a000-0000-7000-8000-000000000007/cur.jpg", OLD],
      ["intro/0190a000-0000-7000-8000-000000000007/cur.mp4", OLD],
      [intro, minutesAgo(5)],
      [cover, minutesAgo(5)],
    ];
    expertProfiles.push(
      {
        coverImagePath: url(
          "profile-media",
          "covers/0190a000-0000-7000-8000-000000000006/cur.jpg",
        ),
        videoIntroPath: url(
          "profile-media",
          "intro/0190a000-0000-7000-8000-000000000006/cur.mp4",
        ),
      },
      {
        coverImagePath: url(
          "profile-media",
          "covers/0190a000-0000-7000-8000-000000000007/cur.jpg",
        ),
        videoIntroPath: url(
          "profile-media",
          "intro/0190a000-0000-7000-8000-000000000007/cur.mp4",
        ),
      },
    );
    mockErasedProfiles.set("0190a000-0000-7000-8000-000000000008", {});

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-media", [
      intro,
      cover,
    ]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-media",
        deleted: 2,
        erasedOwnerDeleted: 2,
        refused: null,
      }),
    );
    expect(await ownerReads("expertProfile")).toEqual([
      [
        {
          where: {
            id: {
              in: [
                "0190a000-0000-7000-8000-000000000006",
                "0190a000-0000-7000-8000-000000000007",
                "0190a000-0000-7000-8000-000000000008",
              ],
            },
            user: { erasedAt: { not: null } },
          },
          select: { id: true, coverImagePath: true, videoIntroPath: true },
        },
      ],
    ]);
  });

  it("keeps a live owner's orphan until it is 7 days old", async () => {
    bucketFiles["profile-images"] = [
      ...referencedAvatars(),
      [
        `avatars/0190a000-0000-7000-8000-000000000004/${G}.${C}.png`,
        minutesAgo(5),
      ],
      [
        `avatars/0190a000-0000-7000-8000-000000000004/${G}.${G}.png`,
        daysAgo(6),
      ],
      ["avatars/0190a000-0000-7000-8000-000000000004/old.png", daysAgo(8)],
    ];

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [
      "avatars/0190a000-0000-7000-8000-000000000004/old.png",
    ]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-images",
        deleted: 1,
        erasedOwnerDeleted: 0,
      }),
    );
  });

  it("keeps the 7-day wait for a folder whose owner it cannot resolve", async () => {
    bucketFiles["profile-images"] = [
      ...referencedAvatars(),
      // No user row answers for this id.
      [
        `avatars/0190a000-0000-7000-8000-000000000009/${G}.${C}.png`,
        minutesAgo(5),
      ],
      // Outside every owner's folder.
      ["stray.png", minutesAgo(5)],
      [
        `avatars/0190a000-0000-7000-8000-000000000005/nested/${G}.png`,
        minutesAgo(5),
      ],
    ];
    mockErasedUsers.set("0190a000-0000-7000-8000-000000000005", {});

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).not.toHaveBeenCalled();
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-images",
        deleted: 0,
        erasedOwnerDeleted: 0,
        refused: null,
      }),
    );
    expect(await ownerReads("user")).toEqual([
      [
        {
          where: {
            id: {
              in: [
                "0190a000-0000-7000-8000-000000000001",
                "0190a000-0000-7000-8000-000000000002",
                "0190a000-0000-7000-8000-000000000003",
                "0190a000-0000-7000-8000-000000000009",
              ],
            },
            erasedAt: { not: null },
          },
          select: { id: true, image: true, profileDisplayImage: true },
        },
      ],
    ]);
  });

  it.each([
    ["five minutes", minutesAgo(5)],
    ["eight days", daysAgo(8)],
  ])(
    "deletes the only file of a bucket when it is an erased owner's, %s old",
    async (_age, createdAt) => {
      const crashed = `avatars/0190a000-0000-7000-8000-000000000005/${G}.${C}.png`;
      bucketFiles["profile-images"] = [[crashed, createdAt]];
      mockErasedUsers.set("0190a000-0000-7000-8000-000000000005", {});

      const result = await reconcileDocumentStorage();

      expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
      expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [
        crashed,
      ]);
      expect(result.imageBuckets).toContainEqual(
        expect.objectContaining({
          bucket: "profile-images",
          listed: 1,
          referenced: 0,
          deleted: 1,
          erasedOwnerDeleted: 1,
          refused: null,
        }),
      );
      expect(mockReport).not.toHaveBeenCalled();
    },
  );

  it("deletes the erased owner's file and refuses the ordinary orphans when they are more than half, reporting the run once", async () => {
    const crashed = `avatars/0190a000-0000-7000-8000-000000000005/${G}.${C}.png`;
    bucketFiles["profile-images"] = [
      ["avatars/0190a000-0000-7000-8000-000000000001/cur.png", OLD],
      ["avatars/0190a000-0000-7000-8000-000000000002/old.png", OLD],
      ["avatars/0190a000-0000-7000-8000-000000000003/old.png", OLD],
      [crashed, minutesAgo(5)],
    ];
    users.push({
      image: url(
        "profile-images",
        "avatars/0190a000-0000-7000-8000-000000000001/cur.png",
      ),
      profileDisplayImage: null,
    });
    mockErasedUsers.set("0190a000-0000-7000-8000-000000000005", {});

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [crashed]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-images",
        deleted: 1,
        erasedOwnerDeleted: 1,
        refused: expect.stringContaining("2 of 3 objects look orphaned"),
      }),
    );
    expect(result.success).toBe(false);
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it("deletes only the erased owner's file in a bucket no row names", async () => {
    const crashed = `avatars/0190a000-0000-7000-8000-000000000005/${G}.${C}.png`;
    bucketFiles["profile-images"] = [
      [crashed, minutesAgo(5)],
      ["avatars/0190a000-0000-7000-8000-000000000002/old.png", OLD],
      ["display/0190a000-0000-7000-8000-000000000003/old.png", OLD],
    ];
    mockErasedUsers.set("0190a000-0000-7000-8000-000000000005", {});

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [crashed]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-images",
        deleted: 1,
        erasedOwnerDeleted: 1,
        refused: expect.stringContaining("no row names any of its 2 objects"),
      }),
    );
  });

  it("keeps an erased owner's objects that the owner's own columns still name, whatever the bucket-wide references say", async () => {
    const avatar = `avatars/0190a000-0000-7000-8000-000000000005/${G}.${C}.png`;
    const display = `display/0190a000-0000-7000-8000-000000000005/${G}.${C}.png`;
    const stray = `avatars/0190a000-0000-7000-8000-000000000005/${C}.${G}.png`;
    bucketFiles["profile-images"] = [
      ...referencedAvatars(),
      [avatar, minutesAgo(5)],
      [display, minutesAgo(5)],
      [stray, minutesAgo(5)],
    ];
    // Only the owner's own read names them; the bucket-wide read misses them.
    mockErasedUsers.set("0190a000-0000-7000-8000-000000000005", {
      image: url("profile-images", avatar),
      profileDisplayImage: url("profile-images", display),
    });

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [stray]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-images",
        deleted: 1,
        erasedOwnerDeleted: 1,
        refused: null,
      }),
    );
  });

  it("keeps an erased consultant's intro video its own row still names", async () => {
    const intro = `intro/0190a000-0000-7000-8000-000000000008/${G}.${C}.mp4`;
    const cover = `covers/0190a000-0000-7000-8000-000000000008/${G}.${C}.png`;
    bucketFiles["profile-media"] = [
      [intro, minutesAgo(5)],
      [cover, minutesAgo(5)],
    ];
    mockErasedProfiles.set("0190a000-0000-7000-8000-000000000008", {
      videoIntroPath: url("profile-media", intro),
    });

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-media", [cover]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-media",
        deleted: 1,
        erasedOwnerDeleted: 1,
      }),
    );
  });

  it("deletes no erased owner's object when the owner read fails, still sweeps the ordinary orphans, and says so", async () => {
    bucketFiles["profile-images"] = [
      ...referencedAvatars(),
      [
        `avatars/0190a000-0000-7000-8000-000000000005/${G}.${C}.png`,
        minutesAgo(5),
      ],
      ["avatars/0190a000-0000-7000-8000-000000000004/old.png", daysAgo(8)],
    ];
    mockErasedUsers.set("0190a000-0000-7000-8000-000000000005", {});
    mockOwnerRead.error = new Error("connection reset");

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [
      "avatars/0190a000-0000-7000-8000-000000000004/old.png",
    ]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-images",
        deleted: 1,
        erasedOwnerDeleted: 0,
        refused: expect.stringContaining("connection reset"),
      }),
    );
    expect(result.success).toBe(false);
    expect(mockReport).toHaveBeenCalledTimes(1);
  });
});

describe("resolveImageReferences", () => {
  it("counts a value it cannot parse into the bucket and matches nothing with it", () => {
    const refs = resolveImageReferences(SUPABASE, "profile-images", [
      url(
        "profile-images",
        "avatars/0190a000-0000-7000-8000-000000000001/a.png",
      ),
      "https://lh3.googleusercontent.com/a/photo",
      url("plan-images", "avatars/0190a000-0000-7000-8000-000000000001/b.png"),
    ]);
    expect([...refs.paths]).toEqual([
      "avatars/0190a000-0000-7000-8000-000000000001/a.png",
    ]);
    expect(refs.unparseable).toBe(2);
  });
});

describe("reconcileDocumentStorage over the public image buckets", () => {
  it("sweeps one orphan, refuses two guarded buckets, and reports the run once", async () => {
    const referenced = [
      "0190a000-0000-7000-8000-000000000001",
      "u4",
      "u5",
      "u6",
      "u7",
    ].map((u) => `avatars/${u}/cur.png`);
    bucketFiles["profile-images"] = [
      ...referenced.map((p): [string, string] => [p, OLD]),
      ["display/0190a000-0000-7000-8000-000000000001/cur.png", OLD],
      ["avatars/0190a000-0000-7000-8000-000000000002/young.png", YOUNG],
      ["avatars/0190a000-0000-7000-8000-000000000003/orphan.png", OLD],
    ];
    users.push(
      ...referenced.map((p) => ({
        image: url("profile-images", p),
        profileDisplayImage: null,
      })),
      {
        image: "https://lh3.googleusercontent.com/a/photo",
        profileDisplayImage: url(
          "profile-images",
          "display/0190a000-0000-7000-8000-000000000001/cur.png",
        ),
      },
      // Another project's URL for the orphan's path must not protect it.
      {
        image:
          "https://old.supabase.co/storage/v1/object/public/profile-images/avatars/0190a000-0000-7000-8000-000000000003/orphan.png",
        profileDisplayImage: null,
      },
    );
    bucketFiles["plan-images"] = [
      ["class-plans/p1/a.png", OLD],
      ["class-plans/p2/b.png", OLD],
    ];
    bucketFiles["organization-images"] = [
      ["logos/o1/a.png", OLD],
      ["logos/o2/b.png", OLD],
      ["banners/o3/c.png", OLD],
    ];
    orgProfiles.push({
      logo: url("organization-images", "logos/o1/a.png"),
      bannerImage: null,
    });

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-images", [
      "avatars/0190a000-0000-7000-8000-000000000003/orphan.png",
    ]);
    expect(result.imageBuckets).toEqual([
      expect.objectContaining({
        bucket: "profile-images",
        listed: 8,
        referenced: 6,
        unparseableReferences: 2,
        deleted: 1,
        refused: null,
      }),
      expect.objectContaining({
        bucket: "profile-media",
        listed: 0,
        deleted: 0,
        refused: null,
      }),
      expect.objectContaining({
        bucket: "plan-images",
        listed: 2,
        referenced: 0,
        deleted: 0,
        refused: expect.stringContaining("no row names"),
      }),
      expect.objectContaining({
        bucket: "organization-images",
        listed: 3,
        deleted: 0,
        refused: expect.stringContaining("more than half"),
      }),
    ]);
    expect(result.errors).toHaveLength(2);
    expect(result.success).toBe(false);
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it("treats an image bucket nothing has created yet as empty", async () => {
    missingBuckets.add("profile-media");

    const result = await reconcileDocumentStorage();

    expect(result.imageBuckets).toContainEqual({
      bucket: "profile-media",
      listed: 0,
      referenced: 0,
      unparseableReferences: 0,
      deleted: 0,
      erasedOwnerDeleted: 0,
      refused: null,
    });
    expect(result.success).toBe(true);
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("still refuses an image bucket whose listing is not permitted", async () => {
    listingErrors["profile-media"] = Object.assign(
      new Error("new row violates row-level security policy"),
      { status: 403, statusCode: "403" },
    );

    const result = await reconcileDocumentStorage();

    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-media",
        deleted: 0,
        refused: expect.stringContaining("row-level security"),
      }),
    );
    expect(result.success).toBe(false);
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it("deletes nothing in a bucket whose removal is not confirmed, and says so", async () => {
    bucketFiles["profile-images"] = [
      ["avatars/0190a000-0000-7000-8000-000000000001/cur.png", OLD],
      ["avatars/u4/cur.png", OLD],
      ["avatars/0190a000-0000-7000-8000-000000000003/orphan.png", OLD],
    ];
    users.push(
      {
        image: url(
          "profile-images",
          "avatars/0190a000-0000-7000-8000-000000000001/cur.png",
        ),
        profileDisplayImage: null,
      },
      {
        image: url("profile-images", "avatars/u4/cur.png"),
        profileDisplayImage: null,
      },
    );
    mockRemoveObjects.mockResolvedValueOnce(false);

    const result = await reconcileDocumentStorage();

    const profile = result.imageBuckets.find(
      (b) => b.bucket === "profile-images",
    );
    expect(profile).toMatchObject({ deleted: 0, refused: expect.any(String) });
    expect(mockReport).toHaveBeenCalledTimes(1);
  });
});

describe("reconcileDocumentStorage over profile-media", () => {
  it("keeps the cover images and intro videos rows name and deletes an old unreferenced one", async () => {
    bucketFiles["profile-media"] = [
      ["covers/0190a000-0000-7000-8000-000000000006/cur.jpg", OLD],
      ["intro/0190a000-0000-7000-8000-000000000006/cur.mp4", OLD],
      ["covers/0190a000-0000-7000-8000-000000000007/cur.png", OLD],
      ["intro/0190a000-0000-7000-8000-000000000007/cur.mp4", OLD],
      ["intro/0190a000-0000-7000-8000-000000000006/replaced.mp4", OLD],
      ["intro/cp3/uncommitted.mp4", YOUNG],
    ];
    expertProfiles.push(
      {
        coverImagePath: url(
          "profile-media",
          "covers/0190a000-0000-7000-8000-000000000006/cur.jpg",
        ),
        videoIntroPath: url(
          "profile-media",
          "intro/0190a000-0000-7000-8000-000000000006/cur.mp4",
        ),
      },
      {
        coverImagePath: url(
          "profile-media",
          "covers/0190a000-0000-7000-8000-000000000007/cur.png",
        ),
        videoIntroPath: url(
          "profile-media",
          "intro/0190a000-0000-7000-8000-000000000007/cur.mp4",
        ),
      },
    );

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-media", [
      "intro/0190a000-0000-7000-8000-000000000006/replaced.mp4",
    ]);
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-media",
        listed: 6,
        referenced: 4,
        deleted: 1,
        refused: null,
      }),
    );
  });

  it("deletes nothing when no row names any of its objects", async () => {
    bucketFiles["profile-media"] = [
      ["covers/0190a000-0000-7000-8000-000000000006/a.jpg", OLD],
      ["intro/0190a000-0000-7000-8000-000000000006/a.mp4", OLD],
    ];
    const result = await reconcileDocumentStorage();
    expect(mockRemoveObjects).not.toHaveBeenCalled();
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-media",
        refused: expect.stringContaining("no row names"),
      }),
    );
  });

  it("deletes nothing when more than half the bucket looks orphaned", async () => {
    bucketFiles["profile-media"] = [
      ["covers/0190a000-0000-7000-8000-000000000006/cur.jpg", OLD],
      ["intro/0190a000-0000-7000-8000-000000000006/old1.mp4", OLD],
      ["intro/0190a000-0000-7000-8000-000000000006/old2.mp4", OLD],
    ];
    expertProfiles.push({
      coverImagePath: url(
        "profile-media",
        "covers/0190a000-0000-7000-8000-000000000006/cur.jpg",
      ),
      videoIntroPath: null,
    });
    const result = await reconcileDocumentStorage();
    expect(mockRemoveObjects).not.toHaveBeenCalled();
    expect(result.imageBuckets).toContainEqual(
      expect.objectContaining({
        bucket: "profile-media",
        refused: expect.stringContaining("more than half"),
      }),
    );
  });
});

describe("planStagingSweep", () => {
  const now = new Date("2026-06-02T00:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const file = (path: string, createdAt?: Date) => ({
    path,
    name: path,
    createdAt,
  });

  it("deletes only staged objects older than 24 hours", () => {
    expect(
      planStagingSweep(
        [
          file(
            "profile-images/avatars/0190a000-0000-7000-8000-000000000001/old.png",
            hoursAgo(25),
          ),
          file("plan-images/class-plans/p1/young.png", hoursAgo(23)),
          file("organization-images/logos/o1/undated.png"),
        ],
        now,
        10,
      ),
    ).toEqual([
      "profile-images/avatars/0190a000-0000-7000-8000-000000000001/old.png",
    ]);
  });

  it("caps the deletions of one run", () => {
    const listed = [1, 2, 3].map((i) =>
      file(`profile-images/avatars/u${i}/a.png`, hoursAgo(48)),
    );
    expect(planStagingSweep(listed, now, 2)).toHaveLength(2);
  });
});

describe("reconcileDocumentStorage over upload-staging", () => {
  it("deletes only staged objects older than 24 hours, with no reference lookup", async () => {
    bucketFiles["upload-staging"] = [
      [
        "profile-images/avatars/0190a000-0000-7000-8000-000000000001/stale.png",
        OLD,
      ],
      ["plan-images/class-plans/p1/fresh.png", YOUNG],
    ];

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("upload-staging", [
      "profile-images/avatars/0190a000-0000-7000-8000-000000000001/stale.png",
    ]);
    expect(result.uploadStaging).toEqual({
      listed: 2,
      deleted: 1,
      refused: null,
    });
    expect(result.success).toBe(true);
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("deletes a stale staged intro video and cover, and keeps a young staged video", async () => {
    bucketFiles["upload-staging"] = [
      [
        "profile-media/intro/0190a000-0000-7000-8000-000000000006/stale.mp4",
        OLD,
      ],
      [
        "profile-media/covers/0190a000-0000-7000-8000-000000000006/stale.png",
        OLD,
      ],
      [
        "profile-media/intro/0190a000-0000-7000-8000-000000000007/fresh.mp4",
        YOUNG,
      ],
    ];

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("upload-staging", [
      "profile-media/intro/0190a000-0000-7000-8000-000000000006/stale.mp4",
      "profile-media/covers/0190a000-0000-7000-8000-000000000006/stale.png",
    ]);
    expect(result.uploadStaging).toEqual({
      listed: 3,
      deleted: 2,
      refused: null,
    });
  });

  it("reports a staging delete Storage did not confirm once per run", async () => {
    bucketFiles["upload-staging"] = [
      [
        "profile-images/avatars/0190a000-0000-7000-8000-000000000001/a.png",
        OLD,
      ],
      [
        "profile-images/avatars/0190a000-0000-7000-8000-000000000002/b.png",
        OLD,
      ],
    ];
    mockRemoveObjects.mockResolvedValueOnce(false);

    const result = await reconcileDocumentStorage();

    expect(result.uploadStaging).toMatchObject({
      deleted: 0,
      refused: expect.any(String),
    });
    expect(result.success).toBe(false);
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith(
      expect.stringContaining("staging"),
      expect.anything(),
    );
  });

  it("walks the staged document folders and deletes their stale objects as it does images", async () => {
    bucketTrees["upload-staging"] = {
      "": [
        { name: "documents", folder: true },
        { name: "profile-images", folder: true },
      ],
      documents: [
        { name: "verification", folder: true },
        { name: "appointments", folder: true },
      ],
      "documents/verification": [
        { name: "0190a000-0000-7000-8000-000000000001", folder: true },
      ],
      "documents/verification/0190a000-0000-7000-8000-000000000001": [
        { name: "11111111-2222-4333-8444-555555555555.pdf", created_at: OLD },
        { name: "22222222-2222-4333-8444-555555555555.pdf", created_at: YOUNG },
      ],
      "documents/appointments": [{ name: "apt-1", folder: true }],
      "documents/appointments/apt-1": [{ name: "consultee-p1", folder: true }],
      "documents/appointments/apt-1/consultee-p1": [
        { name: "33333333-2222-4333-8444-555555555555.pdf", created_at: OLD },
      ],
      "profile-images": [{ name: "avatars", folder: true }],
      "profile-images/avatars": [
        { name: "44444444-2222-4333-8444-555555555555.png", created_at: OLD },
      ],
    };
    try {
      const result = await reconcileDocumentStorage();
      expect(mockRemoveObjects).toHaveBeenCalledWith("upload-staging", [
        "documents/verification/0190a000-0000-7000-8000-000000000001/11111111-2222-4333-8444-555555555555.pdf",
        "documents/appointments/apt-1/consultee-p1/33333333-2222-4333-8444-555555555555.pdf",
        "profile-images/avatars/44444444-2222-4333-8444-555555555555.png",
      ]);
      expect(result.uploadStaging).toEqual({
        listed: 4,
        deleted: 3,
        refused: null,
      });
    } finally {
      delete bucketTrees["upload-staging"];
    }
  });

  it("deletes erased owners' late staged uploads once older than 24 hours, however many owners, and reads no user to do it", async () => {
    // Forty erased owners, each with a late PUT into every folder erasure purges.
    const late = Array.from({ length: 40 }, (_, i) => [
      `profile-images/avatars/u${i}/11111111-2222-4333-8444-555555555555.png`,
      `profile-media/intro/cp${i}/11111111-2222-4333-8444-555555555555.mp4`,
      `documents/verification/u${i}/11111111-2222-4333-8444-555555555555.pdf`,
      `documents/plans/class-plans/p${i}/11111111-2222-4333-8444-555555555555.pdf`,
    ]).flat();
    bucketFiles["upload-staging"] = [
      ...late.map((path): [string, string] => [path, OLD]),
      ["profile-images/avatars/u99/fresh.png", YOUNG],
    ];

    const result = await reconcileDocumentStorage();

    const removed = mockRemoveObjects.mock.calls
      .filter(([bucket]) => bucket === "upload-staging")
      .flatMap(([, paths]) => paths as string[]);
    expect(removed.sort()).toEqual([...late].sort());
    expect(result.uploadStaging).toEqual({
      listed: late.length + 1,
      deleted: late.length,
      refused: null,
    });
    expect(result).not.toHaveProperty("erasureRepurge");
    const userReads = (
      (await import("../../lib/prisma")) as unknown as {
        default: { user: { findMany: Mock } };
      }
    ).default.user.findMany.mock.calls;
    expect(
      userReads.filter(([args]) => args?.where?.erasedAt !== undefined),
    ).toEqual([]);
  });

  it("treats a staging bucket nothing has created yet as empty", async () => {
    missingBuckets.add("upload-staging");

    const result = await reconcileDocumentStorage();

    expect(result.uploadStaging).toEqual({
      listed: 0,
      deleted: 0,
      refused: null,
    });
    expect(result.success).toBe(true);
    expect(mockReport).not.toHaveBeenCalled();
  });
});
