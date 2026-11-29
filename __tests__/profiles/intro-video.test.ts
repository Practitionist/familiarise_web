/**
 * @jest-environment node
 */

/**
 * The intro video commit: only a key minted for the caller's profile, a stored
 * object of at most 50 MB that probes as H.264 with AAC or no audio and runs at
 * most 120 s, a compare-and-swap on `videoIntroPath` that also clears the
 * pasted URL, and the previous object removed only after that write. Every
 * storage client is mocked; no request leaves the process.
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
const objects = new Map<string, Uint8Array>();
const sizes = new Map<string, number>();

const mockDeleteAsset = jest.fn(async (bucket: string, path: string) => {
  calls.push(`delete:${bucket}/${path}`);
  objects.delete(path);
  return true;
});
const mockCreateSignedUploadUrl = jest.fn(async (path: string) => ({
  data: { signedUrl: `${SUPABASE}/upload/${path}`, token: "tok" },
  error: null,
}));
const mockCreateSignedUrl = jest.fn(async (path: string) => ({
  data: { signedUrl: `https://signed.test/${path}` },
  error: null,
}));
let mintedKey = "11111111-2222-4333-8444-555555555555";

jest.mock("@/lib/supabase-storage-core", () => ({
  deleteAsset: (bucket: string, path: string) => mockDeleteAsset(bucket, path),
  ensureBucketExists: jest.fn(async () => true),
  generateStorageFileName: () => `${mintedKey}.mp4`,
  supabaseAdmin: {
    storage: {
      from: () => ({
        createSignedUploadUrl: (path: string) =>
          mockCreateSignedUploadUrl(path),
        createSignedUrl: (path: string) => mockCreateSignedUrl(path),
      }),
    },
  },
}));
jest.mock("@/lib/documents/storage-verify", () => ({
  readStoredObjectHead: jest.fn(async (_bucket: string, path: string) => {
    const bytes = objects.get(path);
    if (!bytes) return { ok: false, code: "STORAGE_MISSING" };
    return {
      ok: true,
      size: sizes.get(path) ?? bytes.length,
      head: bytes.slice(0, 4096),
    };
  }),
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
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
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
  },
}));

/** Serves ranged GETs of the stored objects behind the signed links. */
const mockFetch = jest.fn(async (url: string, init?: RequestInit) => {
  const path = url.replace("https://signed.test/", "");
  const bytes = objects.get(path);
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

const store = (path: string, bytes: Uint8Array, size?: number) => {
  objects.set(path, bytes);
  if (size !== undefined) sizes.set(path, size);
};

beforeEach(() => {
  jest.clearAllMocks();
  calls.length = 0;
  objects.clear();
  sizes.clear();
  mintedKey = KEY_A;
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
      signedUrl: `${SUPABASE}/upload/${pathOf(KEY_A)}`,
      token: "tok",
    });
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
  it("accepts H.264 of at most 120 s, writes both columns and clears the pasted URL", async () => {
    store(pathOf(KEY_A), mp4({ seconds: 120 }));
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
    });
    expect(mockPurge).toHaveBeenCalledWith("cp1");
    // Every probe read was a bounded range, never the whole object.
    for (const [, init] of mockFetch.mock.calls) {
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
    "rejects %s, deletes the object and leaves the columns alone",
    async (_label, bytes, size, code) => {
      store(pathOf(KEY_A), bytes, size);
      const result = await commitIntroVideo(owner, pathOf(KEY_A));
      expect(result).toMatchObject({ ok: false, code });
      expect(calls).toEqual([`delete:profile-media/${pathOf(KEY_A)}`]);
      expect(row.videoIntroPath).toBeNull();
      expect(row.videoIntroUrl).toBe("https://youtube.com/watch?v=old");
    },
  );

  it("names the refused codec so the uploader can say how to fix it", async () => {
    store(pathOf(KEY_A), mp4({ codec: "hvc1" }));
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "VIDEO_UNPLAYABLE",
      reason: "UNSUPPORTED_VIDEO_CODEC",
      codec: "hvc1",
    });
  });

  it("answers a replayed commit with the committed video and touches nothing", async () => {
    store(pathOf(KEY_A), mp4({ seconds: 30 }));
    await commitIntroVideo(owner, pathOf(KEY_A));
    calls.length = 0;
    mockFetch.mockClear();
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: true,
      url: urlOf(pathOf(KEY_A)),
      durationSeconds: 30,
    });
    expect(calls).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("replaces: deletes the previous object only after the write", async () => {
    store(pathOf(KEY_A), mp4());
    await commitIntroVideo(owner, pathOf(KEY_A));
    calls.length = 0;
    store(pathOf(KEY_B), mp4({ seconds: 60 }));
    await expect(commitIntroVideo(owner, pathOf(KEY_B))).resolves.toMatchObject(
      { ok: true, durationSeconds: 60 },
    );
    expect(calls).toEqual(["write", `delete:profile-media/${pathOf(KEY_A)}`]);
    expect(row.videoIntroPath).toBe(urlOf(pathOf(KEY_B)));
  });

  it("two tabs racing: one video is live and the loser's object is deleted", async () => {
    store(pathOf(KEY_A), mp4());
    store(pathOf(KEY_B), mp4());
    const [a, b] = await Promise.all([
      commitIntroVideo(owner, pathOf(KEY_A)),
      commitIntroVideo(owner, pathOf(KEY_B)),
    ]);
    const outcomes = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
    expect(outcomes).toEqual(["VIDEO_CHANGED", "ok"]);
    const live = row.videoIntroPath;
    expect([urlOf(pathOf(KEY_A)), urlOf(pathOf(KEY_B))]).toContain(live);
    // The only object left is the one the column names.
    expect([...objects.keys()].map(urlOf)).toEqual([live]);
  });

  it("refuses a key that was not minted for this profile, without deleting it", async () => {
    store(`intro/cp2/${KEY_A}.mp4`, mp4());
    await expect(
      commitIntroVideo(owner, `intro/cp2/${KEY_A}.mp4`),
    ).resolves.toEqual({ ok: false, code: "VIDEO_PATH_INVALID" });
    await expect(
      commitIntroVideo(owner, `covers/cp1/${KEY_A}.png`),
    ).resolves.toEqual({ ok: false, code: "VIDEO_PATH_INVALID" });
    expect(calls).toEqual([]);
  });

  it("refuses another user's profile id", async () => {
    store(pathOf(KEY_A), mp4());
    await expect(
      commitIntroVideo(
        { consultantProfileId: "cp1", userId: "u2" },
        pathOf(KEY_A),
      ),
    ).resolves.toEqual({ ok: false, code: "NOT_FOUND" });
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("keeps the object when the range read fails, so the commit can be retried", async () => {
    store(pathOf(KEY_A), mp4());
    mockFetch.mockImplementationOnce(
      async () => new Response(null, { status: 500 }),
    );
    await expect(commitIntroVideo(owner, pathOf(KEY_A))).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(objects.has(pathOf(KEY_A))).toBe(true);
  });

  it("never reads a whole object a server sends instead of the range", async () => {
    store(pathOf(KEY_A), concat(ftyp(), moov(video()), mdat(200_000)));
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
  it("deletes the object, then clears both columns", async () => {
    store(pathOf(KEY_A), mp4());
    await commitIntroVideo(owner, pathOf(KEY_A));
    calls.length = 0;
    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: true,
      removed: true,
    });
    expect(calls).toEqual([`delete:profile-media/${pathOf(KEY_A)}`, "write"]);
    expect(row.videoIntroPath).toBeNull();
    expect(row.videoIntroDurationSeconds).toBeNull();
  });

  it("keeps the columns when the object delete fails", async () => {
    store(pathOf(KEY_A), mp4());
    await commitIntroVideo(owner, pathOf(KEY_A));
    mockDeleteAsset.mockResolvedValueOnce(false);
    await expect(removeIntroVideo(owner)).resolves.toEqual({
      ok: false,
      code: "STORAGE_UNAVAILABLE",
    });
    expect(row.videoIntroPath).toBe(urlOf(pathOf(KEY_A)));
  });
});
