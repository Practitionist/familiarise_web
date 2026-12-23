/**
 * @vitest-environment node
 */

/**
 * The intro video: the browser uploads to private `upload-staging` at
 * `profile-media/<path>`; the commit probes the staged object (at most 50 MB,
 * H.264 with AAC or no audio, at most 120 s), copies only a passing file to a
 * fresh key in `profile-media`, swaps `videoIntroPath` by compare-and-swap
 * (clearing the pasted URL), and deletes the staged and previous objects only
 * after a won write; a lost write deletes only its own copy. Every storage
 * client and fetch is mocked; no request leaves the process.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  audio,
  concat,
  ftyp,
  mdat,
  moov,
  mvhd,
  video,
  box,
} from "../fixtures/mp4";

const SUPABASE = vi.hoisted(() => "https://proj.supabase.co");
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const calls: string[] = vi.hoisted(() => []);
// Every object as `bucket/path`.
const objects = vi.hoisted(() => new Map<string, Uint8Array>());
const sizes = vi.hoisted(() => new Map<string, number>());

// When set, the next delete in profile-media waits at this gate.
let heldDelete: { reached: () => void; gate: Promise<void> } | null =
  vi.hoisted(() => null);
const mockDeleteAsset = await vi.hoisted(async () =>
  vi.fn(async (bucket: string, path: string) => {
    if (bucket === "profile-media" && heldDelete) {
      const held = heldDelete;
      heldDelete = null;
      held.reached();
      await held.gate;
    }
    calls.push(`delete:${bucket}/${path}`);
    objects.delete(`${bucket}/${path}`);
    return true;
  }),
);
const mockEnsureBucket = vi.hoisted(() =>
  vi.fn(async (_bucket: string) => true),
);
const mockCreateSignedUploadUrl = vi.hoisted(() =>
  vi.fn(async function (bucket: string, path: string, _opts: unknown) {
    return {
      data: { signedUrl: `${SUPABASE}/upload/${bucket}/${path}`, token: "tok" },
      error: null,
    };
  }),
);
const mockCreateSignedUrl = vi.hoisted(() =>
  vi.fn(async function (bucket: string, path: string) {
    return {
      data: { signedUrl: `https://signed.test/${bucket}/${path}` },
      error: null,
    };
  }),
);
// A copy onto an existing key answers 409 like Storage.
const mockCopy = vi.hoisted(() =>
  vi.fn(
    async (
      bucket: string,
      from: string,
      to: string,
      opts: { destinationBucket: string },
    ): Promise<
      | { data: { path: string }; error: null }
      | { data: null; error: Record<string, unknown> }
    > => {
      const destination = `${opts.destinationBucket}/${to}`;
      calls.push(`copy:${bucket}/${from}->${destination}`);
      if (objects.has(destination)) {
        return {
          data: null,
          error: {
            status: 409,
            statusCode: "409",
            code: "ResourceAlreadyExists",
          },
        };
      }
      const source = objects.get(`${bucket}/${from}`);
      if (!source) {
        return { data: null, error: { status: 404, statusCode: "404" } };
      }
      objects.set(destination, source);
      const size = sizes.get(`${bucket}/${from}`);
      if (size !== undefined) sizes.set(destination, size);
      return { data: { path: destination }, error: null };
    },
  ),
);
let mintedKey = vi.hoisted(() => "11111111-2222-4333-8444-555555555555");

vi.mock("@/lib/supabase-storage-core", () => ({
  deleteAsset: (bucket: string, path: string) => mockDeleteAsset(bucket, path),
  ensureBucketExists: (bucket: string) => mockEnsureBucket(bucket),
  generateStorageFileName: () => `${mintedKey}.mp4`,
  supabaseAdmin: {
    storage: {
      from: (bucket: string) => ({
        createSignedUploadUrl: (path: string, opts: unknown) =>
          mockCreateSignedUploadUrl(bucket, path, opts),
        createSignedUrl: (path: string) => mockCreateSignedUrl(bucket, path),
        copy: (from: string, to: string, opts: { destinationBucket: string }) =>
          mockCopy(bucket, from, to, opts),
      }),
    },
  },
}));
const mockHead = vi.hoisted(() =>
  vi.fn(async (bucket: string, path: string) => {
    const key = `${bucket}/${path}`;
    const bytes = objects.get(key);
    if (!bytes) return { ok: false, code: "STORAGE_MISSING" };
    return {
      ok: true,
      size: sizes.get(key) ?? bytes.length,
      head: bytes.slice(0, 4096),
    };
  }),
);
vi.mock("@/lib/documents/storage-verify", () => ({
  readStoredObjectHead: (bucket: string, path: string) =>
    mockHead(bucket, path),
}));
const mockReportMessage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReportMessage(...a),
  reportSentryError: vi.fn(),
}));
const mockPurge = vi.hoisted(() => vi.fn());
vi.mock("@/lib/data/public-cache", () => ({
  purgeExpertSurfaces: (...a: unknown[]) => mockPurge(...a),
}));

const row: {
  id: string;
  userId: string;
  videoIntroPath: string | null;
  videoIntroDurationSeconds: number | null;
  videoIntroUrl: string | null;
} = {
  id: "cp1",
  userId: "u1",
  videoIntroPath: null,
  videoIntroDurationSeconds: null,
  videoIntroUrl: "https://youtube.com/watch?v=old",
};
const mockUpdateMany = vi.fn(
  async (args: {
    where: { id: string; userId: string; videoIntroPath: string | null };
    data: Partial<typeof row>;
  }) => {
    calls.push("write");
    const w = args.where;
    if (
      w.id !== row.id ||
      w.userId !== row.userId ||
      w.videoIntroPath !== row.videoIntroPath
    ) {
      return { count: 0 };
    }
    Object.assign(row, args.data);
    return { count: 1 };
  },
);
// The owner's row as erasure leaves it; the share lock reads no row once it is erased.
// `erasedAtStart`: erased before the commit began; `erased`: erased while it was in flight.
const mockOwner = vi.hoisted(() => ({ erased: false, erasedAtStart: false }));
vi.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    $queryRaw: vi.fn(async () => (mockOwner.erased ? [] : [{ id: "u1" }])),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: Object.assign(db, mockModels()) };
});
function mockModels() {
  return {
    user: {
      findUnique: vi.fn(async function () {
        return {
          erasedAt: mockOwner.erasedAtStart ? new Date(0) : null,
        };
      }),
    },
    expertProfile: {
      findFirst: vi.fn(
        async (args: { where: { id: string; userId: string } }) =>
          args.where.id === row.id && args.where.userId === row.userId
            ? {
                videoIntroPath: row.videoIntroPath,
                videoIntroDurationSeconds: row.videoIntroDurationSeconds,
              }
            : null,
      ),
      updateMany: (args: never) => mockUpdateMany(args),
    },
  };
}

/** Serves ranged GETs of the stored objects behind the signed links. */
const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
  const key = url.replace("https://signed.test/", "");
  const bytes = objects.get(key);
  if (!bytes) return new Response(null, { status: 404 });
  const range = new Headers(init?.headers).get("range") ?? "";
  const match = /bytes=(\d+)-(\d+)/.exec(range);
  if (!match) return new Response(bytes.slice(), { status: 200 });
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), bytes.length - 1);
  const slice = bytes.slice(start, end + 1);
  return new Response(slice, {
    status: 206,
    headers: { "content-length": String(slice.length) },
  });
});
global.fetch = mockFetch as unknown as typeof fetch;

import {
  commitIntroVideo,
  createIntroVideoUpload,
  removeIntroVideo,
} from "@/lib/profiles/intro-video";

const owner = { expertProfileId: "cp1", userId: "u1" };
const KEY_A = "11111111-2222-4333-8444-555555555555";
const KEY_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const pathOf = (key: string) => `intro/cp1/${key}.mp4`;
const urlOf = (path: string) =>
  `${SUPABASE}/storage/v1/object/public/profile-media/${path}`;
const stagedOf = (key: string) => `upload-staging/profile-media/${pathOf(key)}`;
const FRESH = new RegExp(
  `^profile-media/intro/cp1/${"[0-9a-f-]{36}"}\\.${"[0-9a-f-]{36}"}\\.mp4$`,
);
/** Every publish's destination, in order: `profile-media/<fresh key>`. */
const copies = () =>
  mockCopy.mock.calls
    .filter(([, , , opts]) => opts.destinationBucket !== "upload-staging")
    .map(([, , to, opts]) => `${opts.destinationBucket}/${to}`);
/** Every claim a commit made, in order: `upload-staging/<claim key>`. */
const claims = () =>
  mockCopy.mock.calls
    .filter(([, , , opts]) => opts.destinationBucket === "upload-staging")
    .map(([, , to]) => `upload-staging/${to}`);
const CLAIM = new RegExp(
  `^upload-staging/profile-media/intro/cp1/[0-9a-f-]{36}\\.claim-[0-9a-f-]{36}\\.mp4$`,
);
/** Deletes other than of a commit's own claim. */
const deletes = () =>
  calls.filter((c) => c.startsWith("delete:") && !c.includes(".claim-"));
/** The `profile-media` object the column's URL names. */
const columnObject = () =>
  `profile-media/${(row.videoIntroPath ?? "").slice(urlOf("").length)}`;

const mp4 = (opts: { seconds?: number; codec?: string } = {}) =>
  concat(
    ftyp(),
    box(
      "moov",
      mvhd((opts.seconds ?? 90) * 1000, 1000),
      video(opts.codec ?? "avc1"),
      audio(),
    ),
    mdat(2048),
  );

/** Puts bytes where the browser's PUT lands them: staging, keyed by the destination. */
const stage = (key: string, bytes: Uint8Array, size?: number) => {
  objects.set(stagedOf(key), bytes);
  if (size !== undefined) sizes.set(stagedOf(key), size);
};

/** Commits a staged video and clears the trail the setup left. */
const committed = async (key: string, seconds = 90) => {
  stage(key, mp4({ seconds }));
  await expect(commitIntroVideo(owner, pathOf(key))).resolves.toMatchObject({
    ok: true,
  });
  calls.length = 0;
  vi.clearAllMocks();
};

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  objects.clear();
  sizes.clear();
  mintedKey = KEY_A;
  mockOwner.erased = false;
  mockOwner.erasedAtStart = false;
  heldDelete = null;
  Object.assign(row, {
    videoIntroPath: null,
    videoIntroDurationSeconds: null,
    videoIntroUrl: "https://youtube.com/watch?v=old",
  });
});

describe("createIntroVideoUpload", () => {
  it("mints a fresh MP4 key under the caller's own intro folder", async () => {
    await expect(
      createIntroVideoUpload(owner, {
        mimeType: "video/mp4",
        sizeBytes: 1000,
      }),
    ).resolves.toEqual({
      ok: true,
      path: pathOf(KEY_A),
      signedUrl: `${SUPABASE}/upload/${stagedOf(KEY_A)}`,
      token: "tok",
    });
  });

  it("signs the upload into upload-staging at profile-media/<path>, never into profile-media", async () => {
    await createIntroVideoUpload(owner, {
      mimeType: "video/mp4",
      sizeBytes: 1000,
    });
    expect(mockCreateSignedUploadUrl).toHaveBeenCalledTimes(1);
    expect(mockCreateSignedUploadUrl).toHaveBeenCalledWith(
      "upload-staging",
      `profile-media/${pathOf(KEY_A)}`,
      { upsert: false },
    );
    expect(mockEnsureBucket).toHaveBeenCalledWith("upload-staging");
    expect(mockEnsureBucket).toHaveBeenCalledWith("profile-media");
  });

  it("refuses a file over 50 MB before minting anything", async () => {
    await expect(
      createIntroVideoUpload(owner, {
        mimeType: "video/mp4",
        sizeBytes: 51 * 1024 * 1024,
      }),
    ).resolves.toEqual({ ok: false, code: "VIDEO_TOO_LARGE" });
    expect(mockCreateSignedUploadUrl).not.toHaveBeenCalled();
  });
});

describe("commitIntroVideo", () => {
  it("probes a claim of the staged object, publishes the claim, writes both columns, then deletes the staged copy", async () => {
    stage(KEY_A, mp4({ seconds: 120 }));
    const result = await commitIntroVideo(owner, pathOf(KEY_A));
    const [published] = copies();
    expect(published).toMatch(FRESH);
    expect(
      published.startsWith(`profile-media/${pathOf(KEY_A).slice(0, -4)}.`),
    ).toBe(true);
    const url = urlOf(published.slice("profile-media/".length));
    expect(result).toEqual({ ok: true, url, durationSeconds: 120 });
    expect(row).toMatchObject({
      videoIntroPath: url,
      videoIntroDurationSeconds: 120,
      videoIntroUrl: null,
    });
    expect(mockUpdateMany.mock.calls[0][0].where).toEqual({
      id: "cp1",
      userId: "u1",
      videoIntroPath: null,
      user: { erasedAt: null },
    });
    const [claim] = claims();
    expect(claim).toMatch(CLAIM);
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_A)}->${claim}`,
      `copy:${claim}->${published}`,
      `delete:${claim}`,
      "write",
      `delete:${stagedOf(KEY_A)}`,
    ]);
    expect([...objects.keys()]).toEqual([published]);
    expect(mockHead).toHaveBeenCalledWith(
      "upload-staging",
      claim.slice("upload-staging/".length),
    );
    expect(mockPurge).toHaveBeenCalledWith("cp1");
    // Every probe read was a bounded range of the claim, never the whole object.
    expect(mockFetch).toHaveBeenCalled();
    for (const [url, init] of mockFetch.mock.calls) {
      expect(url).toBe(`https://signed.test/${claim}`);
      expect(new Headers(init?.headers).get("range")).toMatch(
        /^bytes=\d+-\d+$/,
      );
    }
  });

  it.each([
    ["HEVC", mp4({ codec: "hvc1" }), undefined, "VIDEO_UNPLAYABLE"],
    ["121 s", mp4({ seconds: 121 }), undefined, "VIDEO_TOO_LONG"],
    ["51 MB", mp4(), 51 * 1024 * 1024, "VIDEO_TOO_LARGE"],
    [
      "a fragmented file with no readable length",
      concat(
        ftyp(),
        box("moov", mvhd(0, 1000), video(), audio(), box("mvex")),
        mdat(2048),
      ),
      undefined,
      "VIDEO_LENGTH_UNKNOWN",
    ],
  ])(
    "rejects %s, deletes it from staging, never publishes it and leaves the columns alone",
    async (_label, bytes, size, code) => {
      stage(KEY_A, bytes, size);
      const result = await commitIntroVideo(owner, pathOf(KEY_A));
      expect(result).toMatchObject({ ok: false, code });
      const [claim] = claims();
      expect(calls).toEqual([
        `copy:${stagedOf(KEY_A)}->${claim}`,
        `delete:${stagedOf(KEY_A)}`,
        `delete:${claim}`,
      ]);
      expect(copies()).toEqual([]);
      expect(objects.size).toBe(0);
      expect(row.videoIntroPath).toBeNull();
      expect(row.videoIntroUrl).toBe("https://youtube.com/watch?v=old");
    },
  );

  it("names the refused codec so the uploader can say how to fix it", async () => {
    stage(KEY_A, mp4({ codec: "hvc1" }));
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "VIDEO_UNPLAYABLE",
      reason: "UNSUPPORTED_VIDEO_CODEC",
      codec: "hvc1",
    });
  });

  it("answers a replayed commit by its grant uuid with the committed video, before any storage call", async () => {
    await committed(KEY_A, 30);
    const url = row.videoIntroPath;
    stage(KEY_A, mp4({ seconds: 30 }));
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: true,
      url,
      durationSeconds: 30,
    });
    expect(calls).toEqual([]);
    expect(mockHead).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses an owner already erased before the replay lookup and any storage read, and deletes only the staged object", async () => {
    await committed(KEY_A, 30);
    const url = row.videoIntroPath;
    stage(KEY_A, mp4({ seconds: 30 }));
    mockOwner.erasedAtStart = true;
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
    expect(calls).toEqual([`delete:${stagedOf(KEY_A)}`]);
    expect(mockHead).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(row.videoIntroPath).toBe(url);
  });

  it("a retry after a write whose answer was lost answers the video and purges the public profile", async () => {
    stage(KEY_A, mp4({ seconds: 30 }));
    const write = mockUpdateMany.getMockImplementation()!;
    mockUpdateMany.mockImplementationOnce(async (args) => {
      await write(args);
      throw new Error("connection reset");
    });
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).rejects.toThrow(
      "connection reset",
    );
    expect(row.videoIntroPath).not.toBeNull();
    expect(mockPurge).not.toHaveBeenCalled();

    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: true,
      url: row.videoIntroPath,
      durationSeconds: 30,
    });
    expect(mockPurge).toHaveBeenCalledWith("cp1");
  });

  it("a commit that loses its swap to another attempt of its own grant answers that video and purges", async () => {
    stage(KEY_A, mp4({ seconds: 30 }));
    const sibling = urlOf(
      `intro/cp1/${KEY_A}.99999999-2222-4333-8444-555555555555.mp4`,
    );
    mockUpdateMany.mockImplementationOnce(async () => {
      calls.push("write");
      Object.assign(row, {
        videoIntroPath: sibling,
        videoIntroDurationSeconds: 30,
      });
      return { count: 0 };
    });
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: true,
      url: sibling,
      durationSeconds: 30,
    });
    expect(mockPurge).toHaveBeenCalledWith("cp1");
  });

  it("refuses a published key as a commit path, before any storage call", async () => {
    await committed(KEY_A);
    const published = columnObject().slice("profile-media/".length);
    await expect(commitIntroVideo(owner, published)).resolves.toEqual({
      ok: false,
      code: "VIDEO_PATH_INVALID",
    });
    expect(calls).toEqual([]);
  });

  it("replaces: copies, writes, then deletes the staged copy and the previous video", async () => {
    await committed(KEY_A);
    const previous = columnObject();
    stage(KEY_B, mp4({ seconds: 60 }));
    await expect(commitIntroVideo(owner, pathOf(KEY_B))).resolves.toMatchObject(
      { ok: true, durationSeconds: 60 },
    );
    const [published] = copies();
    const [claim] = claims();
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_B)}->${claim}`,
      `copy:${claim}->${published}`,
      `delete:${claim}`,
      "write",
      `delete:${stagedOf(KEY_B)}`,
      `delete:${previous}`,
    ]);
    expect(columnObject()).toBe(published);
    expect([...objects.keys()]).toEqual([published]);
  });

  it("a lost column swap deletes only its own fresh copy and keeps the staged object", async () => {
    await committed(KEY_A);
    const previous = columnObject();
    stage(KEY_B, mp4());
    const winner = urlOf("intro/cp1/99999999-2222-4333-8444-555555555555.mp4");
    // Another tab commits between this commit's read and its write.
    mockUpdateMany.mockImplementationOnce(async () => {
      calls.push("write");
      row.videoIntroPath = winner;
      return { count: 0 };
    });
    await expect(commitIntroVideo(owner, pathOf(KEY_B))).resolves.toEqual({
      ok: false,
      code: "VIDEO_CHANGED",
    });
    const [published] = copies();
    const [claim] = claims();
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_B)}->${claim}`,
      `copy:${claim}->${published}`,
      `delete:${claim}`,
      "write",
      `delete:${published}`,
    ]);
    expect(row.videoIntroPath).toBe(winner);
    expect(objects.has(stagedOf(KEY_B))).toBe(true);
    expect(objects.has(previous)).toBe(true);
  });

  it("attaches nothing for an owner erased while the commit was in flight, and removes the published and staged objects", async () => {
    stage(KEY_A, mp4());
    mockOwner.erased = true;
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
    expect(row.videoIntroPath).toBeNull();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    const [published] = copies();
    const [claim] = claims();
    expect(published).toMatch(FRESH);
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_A)}->${claim}`,
      `copy:${claim}->${published}`,
      `delete:${claim}`,
      `delete:${published}`,
      `delete:${stagedOf(KEY_A)}`,
    ]);
    expect(mockPurge).not.toHaveBeenCalled();
  });

  it("two tabs racing: one video is live and the loser deletes only its own copy", async () => {
    stage(KEY_A, mp4());
    stage(KEY_B, mp4());
    const [a, b] = await Promise.all([
      commitIntroVideo(owner, pathOf(KEY_A)),
      commitIntroVideo(owner, pathOf(KEY_B)),
    ]);
    const outcomes = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
    expect(outcomes).toEqual(["VIDEO_CHANGED", "ok"]);
    const winner = columnObject();
    const winnerKey = winner.includes(KEY_A) ? KEY_A : KEY_B;
    const loserCopy = copies().find((c) => c !== winner);
    expect(objects.has(winner)).toBe(true);
    // The loser deletes its own copy and keeps its staged object; the winner deletes its staged object.
    expect(deletes().sort()).toEqual(
      [`delete:${loserCopy}`, `delete:${stagedOf(winnerKey)}`].sort(),
    );
  });

  it("keeps the staged object when the copy fails, and a retry publishes it", async () => {
    stage(KEY_A, mp4());
    mockCopy
      .mockImplementationOnce(mockCopy.getMockImplementation()!)
      .mockResolvedValueOnce({
        data: null,
        error: { status: 500, statusCode: "500" },
      });
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(deletes()).toEqual([]);
    expect(objects.has(stagedOf(KEY_A))).toBe(true);
    expect(row.videoIntroPath).toBeNull();

    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toMatchObject(
      { ok: true },
    );
    expect(objects.has(columnObject())).toBe(true);
  });

  it("answers storage unavailable on a copy that finds its key taken, and keeps the staged object", async () => {
    stage(KEY_A, mp4());
    mockCopy
      .mockImplementationOnce(mockCopy.getMockImplementation()!)
      .mockResolvedValueOnce({
        data: null,
        error: {
          status: 409,
          statusCode: "409",
          code: "ResourceAlreadyExists",
        },
      });
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(objects.has(stagedOf(KEY_A))).toBe(true);
    expect(row.videoIntroPath).toBeNull();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a key that was not minted for this profile, without deleting it", async () => {
    objects.set(`upload-staging/profile-media/intro/cp2/${KEY_A}.mp4`, mp4());
    await expect(
      commitIntroVideo(owner, `intro/cp2/${KEY_A}.mp4`),
    ).resolves.toEqual({ ok: false, code: "VIDEO_PATH_INVALID" });
    await expect(
      commitIntroVideo(owner, `covers/cp1/${KEY_A}.png`),
    ).resolves.toEqual({ ok: false, code: "VIDEO_PATH_INVALID" });
    expect(calls).toEqual([]);
  });

  it("refuses another user's profile id", async () => {
    stage(KEY_A, mp4());
    await expect(
      commitIntroVideo({ expertProfileId: "cp1", userId: "u2" }, pathOf(KEY_A)),
    ).resolves.toEqual({ ok: false, code: "NOT_FOUND" });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("answers not uploaded when nothing is staged", async () => {
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "VIDEO_NOT_UPLOADED",
    });
    expect(copies()).toEqual([]);
    expect(calls.filter((c) => !c.startsWith("copy:"))).toEqual([]);
  });

  it("keeps the staged object when the range read fails, so the commit can be retried", async () => {
    stage(KEY_A, mp4());
    mockFetch.mockImplementationOnce(
      async () => new Response(null, { status: 500 }),
    );
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(objects.has(stagedOf(KEY_A))).toBe(true);
    expect(copies()).toEqual([]);
  });

  it("never reads a whole object a server sends instead of the range", async () => {
    stage(KEY_A, concat(ftyp(), moov(video()), mdat(200_000)));
    // Five 60,000-byte chunks, produced only when something reads the body.
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(60_000));
          if (pulled === 5) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    mockFetch.mockImplementationOnce(
      async () =>
        new Response(body, {
          status: 200,
          headers: { "content-length": "300000" },
        }),
    );
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(pulled).toBe(0);
    expect(cancelled).toBe(true);
  });
});

describe("commitIntroVideo publishes each commit to a fresh key", () => {
  it("a retried grant while a replacement's cleanup is pending leaves the column on an object that exists", async () => {
    stage(KEY_A, mp4());
    // X's staged object survives its won commit; its claim goes first.
    mockDeleteAsset
      .mockImplementationOnce(mockDeleteAsset.getMockImplementation()!)
      .mockResolvedValueOnce(false);
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toMatchObject(
      { ok: true },
    );
    expect(objects.has(stagedOf(KEY_A))).toBe(true);

    // Y replaces X and pauses before deleting X's object.
    stage(KEY_B, mp4({ seconds: 60 }));
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    heldDelete = {
      reached,
      gate: new Promise((resolve) => (release = resolve)),
    };
    const y = commitIntroVideo(owner, pathOf(KEY_B));
    await paused;

    // A retry of X runs to completion, then Y's delete resumes.
    await commitIntroVideo(owner, pathOf(KEY_A));
    release();
    await y;

    expect(row.videoIntroPath).not.toBeNull();
    expect(objects.has(columnObject())).toBe(true);
  });

  it("a write of unknown outcome keeps the fresh copy and the staged object", async () => {
    stage(KEY_A, mp4());
    mockUpdateMany.mockRejectedValueOnce(new Error("connection reset"));
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).rejects.toThrow(
      "connection reset",
    );
    expect(row.videoIntroPath).toBeNull();
    const [published] = copies();
    expect([...objects.keys()].sort()).toEqual(
      [stagedOf(KEY_A), published].sort(),
    );
  });
});

describe("removeIntroVideo", () => {
  it("clears both columns, then deletes the published object", async () => {
    await committed(KEY_A);
    const published = columnObject();
    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: true,
      removed: true,
    });
    expect(calls).toEqual(["write", `delete:${published}`]);
    expect(row.videoIntroPath).toBeNull();
    expect(row.videoIntroDurationSeconds).toBeNull();
    expect(objects.has(published)).toBe(false);
  });

  it("deletes nothing when the column write fails", async () => {
    await committed(KEY_A);
    const published = columnObject();
    mockUpdateMany.mockRejectedValueOnce(new Error("connection reset"));
    await expect(removeIntroVideo(owner)).rejects.toThrow("connection reset");
    expect(mockDeleteAsset).not.toHaveBeenCalled();
    expect(columnObject()).toBe(published);
    expect(objects.has(published)).toBe(true);
  });

  it("deletes nothing and answers changed when the column moved", async () => {
    await committed(KEY_A);
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: false,
      code: "VIDEO_CHANGED",
    });
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("a retry after a removal that cleared the columns but stopped before the purge purges the public profile", async () => {
    await committed(KEY_A);
    mockDeleteAsset.mockRejectedValueOnce(new Error("storage timeout"));
    await expect(removeIntroVideo(owner)).rejects.toThrow("storage timeout");
    expect(row.videoIntroPath).toBeNull();
    expect(mockPurge).not.toHaveBeenCalled();

    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: true,
      removed: false,
    });
    expect(mockPurge).toHaveBeenCalledWith("cp1");
  });

  it("leaves the columns null and reports once when the object delete fails", async () => {
    await committed(KEY_A);
    mockDeleteAsset.mockResolvedValueOnce(false);
    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: true,
      removed: true,
    });
    expect(row.videoIntroPath).toBeNull();
    expect(row.videoIntroDurationSeconds).toBeNull();
    expect(mockReportMessage).toHaveBeenCalledTimes(1);
  });
});
