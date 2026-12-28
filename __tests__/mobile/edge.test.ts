/**
 * @vitest-environment node
 */

/** What the edge does with a request for the app's API, and with a token anywhere else. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => vi.fn());
vi.mock("../../lib/maintenance-edge", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-edge")>(
    "../../lib/maintenance-edge",
  )),
  getMaintenanceState: () => state(),
}));

import { NextRequest } from "next/server";
import { middleware } from "../../middleware";
import { MOBILE_API_HEADER } from "../../lib/mobile/v1/path";
import { ErrorResponse } from "../../schemas/mobile/v1/common";
import { MAINTENANCE_OFF, forwardedRequest } from "./harness";

const TOKEN = "abcDEF123.c2lnbmF0dXJl%2B%3D";
const COOKIE = `__Secure-better-auth.session_token=${TOKEN}`;

let lastIp = 0;
const request = (
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "x-forwarded-for": `203.0.113.${lastIp}`, ...headers },
  });

async function forwarded(path: string, headers: Record<string, string>) {
  const original = request(path, headers);
  const { headers: sent } = forwardedRequest(
    await middleware(original),
    original,
  );
  return {
    cookie: sent.get("cookie"),
    authorization: sent.get("authorization"),
  };
}

beforeEach(() => {
  lastIp += 1;
  state.mockResolvedValue(MAINTENANCE_OFF);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("a bearer token", () => {
  it("becomes the session cookie under the app's API, in place of any cookie sent", async () => {
    expect(
      await forwarded("/api/mobile/v1/auth/session", {
        authorization: `Bearer ${TOKEN}`,
        cookie: "better-auth.session_token=somebody-else; theme=dark",
      }),
    ).toEqual({ cookie: COOKIE, authorization: null });
  });

  it("is the only way in there: a cookie alone is dropped", async () => {
    expect(
      await forwarded("/api/mobile/v1/auth/session", { cookie: COOKIE }),
    ).toEqual({ cookie: null, authorization: null });
  });

  it.each([
    "Bearer a; __Secure-better-auth.session_token=b",
    "Bearer a, b",
    "Bearer ",
    "Basic abc",
    `Bearer ${"a".repeat(1025)}`,
  ])("is dropped when it is not one token: %s", async (authorization) => {
    expect(
      await forwarded("/api/mobile/v1/auth/session", { authorization }),
    ).toEqual({ cookie: null, authorization: null });
  });

  it.each([
    "/api/user/sessions",
    "/api/mobile/v10/auth/session",
    "/api/mobile/v1x",
    "/api/mobile/V1/auth/session",
    "/API/mobile/v1/auth/session",
    "/api//mobile/v1/auth/session",
    "/api/mobile//v1/auth/session",
    "/api/mobile/v1%2Fauth/session",
    "/api/mobile%2Fv1/auth/session",
    "/api/mobile/v1./auth/session",
    "/api/mobile/v1.",
    "/api/mobile/v1/../../user/sessions",
    "/api/mobile/v1/%2e%2e/%2e%2e/user/sessions",
    "/explore",
    "/sitemap.xml",
  ])("means nothing on %s", async (path) => {
    // A cookie lets the request through the signed-in prefixes, so the header is what is judged.
    const cookie = "better-auth.session_token=browser";
    const sent = await forwarded(path, {
      authorization: `Bearer ${TOKEN}`,
      cookie,
    });
    expect(sent.cookie).toBe(cookie);
  });

  it.each([
    "/api/mobile/v1",
    "/api/mobile/v1/",
    "/api/mobile/v1/auth/session.",
    "/api/mobile/v1/auth/session.json",
    "/api/mobile/v1//auth/session",
    "/api/mobile/v1/auth/session/",
    "/api/mobile/v1/..%2F..%2Fuser/sessions",
    "/api/mobile/v1/auth%2Fsession",
  ])("signs nobody in on %s, which is no door", async (path) => {
    expect(
      await forwarded(path, {
        authorization: `Bearer ${TOKEN}`,
        cookie: COOKIE,
      }),
    ).toEqual({ cookie: null, authorization: null });
  });
});

it("marks the app's requests itself, and takes the mark off every other", async () => {
  for (const [path, mark] of [
    ["/api/mobile/v1/config", "1"],
    ["/api//mobile/v1/config", null],
    ["/api/mobile/v10/config", null],
  ] as const) {
    const original = request(path, { [MOBILE_API_HEADER]: "forged" });
    const sent = forwardedRequest(await middleware(original), original);
    expect(sent.headers.get(MOBILE_API_HEADER)).toBe(mark);
  }
});

describe("answers middleware gives itself", () => {
  const read = async (response: Response) => ({
    status: response.status,
    ...ErrorResponse.parse(await response.json()).error,
  });

  it("have the app's error shape while the site is offline", async () => {
    state.mockResolvedValue({ ...MAINTENANCE_OFF, phase: "OFFLINE" });
    expect(
      await read(
        await middleware(request("/api/mobile/v1/auth/sign-in", {}, "POST")),
      ),
    ).toMatchObject({ status: 503, code: "MAINTENANCE" });
  });

  it.each([
    ["GET", "/api/mobile/v1/config"],
    ["GET", "/api/mobile/v1/auth/session"],
    ["POST", "/api/mobile/v1/auth/sign-out"],
  ])("leave %s %s open in every phase", async (method, path) => {
    for (const phase of ["DEGRADED", "OFFLINE"]) {
      state.mockResolvedValue({ ...MAINTENANCE_OFF, phase });
      const answer = await middleware(request(path, {}, method));
      expect(answer.headers.get("x-middleware-next")).toBe("1");
    }
  });

  it("have it for a caller over the edge limit too, with Retry-After", async () => {
    let answer = await middleware(request("/api/mobile/v1/config"));
    for (let i = 0; i < 600 && answer.status === 200; i++) {
      answer = await middleware(request("/api/mobile/v1/config"));
    }
    expect(answer.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(await read(answer)).toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
    });
  });
});
