/**
 * @jest-environment node
 */

/**
 * The public image buckets' orphan sweep in `reconcile-document-storage`:
 * an object is deleted only when no row names it and it is older than 7 days,
 * and a bucket whose references resolve to nothing, or a run that would delete
 * more than half of a bucket, deletes nothing there. Staged uploads older than
 * 24 hours are deleted without a reference lookup.
 */

const SUPABASE = "https://proj.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";

const OLD = "2020-01-01T00:00:00Z";
const YOUNG = new Date().toISOString();
const bucketFiles: Record<string, Array<[string, string]>> = {};
const missingBuckets = new Set<string>();
// Nested listings: `bucket` -> folder path -> entries; a folder entry has no metadata.
const bucketTrees: Record<
  string,
  Record<string, Array<{ name: string; created_at?: string; folder?: true }>>
> = {};

jest.mock("@supabase/supabase-js", () => ({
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
              : {
                  data: path
                    ? []
                    : (bucketFiles[bucket] ?? []).map(([name, created_at]) => ({
                        name,
                        metadata: {},
                        created_at,
                      })),
                  error: null,
                },
        remove: jest.fn(async () => ({ data: [], error: null })),
      }),
    },
  }),
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
  LONG_JOB_TTL_MS: 1,
}));
const mockReport = jest.fn();
jest.mock("../../lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReport(...a),
}));
const mockRemoveObjects = jest.fn(async (..._a: unknown[]) => true);
jest.mock("../../lib/supabase-storage-core", () => ({
  removeObjects: (...a: unknown[]) => mockRemoveObjects(...a),
}));

const url = (bucket: string, path: string) =>
  `${SUPABASE}/storage/v1/object/public/${bucket}/${path}`;
const users: Array<{
  image: string | null;
  profileDisplayImage: string | null;
}> = [];
const orgProfiles: Array<{ logo: string | null; bannerImage: string | null }> =
  [];
const consultantProfiles: Array<{
  coverImagePath: string | null;
  videoIntroPath: string | null;
}> = [];
jest.mock("../../lib/prisma", () => {
  const none = { findMany: jest.fn(async () => []) };
  return {
    __esModule: true,
    default: {
      appointmentDocument: {
        findMany: jest.fn(async () => []),
        updateMany: jest.fn(),
      },
      planMaterial: none,
      profileVerificationDocument: none,
      supportCaseAttachment: none,
      // The image owners.
      user: {
        findMany: jest.fn(
          async (_args?: { where?: { erasedAt?: unknown } }) => users,
        ),
      },
      classPlan: none,
      webinarPlan: none,
      consultationPlan: none,
      subscriptionPlan: none,
      digitalProduct: none,
      orgBrandingProfile: { findMany: jest.fn(async () => orgProfiles) },
      consultantProfile: {
        findMany: jest.fn(async () => consultantProfiles),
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
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  for (const key of Object.keys(bucketFiles)) delete bucketFiles[key];
  missingBuckets.clear();
  users.length = 0;
  orgProfiles.length = 0;
  consultantProfiles.length = 0;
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
        now,
      }).kind,
    ).toBe("refused");
  });
});

describe("resolveImageReferences", () => {
  it("counts a value it cannot parse into the bucket and matches nothing with it", () => {
    const refs = resolveImageReferences(SUPABASE, "profile-images", [
      url("profile-images", "avatars/u1/a.png"),
      "https://lh3.googleusercontent.com/a/photo",
      url("plan-images", "avatars/u1/b.png"),
    ]);
    expect([...refs.paths]).toEqual(["avatars/u1/a.png"]);
    expect(refs.unparseable).toBe(2);
  });
});

describe("reconcileDocumentStorage over the public image buckets", () => {
  it("sweeps one orphan, refuses two guarded buckets, and reports the run once", async () => {
    const referenced = ["u1", "u4", "u5", "u6", "u7"].map(
      (u) => `avatars/${u}/cur.png`,
    );
    bucketFiles["profile-images"] = [
      ...referenced.map((p): [string, string] => [p, OLD]),
      ["display/u1/cur.png", OLD],
      ["avatars/u2/young.png", YOUNG],
      ["avatars/u3/orphan.png", OLD],
    ];
    users.push(
      ...referenced.map((p) => ({
        image: url("profile-images", p),
        profileDisplayImage: null,
      })),
      {
        image: "https://lh3.googleusercontent.com/a/photo",
        profileDisplayImage: url("profile-images", "display/u1/cur.png"),
      },
      // Another project's URL for the orphan's path must not protect it.
      {
        image:
          "https://old.supabase.co/storage/v1/object/public/profile-images/avatars/u3/orphan.png",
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
      "avatars/u3/orphan.png",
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

  it("deletes nothing in a bucket whose removal is not confirmed, and says so", async () => {
    bucketFiles["profile-images"] = [
      ["avatars/u1/cur.png", OLD],
      ["avatars/u4/cur.png", OLD],
      ["avatars/u3/orphan.png", OLD],
    ];
    users.push(
      {
        image: url("profile-images", "avatars/u1/cur.png"),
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
      ["covers/cp1/cur.jpg", OLD],
      ["intro/cp1/cur.mp4", OLD],
      ["covers/cp2/cur.png", OLD],
      ["intro/cp2/cur.mp4", OLD],
      ["intro/cp1/replaced.mp4", OLD],
      ["intro/cp3/uncommitted.mp4", YOUNG],
    ];
    consultantProfiles.push(
      {
        coverImagePath: url("profile-media", "covers/cp1/cur.jpg"),
        videoIntroPath: url("profile-media", "intro/cp1/cur.mp4"),
      },
      {
        coverImagePath: url("profile-media", "covers/cp2/cur.png"),
        videoIntroPath: url("profile-media", "intro/cp2/cur.mp4"),
      },
    );

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("profile-media", [
      "intro/cp1/replaced.mp4",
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
      ["covers/cp1/a.jpg", OLD],
      ["intro/cp1/a.mp4", OLD],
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
      ["covers/cp1/cur.jpg", OLD],
      ["intro/cp1/old1.mp4", OLD],
      ["intro/cp1/old2.mp4", OLD],
    ];
    consultantProfiles.push({
      coverImagePath: url("profile-media", "covers/cp1/cur.jpg"),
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
          file("profile-images/avatars/u1/old.png", hoursAgo(25)),
          file("plan-images/class-plans/p1/young.png", hoursAgo(23)),
          file("organization-images/logos/o1/undated.png"),
        ],
        now,
        10,
      ),
    ).toEqual(["profile-images/avatars/u1/old.png"]);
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
      ["profile-images/avatars/u1/stale.png", OLD],
      ["plan-images/class-plans/p1/fresh.png", YOUNG],
    ];

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("upload-staging", [
      "profile-images/avatars/u1/stale.png",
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
      ["profile-media/intro/cp1/stale.mp4", OLD],
      ["profile-media/covers/cp1/stale.png", OLD],
      ["profile-media/intro/cp2/fresh.mp4", YOUNG],
    ];

    const result = await reconcileDocumentStorage();

    expect(mockRemoveObjects).toHaveBeenCalledTimes(1);
    expect(mockRemoveObjects).toHaveBeenCalledWith("upload-staging", [
      "profile-media/intro/cp1/stale.mp4",
      "profile-media/covers/cp1/stale.png",
    ]);
    expect(result.uploadStaging).toEqual({
      listed: 3,
      deleted: 2,
      refused: null,
    });
  });

  it("reports a staging delete Storage did not confirm once per run", async () => {
    bucketFiles["upload-staging"] = [
      ["profile-images/avatars/u1/a.png", OLD],
      ["profile-images/avatars/u2/b.png", OLD],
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
      "documents/verification": [{ name: "u1", folder: true }],
      "documents/verification/u1": [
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
        "documents/verification/u1/11111111-2222-4333-8444-555555555555.pdf",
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
    const userReads = jest.requireMock<{
      default: { user: { findMany: jest.Mock } };
    }>("../../lib/prisma").default.user.findMany.mock.calls;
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
