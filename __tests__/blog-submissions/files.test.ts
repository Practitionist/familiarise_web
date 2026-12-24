/** @vitest-environment node */
/**
 * Blog submission files through their real routes: what a grant takes, what a commit finds in the
 * bytes, and who may download or remove a file.
 */
import { beforeEach, expect, it, vi } from "vitest";

import {
  EXE_BYTES,
  PDF_BYTES,
  PNG_BYTES,
  fakeStorage,
  fakeStorageCore,
  matchesWhere,
} from "../fixtures/fake-object-storage";

type Row = Record<string, unknown> & { id: string };
const state = vi.hoisted(() => ({
  viewer: { id: "expert", role: "USER" },
  verificationStatus: "VERIFIED",
  rows: [] as Row[],
}));

vi.mock(
  "@/lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
        "../fixtures/fake-object-storage",
      )
    ).fakeStorageCore,
);
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  documentUploadUrlLimiter: {},
  documentCommitLimiter: {},
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: state.viewer } }),
}));
vi.mock("@/lib/prisma", () => {
  type Args = { where: Record<string, unknown>; data: object };
  const find = async ({ where }: Args) =>
    state.rows.find((row) => matchesWhere(row, where)) ?? null;
  const db = {
    expertProfile: {
      findUnique: async () => ({
        id: "profile",
        verificationStatus: state.verificationStatus,
        deletedAt: null,
        user: { role: state.viewer.role },
      }),
    },
    user: { findUnique: async () => ({ erasedAt: null }) },
    $queryRaw: async () => [{ id: state.viewer.id }],
    blogSubmissionFile: {
      findFirst: find,
      findUnique: find,
      count: async ({ where }: Args) =>
        state.rows.filter((row) => matchesWhere(row, where)).length,
      create: async ({ data }: Args) => {
        const row = {
          id: `0190a000-0000-7000-8000-${String(state.rows.length).padStart(12, "0")}`,
          submissionId: null,
          round: null,
          ...data,
        };
        state.rows.push(row);
        return row;
      },
      deleteMany: async ({ where }: Args) => {
        const kept = state.rows.filter((row) => !matchesWhere(row, where));
        const count = state.rows.length - kept.length;
        state.rows = kept;
        return { count };
      },
    },
  };
  return {
    default: {
      ...db,
      $transaction: (run: (tx: typeof db) => Promise<unknown>) => run(db),
    },
  };
});

import { POST as requestUrl } from "@/app/api/consultant/blog-submissions/files/upload-url/route";
import { POST as commit } from "@/app/api/consultant/blog-submissions/files/commit/route";
import { DELETE as remove } from "@/app/api/consultant/blog-submissions/files/[fileId]/route";
import { GET as download } from "@/app/api/uploads/blog-submissions/[fileId]/download/route";
import { BLOG_FILE_MAX_BYTES } from "@/lib/blog-submissions/contract";

const text = (value: string) => new TextEncoder().encode(value);

/** A zip whose entries are empty: only its directory of names matters here. */
function zipOf(names: string[]): Uint8Array {
  const local = [0x50, 0x4b, 0x03, 0x04, ...new Array<number>(26).fill(0)];
  const directory = names.flatMap((name) => {
    const entry = new Uint8Array(46 + name.length);
    entry.set([0x50, 0x4b, 0x01, 0x02]);
    entry[28] = name.length;
    entry.set(text(name), 46);
    return [...entry];
  });
  const end = new Uint8Array(22);
  end.set([0x50, 0x4b, 0x05, 0x06]);
  end[10] = names.length;
  end[16] = local.length;
  return new Uint8Array([...local, ...directory, ...end]);
}
const WORD = zipOf([
  "word/numbering.xml",
  "[Content_Types].xml",
  "word/document.xml",
]);

const post = (body: object) =>
  new Request("http://localhost/x", {
    method: "POST",
    body: JSON.stringify(body),
  });
const answer = async (res: Response) => ({
  status: res.status,
  body: (await res.json()) as Record<string, string>,
});

async function upload(
  kind: "ARTICLE" | "IMAGE",
  originalName: string,
  bytes: Uint8Array,
) {
  const grant = await answer(
    await requestUrl(post({ kind, originalName, fileSize: 10 })),
  );
  if (grant.status !== 200) return grant;
  const { storagePath } = grant.body;
  fakeStorage.put("upload-staging", `blog-submissions/${storagePath}`, bytes);
  return answer(await commit(post({ kind, originalName, storagePath })));
}

beforeEach(() => {
  vi.restoreAllMocks();
  state.viewer = { id: "expert", role: "USER" };
  state.verificationStatus = "VERIFIED";
  state.rows = [];
  fakeStorage.reset();
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});

it.each([
  ["ARTICLE", "draft.docx", WORD],
  ["ARTICLE", "draft.MD", text("# Namaste\n\nनमस्ते, some <b>text</b>.")],
  ["IMAGE", "chart.png", PNG_BYTES],
] as const)("takes a real %s, %s", async (kind, name, bytes) => {
  const { status, body } = await upload(kind, name, bytes);
  expect(status).toBe(200);
  expect(body).toMatchObject({ kind, originalName: name, round: null });
  expect(body).not.toHaveProperty("storagePath");
  expect(fakeStorage.keys("blog-submissions")).toHaveLength(1);
  expect(fakeStorage.keys("upload-staging")).toEqual([]);
});

it.each([
  ["ARTICLE", "draft.pdf"],
  ["ARTICLE", "draft.html"],
  ["ARTICLE", "chart.png"],
  ["ARTICLE", "draft"],
  ["IMAGE", "logo.svg"],
  ["IMAGE", "loop.gif"],
  ["IMAGE", "draft.md"],
] as const)("grants no upload for a %s called %s", async (kind, name) => {
  const { status, body } = await upload(kind, name, PNG_BYTES);
  expect(status).toBe(415);
  expect(body.code).toBe("UNSUPPORTED_FILE_TYPE");
});

it.each([
  [
    "a spreadsheet",
    "draft.docx",
    zipOf(["[Content_Types].xml", "xl/workbook.xml"]),
  ],
  [
    "a macro document",
    "draft.docx",
    zipOf(["[Content_Types].xml", "word/document.xml", "word/vbaProject.bin"]),
  ],
  ["a cut zip", "draft.docx", WORD.slice(0, -10)],
  ["a program", "draft.docx", EXE_BYTES],
  [
    "text that is not UTF-8",
    "draft.md",
    new Uint8Array([0x23, 0x20, 0xe9, 0x74]),
  ],
  ["binary data", "draft.md", new Uint8Array([0x61, 0x00, 0x62])],
  ["a web page", "draft.md", text("\n<!DOCTYPE html><p>Hi")],
  ["an SVG", "draft.md", text("<svg onload=alert(1)>")],
  ["a PDF", "draft.md", PDF_BYTES],
])("refuses %s named %s and keeps no copy", async (_what, name, bytes) => {
  const { status, body } = await upload("ARTICLE", name, bytes);
  expect(status).toBe(415);
  expect(body.code).toBe("UNSUPPORTED_FILE_TYPE");
  expect(state.rows).toEqual([]);
  expect([...fakeStorage.objects.keys()]).toEqual([]);
});

it.each(["ARTICLE", "IMAGE"] as const)(
  "refuses an %s over its limit, declared or found at the commit",
  async (kind) => {
    const [name, head] =
      kind === "ARTICLE"
        ? (["a.md", text("# Hi")] as const)
        : (["a.png", PNG_BYTES] as const);
    const fileSize = BLOG_FILE_MAX_BYTES[kind] + 1;
    const declared = await answer(
      await requestUrl(post({ kind, originalName: name, fileSize })),
    );
    expect(declared.body.code).toBe("FILE_TOO_LARGE");

    const bytes = new Uint8Array(fileSize).fill(0x61);
    bytes.set(head);
    const found = await upload(kind, name, bytes);
    expect(found).toMatchObject({
      status: 413,
      body: { code: "FILE_TOO_LARGE" },
    });
    expect([...fakeStorage.objects.keys()]).toEqual([]);
  },
);

it("refuses an unapproved expert, and a grant under somebody else's folder", async () => {
  const grant = await answer(
    await requestUrl(
      post({ kind: "IMAGE", originalName: "a.png", fileSize: 8 }),
    ),
  );
  state.viewer = { id: "other", role: "USER" };
  const stolen = await answer(
    await commit(
      post({
        kind: "IMAGE",
        originalName: "a.png",
        storagePath: grant.body.storagePath,
      }),
    ),
  );
  expect(stolen.body.code).toBe("INVALID_INPUT");

  state.verificationStatus = "UNDER_REVIEW";
  expect((await upload("IMAGE", "a.png", PNG_BYTES)).status).toBe(403);
});

it("lets the owner and, once submitted, a reviewer download an attachment, and nobody else", async () => {
  const { body } = await upload("ARTICLE", "draft.md", text("# Hi"));
  const get = (viewer: typeof state.viewer) => {
    state.viewer = viewer;
    return download(
      new Request(`http://localhost${body.downloadUrl}?disposition=inline`),
      {
        params: Promise.resolve({ fileId: body.id }),
      },
    );
  };
  const owner = { id: "expert", role: "USER" };
  const staff = { id: "op", role: "STAFF" };

  const storage = fakeStorageCore.supabaseAdmin.storage;
  const sign = vi.fn();
  const { from } = storage;
  vi.spyOn(storage, "from").mockImplementation((bucket) => {
    const api = from(bucket);
    return {
      ...api,
      createSignedUrl: (path, ttl, options) => {
        sign(bucket, ttl, options);
        return api.createSignedUrl(path, ttl, options);
      },
    };
  });
  expect((await get(owner)).status).toBe(302);
  // Asked for inline, still an attachment, for a minute.
  expect(sign).toHaveBeenCalledWith("blog-submissions", 60, {
    download: "draft.md",
  });
  expect((await get(staff)).status).toBe(404);
  expect((await get({ id: "other", role: "USER" })).status).toBe(404);

  state.rows[0].submissionId = "submission";
  expect((await get(staff)).status).toBe(302);
  expect((await get({ id: "other", role: "USER" })).status).toBe(404);
});

it("removes only the caller's own file, and only before it is submitted", async () => {
  const { body } = await upload("IMAGE", "a.png", PNG_BYTES);
  const del = async () =>
    (
      await remove(new Request("http://localhost/x", { method: "DELETE" }), {
        params: Promise.resolve({ fileId: body.id }),
      })
    ).status;

  state.viewer = { id: "other", role: "USER" };
  expect(await del()).toBe(404);
  state.viewer = { id: "expert", role: "USER" };
  state.rows[0].submissionId = "submission";
  expect(await del()).toBe(404);
  state.rows[0].submissionId = null;
  expect(await del()).toBe(200);
  expect(fakeStorage.keys("blog-submissions")).toEqual([]);
});
