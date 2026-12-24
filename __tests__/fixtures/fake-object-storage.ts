/**
 * An in-memory Supabase Storage for upload pipeline tests: objects keyed by
 * `bucket/path`, folder listings, signed reads (ranged too) served through
 * `fakeStorage.fetch`, copies that need their source and refuse a taken key. Mock `@/lib/supabase-storage-core`
 * with `fakeStorageCore` and spy `globalThis.fetch` with `fakeStorage.fetch`.
 */

const SIGNED = "https://storage.test/signed/";

type StorageError = { status: number; statusCode: string; message: string };

const missing = (): StorageError => ({
  status: 404,
  statusCode: "404",
  message: "Object not found",
});

interface CopyHooks {
  /** Runs before a copy reads its source; a test interleaves another commit here. */
  beforeCopy: ((from: string) => Promise<void> | void) | null;
  /** Runs before a remove; a test interleaves another commit here. */
  beforeRemove:
    ((bucket: string, paths: string[]) => Promise<void> | void) | null;
  /** Fails every copy, or only those whose destination `bucket/path` it accepts. */
  failCopy: boolean | ((destination: string) => boolean);
  /** Runs after a signed read is served; a test replaces the object it read here. */
  afterRead: ((object: string) => void) | null;
}

const objects = new Map<string, Uint8Array>();
const hooks: CopyHooks = {
  beforeCopy: null,
  beforeRemove: null,
  failCopy: false,
  afterRead: null,
};
const calls: string[] = [];

function bucketApi(bucket: string) {
  return {
    /** As Supabase lists: objects directly in `folder`, and each sub-folder once with a null id. */
    list: async (folder: string, _opts?: unknown) => {
      const prefix = folder ? `${bucket}/${folder}/` : `${bucket}/`;
      const entries = new Map<string, { id: string | null; name: string }>();
      for (const key of objects.keys()) {
        if (!key.startsWith(prefix)) continue;
        const [name, ...rest] = key.slice(prefix.length).split("/");
        entries.set(name, { id: rest.length > 0 ? null : name, name });
      }
      return { data: [...entries.values()], error: null };
    },
    info: async (path: string) => {
      const bytes = objects.get(`${bucket}/${path}`);
      return bytes
        ? { data: { size: bytes.length }, error: null }
        : { data: null, error: missing() };
    },
    createSignedUrl: async (path: string, _ttl: number, _opts?: unknown) => ({
      data: {
        signedUrl: `${SIGNED}${encodeURIComponent(`${bucket}/${path}`)}`,
      },
      error: null,
    }),
    createSignedUploadUrl: async (path: string, _opts: unknown) => {
      calls.push(`sign:${bucket}/${path}`);
      return {
        data: {
          signedUrl: `https://storage.test/upload/${bucket}/${path}`,
          token: "tok",
        },
        error: null,
      };
    },
    remove: async (paths: string[]) => {
      await hooks.beforeRemove?.(bucket, paths);
      const removed = paths.filter((p) => {
        calls.push(`remove:${bucket}/${p}`);
        return objects.delete(`${bucket}/${p}`);
      });
      return { data: removed.map((name) => ({ name })), error: null };
    },
    copy: async (
      from: string,
      to: string,
      opts: { destinationBucket: string },
    ) => {
      await hooks.beforeCopy?.(from);
      const destination = `${opts.destinationBucket}/${to}`;
      calls.push(`copy:${bucket}/${from}->${destination}`);
      if (
        hooks.failCopy === true ||
        (typeof hooks.failCopy === "function" && hooks.failCopy(destination))
      ) {
        return {
          data: null,
          error: { status: 500, statusCode: "500", message: "copy failed" },
        };
      }
      const source = objects.get(`${bucket}/${from}`);
      if (!source) return { data: null, error: missing() };
      if (objects.has(destination)) {
        return {
          data: null,
          error: {
            status: 409,
            statusCode: "409",
            message: "The resource already exists",
          },
        };
      }
      objects.set(destination, source);
      return { data: { path: to }, error: null };
    },
  };
}

const EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "text/markdown": "md",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
};

async function deleteAsset(bucket: string, path: string): Promise<boolean> {
  await hooks.beforeRemove?.(bucket, [path]);
  calls.push(`remove:${bucket}/${path}`);
  objects.delete(`${bucket}/${path}`);
  return true;
}

export const fakeStorage = {
  objects,
  hooks,
  calls,
  has: (bucket: string, path: string) => objects.has(`${bucket}/${path}`),
  put: (bucket: string, path: string, bytes: Uint8Array) => {
    objects.set(`${bucket}/${path}`, bytes);
  },
  /** Every key held in `bucket`. */
  keys: (bucket: string) =>
    [...objects.keys()]
      .filter((k) => k.startsWith(`${bucket}/`))
      .map((k) => k.slice(bucket.length + 1)),
  reset: () => {
    objects.clear();
    calls.length = 0;
    hooks.beforeCopy = null;
    hooks.beforeRemove = null;
    hooks.failCopy = false;
    hooks.afterRead = null;
  },
  /** Serves a signed read of a held object, by range when asked; anything else is a network call the test did not expect. */
  fetch: async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!url.startsWith(SIGNED)) throw new Error(`Unexpected fetch: ${url}`);
    const object = decodeURIComponent(url.slice(SIGNED.length));
    const bytes = objects.get(object);
    if (!bytes) return new Response(null, { status: 404 });
    const range = /bytes=(\d+)-(\d+)/.exec(
      new Headers(init?.headers).get("range") ?? "",
    );
    const body = range
      ? bytes.slice(
          Number(range[1]),
          Math.min(Number(range[2]), bytes.length - 1) + 1,
        )
      : new Uint8Array(bytes);
    const response = new Response(body, {
      status: range ? 206 : 200,
      headers: { "content-length": String(body.length) },
    });
    hooks.afterRead?.(object);
    return response;
  },
};

/** A stand-in for `@/lib/supabase-storage-core` over the fake. */
export const fakeStorageCore = {
  __esModule: true,
  supabaseAdmin: { storage: { from: bucketApi } },
  adminStorage: () => ({ from: bucketApi }),
  ensureBucketExists: async () => true,
  generateStorageFileName: (mimeType: string) =>
    `${globalThis.crypto.randomUUID()}.${EXT[mimeType] ?? "bin"}`,
  deleteAsset,
  deleteAppointmentDocument: (path: string) => deleteAsset("documents", path),
  removeObjects: async (bucket: string, paths: string[]) => {
    for (const path of paths) await deleteAsset(bucket, path);
    return true;
  },
};

export const PDF_BYTES = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);
/** A Windows executable header: bytes no upload check accepts. */
export const EXE_BYTES = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

/** Copies into the staging bucket: the claims commits made, as `upload-staging/<key>`. */
export function claimCopies(): string[] {
  return calls
    .filter((c) => c.startsWith("copy:") && c.includes("->upload-staging/"))
    .map((c) => c.slice(c.indexOf("->") + 2));
}

/** Staging keys other than staged grant objects: claims a commit left behind. */
export function claimsLeft(): string[] {
  return [...objects.keys()].filter(
    (k) => k.startsWith("upload-staging/") && k.includes(".claim-"),
  );
}

export const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

type Where = Record<string, unknown>;

/** A Prisma `where` over one in-memory row: equality, null, `startsWith`, `in`, `gt`, `lt`, `not`, `OR` and `AND`. */
export function matchesWhere(
  row: Record<string, unknown>,
  where: Where,
): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR")
      return (condition as Where[]).some((w) => matchesWhere(row, w));
    if (key === "AND")
      return (condition as Where[]).every((w) => matchesWhere(row, w));
    const value = row[key];
    if (condition === null || typeof condition !== "object")
      return value === condition;
    const c = condition as Record<string, unknown>;
    if ("startsWith" in c)
      return (
        typeof value === "string" && value.startsWith(String(c.startsWith))
      );
    if ("in" in c) return (c.in as unknown[]).includes(value);
    if ("gt" in c) return typeof value === "number" && value > Number(c.gt);
    if ("lt" in c)
      return value instanceof Date && c.lt instanceof Date
        ? value < c.lt
        : typeof value === "number" && value < Number(c.lt);
    if ("not" in c) return value !== c.not;
    return false;
  });
}
