/**
 * @vitest-environment node
 */

// Invariant: the expert named on an organisation's webinar or class plan hosts
// it only while an active expert of that organisation. An operator of the host
// organisation and an independent expert on their own plan still host, and
// anyone still quotes leaving their own seat.

import { beforeEach, describe, expect, it, vi } from "vitest";
type PlanOwner = { expertProfileId: string; organizationId: string | null };
const ORG_PLAN: PlanOwner = vi.hoisted(() => ({
  expertProfileId: "cp-host",
  organizationId: "org-x",
}));
const OWN_PLAN: PlanOwner = {
  expertProfileId: "cp-host",
  organizationId: null,
};

let plan: PlanOwner = vi.hoisted(() => ORG_PLAN);
let caller: Record<string, unknown> = vi.hoisted(() => ({}));
const activeExpertCount = vi.hoisted(() => vi.fn());
const membershipOf = vi.hoisted(() => vi.fn());
const hosted = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return { done: true };
  }),
);

// Who is tied to the booking is proven on Postgres (`stranger-answers.db.test.ts`); here everyone is.
vi.mock("../../lib/booking/knows-booking", () => ({
  knowsBooking: vi.fn(async () => true),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findUnique: async () => ({
        id: "apt-1",
        organizationId: plan.organizationId,
        webinarId: "web-1",
        consultation: null,
        mentorship: null,
        webinar: {
          webinarPlan: { ...plan, expertProfile: { user: { id: "u-expert" } } },
        },
        class: null,
      }),
    },
    webinar: { findUnique: async () => ({ webinarPlan: plan }) },
    class: { findUnique: async () => ({ classPlan: plan }) },
    mentorship: { findUnique: async () => ({ mentorshipPlan: plan }) },
    orgMembership: {
      count: (...a: unknown[]) => activeExpertCount(...a),
      findUnique: (...a: unknown[]) => membershipOf(...a),
    },
  },
}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: caller } }),
}));
vi.mock(
  "../../lib/rate-limit",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks")>(
        "../fixtures/auth-mocks",
      )
    ).rateLimitModule,
);
vi.mock("../../lib/time/viewer-zone-server", () => ({
  getViewerZone: async () => "UTC",
}));
vi.mock("../../lib/booking/event-retime", () => ({
  retimeWebinar: (...a: unknown[]) => hosted(...a),
}));
vi.mock("../../lib/booking/cancellation-scope", () => ({
  readCancelWindowState: async () => "BEFORE",
}));
vi.mock("../../lib/payments/operations/event-refunds", () => ({
  quoteWholeEventRefunds: async (...a: unknown[]) => ({
    ...(await hosted(...a)),
    members: { refundPaise: 0, cancelledPaise: 0 },
  }),
}));
const seatQuote = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return { seat: true };
  }),
);
vi.mock("../../lib/booking/seat-leave", () => ({
  quoteSeatLeave: (...a: unknown[]) => seatQuote(...a),
}));
vi.mock("../../lib/booking/class-session-move", () => ({
  moveClassSessions: (...a: unknown[]) => hosted(...a),
}));
vi.mock("../../lib/booking/class-session-add", () => ({
  addClassSessions: (...a: unknown[]) => hosted(...a),
}));
vi.mock("../../lib/booking/class-end-early", () => ({
  endClassEarly: (...a: unknown[]) => hosted(...a),
}));
vi.mock("../../lib/booking/extra-session-doors", () => ({
  addExtraSession: (...a: unknown[]) => hosted(...a),
  cancelExtraSession: (...a: unknown[]) => hosted(...a),
  moveExtraSession: (...a: unknown[]) => hosted(...a),
}));
let extraKind: "class" | "mentorship" = "class";
vi.mock("../../lib/booking/extra-session-parent", () => ({
  readExtraParent: async (appointmentId: string) => ({
    kind: extraKind,
    appointmentId,
    eventId: "event-1",
  }),
}));
vi.mock("../../lib/booking/class-retime", () => ({
  retimeClassSeries: (...a: unknown[]) => hosted(...a),
}));
vi.mock("../../lib/booking/class-sessions", () => ({
  readHostedClass: async () => ({
    found: true,
    appointment: { id: "apt-1" },
    cls: { id: "cls-1" },
  }),
  cancelClassSession: (...a: unknown[]) => hosted(...a),
  scheduleClassMakeUp: (...a: unknown[]) => hosted(...a),
}));

import { NextRequest } from "next/server";
import { POST as retimeWebinar } from "@/app/api/appointments/[appointmentId]/retime/route";
import { POST as moveSessions } from "@/app/api/appointments/[appointmentId]/move-sessions/route";
import { POST as addSessions } from "@/app/api/appointments/[appointmentId]/add-sessions/route";
import { POST as addExtra } from "@/app/api/appointments/[appointmentId]/extra-sessions/route";
import { POST as cancelExtra } from "@/app/api/appointments/[appointmentId]/extra-sessions/[extraId]/cancel/route";
import { POST as moveExtra } from "@/app/api/appointments/[appointmentId]/extra-sessions/[extraId]/move/route";
import { POST as endEarly } from "@/app/api/appointments/[appointmentId]/end-early/route";
import { POST as retimeSeries } from "@/app/api/appointments/[appointmentId]/retime-series/route";
import { POST as cancelSession } from "@/app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/cancel/route";
import { POST as makeUp } from "@/app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/make-up/route";
import { GET as cancelPreview } from "@/app/api/appointments/[appointmentId]/cancel/preview/route";

const START = "2027-01-12T10:00:00.000Z";
const context = {
  params: Promise.resolve({
    appointmentId: "apt-1",
    occurrenceId: "occ-1",
    extraId: "0199d3a4-5b6c-7d8e-9f10-a1b2c3d4e5f6",
  }),
};
const post = (body: unknown) =>
  new NextRequest("http://localhost/api/appointments/apt-1", {
    method: "POST",
    body: JSON.stringify(body),
  });

// Each door with what it answers today to a caller who is not the host.
const DOORS = [
  {
    door: "webinar re-time",
    call: () => retimeWebinar(post({ startsAt: START }), context),
    refusal: { status: 404, code: "RETIME_HOST_ONLY" },
  },
  {
    door: "class series re-time",
    call: () => retimeSeries(post({ starts: [START] }), context),
    refusal: { status: 403, code: undefined },
  },
  {
    door: "class session move",
    call: () =>
      moveSessions(
        post({
          moves: [
            {
              occurrenceId: "0199d3a4-5b6c-7d8e-9f10-a1b2c3d4e5f6",
              startsAt: START,
            },
          ],
        }),
        context,
      ),
    refusal: { status: 403, code: undefined },
  },
  {
    door: "class dates added",
    call: () => addSessions(post({ starts: [START] }), context),
    refusal: { status: 403, code: undefined },
  },
  {
    door: "class extra session",
    call: () => addExtra(post({ startsAt: START, minutes: 60 }), context),
    refusal: { status: 403, code: undefined },
  },
  {
    door: "class extra session cancel",
    call: () => cancelExtra(post({}), context),
    refusal: { status: 403, code: undefined },
  },
  {
    door: "class end early",
    call: () => endEarly(post({ expectedRefundPaise: 0 }), context),
    refusal: { status: 403, code: undefined },
  },
  {
    door: "class extra session move",
    call: () => moveExtra(post({ startsAt: START }), context),
    refusal: { status: 403, code: undefined },
  },
  {
    door: "mentorship extra session",
    call: () => {
      extraKind = "mentorship";
      return addExtra(post({ startsAt: START, minutes: 60 }), context);
    },
    refusal: { status: 403, code: undefined },
  },
  {
    door: "class session cancel",
    call: () => cancelSession(post({}), context),
    refusal: { status: 403, code: "FORBIDDEN" },
  },
  {
    door: "class make-up",
    call: () => makeUp(post({ startsAt: START }), context),
    refusal: { status: 403, code: "FORBIDDEN" },
  },
];

/** The door's response; a handler that returned nothing fails the test. */
const answered = async (call: () => Promise<Response | undefined>) => {
  const res = await call();
  if (!res) throw new Error("the door returned no response");
  return res;
};

const NAMED_EXPERT = {
  id: "u-expert",
  role: "USER",
  expertProfileId: "cp-host",
};

beforeEach(() => {
  plan = ORG_PLAN;
  extraKind = "class";
  caller = NAMED_EXPERT;
  activeExpertCount.mockResolvedValue(0);
  membershipOf.mockResolvedValue(null);
});

describe.each(DOORS)("$door", ({ call, refusal }) => {
  it("refuses the named expert whose organisation membership is no longer active", async () => {
    membershipOf.mockResolvedValue({
      status: "REMOVED",
      role: "MEMBER",
      persona: "EXPERT",
      organization: { status: "ACTIVE" },
    });

    const res = await answered(call);

    expect(res.status).toBe(refusal.status);
    expect((await res.json()).code).toBe(refusal.code);
    expect(hosted).not.toHaveBeenCalled();
  });

  it("admits the named expert while an active expert of the organisation, on one membership read", async () => {
    activeExpertCount.mockResolvedValue(1);

    expect((await answered(call)).status).toBe(200);
    expect(hosted).toHaveBeenCalledTimes(1);
    expect(activeExpertCount).toHaveBeenCalledTimes(1);
    expect(membershipOf).not.toHaveBeenCalled();
  });

  it("admits an operator of the host organisation", async () => {
    caller = { id: "u-operator", role: "USER" };
    membershipOf.mockResolvedValue({
      status: "ACTIVE",
      role: "OWNER",
      persona: null,
      organization: { status: "ACTIVE" },
    });

    expect((await answered(call)).status).toBe(200);
    expect(hosted).toHaveBeenCalledTimes(1);
    expect(activeExpertCount).not.toHaveBeenCalled();
  });

  it("admits an independent expert on their own plan without a membership read", async () => {
    plan = OWN_PLAN;

    expect((await answered(call)).status).toBe(200);
    expect(hosted).toHaveBeenCalledTimes(1);
    expect(activeExpertCount).not.toHaveBeenCalled();
    expect(membershipOf).not.toHaveBeenCalled();
  });
});

describe("whole-event cancel quote", () => {
  const preview = (query = "") =>
    cancelPreview(
      new Request(
        `http://localhost/api/appointments/apt-1/cancel/preview${query}`,
      ),
      context,
    );

  it("refuses the named expert whose organisation membership is no longer active", async () => {
    membershipOf.mockResolvedValue({
      status: "SUSPENDED",
      role: "MEMBER",
      persona: "EXPERT",
      organization: { status: "ACTIVE" },
    });

    const res = await preview();

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("FORBIDDEN");
    expect(hosted).not.toHaveBeenCalled();
  });

  it("quotes the event for the named expert while an active expert of the organisation", async () => {
    activeExpertCount.mockResolvedValue(1);

    expect((await preview()).status).toBe(200);
    expect(hosted).toHaveBeenCalledTimes(1);
    expect(activeExpertCount).toHaveBeenCalledTimes(1);
  });

  it("quotes the event for an independent expert on their own plan without a membership read", async () => {
    plan = OWN_PLAN;

    expect((await preview()).status).toBe(200);
    expect(activeExpertCount).not.toHaveBeenCalled();
    expect(membershipOf).not.toHaveBeenCalled();
  });

  it("still quotes a former expert's own seat, which the host check never reads", async () => {
    const res = await preview("?scope=seat");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ seat: true });
    expect(seatQuote).toHaveBeenCalledWith("webinar", "web-1", "u-expert", {
      exit: false,
    });
    expect(activeExpertCount).not.toHaveBeenCalled();
  });
});
