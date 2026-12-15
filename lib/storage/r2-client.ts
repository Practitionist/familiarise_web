import { createHash, createHmac } from "node:crypto";

export const R2_MULTIPART_PART_SIZE = 10 * 1024 * 1024; // 10 MB
/** AbortMultipartUpload gets its own deadline: it runs after the caller's signal may have fired. */
const ABORT_UPLOAD_TIMEOUT_MS = 15_000;

const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

interface R2Config {
  endpoint: URL;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** `bucket` overrides R2_BUCKET for a second bucket on the same credentials. */
function getR2Config(bucketOverride?: string): R2Config | null {
  const endpoint = process.env.R2_S3_ENDPOINT?.trim();
  const bucket = bucketOverride?.trim() || process.env.R2_BUCKET?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  try {
    return {
      endpoint: new URL(endpoint),
      bucket,
      accessKeyId,
      secretAccessKey,
    };
  } catch {
    return null;
  }
}

export function isR2Configured(): boolean {
  return getR2Config() !== null;
}

function requireR2Config(bucket?: string): R2Config {
  const config = getR2Config(bucket);
  if (!config) {
    throw new Error(
      "Cloudflare R2 is not configured (R2_S3_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)",
    );
  }
  return config;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}`,
  );
}

function encodeObjectKey(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

/** Path-style object URI under the endpoint's own path prefix; a null key is the bucket itself. */
function objectUri(config: R2Config, key: string | null): string {
  const path = config.endpoint.pathname;
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  const prefix = path.slice(0, end);
  const bucketUri = `${prefix}/${encodeRfc3986(config.bucket)}`;
  return key === null ? bucketUri : `${bucketUri}/${encodeObjectKey(key)}`;
}

function formatAmzTimestamps(now: Date): {
  amzDate: string;
  dateStamp: string;
} {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, "auto");
  const kService = hmacSha256(kRegion, "s3");
  return hmacSha256(kService, "aws4_request");
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** Zero-copy fetch body over the Buffer's own bytes. */
function bodyView(buf: Buffer): Uint8Array<ArrayBuffer> {
  return buf.buffer instanceof ArrayBuffer
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf);
}

function formatR2ErrorDetail(errorText: string): string {
  return errorText ? `: ${errorText.slice(0, 300)}` : "";
}

function buildCanonicalQueryString(
  params: Record<string, string | undefined>,
): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v ?? "")] as const)
    .sort(
      ([aKey, aVal], [bKey, bVal]) =>
        compareCodeUnits(aKey, bKey) || compareCodeUnits(aVal, bVal),
    )
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

function signR2Request(opts: {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  key: string | null;
  bucket?: string;
  query?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  payloadHash?: string;
}): {
  url: string;
  headers: Record<string, string>;
} {
  const config = requireR2Config(opts.bucket);
  const { amzDate, dateStamp } = formatAmzTimestamps(new Date());
  const host = config.endpoint.host;
  const canonicalUri = objectUri(config, opts.key);
  const canonicalQuery = buildCanonicalQueryString(opts.query ?? {});
  const payloadHash = opts.payloadHash ?? EMPTY_PAYLOAD_SHA256;

  const rawHeaders: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      rawHeaders[k.toLowerCase()] = v.trim();
    }
  }

  const sortedHeaderKeys = Object.keys(rawHeaders).sort(compareCodeUnits);
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${rawHeaders[k]}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    opts.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signature = createHmac(
    "sha256",
    deriveSigningKey(config.secretAccessKey, dateStamp),
  )
    .update(stringToSign, "utf8")
    .digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const requestHeaders: Record<string, string> = {
    ...rawHeaders,
    authorization,
  };
  delete requestHeaders.host;

  const querySuffix = canonicalQuery ? `?${canonicalQuery}` : "";
  return {
    url: `${config.endpoint.origin}${canonicalUri}${querySuffix}`,
    headers: requestHeaders,
  };
}

/** SigV4 query-string presign; `signedHeaders` beyond `host` must be sent verbatim by the client. */
function presignR2Url(opts: {
  method: "GET" | "PUT";
  key: string;
  bucket?: string;
  expiresInSeconds: number;
  now?: Date;
  query?: Record<string, string | undefined>;
  signedHeaders?: Record<string, string>;
}): string {
  const config = requireR2Config(opts.bucket);
  const { amzDate, dateStamp } = formatAmzTimestamps(opts.now ?? new Date());
  const expires = Math.max(
    1,
    Math.min(604800, Math.floor(opts.expiresInSeconds)),
  );
  const host = config.endpoint.host;
  const canonicalUri = objectUri(config, opts.key);
  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
  const headers: Record<string, string> = { host };
  for (const [k, v] of Object.entries(opts.signedHeaders ?? {})) {
    headers[k.toLowerCase()] = v.trim();
  }
  const headerKeys = Object.keys(headers).sort(compareCodeUnits);
  const signedHeaderList = headerKeys.join(";");

  const canonicalQuery = buildCanonicalQueryString({
    ...opts.query,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${config.accessKeyId}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": signedHeaderList,
  });

  const canonicalRequest = [
    opts.method,
    canonicalUri,
    canonicalQuery,
    headerKeys.map((k) => `${k}:${headers[k]}\n`).join(""),
    signedHeaderList,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signature = createHmac(
    "sha256",
    deriveSigningKey(config.secretAccessKey, dateStamp),
  )
    .update(stringToSign, "utf8")
    .digest("hex");

  return `${config.endpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * SigV4 presigned GET URL. Only `host` is signed, so HTTP Range requests work.
 * `responseContentDisposition` makes R2 answer with that Content-Disposition.
 */
export function createR2PresignedGetUrl(opts: {
  key: string;
  bucket?: string;
  expiresInSeconds?: number;
  now?: Date;
  responseContentDisposition?: string;
}): string {
  return presignR2Url({
    method: "GET",
    key: opts.key,
    bucket: opts.bucket,
    expiresInSeconds: opts.expiresInSeconds ?? 14400,
    now: opts.now,
    query: {
      "response-content-disposition": opts.responseContentDisposition,
    },
  });
}

/** The header R2 honours on PutObject to refuse writing over an existing key. */
export const R2_CREATE_ONLY_HEADER = { "If-None-Match": "*" } as const;

/**
 * SigV4 presigned PUT URL that signs `content-type` and `content-length`, so
 * the browser must upload exactly the declared type and byte count.
 * `createOnly` also signs `If-None-Match: *`: the key can be written once, never overwritten.
 */
export function createR2PresignedPutUrl(opts: {
  key: string;
  bucket?: string;
  contentType: string;
  contentLength: number;
  expiresInSeconds: number;
  createOnly?: boolean;
  now?: Date;
}): string {
  return presignR2Url({
    method: "PUT",
    key: opts.key,
    bucket: opts.bucket,
    expiresInSeconds: opts.expiresInSeconds,
    now: opts.now,
    signedHeaders: {
      "content-type": opts.contentType,
      "content-length": String(opts.contentLength),
      ...(opts.createOnly ? R2_CREATE_ONLY_HEADER : {}),
    },
  });
}

/** An `If-Match` read found the object no longer has the ETag it was inspected under. */
export class R2PreconditionFailedError extends Error {
  constructor(key: string) {
    super(`R2 object ${key} changed since it was read`);
    this.name = "R2PreconditionFailedError";
  }
}

/** Reads at most `limit` bytes of `body`; a body that holds more is cancelled and refused. */
async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  key: string,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(limit);
  if (!body) return bytes.subarray(0, 0);
  const reader = body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, received);
      if (received + value.length > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `R2 ranged GET of ${key} sent more than the ${limit} bytes asked for`,
        );
      }
      bytes.set(value, received);
      received += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Bytes [start, endInclusive] of an object through one Range GET; null when the
 * key does not exist. With `ifMatch`, a changed object throws `R2PreconditionFailedError`.
 * Only a 206 of at most the asked length is read; anything else is refused unread.
 */
export async function getR2ObjectRange(opts: {
  key: string;
  bucket?: string;
  start: number;
  endInclusive: number;
  ifMatch?: string;
  signal?: AbortSignal;
}): Promise<Uint8Array | null> {
  const signed = signR2Request({
    method: "GET",
    key: opts.key,
    bucket: opts.bucket,
    headers: {
      range: `bytes=${opts.start}-${opts.endInclusive}`,
      ...(opts.ifMatch ? { "if-match": opts.ifMatch } : {}),
    },
  });
  const response = await fetch(signed.url, {
    method: "GET",
    headers: signed.headers,
    signal: opts.signal,
  });
  if (response.status === 404) return null;
  if (response.status === 412) throw new R2PreconditionFailedError(opts.key);
  if (!response.ok) {
    const detail = formatR2ErrorDetail(await response.text().catch(() => ""));
    throw new Error(
      `R2 ranged GET failed (${response.status} ${response.statusText})${detail}`,
    );
  }
  const limit = opts.endInclusive - opts.start + 1;
  const declared = response.headers.get("content-length");
  if (
    response.status !== 206 ||
    (declared !== null && Number(declared) > limit)
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      response.status === 206
        ? `R2 ranged GET of ${opts.key} sent more than the ${limit} bytes asked for`
        : `R2 ranged GET of ${opts.key} ignored the range (${response.status})`,
    );
  }
  return readBoundedBody(response.body, limit, opts.key);
}

async function putR2Object(opts: {
  key: string;
  body: Buffer;
  contentType?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const signed = signR2Request({
    method: "PUT",
    key: opts.key,
    headers: opts.contentType ? { "content-type": opts.contentType } : {},
    payloadHash: sha256Hex(opts.body),
  });

  const response = await fetch(signed.url, {
    method: "PUT",
    headers: signed.headers,
    body: bodyView(opts.body),
    signal: opts.signal,
  });

  if (!response.ok) {
    const detail = formatR2ErrorDetail(await response.text().catch(() => ""));
    throw new Error(
      `R2 PUT failed (${response.status} ${response.statusText})${detail}`,
    );
  }
}

/** R2 no longer holds the multipart upload: it was completed, aborted or expired. */
export class R2NoSuchUploadError extends Error {
  constructor(key: string) {
    super(`R2 has no multipart upload for ${key}`);
    this.name = "R2NoSuchUploadError";
  }
}

const isNoSuchUpload = (status: number, body: string) =>
  status === 404 && /<Code>NoSuchUpload<\/Code>/.test(body);

/** Starts a multipart upload and returns R2's upload id. */
export async function createR2MultipartUpload(opts: {
  key: string;
  contentType?: string;
  bucket?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const signed = signR2Request({
    method: "POST",
    key: opts.key,
    bucket: opts.bucket,
    query: { uploads: "" },
    headers: opts.contentType ? { "content-type": opts.contentType } : {},
  });

  const response = await fetch(signed.url, {
    method: "POST",
    headers: signed.headers,
    signal: opts.signal,
  });

  if (!response.ok) {
    const detail = formatR2ErrorDetail(await response.text().catch(() => ""));
    throw new Error(
      `R2 CreateMultipartUpload failed (${response.status} ${response.statusText})${detail}`,
    );
  }

  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(await response.text());
  if (!match?.[1]) {
    throw new Error("R2 CreateMultipartUpload response missing UploadId");
  }
  return unescapeXml(match[1].trim());
}

/**
 * SigV4 presigned PUT for one part. `content-length` is signed, so the browser
 * must send exactly `contentLength` bytes for that part number.
 */
export function createR2PresignedUploadPartUrl(opts: {
  key: string;
  uploadId: string;
  partNumber: number;
  contentLength: number;
  expiresInSeconds: number;
  bucket?: string;
  now?: Date;
}): string {
  return presignR2Url({
    method: "PUT",
    key: opts.key,
    bucket: opts.bucket,
    expiresInSeconds: opts.expiresInSeconds,
    now: opts.now,
    query: { partNumber: String(opts.partNumber), uploadId: opts.uploadId },
    signedHeaders: { "content-length": String(opts.contentLength) },
  });
}

/** ListParts pages (S3 caps an upload at 10,000 parts, 1,000 a page); one more page means a marker that never ends. */
const LIST_PARTS_PAGE_SIZE = 1000;
const LIST_PARTS_MAX_PAGES = 11;

/** Every part R2 holds for the upload, in part order; throws `R2NoSuchUploadError` once it is gone. */
export async function listR2MultipartParts(opts: {
  key: string;
  uploadId: string;
  bucket?: string;
  signal?: AbortSignal;
}): Promise<Array<{ partNumber: number; size: number; etag: string }>> {
  const parts: Array<{ partNumber: number; size: number; etag: string }> = [];
  let marker: string | undefined;
  for (let page = 0; page < LIST_PARTS_MAX_PAGES; page++) {
    const signed = signR2Request({
      method: "GET",
      key: opts.key,
      bucket: opts.bucket,
      query: {
        uploadId: opts.uploadId,
        "max-parts": String(LIST_PARTS_PAGE_SIZE),
        "part-number-marker": marker,
      },
    });
    const response = await fetch(signed.url, {
      method: "GET",
      headers: signed.headers,
      signal: opts.signal,
    });
    // A body that fails to arrive after a 200 is no part list: the read's error propagates.
    const xml = response.ok
      ? await response.text()
      : await response.text().catch(() => "");
    if (isNoSuchUpload(response.status, xml)) {
      throw new R2NoSuchUploadError(opts.key);
    }
    if (!response.ok) {
      throw new Error(
        `R2 ListParts failed (${response.status} ${response.statusText})${formatR2ErrorDetail(xml)}`,
      );
    }
    for (const match of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
      const block = match[1] ?? "";
      const partNumber = Number(
        /<PartNumber>(\d+)<\/PartNumber>/.exec(block)?.[1],
      );
      const size = Number(/<Size>(\d+)<\/Size>/.exec(block)?.[1]);
      const etag = unescapeXml(/<ETag>([^<]*)<\/ETag>/.exec(block)?.[1] ?? "");
      if (!Number.isSafeInteger(partNumber) || !Number.isSafeInteger(size)) {
        throw new Error(
          "R2 ListParts returned a part without a number or size",
        );
      }
      parts.push({ partNumber, size, etag });
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) {
      return parts.sort((a, b) => a.partNumber - b.partNumber);
    }
    const next = /<NextPartNumberMarker>(\d+)<\/NextPartNumberMarker>/.exec(
      xml,
    )?.[1];
    if (!next || (marker !== undefined && Number(next) <= Number(marker))) {
      throw new Error("R2 ListParts page marker did not advance");
    }
    marker = next;
  }
  throw new Error("R2 ListParts returned more pages than an upload can hold");
}

async function uploadMultipartPart(opts: {
  key: string;
  uploadId: string;
  partNumber: number;
  body: Buffer;
  signal?: AbortSignal;
}): Promise<string> {
  const signed = signR2Request({
    method: "PUT",
    key: opts.key,
    query: {
      partNumber: String(opts.partNumber),
      uploadId: opts.uploadId,
    },
    payloadHash: sha256Hex(opts.body),
  });

  const response = await fetch(signed.url, {
    method: "PUT",
    headers: signed.headers,
    body: bodyView(opts.body),
    signal: opts.signal,
  });

  if (!response.ok) {
    const detail = formatR2ErrorDetail(await response.text().catch(() => ""));
    throw new Error(
      `R2 UploadPart #${opts.partNumber} failed (${response.status} ${response.statusText})${detail}`,
    );
  }

  const etag = response.headers.get("etag");
  if (!etag) {
    throw new Error(
      `R2 UploadPart #${opts.partNumber} response missing ETag header`,
    );
  }
  return etag;
}

/** S3 may answer CompleteMultipartUpload with 200 and an `<Error>` body. */
function parseCompleteMultipartUploadResponse(key: string, xml: string): void {
  if (/<Error>/.test(xml)) {
    const code = /<Code>([^<]*)<\/Code>/.exec(xml)?.[1] ?? "Unknown";
    if (code === "NoSuchUpload") throw new R2NoSuchUploadError(key);
    const message = /<Message>([^<]*)<\/Message>/.exec(xml)?.[1] ?? "";
    throw new Error(`R2 CompleteMultipartUpload error ${code}: ${message}`);
  }
  if (!/<CompleteMultipartUploadResult[\s>/]/.test(xml)) {
    throw new Error(
      `R2 CompleteMultipartUpload returned an unexpected body${formatR2ErrorDetail(xml)}`,
    );
  }
}

/** Joins the parts into the object; throws `R2NoSuchUploadError` when R2 no longer holds the upload. */
export async function completeR2MultipartUpload(opts: {
  key: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string }>;
  bucket?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const partsXml = opts.parts
    .map(
      (p) =>
        `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`,
    )
    .join("");
  const bodyBuffer = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`,
    "utf8",
  );

  const signed = signR2Request({
    method: "POST",
    key: opts.key,
    bucket: opts.bucket,
    query: { uploadId: opts.uploadId },
    headers: { "content-type": "application/xml" },
    payloadHash: sha256Hex(bodyBuffer),
  });

  const response = await fetch(signed.url, {
    method: "POST",
    headers: signed.headers,
    body: bodyView(bodyBuffer),
    signal: opts.signal,
  });

  const text = await response.text().catch(() => "");
  if (isNoSuchUpload(response.status, text)) {
    throw new R2NoSuchUploadError(opts.key);
  }
  if (!response.ok) {
    throw new Error(
      `R2 CompleteMultipartUpload failed (${response.status} ${response.statusText})${formatR2ErrorDetail(text)}`,
    );
  }
  parseCompleteMultipartUploadResponse(opts.key, text);
}

/**
 * Discards the upload and its parts under `signal`, or under its own deadline
 * when given none, since it often runs after the caller's signal fired. An
 * upload R2 no longer holds is success.
 */
export async function abortR2MultipartUpload(opts: {
  key: string;
  uploadId: string;
  bucket?: string;
  signal?: AbortSignal;
}): Promise<{ success: boolean; notFound?: boolean; error?: string }> {
  try {
    const signed = signR2Request({
      method: "DELETE",
      key: opts.key,
      bucket: opts.bucket,
      query: { uploadId: opts.uploadId },
    });
    const response = await fetch(signed.url, {
      method: "DELETE",
      headers: signed.headers,
      signal: opts.signal ?? AbortSignal.timeout(ABORT_UPLOAD_TIMEOUT_MS),
    });
    const text = response.ok ? "" : await response.text().catch(() => "");
    // Only NoSuchUpload confirms the upload is gone; NoSuchBucket and other 404s confirm nothing.
    if (isNoSuchUpload(response.status, text)) {
      return { success: true, notFound: true };
    }
    if (!response.ok) {
      const detail = formatR2ErrorDetail(text);
      return {
        success: false,
        error: `R2 AbortMultipartUpload failed (${response.status} ${response.statusText})${detail}`,
      };
    }
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: `R2 AbortMultipartUpload failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Stream to R2 in bounded parts: a single PUT up to one part, multipart above
 * it, every non-final part exactly `partSize` (R2 requires equal sizes).
 * `signal` cancels every R2 request; any failure aborts the multipart upload.
 */
export async function streamMultipartToR2(opts: {
  key: string;
  stream: ReadableStream<Uint8Array>;
  contentType?: string;
  maxBytes?: number;
  partSize?: number;
  signal?: AbortSignal;
}): Promise<{ key: string; size: number; parts: number }> {
  const partSize = opts.partSize ?? R2_MULTIPART_PART_SIZE;
  const { signal } = opts;
  const reader = opts.stream.getReader();
  const cancelReader = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", cancelReader, { once: true });

  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let totalBytes = 0;
  let uploadId: string | null = null;
  let partNumber = 1;
  const completedParts: Array<{ partNumber: number; etag: string }> = [];

  // The remainder is copied out so the part's slab is freed once its PUT ends.
  const takeBytes = (count: number): Buffer => {
    const combined = Buffer.concat(chunks, bufferedBytes);
    const remainder = Buffer.from(combined.subarray(count));
    chunks = remainder.byteLength > 0 ? [remainder] : [];
    bufferedBytes = remainder.byteLength;
    return combined.subarray(0, count);
  };

  // Before multipart starts, exactly one part's worth still fits a single PUT.
  const hasFullPart = () =>
    uploadId === null ? bufferedBytes > partSize : bufferedBytes >= partSize;

  const flushFullParts = async () => {
    while (hasFullPart()) {
      signal?.throwIfAborted();
      uploadId ??= await createR2MultipartUpload({
        key: opts.key,
        contentType: opts.contentType,
        signal,
      });
      const etag = await uploadMultipartPart({
        key: opts.key,
        uploadId,
        partNumber,
        body: takeBytes(partSize),
        signal,
      });
      completedParts.push({ partNumber, etag });
      partNumber += 1;
    }
  };

  try {
    signal?.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (opts.maxBytes !== undefined && totalBytes > opts.maxBytes) {
        throw new Error(
          `Recording stream exceeded the ${Math.round(opts.maxBytes / 1024 / 1024)}MB ceiling`,
        );
      }

      chunks.push(
        Buffer.from(value.buffer, value.byteOffset, value.byteLength),
      );
      bufferedBytes += value.byteLength;
      await flushFullParts();
    }

    signal?.throwIfAborted();
    if (!uploadId) {
      await putR2Object({
        key: opts.key,
        body: Buffer.concat(chunks, bufferedBytes),
        contentType: opts.contentType,
        signal,
      });
      return { key: opts.key, size: totalBytes, parts: 1 };
    }

    if (bufferedBytes > 0) {
      const finalPart = Buffer.concat(chunks, bufferedBytes);
      chunks = [];
      bufferedBytes = 0;
      const etag = await uploadMultipartPart({
        key: opts.key,
        uploadId,
        partNumber,
        body: finalPart,
        signal,
      });
      completedParts.push({ partNumber, etag });
    }

    signal?.throwIfAborted();
    await completeR2MultipartUpload({
      key: opts.key,
      uploadId,
      parts: completedParts,
      signal,
    });

    return { key: opts.key, size: totalBytes, parts: completedParts.length };
  } catch (error) {
    cancelReader();
    if (uploadId) {
      await abortR2MultipartUpload({ key: opts.key, uploadId });
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancelReader);
    reader.releaseLock();
  }
}

/** Stored object size and ETag from HeadObject, or null when the key does not exist. */
export async function headR2Object(opts: {
  key: string;
  bucket?: string;
  signal?: AbortSignal;
}): Promise<{ contentLength: number; etag?: string } | null> {
  const signed = signR2Request({
    method: "HEAD",
    key: opts.key,
    bucket: opts.bucket,
  });
  const response = await fetch(signed.url, {
    method: "HEAD",
    headers: signed.headers,
    signal: opts.signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(
      `R2 HEAD failed (${response.status} ${response.statusText})`,
    );
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
    throw new Error("R2 HEAD response missing a valid Content-Length");
  }
  const etag = response.headers.get("etag");
  return etag ? { contentLength, etag } : { contentLength };
}

/**
 * One ListObjectsV2 page of keys under `prefix`, after `startAfter` when given;
 * `truncated` means more keys remain. `objects` pairs each key with its age.
 */
/** R2 said the bucket does not exist, as opposed to failing to answer. */
export class R2NoSuchBucketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "R2NoSuchBucketError";
  }
}

export async function listR2Keys(opts: {
  prefix: string;
  maxKeys: number;
  bucket?: string;
  startAfter?: string;
  signal?: AbortSignal;
}): Promise<{
  keys: string[];
  truncated: boolean;
  objects: Array<{ key: string; lastModified: Date | null }>;
}> {
  const signed = signR2Request({
    method: "GET",
    key: null,
    bucket: opts.bucket,
    query: {
      "list-type": "2",
      prefix: opts.prefix,
      "max-keys": String(opts.maxKeys),
      "start-after": opts.startAfter,
    },
  });
  const response = await fetch(signed.url, {
    method: "GET",
    headers: signed.headers,
    signal: opts.signal,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const message = `R2 ListObjectsV2 failed (${response.status} ${response.statusText})${formatR2ErrorDetail(body)}`;
    if (response.status === 404 && /<Code>NoSuchBucket<\/Code>/.test(body)) {
      throw new R2NoSuchBucketError(message);
    }
    throw new Error(message);
  }
  const xml = await response.text();
  const objects = Array.from(
    xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g),
    (m) => {
      const block = m[1] ?? "";
      const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(block)?.[1];
      const at = modified ? new Date(modified) : null;
      return {
        key: unescapeXml(/<Key>([^<]*)<\/Key>/.exec(block)?.[1] ?? ""),
        lastModified: at && !Number.isNaN(at.getTime()) ? at : null,
      };
    },
  );
  return {
    keys: Array.from(xml.matchAll(/<Key>([^<]*)<\/Key>/g), (m) =>
      unescapeXml(m[1] ?? ""),
    ),
    truncated: /<IsTruncated>true<\/IsTruncated>/.test(xml),
    objects,
  };
}

const isNoSuchKey = (status: number, body: string) =>
  status === 404 && /<Code>NoSuchKey<\/Code>/.test(body);

/** Delete an object; only a NoSuchKey 404 counts as already gone, so a missing bucket fails. */
export async function deleteR2Object(opts: {
  key: string;
  bucket?: string;
  signal?: AbortSignal;
}): Promise<{ success: boolean; notFound?: boolean; error?: string }> {
  const signed = signR2Request({
    method: "DELETE",
    key: opts.key,
    bucket: opts.bucket,
  });

  const response = await fetch(signed.url, {
    method: "DELETE",
    headers: signed.headers,
    signal: opts.signal,
  });

  const text = response.ok ? "" : await response.text().catch(() => "");
  if (isNoSuchKey(response.status, text)) {
    return { success: true, notFound: true };
  }

  if (!response.ok) {
    return {
      success: false,
      error: `R2 DELETE failed (${response.status} ${response.statusText})${formatR2ErrorDetail(text)}`,
    };
  }

  return { success: true };
}
