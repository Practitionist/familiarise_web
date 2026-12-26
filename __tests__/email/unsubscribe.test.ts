/**
 * @vitest-environment node
 */

/**
 * One-click unsubscribe and its undo. Pins the token round-trip and tamper
 * rejection over the user and the category, that POST writes only the link's
 * category column in Postgres, that a bad token neither writes nor reveals
 * anything, that GET never writes, and that resubscribe is a same-origin POST
 * through the same signed link.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockUpsert = vi.hoisted(() => vi.fn());
const mockGetNovuClient = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    notificationPreference: {
      upsert: (...args: unknown[]) => mockUpsert(...args),
    },
  },
}));

vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: (...args: unknown[]) => mockGetNovuClient(...args),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));

import { NextRequest } from "next/server";
import {
  buildEmailUnsubscribeUrl,
  generateEmailUnsubscribeToken,
  verifyEmailUnsubscribeToken,
} from "@/lib/email/unsubscribe";
import { GET, POST } from "@/app/api/notifications/unsubscribe/route";
import * as resubscribe from "@/app/api/notifications/resubscribe/route";
import { renderToStaticMarkup } from "react-dom/server";
import EmailUnsubscribePage from "@/app/(pages)/email/unsubscribe/page";

const USER = "user_abc";
const LINK = buildEmailUnsubscribeUrl(USER, "PAYMENTS");

beforeEach(() => {
  vi.clearAllMocks();
  mockUpsert.mockResolvedValue({});
});

describe("email unsubscribe token", () => {
  it("round-trips and rejects another user, another category or a tampered token", () => {
    const token = generateEmailUnsubscribeToken(USER, "PAYMENTS");
    expect(verifyEmailUnsubscribeToken(USER, "PAYMENTS", token)).toBe(true);
    expect(verifyEmailUnsubscribeToken("user_xyz", "PAYMENTS", token)).toBe(
      false,
    );
    expect(verifyEmailUnsubscribeToken(USER, "APPOINTMENTS", token)).toBe(
      false,
    );
    const flipped = token.endsWith("0") ? "1" : "0";
    expect(
      verifyEmailUnsubscribeToken(
        USER,
        "PAYMENTS",
        `${token.slice(0, -1)}${flipped}`,
      ),
    ).toBe(false);
  });
});

describe("POST /api/notifications/unsubscribe", () => {
  it("writes the link's category column only, in Postgres, without calling Novu", async () => {
    const res = await POST(new NextRequest(LINK, { method: "POST" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { userId: USER },
      update: { paymentNotifications: false },
      create: { userId: USER, paymentNotifications: false },
    });
    expect(mockGetNovuClient).not.toHaveBeenCalled();
  });

  it("answers 400 to a bad token without touching the row", async () => {
    const res = await POST(
      new NextRequest(
        `http://localhost:3000/api/notifications/unsubscribe?u=${USER}&c=PAYMENTS&t=deadbeef`,
        { method: "POST" },
      ),
    );
    expect(res.status).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});

describe("GET /api/notifications/unsubscribe", () => {
  it("redirects to the confirmation page with the signed link and never writes", async () => {
    const res = await GET(new NextRequest(LINK));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain(
      `/email/unsubscribe?u=${USER}&c=PAYMENTS&t=`,
    );
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("sends a link without a category to the old-link notice", async () => {
    const res = await GET(new NextRequest(LINK.replace("&c=PAYMENTS", "")));
    expect(res.headers.get("location")).toContain("/email/unsubscribe?old=1");
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});

describe("resubscribe", () => {
  const resubscribeUrl = (url: string) =>
    url.replace("/unsubscribe?", "/resubscribe?");
  const post = (url: string, origin?: string) =>
    resubscribe.POST(
      new NextRequest(url, {
        method: "POST",
        headers: origin ? { origin } : {},
      }),
    );

  it("the unsubscribe form lands on the done page with the signed link", async () => {
    const res = await POST(
      new NextRequest(LINK, {
        method: "POST",
        headers: { accept: "text/html" },
      }),
    );
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("done")).toBe("1");
    expect(location.searchParams.get("u")).toBe(USER);
    expect(location.searchParams.get("c")).toBe("PAYMENTS");
    expect(location.searchParams.get("t")).toBe(
      generateEmailUnsubscribeToken(USER, "PAYMENTS"),
    );
  });

  it("a valid same-origin POST turns that category back on", async () => {
    const url = resubscribeUrl(LINK);
    const res = await post(url, new URL(url).origin);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("resubscribed=1");
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { userId: USER },
      update: { paymentNotifications: true },
      create: { userId: USER, paymentNotifications: true },
    });
  });

  it("refuses a bad token, a cross-site origin and a missing origin", async () => {
    const good = resubscribeUrl(LINK);
    const origin = new URL(good).origin;
    const badToken = await post(
      `${origin}/api/notifications/resubscribe?u=${USER}&c=PAYMENTS&t=${"0".repeat(64)}`,
      origin,
    );
    expect(badToken.headers.get("location")).toContain("error=1");
    expect((await post(good, "https://evil.example")).status).toBe(403);
    expect((await post(good)).status).toBe(403);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("shows a page, never JSON, when a browser's change can't be saved", async () => {
    mockUpsert.mockRejectedValue(new Error("database down"));
    const off = await POST(
      new NextRequest(LINK, {
        method: "POST",
        headers: { accept: "text/html" },
      }),
    );
    expect(off.status).toBe(303);
    expect(off.headers.get("location")).toContain("failed=off");

    const url = resubscribeUrl(LINK);
    const on = await post(url, new URL(url).origin);
    expect(on.status).toBe(303);
    expect(on.headers.get("location")).toContain("failed=on");

    // A mail client's one-click POST still gets the status it retries on.
    const oneClick = await POST(new NextRequest(LINK, { method: "POST" }));
    expect(oneClick.status).toBe(500);
  });

  it("has no GET, so a prefetch can never flip it", () => {
    expect(resubscribe).not.toHaveProperty("GET");
  });
});

describe("the unsubscribe page says the category's in-app alerts stop too", () => {
  const page = async (state: Record<string, string>) => {
    const link = new URL(buildEmailUnsubscribeUrl(USER, "SUPPORT"));
    const params = { ...Object.fromEntries(link.searchParams), ...state };
    return renderToStaticMarkup(
      await EmailUnsubscribePage({ searchParams: Promise.resolve(params) }),
    );
  };

  it("before the confirm button", async () => {
    expect(await page({})).toContain(
      "Turning “Support Cases” off stops its in-app alerts too, not only its emails.",
    );
  });

  it("on the done page, next to the undo", async () => {
    const html = await page({ done: "1" });
    expect(html).toContain(
      "In-app alerts for “Support Cases” are off too. Turning it back on restores both.",
    );
    expect(html).toContain("/api/notifications/resubscribe?");
  });
});
