import { NextRequest } from "next/server";

/** The request a route handler gets: middleware's rewritten headers, as Next forwards them. */
export function forwardedRequest(
  response: Response,
  original: NextRequest,
  body?: string,
): NextRequest {
  const names = response.headers.get("x-middleware-override-headers");
  if (names === null) throw new Error("middleware forwarded no headers");
  const headers = new Headers();
  for (const name of names.split(",")) {
    const value = response.headers.get(`x-middleware-request-${name}`);
    if (value !== null) headers.set(name, value);
  }
  return new NextRequest(original.url, {
    method: original.method,
    headers,
    body,
  });
}

export const MAINTENANCE_OFF = {
  phase: "OFF",
  reason: null,
  estimatedEnd: null,
  bypassSecret: null,
};
