/**
 * @vitest-environment node
 */

/**
 * A booking being moved, read through the detail page's real query and
 * rendered for each side: the page names who has to answer and by when, and
 * offers only the answers the respond and withdraw routes take from that viewer.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { projectRow } from "../fixtures/prisma-projection";
import {
  expert,
  later,
  learner,
  payment,
  plan,
  request,
  wrapper,
} from "../fixtures/stored-bookings";

type Row = Record<string, unknown>;
let mockStored: Row;
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findUnique: (args: Row) => Promise.resolve(projectRow(mockStored, args)),
    },
  },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
let mockDetail: unknown;
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => ({
    data: queryKey[0] === "appointment-detail" ? mockDetail : [],
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));
let mockViewerId = vi.hoisted(() => "u-e");
/** False renders the first paint: the client session has not loaded yet. */
let mockSessionLoaded = vi.hoisted(() => true);
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: mockSessionLoaded
      ? {
          user: {
            id: mockViewerId,
            name: "Viewer",
            organizationMemberships: [],
          },
        }
      : null,
  }),
}));
vi.mock("../../hooks/useSessionFeedback", () => ({
  useSessionFeedback: () => ({
    ratings: {},
    rateable: new Set<string>(),
    isError: false,
    retry: vi.fn(),
  }),
}));
vi.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("../../components/support/AppointmentSupportStatusCard", () => ({
  AppointmentSupportStatusCard: () => null,
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../components/appointments/detail/ResourceSnapshot", () => ({
  ResourceSnapshot: () => null,
  SessionFiles: () => null,
}));

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import {
  readAppointmentDetail,
  scopeAppointmentDetail,
} from "@/lib/data/appointment-detail";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

const ZONE = "Asia/Kolkata";
const HOUR = 3_600_000;
const original = new Date(Math.ceil(later(6 * HOUR).getTime() / HOUR) * HOUR);
const proposed = new Date(original.getTime() + 24 * HOUR);
const answerBy = new Date(original.getTime() - 15 * 60_000);
const at = (d: Date) => formatInViewerZone(d, ZONE, "EEE d MMM, h:mm a");

/** A paid 1:1 inside 24 hours, released with one proposed hour. */
function stored(by: "EXPERT" | "LEARNER"): Row {
  const half = (i: number) => ({
    startsAt: new Date(proposed.getTime() + i * 30 * 60_000),
    endsAt: new Date(proposed.getTime() + (i + 1) * 30 * 60_000),
  });
  return wrapper({
    appointmentType: "CONSULTATION",
    consultationId: "c-1",
    consultation: {
      id: "c-1",
      ...request("PENDING"),
      consultationPlanId: "plan-1",
      consultationPlan: plan,
    },
    occurrences: [
      {
        id: "occ-1",
        appointmentId: "appt-1",
        ordinal: 1,
        startsAt: original,
        endsAt: new Date(original.getTime() + HOUR),
        isTentative: true,
        completionStatus: "RESCHEDULED",
        outcome: null,
        deletedAt: null,
        meeting: null,
      },
    ],
    payments: [
      {
        ...payment("paid"),
        taxAmountPaise: 0,
        paymentGateway: "RAZORPAY",
        receiptUrl: null,
        capturedAt: later(-HOUR),
        consumerInvoice: null,
        disputes: [],
        legs: [],
        childPayments: [],
      },
    ],
    organization: null,
    statusHistory: [],
    rescheduleRequests: [
      {
        id: "rr-1",
        status: "PENDING_REVIEW",
        reason: null,
        expiresAt: answerBy,
        initiatorRole: by,
        initiatedById: by === "EXPERT" ? expert.userId : learner.userId,
        proposedTimes: [half(0), half(1)],
      },
    ],
  });
}

async function page(
  by: "EXPERT" | "LEARNER",
  role: "expert" | "learner",
  row: Row = stored(by),
) {
  mockStored = row;
  mockDetail = await readAppointmentDetail("appt-1");
  mockViewerId = role === "expert" ? expert.userId : learner.userId;
  return renderToStaticMarkup(
    <DisplayZoneProvider zone={ZONE}>
      <AppointmentDetailClient
        appointmentId="appt-1"
        role={role}
        adapter={{
          role,
          detailHref: () => null,
          primaryAction: () => ({ kind: "view", label: "View" }),
          overflowItems: () => [],
          renderDialogs: () => null,
        }}
        backHref="/back"
        resourceHrefs={{ documents: "/d", recordings: "/r" }}
        supportRequestsBase="/support/requests"
        operatorView={false}
        expertId="cp-1"
      />
    </DisplayZoneProvider>,
  ).replace(/<!-- -->/g, "");
}

const stands = "If nobody answers by then, the original time stands.";

describe.each([
  [
    "EXPERT",
    "expert",
    "You proposed",
    `Charlotte has until ${at(answerBy)} to answer.`,
    ["Withdraw request"],
    ["Accept new times", "Decline…"],
  ],
  [
    "EXPERT",
    "learner",
    "Hannah proposed",
    `Answer by ${at(answerBy)}.`,
    ["Accept new times", "Decline…"],
    ["Withdraw request"],
  ],
  [
    "LEARNER",
    "expert",
    "Charlotte proposed",
    `Answer by ${at(answerBy)}.`,
    ["Accept new times", "Decline…"],
    ["Withdraw request"],
  ],
  [
    "LEARNER",
    "learner",
    "You proposed",
    `Hannah has until ${at(answerBy)} to answer.`,
    ["Withdraw request"],
    ["Accept new times", "Decline…"],
  ],
] as const)(
  "a short-notice move proposed by the %s, seen by the %s",
  (by, role, who, deadline, shown, hidden) => {
    it("names who answers, by when, and what happens otherwise", async () => {
      const html = await page(by, role);
      expect(html).toContain("Being moved");
      expect(html).toContain(`${who} ${at(proposed)}`);
      expect(html).toContain(deadline);
      expect(html).toContain(stands);
      expect(html).not.toContain("restored wherever");
      expect(html).not.toContain("Approve and set times");
      expect(html).not.toContain("Waiting for");
      // The released session keeps its time while the move is open.
      expect(html).not.toContain("No sessions scheduled yet");
      expect(html).toContain(
        "Being moved: this time stands until the new one is accepted.",
      );
      // The header countdown is the answer deadline, never a held slot.
      expect(html).not.toContain("Slot held");
      // Only the answering side counts down to its answer.
      expect(/\d+h \d+m to answer/.test(html)).toBe(
        shown.some((label) => label === "Accept new times"),
      );
      for (const label of shown) expect(html).toContain(`>${label}<`);
      for (const label of hidden) expect(html).not.toContain(`>${label}<`);
    });
  },
);

describe.each(["expert", "learner"] as const)(
  "a move four days out, seen by the %s",
  (role) => {
    const DAY = 24 * HOUR;
    const start = new Date(original.getTime() + 4 * DAY);
    /** The page of a move as this build or an earlier one stored it. */
    async function pageOf(build: "this" | "an earlier") {
      const row = stored("EXPERT");
      const [session] = row.occurrences as Row[];
      Object.assign(session!, {
        startsAt: start,
        endsAt: new Date(start.getTime() + HOUR),
        ...(build === "this" && {
          isTentative: false,
          completionStatus: "SCHEDULED",
        }),
      });
      Object.assign((row.rescheduleRequests as Row[])[0]!, {
        expiresAt: new Date(original.getTime() + DAY),
        releasedOccurrenceIds: ["occ-1"],
        originStatus: build === "this" ? null : "APPROVED",
      });
      if (build === "this") {
        (row.consultation as Row).status = "APPROVED";
      }
      return page("EXPERT", role, row);
    }

    it("says it stays where it is, and that the time stands", async () => {
      const html = await pageOf("this");
      expect(html).toContain(`it stays on ${at(start)} until that is accepted`);
      expect(html).toContain(stands);
    });

    it("keeps an earlier build's condition: the time was given up and may be taken", async () => {
      const html = await pageOf("an earlier");
      expect(html).toContain(`originally ${at(start)}.`);
      expect(html).toContain(
        "If nobody answers by then, the original time stands where it is still free.",
      );
    });
  },
);

describe("the first paint, before the session loads", () => {
  afterEach(() => {
    mockSessionLoaded = true;
  });

  it.each([
    ["EXPERT", "expert", "You proposed", "Charlotte has until"],
    ["LEARNER", "learner", "You proposed", "Hannah has until"],
  ] as const)(
    "a move proposed by the %s never tells the %s to answer it",
    async (by, role, who, waits) => {
      mockSessionLoaded = false;
      const html = await page(by, role);
      expect(html).toContain(`${who} ${at(proposed)}`);
      expect(html).toContain(waits);
      expect(html).not.toContain("Answer by");
      expect(html).not.toContain("Needs an answer by");
      expect(html).not.toContain(">Accept new times<");
      expect(html).not.toContain(">Decline…<");
    },
  );
});

describe("a move the learner's organisation opened, seen by the learner", () => {
  /** The stored move, opened by the sponsor's admin, scoped as the server answered for the learner. */
  async function learnerPage(mayWithdrawReschedule: boolean) {
    const row = stored("LEARNER");
    (row.rescheduleRequests as Row[])[0].initiatedById = "u-sponsor-admin";
    mockStored = row;
    const detail = await readAppointmentDetail("appt-1");
    if (!detail) throw new Error("the stored booking did not read back");
    mockDetail = scopeAppointmentDetail(detail, {
      userId: learner.userId,
      managesGroupPlan: false,
      mayWithdrawReschedule,
    });
    mockViewerId = learner.userId;
    return renderToStaticMarkup(
      <DisplayZoneProvider zone={ZONE}>
        <AppointmentDetailClient
          appointmentId="appt-1"
          role="learner"
          adapter={{
            role: "learner",
            detailHref: () => null,
            primaryAction: () => ({ kind: "view", label: "View" }),
            overflowItems: () => [],
            renderDialogs: () => null,
          }}
          backHref="/back"
          resourceHrefs={{ documents: "/d", recordings: "/r" }}
          supportRequestsBase="/support/requests"
          operatorView={false}
          expertId="cp-1"
        />
      </DisplayZoneProvider>,
    ).replace(/<!-- -->/g, "");
  }

  it("offers Keep my time and says whose move it is when the server allows the withdrawal", async () => {
    const html = await learnerPage(true);
    expect(html).toContain(">Keep my time<");
    expect(html).toContain("Your organisation asked to move this booking");
    expect(html).not.toContain(">Withdraw request<");
    expect(html).not.toContain("Needs an answer by");
  });

  it("offers nothing to take back when the server does not", async () => {
    const html = await learnerPage(false);
    expect(html).not.toContain(">Keep my time<");
    expect(html).not.toContain(">Withdraw request<");
  });
});
