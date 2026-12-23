/**
 * @vitest-environment node
 */

/**
 * The confirm link a mail scanner may follow changes nothing: GET shows a
 * "Confirm subscription" button, and only that button's POST, carrying the
 * same signed link, subscribes. A used or expired link shows its message.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockConfirm = vi.hoisted(() => vi.fn());
const mockLinkState = vi.hoisted(() => vi.fn());

vi.mock("@/lib/newsletter/service", () => ({
  confirmSubscription: (...args: unknown[]) => mockConfirm(...args),
  confirmLinkState: (...args: unknown[]) => mockLinkState(...args),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/newsletter/confirm/route";

const link =
  "http://localhost/api/newsletter/confirm?email=reader%40example.com&issued=1700000000000&token=abc";

const formAction = (html: string) =>
  /<form method="post" action="([^"]+)"/
    .exec(html)?.[1]
    ?.replaceAll("&amp;", "&");

beforeEach(() => {
  vi.clearAllMocks();
  mockLinkState.mockResolvedValue("VALID");
  mockConfirm.mockResolvedValue({ outcome: "CONFIRMED" });
});

describe("GET /api/newsletter/confirm", () => {
  it("shows the button and subscribes no one", async () => {
    const res = await GET(new NextRequest(link));
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain("Confirm subscription");
    expect(formAction(html)).toContain("/api/newsletter/confirm?");
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockLinkState).toHaveBeenCalledWith({
      email: "reader@example.com",
      token: "abc",
      issuedAt: 1700000000000,
    });
  });

  it.each([
    ["INVALID", 400, "Link expired"],
    ["ALREADY_CONFIRMED", 200, "Already confirmed"],
  ])("shows the %s message with no button", async (state, status, title) => {
    mockLinkState.mockResolvedValue(state);

    const res = await GET(new NextRequest(link));
    const html = await res.text();

    expect(res.status).toBe(status);
    expect(html).toContain(title);
    expect(formAction(html)).toBeUndefined();
    expect(mockConfirm).not.toHaveBeenCalled();
  });
});

describe("a malformed confirm link", () => {
  const malformed =
    "http://localhost/api/newsletter/confirm?email=reader%40example.com&issued=invalid&token=abc";

  it("answers the incomplete-link page and reads nothing", async () => {
    const got = await GET(new NextRequest(malformed));
    const posted = await POST(new NextRequest(malformed, { method: "POST" }));

    expect([got.status, posted.status]).toEqual([400, 400]);
    expect(await got.text()).toContain("Link incomplete");
    expect(mockLinkState).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
  });
});

describe("POST /api/newsletter/confirm", () => {
  it("subscribes through the link the button posts", async () => {
    const page = await (await GET(new NextRequest(link))).text();
    const action = formAction(page);
    expect(action).toBeDefined();

    const res = await POST(new NextRequest(action ?? "", { method: "POST" }));

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("You are subscribed");
    expect(mockConfirm).toHaveBeenCalledWith({
      email: "reader@example.com",
      token: "abc",
      issuedAt: 1700000000000,
    });
  });

  it("answers an expired link with the existing message", async () => {
    mockConfirm.mockResolvedValue({ outcome: "INVALID" });

    const res = await POST(new NextRequest(link, { method: "POST" }));

    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Link expired");
  });
});
