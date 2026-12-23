/** @vitest-environment node */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { turnstileCaptcha } from "@/lib/auth/captcha";
import {
  TURNSTILE_ALWAYS_FAIL_SECRET,
  turnstileVerifySecret,
  verifyTurnstileToken,
} from "@/lib/turnstile";

const fetchMock = vi.fn();
const realFetch = global.fetch;
beforeAll(() => {
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterAll(() => {
  global.fetch = realFetch;
});
beforeEach(() => {
  fetchMock.mockReset();
});

const answer = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
    }),
  );
const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body as string);

describe("verifyTurnstileToken", () => {
  it("answers MISSING for no token without calling Cloudflare", async () => {
    await expect(
      verifyTurnstileToken(null, { secretKey: "s" }),
    ).resolves.toEqual({ outcome: "MISSING" });
    await expect(verifyTurnstileToken("", { secretKey: "s" })).resolves.toEqual(
      { outcome: "MISSING" },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes a good token, sending the secret, the token and the client IP", async () => {
    answer({ success: true, hostname: "familiarisenow.com" });
    await expect(
      verifyTurnstileToken("tok", { secretKey: "s", remoteIp: "203.0.113.9" }),
    ).resolves.toEqual({ outcome: "PASS" });
    expect(sentBody()).toEqual({
      secret: "s",
      response: "tok",
      remoteip: "203.0.113.9",
    });
  });

  it("leaves the IP out when the middleware could not resolve one", async () => {
    answer({ success: true });
    await verifyTurnstileToken("tok", {
      secretKey: "s",
      remoteIp: "unknown_ip",
    });
    expect(sentBody()).not.toHaveProperty("remoteip");
  });

  it("rejects a token Cloudflare refuses", async () => {
    answer({ success: false, "error-codes": ["invalid-input-response"] });
    await expect(
      verifyTurnstileToken("tok", { secretKey: "s" }),
    ).resolves.toMatchObject({ outcome: "REJECTED" });
  });

  it("rejects a token minted on another hostname, and checks none without a list", async () => {
    answer({ success: true, hostname: "evil.example" });
    await expect(
      verifyTurnstileToken("tok", {
        secretKey: "s",
        allowedHostnames: ["familiarisenow.com"],
      }),
    ).resolves.toMatchObject({ outcome: "REJECTED" });
    answer({ success: true, hostname: "evil.example" });
    await expect(
      verifyTurnstileToken("tok", { secretKey: "s" }),
    ).resolves.toEqual({ outcome: "PASS" });
  });

  it.each<[string, () => void]>([
    [
      "a timeout",
      () =>
        fetchMock.mockRejectedValueOnce(
          new DOMException("timed out", "TimeoutError"),
        ),
    ],
    ["a 503", () => answer("busy", 503)],
    ["a non-JSON body", () => answer("<html>")],
    ["a malformed body", () => answer({ ok: true })],
    [
      "an internal-error answer",
      () => answer({ success: false, "error-codes": ["internal-error"] }),
    ],
  ])("is UNAVAILABLE on %s", async (_label, arrange) => {
    arrange();
    await expect(
      verifyTurnstileToken("tok", { secretKey: "s" }),
    ).resolves.toMatchObject({ outcome: "UNAVAILABLE" });
  });
});

describe("turnstileVerifySecret", () => {
  const realSecret = "real-secret";
  const realSite = "real-site";
  const testSecret = "1x0000000000000000000000000000000AA";
  const testSite = "1x00000000000000000000AA";

  it.each([
    [undefined, realSite, "production", null],
    [realSecret, " ", "production", null],
    [realSecret, realSite, "production", realSecret],
    [` ${realSecret} `, realSite, "preview", realSecret],
    [testSecret, testSite, "preview", testSecret],
    [testSecret, realSite, "production", TURNSTILE_ALWAYS_FAIL_SECRET],
    [realSecret, testSite, "production", TURNSTILE_ALWAYS_FAIL_SECRET],
  ])(
    "secret %j, site %j on %j verifies with %j",
    (secretKey, siteKey, sentryEnvironment, expected) => {
      expect(
        turnstileVerifySecret({ secretKey, siteKey, sentryEnvironment }),
      ).toBe(expected);
    },
  );

  it("is the secret the auth captcha plugin verifies with", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const keys = {
        secretKey: testSecret,
        siteKey: realSite,
        sentryEnvironment: "production",
      };
      expect(turnstileCaptcha(keys)[0]?.options).toMatchObject({
        secretKey: turnstileVerifySecret(keys),
      });
    } finally {
      error.mockRestore();
    }
  });
});
