/**
 * @vitest-environment node
 */

// Erasure deletes every file a user's profile names: the columns and rows go
// on the scrub transaction, the objects after commit through removeObjects,
// and a retry deletes by the owner's folders once the columns are gone.
import { beforeEach, describe, expect, it, vi } from "vitest";
const SUPABASE_URL = "https://test.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;

const events: string[] = vi.hoisted(() => []);
let inTx = false;

// The in-memory store standing in for Supabase Storage: bucket → object paths.
const store = vi.hoisted(() => new Map<string, Set<string>>());
/** A bucket's listing error, as Supabase answers it. */
const listErrors = vi.hoisted(() => new Map<string, string>());
const storage = vi.hoisted(() => ({
  failRemove: false,
  /** Runs before each page is read, as another writer could between two requests. */
  beforePage: null as
    null | ((bucket: string, folder: string, offset: number) => void),
  list: vi.fn(
    async (
      bucket: string,
      folder: string,
      page: { limit?: number; offset?: number } = {},
    ) => {
      events.push(`storage:list:${bucket}`);
      const listError = listErrors.get(bucket);
      if (listError) return { data: null, error: new Error(listError) };
      const offset = page.offset ?? 0;
      storage.beforePage?.(bucket, folder, offset);
      // As Supabase lists: objects directly in the folder, and each sub-folder once with a null id, by name.
      const entries = new Map<string, { id: string | null; name: string }>();
      for (const p of store.get(bucket) ?? []) {
        if (!p.startsWith(`${folder}/`)) continue;
        const [name, ...rest] = p.slice(folder.length + 1).split("/");
        entries.set(name, { id: rest.length > 0 ? null : name, name });
      }
      const sorted = [...entries.values()].sort((a, b) =>
        a.name.localeCompare(b.name, "en"),
      );
      return {
        data: sorted.slice(offset, offset + (page.limit ?? 100)),
        error: null,
      };
    },
  ),
  remove: vi.fn(async (bucket: string, paths: string[]) => {
    events.push(`storage:remove:${bucket}`);
    if (storage.failRemove) return false;
    for (const p of paths) store.get(bucket)?.delete(p);
    return true;
  }),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(function () {
    return {
      storage: {
        from: () => {
          throw new Error("Supabase reached in a test");
        },
      },
    };
  }),
}));
vi.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  adminStorage: () => ({
    from: (bucket: string) => ({
      list: (folder: string, page?: { limit?: number; offset?: number }) =>
        storage.list(bucket, folder, page),
    }),
  }),
  removeObjects: (bucket: string, paths: string[]) =>
    storage.remove(bucket, paths),
  deleteAsset: vi.fn(async () => {
    throw new Error("deleteAsset reached in a test");
  }),
  ensureBucketExists: vi.fn(async () => true),
}));
// Every R2 call rejects: nothing in these scenarios may reach R2.
vi.mock("../../lib/storage/r2-client", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/storage/r2-client")
  >("../../lib/storage/r2-client");
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" && !name.endsWith("Error")
        ? vi.fn(async () => {
            throw new Error(`R2 ${name} reached in a test`);
          })
        : value,
    ]),
  );
});
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));
// These legs have their own suite, on Postgres.
vi.mock("../../lib/compliance/erasure/own-words", () => ({
  clearBookingWords: vi.fn(async () => []),
  scrubUnbookedWordsTx: vi.fn(),
  scrubUnbookedPlansTx: vi.fn(),
}));
vi.mock("../../lib/compliance/erasure/tax-and-referral", () => ({
  scrubTaxIdentityTx: vi.fn(),
  retireReferralCodeTx: vi.fn(),
}));
vi.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: vi.fn(),
}));
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
vi.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: vi.fn(async () => []),
}));
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  deleteRazorpayCustomerTokens: vi.fn(async () => 0),
  eraseRazorpayCustomerPii: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: () => ({}),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: vi.fn(async () => true),
}));
vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
  validateNovuConfig: () => {},
}));

import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { publicObjectUrl } from "@/lib/storage/public-object-url";

type Call = {
  client: string;
  inTx: boolean;
  model: string;
  method: string;
  args: unknown[];
};
const calls: Call[] = [];
type Impl = Record<string, Record<string, (...args: never[]) => unknown>>;

/** A client whose every model method is recorded; unmocked reads answer empty. */
function client(name: string, impl: Impl, extra: Record<string, unknown> = {}) {
  return new Proxy(extra, {
    get: (target, model: string) =>
      target[model] ??
      new Proxy(
        {},
        {
          get:
            (_, method: string) =>
            async (...args: never[]) => {
              calls.push({ client: name, inTx, model, method, args });
              const fn = impl[model]?.[method];
              if (fn) return fn(...args);
              if (method === "findMany" || method.endsWith("AndReturn")) {
                return [];
              }
              if (method === "findFirst" || method === "findUnique") {
                return null;
              }
              return { count: 0 };
            },
        },
      ),
  });
}

const USER = "u1";
const PROFILE = "cp1";
const avatar = `avatars/${USER}/a1.webp`;
const display = `display/${USER}/d1.webp`;
const cover = `covers/${PROFILE}/c1.jpg`;
const intro = `intro/${PROFILE}/i1.mp4`;
const certificate = `certifications/${USER}/cert.pdf`;
const verification = `verification/${USER}/id.pdf`;
const material = `plans/consultation-plans/plan-1/handout.pdf`;
const url = (bucket: string, path: string) =>
  publicObjectUrl(SUPABASE_URL, bucket, path);

// Rows the scrub reads; deletes and nulling empty them, as Postgres would.
let rows: {
  image: string | null;
  profileDisplayImage: string | null;
  erasedAt: Date | null;
  profile: { coverImagePath: string | null; videoIntroPath: string | null };
  certificates: { fileStoragePath: string }[];
  verificationDocuments: { id: string; storagePath: string }[];
  materials: { id: string; storagePath: string }[];
  /** The bookings where the user is the learner. */
  bookings: string[];
};

function reset() {
  rows = {
    image: url("profile-images", avatar),
    profileDisplayImage: url("profile-images", display),
    erasedAt: null,
    profile: {
      coverImagePath: url("profile-media", cover),
      videoIntroPath: url("profile-media", intro),
    },
    certificates: [{ fileStoragePath: certificate }],
    verificationDocuments: [{ id: "vd1", storagePath: verification }],
    materials: [{ id: "m1", storagePath: material }],
    bookings: [],
  };
  store.clear();
  store.set(
    "profile-images",
    new Set([avatar, display, `avatars/${USER}/orphan.webp`]),
  );
  store.set("profile-media", new Set([cover, intro]));
  store.set("documents", new Set([certificate, verification, material]));
  storage.failRemove = false;
}

const fileModels: Impl = {
  appointment: {
    // The host's read is the one that goes through an expert profile.
    findMany: ({ where }: { where: unknown }) =>
      JSON.stringify(where).includes("expertProfile")
        ? []
        : rows.bookings.map((id) => ({ id })),
  },
  expertProfile: {
    findUnique: () => ({ id: PROFILE, ...rows.profile }),
    updateMany: () => {
      rows.profile = { coverImagePath: null, videoIntroPath: null };
      return { count: 1 };
    },
  },
  certification: {
    findMany: () => rows.certificates,
    deleteMany: () => {
      rows.certificates = [];
      return { count: 1 };
    },
  },
  profileVerificationDocument: {
    findMany: () => rows.verificationDocuments,
    deleteMany: () => {
      rows.verificationDocuments = [];
      return { count: 1 };
    },
  },
  consultationPlan: { findMany: () => [{ id: "plan-1" }] },
  planMaterial: {
    findMany: () => rows.materials,
    deleteMany: () => {
      rows.materials = [];
      return { count: 1 };
    },
  },
};

const tx = client("tx", fileModels, { $queryRaw: async () => [] });
const db = client(
  "db",
  {
    ...fileModels,
    user: {
      findUnique: () => ({
        id: USER,
        email: "user@example.com",
        erasedAt: rows.erasedAt,
        pseudonymousId: rows.erasedAt ? "pseudo" : null,
        razorpayCustomerId: null,
        image: rows.image,
        profileDisplayImage: rows.profileDisplayImage,
      }),
    },
  },
  {
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) => {
      events.push("tx:begin");
      inTx = true;
      try {
        return await fn(tx);
      } finally {
        inTx = false;
        events.push("tx:commit");
      }
    }),
  },
);

const removed = (bucket: string) =>
  storage.remove.mock.calls
    .filter(([b]) => b === bucket)
    .flatMap(([, paths]) => paths);

beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  calls.length = 0;
  reset();
});

describe("scrubUser and the files a profile names", () => {
  it("nulls the display image with the avatar, and the cover and intro video columns, and deletes the certificates, on the scrub transaction", async () => {
    await scrubUser(db as never, USER);

    const userUpdate = calls.find(
      (c) => c.model === "user" && c.method === "update",
    );
    expect(userUpdate?.client).toBe("tx");
    expect(userUpdate?.args[0]).toMatchObject({
      data: { image: null, profileDisplayImage: null },
    });
    expect(calls).toContainEqual({
      inTx: true,
      client: "tx",
      model: "expertProfile",
      method: "updateMany",
      args: [
        {
          where: { id: PROFILE },
          data: {
            coverImagePath: null,
            videoIntroPath: null,
            videoIntroDurationSeconds: null,
          },
        },
      ],
    });
    expect(calls).toContainEqual(
      expect.objectContaining({
        client: "tx",
        model: "certification",
        method: "deleteMany",
        args: [{ where: { userId: USER } }],
      }),
    );
  });

  it("deletes the verification document rows and the departing plan's material rows on the transaction", async () => {
    await scrubUser(db as never, USER);

    expect(calls).toContainEqual({
      inTx: true,
      client: "tx",
      model: "profileVerificationDocument",
      method: "deleteMany",
      args: [{ where: { id: { in: ["vd1"] } } }],
    });
    expect(calls).toContainEqual({
      inTx: true,
      client: "tx",
      model: "planMaterial",
      method: "deleteMany",
      args: [{ where: { id: { in: ["m1"] } } }],
    });
    // Only a personal plan with no co-host and no entitled learner departs.
    const planRead = calls.find(
      (c) => c.client === "tx" && c.model === "webinarPlan",
    );
    expect(planRead?.args[0]).toMatchObject({
      where: {
        expertProfile: { userId: USER },
        organizationId: null,
        collaborators: { none: { status: { in: ["PENDING", "ACCEPTED"] } } },
        webinars: { none: expect.anything() },
      },
    });
    const materialRead = calls.find(
      (c) => c.client === "tx" && c.model === "planMaterial",
    );
    expect(materialRead?.args[0]).toMatchObject({
      where: {
        organizationId: null,
        OR: expect.arrayContaining([
          { consultationPlanId: { in: ["plan-1"] } },
          { webinarPlanId: { in: [] } },
        ]),
      },
    });
  });

  it("marks the expert profile deleted before the booking gate reads, so an unpaid sale cannot slip past both the gate and the departing-plan read", async () => {
    await scrubUser(db as never, USER);

    const inTx = calls.filter((c) => c.client === "tx");
    const marked = inTx.findIndex(
      (c) =>
        c.model === "expertProfile" &&
        c.method === "updateMany" &&
        JSON.stringify(c.args).includes('"deletedAt"'),
    );
    const gate = inTx.findIndex(
      (c) => c.model === "expertProfile" && c.method === "findFirst",
    );
    const planRead = inTx.findIndex((c) => c.model === "consultationPlan");
    expect(marked).toBeGreaterThan(-1);
    expect(marked).toBeLessThan(gate);
    expect(gate).toBeLessThan(planRead);
  });

  it("deletes every object after commit through removeObjects, folder contents included", async () => {
    const result = await scrubUser(db as never, USER);

    expect(result.vendorFailures).toEqual([]);
    expect(removed("profile-images").sort()).toEqual(
      [avatar, display, `avatars/${USER}/orphan.webp`].sort(),
    );
    expect(removed("profile-media").sort()).toEqual([cover, intro].sort());
    expect(removed("documents").sort()).toEqual(
      [certificate, verification, material].sort(),
    );
    expect([...store.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("runs the new steps on the transaction client only, and every storage call after commit", async () => {
    await scrubUser(db as never, USER);

    const fileModelNames = Object.keys(fileModels);
    // Nothing reaches the global client while the transaction is open.
    expect(calls.filter((c) => c.client === "db" && c.inTx)).toEqual([]);
    // Every file-model write goes through the transaction client, except taking covers down, which each purge pass repeats.
    expect(
      calls.filter(
        (c) =>
          fileModelNames.includes(c.model) &&
          !c.method.startsWith("find") &&
          c.method !== "updateManyAndReturn" &&
          c.client !== "tx",
      ),
    ).toEqual([]);
    const commit = events.indexOf("tx:commit");
    const firstStorage = events.findIndex((e) => e.startsWith("storage:"));
    expect(firstStorage).toBeGreaterThan(commit);
  });

  it("skips an external avatar URL, which names no object", async () => {
    rows.image = "https://lh3.googleusercontent.com/a/photo=s96-c";
    store.get("profile-images")?.delete(avatar);
    store.get("profile-images")?.delete(`avatars/${USER}/orphan.webp`);

    await scrubUser(db as never, USER);

    const paths = storage.remove.mock.calls.flatMap(([, p]) => p);
    expect(paths).toEqual(expect.arrayContaining([display]));
    expect(paths.some((p) => p.includes("http") || p.includes("google"))).toBe(
      false,
    );
  });

  it("reports a storage delete it cannot confirm as an erasure failure, once, so the erasure stays retryable", async () => {
    storage.failRemove = true;

    const result = await scrubUser(db as never, USER);

    expect(result.scrubbed).toBe(true);
    expect(result.vendorFailures).toEqual([
      "profile_files:profile-images: objects not confirmed deleted — re-run required",
      "profile_files:profile-media: objects not confirmed deleted — re-run required",
      "profile_files:documents: objects not confirmed deleted — re-run required",
    ]);
    expect(
      reportSentryError.mock.calls.filter(
        ([, opts]) =>
          (opts as { op?: string }).op === "scrubUser.purgeProfileFiles",
      ),
    ).toHaveLength(1);
  });

  it("deletes an uncommitted upload inside a certification's own folder, and a file in the earlier flat layout", async () => {
    const uncommitted = `certifications/${USER}/cert-9/upload.pdf`;
    store.get("documents")?.add(uncommitted);

    const result = await scrubUser(db as never, USER);

    expect(result.vendorFailures).toEqual([]);
    expect(removed("documents").sort()).toEqual(
      [certificate, uncommitted, verification, material].sort(),
    );
    expect(store.get("documents")?.size).toBe(0);
  });

  it("deletes the owner's staged uploads under each public folder it purges, and no one else's", async () => {
    const staged = [
      `profile-images/avatars/${USER}/s1.webp`,
      `profile-images/display/${USER}/s2.webp`,
      `profile-media/covers/${PROFILE}/s3.jpg`,
      `profile-media/intro/${PROFILE}/s4.mp4`,
    ];
    const others = [
      `profile-images/avatars/u2/s5.webp`,
      `plan-images/x/s6.jpg`,
    ];
    store.set("upload-staging", new Set([...staged, ...others]));

    const result = await scrubUser(db as never, USER);

    expect(result.vendorFailures).toEqual([]);
    expect(removed("upload-staging").sort()).toEqual([...staged].sort());
    expect([...(store.get("upload-staging") ?? [])].sort()).toEqual(
      [...others].sort(),
    );
  });

  it("deletes the owner's staged documents, certificate sub-folders included, and no one else's", async () => {
    const G = "11111111-2222-4333-8444-555555555555";
    const staged = [
      `documents/certifications/${USER}/cert-9/${G}.pdf`,
      `documents/certifications/${USER}/${G}.png`,
      `documents/verification/${USER}/${G}.pdf`,
      `documents/plans/consultation-plans/plan-1/${G}.pdf`,
    ];
    const others = [
      `documents/certifications/u2/cert-1/${G}.pdf`,
      `documents/verification/u2/${G}.pdf`,
      `documents/plans/consultation-plans/plan-2/${G}.pdf`,
      `documents/appointments/apt-1/${G}.pdf`,
    ];
    store.set("upload-staging", new Set([...staged, ...others]));
    // A committed key carries the grant and the commit uuids.
    const committed = `certifications/${USER}/cert-9/${G}.${G}.pdf`;
    store.get("documents")?.add(committed);

    const result = await scrubUser(db as never, USER);

    expect(result.vendorFailures).toEqual([]);
    expect(removed("upload-staging").sort()).toEqual([...staged].sort());
    expect([...(store.get("upload-staging") ?? [])].sort()).toEqual(
      [...others].sort(),
    );
    expect(removed("documents")).toContain(committed);
  });
});

describe("the erasure retry", () => {
  it("deletes a file that a concurrent delete shifted past the first listing page", async () => {
    const folder = `avatars/${USER}`;
    const files = Array.from(
      { length: 1001 },
      (_, i) => `${folder}/f${String(i).padStart(4, "0")}.png`,
    );
    store.set("profile-images", new Set(files));
    rows.erasedAt = new Date();
    rows.image = null;
    rows.profileDisplayImage = null;
    let shifted = false;
    storage.beforePage = (bucket, listed, offset) => {
      if (bucket !== "profile-images" || listed !== folder) return;
      if (offset === 1000 && !shifted) {
        shifted = true;
        store.get(bucket)?.delete(files[0]);
      }
    };
    try {
      const retry = await scrubUser(db as never, USER);

      expect(shifted).toBe(true);
      expect([...(store.get("profile-images") ?? [])]).toEqual([]);
      expect(retry.vendorFailures).toEqual([]);
    } finally {
      storage.beforePage = null;
    }
  });

  it("empties a booking's staged folder that a shift in the bucket listing would hide", async () => {
    const root = "documents/appointments";
    const staged = `${root}/zz-own/consultee-x/s1.pdf`;
    const others = Array.from(
      { length: 1000 },
      (_, i) => `${root}/b${String(i).padStart(4, "0")}/consultee-y/s.pdf`,
    );
    store.set("upload-staging", new Set([...others, staged]));
    rows.erasedAt = new Date();
    rows.image = null;
    rows.profileDisplayImage = null;
    rows.bookings = ["zz-own"];
    storage.beforePage = (bucket, listed, offset) => {
      // A listing of the bookings root would lose its first folder between the two pages.
      if (bucket === "upload-staging" && listed === root && offset === 1000) {
        store.get(bucket)?.delete(others[0]);
      }
    };
    try {
      const retry = await scrubUser(db as never, USER);

      expect(retry.vendorFailures).toEqual([]);
      expect(store.get("upload-staging")?.has(staged)).toBe(false);
      expect(store.get("upload-staging")?.size).toBeGreaterThan(998);
    } finally {
      storage.beforePage = null;
    }
  });

  it.each([
    ["a bucket not created yet lists as empty", "Bucket not found", []],
    [
      "an outage still leaves the step owed",
      "503 Service Unavailable",
      [
        "profile_files:upload-staging: objects not confirmed deleted — re-run required",
      ],
    ],
  ])("%s", async (_case, message, failures) => {
    rows.erasedAt = new Date();
    rows.image = null;
    rows.profileDisplayImage = null;
    listErrors.set("upload-staging", message);
    try {
      const retry = await scrubUser(db as never, USER);

      expect(retry.vendorFailures).toEqual(failures);
    } finally {
      listErrors.clear();
    }
  });

  it("leaves the step owed while a fresh listing still finds a file under the prefix", async () => {
    const stubborn = `avatars/${USER}/late.png`;
    rows.erasedAt = new Date();
    rows.image = null;
    rows.profileDisplayImage = null;
    // A writer that lands the file again before every listing.
    storage.beforePage = (bucket) => {
      if (bucket === "profile-images") store.get(bucket)?.add(stubborn);
    };
    try {
      const retry = await scrubUser(db as never, USER);

      expect(retry.vendorFailures).toContain(
        "profile_files:profile-images: objects not confirmed deleted — re-run required",
      );
    } finally {
      storage.beforePage = null;
    }
  });

  it("deletes by the owner's folders after a first pass whose deletes all failed, and a second retry deletes nothing", async () => {
    storage.failRemove = true;
    const first = await scrubUser(db as never, USER);
    expect(first.vendorFailures).toHaveLength(3);
    // The scrub committed: the columns and rows are gone, the objects remain.
    expect(rows.verificationDocuments).toEqual([]);
    expect(store.get("documents")?.size).toBe(3);

    rows.erasedAt = new Date();
    rows.image = null;
    rows.profileDisplayImage = null;
    storage.failRemove = false;
    storage.remove.mockClear();

    const retry = await scrubUser(db as never, USER);

    expect(retry.scrubbed).toBe(false);
    expect(retry.vendorFailures).toEqual([]);
    expect(removed("documents").sort()).toEqual(
      [certificate, verification, material].sort(),
    );
    expect(removed("profile-media").sort()).toEqual([cover, intro].sort());
    expect([...store.values()].every((s) => s.size === 0)).toBe(true);

    storage.remove.mockClear();
    const again = await scrubUser(db as never, USER);

    expect(again.vendorFailures).toEqual([]);
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it("deletes the owner's staged uploads on a retry after a first pass that could not", async () => {
    const staged = `profile-media/intro/${PROFILE}/s4.mp4`;
    store.set("upload-staging", new Set([staged]));
    storage.failRemove = true;
    const first = await scrubUser(db as never, USER);
    expect(first.vendorFailures).toContain(
      "profile_files:upload-staging: objects not confirmed deleted — re-run required",
    );

    rows.erasedAt = new Date();
    rows.image = null;
    rows.profileDisplayImage = null;
    storage.failRemove = false;
    storage.remove.mockClear();

    const retry = await scrubUser(db as never, USER);

    expect(retry.vendorFailures).toEqual([]);
    expect(removed("upload-staging")).toEqual([staged]);
    expect(store.get("upload-staging")?.size).toBe(0);
  });
});
