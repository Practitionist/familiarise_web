/**
 * Public-bucket object URLs, built exactly as supabase-js `getPublicUrl` builds
 * them, and the inverse. The image commit writes columns with the first and
 * the orphan sweep reads them with the second, so the two cannot disagree.
 * Pure: no client, no environment read.
 */

function publicObjectPrefix(supabaseUrl: string, bucket: string): string {
  const base = supabaseUrl.trim();
  const storage = new URL("storage/v1", base.endsWith("/") ? base : `${base}/`)
    .href;
  return encodeURI(`${storage}/object/public/${bucket}/`);
}

/** The public URL of `path` in `bucket`. */
export function publicObjectUrl(
  supabaseUrl: string,
  bucket: string,
  path: string,
): string {
  return publicObjectPrefix(supabaseUrl, bucket) + encodeURI(path);
}

/** The object path a stored public URL names in `bucket`; null for any other value. */
export function storagePathFromPublicUrl(
  supabaseUrl: string,
  bucket: string,
  url: string,
): string | null {
  const prefix = publicObjectPrefix(supabaseUrl, bucket);
  if (!url.startsWith(prefix)) return null;
  const encoded = url.slice(prefix.length).split(/[?#]/)[0];
  let path: string;
  try {
    path = decodeURI(encoded);
  } catch {
    return null;
  }
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return path;
}
