/**
 * @jest-environment node
 */

/**
 * The intro video: the browser uploads to private `upload-staging` at
 * `profile-media/<path>`; the commit probes the staged object (at most 50 MB,
 * H.264 with AAC or no audio, at most 120 s), copies only a passing file into
 * `profile-media`, swaps `videoIntroPath` by compare-and-swap (clearing the
 * pasted URL), and deletes the staged and previous objects only after a won
 * write. Every storage client and fetch is mocked; no request leaves the process.
 */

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

const SUPABASE = "https://proj.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const calls: string[] = [];
// Every object as `bucket/path`.
const objects = new Map<string, Uint8Array>();
const sizes = new Map<string, number>();

const mockDeleteAsset = jest.fn(async (bucket: string, path: string) => {
  calls.push(`delete:${bucket}/${path}`);
  objects.delete(`${bucket}/${path}`);
  return true;
});
const mockEnsureBucket = jest.fn(async (_bucket: string) => true);
const mockCreateSignedUploadUrl = jest.fn(
  async (bucket: string, path: string, _opts: unknown) => ({
    data: { signedUrl: `${SUPABASE}/upload/${bucket}/${path}`, token: "tok" },
    error: null,
  }),
);
const mockCreateSignedUrl = jest.fn(async (bucket: string, path: string) => ({
  data: { signedUrl: `https://signed.test/${bucket}/${path}` },
  error: null,
}));
// A copy onto an existing key answers 409 like Storage.
const mockCopy = jest.fn(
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
    return { data: { path: destination }, error: null };
  },
);
let mintedKey = "11111111-2222-4333-8444-555555555555";

jest.mock("@/lib/supabase-storage-core", () => ({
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
const mockHead = jest.fn(async (bucket: string, path: string) => {
  const key = `${bucket}/${path}`;
  const bytes = objects.get(key);
  if (!bytes) return { ok: false, code: "STORAGE_MISSING" };
  return {
    ok: true,
    size: sizes.get(key) ?? bytes.length,
    head: bytes.slice(0, 4096),
  };
});
jest.mock("@/lib/documents/storage-verify", () => ({
  readStoredObjectHead: (bucket: string, path: string) =>
    mockHead(bucket, path),
}));
const mockReportMessage = jest.fn();
jest.mock("@/lib/observability/report", () => ({
  reportSentryMessage: (...a: unknown[]) => mockReportMessage(...a),
  reportSentryError: jest.fn(),
}));
const mockPurge = jest.fn();
jest.mock("@/lib/data/public-cache", () => ({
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
const mockUpdateMany = jest.fn(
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
const mockOwner = { erased: false };
jest.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    $queryRaw: jest.fn(async () => (mockOwner.erased ? [] : [{ id: "u1" }])),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: Object.assign(db, mockModels()) };
});
function mockModels() {
  return {
    consultantProfile: {
      findFirst: jest.fn(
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
const mockFetch = jest.fn(async (url: string, init?: RequestInit) => {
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

const owner = { consultantProfileId: "cp1", userId: "u1" };
const KEY_A = "11111111-2222-4333-8444-555555555555";
const KEY_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const pathOf = (key: string) => `intro/cp1/${key}.mp4`;
const urlOf = (path: string) =>
  `${SUPABASE}/storage/v1/object/public/profile-media/${path}`;
const stagedOf = (key: string) => `upload-staging/profile-media/${pathOf(key)}`;
const publishedOf = (key: string) => `profile-media/${pathOf(key)}`;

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
  jest.clearAllMocks();
};

beforeEach(() => {
  jest.clearAllMocks();
  calls.length = 0;
  objects.clear();
  sizes.clear();
  mintedKey = KEY_A;
  mockOwner.erased = false;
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
  it("probes the staged object, copies it, writes both columns, then deletes the staged copy", async () => {
    stage(KEY_A, mp4({ seconds: 120 }));
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: true,
      url: urlOf(pathOf(KEY_A)),
      durationSeconds: 120,
    });
    expect(row).toMatchObject({
      videoIntroPath: urlOf(pathOf(KEY_A)),
      videoIntroDurationSeconds: 120,
      videoIntroUrl: null,
    });
    expect(mockUpdateMany.mock.calls[0][0].where).toEqual({
      id: "cp1",
      userId: "u1",
      videoIntroPath: null,
      user: { erasedAt: null },
    });
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_A)}->${publishedOf(KEY_A)}`,
      "write",
      `delete:${stagedOf(KEY_A)}`,
    ]);
    expect([...objects.keys()]).toEqual([publishedOf(KEY_A)]);
    expect(mockHead).toHaveBeenCalledWith(
      "upload-staging",
      `profile-media/${pathOf(KEY_A)}`,
    );
    expect(mockPurge).toHaveBeenCalledWith("cp1");
    // Every probe read was a bounded range of the staged object, never the whole object.
    expect(mockFetch).toHaveBeenCalled();
    for (const [url, init] of mockFetch.mock.calls) {
      expect(url).toBe(`https://signed.test/${stagedOf(KEY_A)}`);
      expect(new Headers(init?.headers).get("range")).toMatch(
        /^bytes=\d+-\d+$/,
      );
    }
  });

  it.each([
    ["HEVC", mp4({ codec: "hvc1" }), undefined, "VIDEO_UNPLAYABLE"],
    ["121 s", mp4({ seconds: 121 }), undefined, "VIDEO_TOO_LONG"],
    ["51 MB", mp4(), 51 * 1024 * 1024, "VIDEO_TOO_LARGE"],
  ])(
    "rejects %s, deletes it from staging, never copies it and leaves the columns alone",
    async (_label, bytes, size, code) => {
      stage(KEY_A, bytes, size);
      const result = await commitIntroVideo(owner, pathOf(KEY_A));
      expect(result).toMatchObject({ ok: false, code });
      expect(calls).toEqual([`delete:${stagedOf(KEY_A)}`]);
      expect(mockCopy).not.toHaveBeenCalled();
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

  it("answers a replayed commit with the committed video and touches nothing", async () => {
    await committed(KEY_A, 30);
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: true,
      url: urlOf(pathOf(KEY_A)),
      durationSeconds: 30,
    });
    expect(calls).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("replaces: copies, writes, then deletes the staged copy and the previous video", async () => {
    await committed(KEY_A);
    stage(KEY_B, mp4({ seconds: 60 }));
    await expect(commitIntroVideo(owner, pathOf(KEY_B))).resolves.toMatchObject(
      { ok: true, durationSeconds: 60 },
    );
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_B)}->${publishedOf(KEY_B)}`,
      "write",
      `delete:${stagedOf(KEY_B)}`,
      `delete:${publishedOf(KEY_A)}`,
    ]);
    expect(row.videoIntroPath).toBe(urlOf(pathOf(KEY_B)));
    expect([...objects.keys()]).toEqual([publishedOf(KEY_B)]);
  });

  it("a lost column swap deletes nothing in either bucket", async () => {
    await committed(KEY_A);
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
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_B)}->${publishedOf(KEY_B)}`,
      "write",
    ]);
    expect(mockDeleteAsset).not.toHaveBeenCalled();
    expect(row.videoIntroPath).toBe(winner);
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
    expect(calls).toEqual([
      `copy:${stagedOf(KEY_A)}->${publishedOf(KEY_A)}`,
      `delete:${publishedOf(KEY_A)}`,
      `delete:${stagedOf(KEY_A)}`,
    ]);
    expect(mockPurge).not.toHaveBeenCalled();
  });

  it("two tabs racing: one video is live and the loser deletes nothing", async () => {
    stage(KEY_A, mp4());
    stage(KEY_B, mp4());
    const [a, b] = await Promise.all([
      commitIntroVideo(owner, pathOf(KEY_A)),
      commitIntroVideo(owner, pathOf(KEY_B)),
    ]);
    const outcomes = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
    expect(outcomes).toEqual(["VIDEO_CHANGED", "ok"]);
    const winnerKey =
      row.videoIntroPath === urlOf(pathOf(KEY_A)) ? KEY_A : KEY_B;
    // The only delete is the winner's staged copy; the sweeps own the loser's two copies.
    expect(calls.filter((c) => c.startsWith("delete:"))).toEqual([
      `delete:${stagedOf(winnerKey)}`,
    ]);
  });

  it("keeps the staged object when the copy fails, and a retry publishes it", async () => {
    stage(KEY_A, mp4());
    mockCopy.mockResolvedValueOnce({
      data: null,
      error: { status: 500, statusCode: "500" },
    });
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(mockDeleteAsset).not.toHaveBeenCalled();
    expect(objects.has(stagedOf(KEY_A))).toBe(true);
    expect(row.videoIntroPath).toBeNull();

    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toMatchObject(
      {
        ok: true,
        url: urlOf(pathOf(KEY_A)),
      },
    );
  });

  it("counts a destination an earlier attempt already copied as copied", async () => {
    stage(KEY_A, mp4());
    objects.set(publishedOf(KEY_A), mp4());
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toMatchObject(
      {
        ok: true,
        url: urlOf(pathOf(KEY_A)),
      },
    );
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
      commitIntroVideo(
        { consultantProfileId: "cp1", userId: "u2" },
        pathOf(KEY_A),
      ),
    ).resolves.toEqual({ ok: false, code: "NOT_FOUND" });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("answers not uploaded when nothing is staged", async () => {
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "VIDEO_NOT_UPLOADED",
    });
    expect(calls).toEqual([]);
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
    expect(mockCopy).not.toHaveBeenCalled();
  });

  it("never reads a whole object a server sends instead of the range", async () => {
    stage(KEY_A, concat(ftyp(), moov(video()), mdat(200_000)));
    mockFetch.mockImplementationOnce(
      async () =>
        new Response(new Uint8Array(300_000), {
          status: 200,
          headers: { "content-length": "300000" },
        }),
    );
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
  });
});

describe("removeIntroVideo", () => {
  it("deletes the published object, then clears both columns", async () => {
    await committed(KEY_A);
    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: true,
      removed: true,
    });
    expect(calls).toEqual([`delete:${publishedOf(KEY_A)}`, "write"]);
    expect(row.videoIntroPath).toBeNull();
    expect(row.videoIntroDurationSeconds).toBeNull();
  });

  it("keeps the columns when the object delete fails", async () => {
    await committed(KEY_A);
    mockDeleteAsset.mockResolvedValueOnce(false);
    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(row.videoIntroPath).toBe(urlOf(pathOf(KEY_A)));
  });
});
