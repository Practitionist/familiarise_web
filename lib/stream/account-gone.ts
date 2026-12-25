import { STREAM_TOKEN_TTL_SECONDS } from "@/lib/stream/token-ttl";

/** The cut is dated before its transaction commits; a token can be minted in between. */
const COMMIT_MARGIN_MS = 5 * 60_000;

/** Stream answered that it has no live account under this id. */
export function isMissingStreamAccount(message: string): boolean {
  return /\buser \S+ (?:was deleted|does not exist)|target ID not found/.test(
    message,
  );
}

/**
 * Whether a refused token revocation left nothing to revoke. A deleted account
 * cannot connect. One Stream has never seen is created by its first connect, so
 * it stays owed until every token issued before the cut has expired.
 */
export function hasNoTokenToRevoke(
  error: unknown,
  cut: Date,
  now = Date.now(),
): boolean {
  if (!(error instanceof Error) || !isMissingStreamAccount(error.message)) {
    return false;
  }
  return (
    /\bwas deleted\b/.test(error.message) ||
    now - cut.getTime() > STREAM_TOKEN_TTL_SECONDS * 1000 + COMMIT_MARGIN_MS
  );
}
