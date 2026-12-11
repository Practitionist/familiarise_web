import * as z from "zod";

const HEARTBEAT_TIMEOUT_MS = 3_000;

/** What a Better Stack heartbeat ping did; stored on the run row of the job that sent it. */
export const heartbeatResultSchema = z.enum([
  "pinged",
  "pinged-fail",
  "ping-failed",
  "not-configured",
]);
export type HeartbeatResult = z.infer<typeof heartbeatResultSchema>;

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/** Pings a Better Stack heartbeat, `/fail` when `ok` is false; never throws. */
export async function pingBetterStackHeartbeat(
  url: string | undefined,
  ok: boolean,
): Promise<HeartbeatResult> {
  const base = url?.trim();
  if (!base) return "not-configured";
  try {
    const res = await fetch(
      ok ? base : `${withoutTrailingSlashes(base)}/fail`,
      {
        cache: "no-store",
        signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
      },
    );
    if (!res.ok) return "ping-failed";
    return ok ? "pinged" : "pinged-fail";
  } catch {
    return "ping-failed";
  }
}
