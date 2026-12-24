/**
 * @vitest-environment node
 */

/** A missed webinar's notice stages one bell per side and time zone, so a full webinar never writes one per seat. */
import { expect, it, vi } from "vitest";

const zones = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/novu/stage-bell", () => ({
  stageBell: vi.fn(async () => null),
}));
vi.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(),
}));
vi.mock("@/lib/email/senders/booking", () => ({
  stagePlanSessionNoticeEmail: vi.fn(async () => ({
    staged: [],
    renderFailures: 0,
  })),
}));
vi.mock("@/lib/novu/humanize", async () => ({
  ...(await vi.importActual<typeof import("@/lib/novu/humanize")>(
    "@/lib/novu/humanize",
  )),
  resolveRecipientTimezones: vi.fn(async () => zones),
}));

import { stagePlanSessionNotices } from "@/lib/booking/plan-session-notices";
import { stagePlanSessionNoticeEmail } from "@/lib/email/senders/booking";
import { stageBell } from "@/lib/novu/stage-bell";

it("stages one bell for everyone on a side in a zone, in their own words", async () => {
  zones.set("mira", "Asia/Kolkata").set("ravi", "Asia/Kolkata");
  zones.set("lena", "Europe/London").set("hannah", "Asia/Kolkata");
  const required = "NO_SHOW_CONFIRMED" as const;
  await stagePlanSessionNotices({} as never, {
    appointmentId: "apt-1",
    organizationId: null,
    key: "k",
    emailType: "PLAN_SESSION_MISSED",
    parties: [
      { userId: "mira", side: "learner", required },
      { userId: "ravi", side: "learner", required },
      { userId: "lena", side: "learner", required },
      { userId: "hannah", side: "host", required },
    ],
    copyFor: (side, when) => ({
      subject: side,
      lines: [when(new Date("2026-12-20T10:00:00.000Z"))],
      actionLabel: "Open",
    }),
  });
  const bells = vi.mocked(stageBell).mock.calls.map(([, bell]) => bell);
  expect(bells.map((b) => [b.recipients, b.payload.title])).toEqual([
    [["mira", "ravi"], "learner"],
    [["lena"], "learner"],
    [["hannah"], "host"],
  ]);
  expect(bells[0].payload.content).toMatch(/3:30/);
  expect(bells[1].payload.content).toMatch(/10:00/);
  // A lone recipient keeps the key it always had; no two bells share one.
  expect(bells[2].dedupeKey).toBe("k:hannah");
  expect(new Set(bells.map((b) => b.dedupeKey)).size).toBe(3);
  expect(
    vi.mocked(stagePlanSessionNoticeEmail).mock.calls[0][1].userIds,
  ).toHaveLength(4);
});
