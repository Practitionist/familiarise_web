/**
 * @vitest-environment node
 *
 * The booking tag is verified server-side: it answers only when both people of
 * the DM's pair are parties to the appointment, and picks the next (else last) session.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { pickSessionAnchor } from "@/lib/stream/booking-tag";

let mockUserId = vi.hoisted(() => "consultee-u");
let mockPair: { low: string; high: string } | null = vi.hoisted(() => null);
const mockFindFirst = vi.hoisted(() => vi.fn());
const mockEligible = vi.hoisted(() =>
  vi.fn<(...args: [string, string, string]) => Promise<boolean>>(),
);

vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: mockUserId, role: "USER" } },
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  streamApiLimiter: {},
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findFirst: (...args: unknown[]) => mockFindFirst(...args) },
    chatChannel: {
      findUnique: async () =>
        mockPair && {
          kind: "DIRECT",
          userLowId: mockPair.low,
          userHighId: mockPair.high,
        },
    },
  },
}));
vi.mock("../../lib/appointments/occurrences", () => ({
  liveOccurrenceWhere: {},
}));
vi.mock("../../lib/stream/dm-eligibility", async () => ({
  ...(await vi.importActual<typeof import("../../lib/stream/dm-eligibility")>(
    "../../lib/stream/dm-eligibility",
  )),
  isDmChannelIdEligible: (a: string, b: string, channelId: string) =>
    mockEligible(a, b, channelId),
}));

const CID = "messaging:dm-consultee-u-expert-u";
const at = (iso: string) => new Date(iso);

const consultation = {
  id: "apt-1",
  appointmentType: "CONSULTATION",
  occurrences: [
    {
      startsAt: at("2026-10-20T10:00:00Z"),
      endsAt: at("2026-10-20T11:00:00Z"),
    },
    {
      startsAt: at("2099-01-02T10:00:00Z"),
      endsAt: at("2099-01-02T11:00:00Z"),
    },
  ],
  participants: [],
  consultation: {
    status: "APPROVED",
    requestedBy: { userId: "consultee-u" },
    consultationPlan: {
      title: "Career coaching",
      expertProfile: { userId: "expert-u" },
    },
  },
  mentorship: null,
  webinar: null,
  class: null,
};

async function getTag(query: Record<string, string>) {
  const { GET } = await import("../../app/api/stream/booking-tag/route");
  const url = new URL("http://localhost/api/stream/booking-tag");
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return GET(new NextRequest(url));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUserId = "consultee-u";
  mockPair = { low: "consultee-u", high: "expert-u" };
  mockFindFirst.mockResolvedValue(consultation);
  mockEligible.mockResolvedValue(true);
});

describe("GET /api/stream/booking-tag", () => {
  it("answers the verified title and next session for the two parties", async () => {
    const res = await getTag({ appointmentId: "apt-1", cid: CID });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      title: "Career coaching",
      kind: "CONSULTATION",
      nextSessionAt: "2099-01-02T10:00:00.000Z",
      lastSessionAt: null,
    });
    expect(mockEligible).toHaveBeenCalledWith(
      "consultee-u",
      "expert-u",
      "dm-consultee-u-expert-u",
    );
  });

  it("refuses when the other person of the pair is not a party", async () => {
    mockPair = { low: "consultee-u", high: "stranger-u" };
    expect((await getTag({ appointmentId: "apt-1", cid: CID })).status).toBe(
      404,
    );
  });

  it("refuses when the caller is not a party", async () => {
    mockUserId = "stranger-u";
    mockPair = { low: "expert-u", high: "stranger-u" };
    expect((await getTag({ appointmentId: "apt-1", cid: CID })).status).toBe(
      404,
    );
  });

  it("refuses a channel with no pair record", async () => {
    mockPair = null;
    expect((await getTag({ appointmentId: "apt-1", cid: CID })).status).toBe(
      404,
    );
  });

  it("refuses a DM scope the pair cannot open, and a malformed cid", async () => {
    mockEligible.mockResolvedValue(false);
    expect((await getTag({ appointmentId: "apt-1", cid: CID })).status).toBe(
      404,
    );
    expect(
      (await getTag({ appointmentId: "apt-1", cid: "team:class-1" })).status,
    ).toBe(400);
  });
});

describe("pickSessionAnchor", () => {
  const now = at("2026-10-26T12:00:00Z");
  const slot = (start: string, end: string) => ({
    startsAt: at(start),
    endsAt: at(end),
  });

  it("picks the earliest session not yet over, an ongoing one included", () => {
    expect(
      pickSessionAnchor(
        [
          slot("2026-11-02T10:00:00Z", "2026-11-02T11:00:00Z"),
          slot("2026-10-26T11:30:00Z", "2026-10-26T12:30:00Z"),
          slot("2026-10-01T10:00:00Z", "2026-10-01T11:00:00Z"),
        ],
        now,
      ),
    ).toEqual({
      nextSessionAt: "2026-10-26T11:30:00.000Z",
      lastSessionAt: null,
    });
  });

  it("falls back to the latest session when every one is past", () => {
    expect(
      pickSessionAnchor(
        [
          slot("2026-10-01T10:00:00Z", "2026-10-01T11:00:00Z"),
          slot("2026-10-20T10:00:00Z", "2026-10-20T11:00:00Z"),
        ],
        now,
      ),
    ).toEqual({
      nextSessionAt: null,
      lastSessionAt: "2026-10-20T10:00:00.000Z",
    });
    expect(pickSessionAnchor([], now)).toEqual({
      nextSessionAt: null,
      lastSessionAt: null,
    });
  });
});
