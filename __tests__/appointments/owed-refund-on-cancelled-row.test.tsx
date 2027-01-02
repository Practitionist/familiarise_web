/**
 * A learner's Cancelled row says a recorded refund is on its way, in Billing's words, from the
 * list read's real query to the drawn row, and only when the learner's own money is coming back.
 */
import { render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => ({}) as Record<string, object[]>);
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/booking/awaiting-decision", async (original) => ({
  ...(await original<typeof import("@/lib/booking/awaiting-decision")>()),
  parkedSessionIds: async () => new Set<string>(),
}));
vi.mock("@/lib/prisma", async () => {
  const { projectRow } = await import("../fixtures/prisma-projection");
  const table = (name: string) => ({
    findMany: async (args: never) =>
      (stored[name] ?? []).map((row) => projectRow(row as never, args)),
  });
  return {
    default: {
      learnerProfile: { findUnique: async () => ({ userId: "u-l" }) },
      consultation: table("consultation"),
      mentorship: table("mentorship"),
      webinar: table("webinar"),
      class: table("class"),
      trial: table("trial"),
      bookingStatusHistory: table("seatHistory"),
    },
  };
});

import { AppointmentRow } from "@/components/appointments/AppointmentRow";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import { readLearnerEvents } from "@/lib/data/learner-events-read";
import { storedConsultation, storedSeat } from "../fixtures/stored-bookings";

const adapter = {
  role: "learner",
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => [],
  renderDialogs: () => null,
} as unknown as AppointmentActionAdapter;

const card = [{ source: "CARD", amountPaise: 50_000 }];
const money = (over: object) => ({
  refundOwedPaise: null,
  legs: card,
  ...over,
});

/** A webinar the organisation cancelled, and what its learner's payment carries. */
function cancelledWebinar(payment: object) {
  const seat = storedSeat("paid");
  const booking = seat.appointment as unknown as {
    payments: object[];
    participants: object[];
  };
  stored.webinar = [
    {
      ...seat,
      status: "CANCELLED",
      appointment: {
        ...booking,
        _count: { occurrences: 0 },
        payments: [{ ...booking.payments[0], ...money(payment) }],
        participants: [{ ...booking.participants[0], status: "CANCELLED" }],
        statusHistory: [
          {
            entity: "WEBINAR",
            fromStatus: "SCHEDULED",
            toStatus: "CANCELLED",
            reason: "CANCELLED_FOR_ORGANISATION",
            actorUserId: "u-manager",
            createdAt: new Date(),
          },
        ],
      },
    },
  ];
}

async function drawnRow() {
  const [vm] = mapLearnerEvents(
    await readLearnerEvents("cee-1", { kind: "personal" }),
  );
  expect(vm.bucket).toBe("cancelled");
  return render(
    <AppointmentRow
      vm={vm}
      adapter={adapter}
      viewerZone={{ zone: "UTC", own: true }}
      onOpen={vi.fn()}
    />,
  ).container;
}

const PLATFORM = "This event was cancelled by the platform.";

beforeEach(() => {
  for (const name of Object.keys(stored)) delete stored[name];
});

it("a cancelled webinar's row says it once, after who cancelled, and never cuts it off", async () => {
  cancelledWebinar({ refundOwedPaise: 50_000 });
  const row = await drawnRow();

  const line = `${PLATFORM} ₹500.00 refund on its way.`;
  expect(row.textContent?.split(PLATFORM)).toHaveLength(2);
  expect(row.textContent).toContain(line);
  const drawn = [...row.querySelectorAll("span")].find(
    (span) => span.textContent === line,
  );
  expect(drawn?.className).not.toContain("truncate");
});

it.each([
  ["nothing is owed", {}],
  [
    "an organisation paid",
    {
      refundOwedPaise: 50_000,
      legs: [{ source: "WALLET", amountPaise: 50_000 }],
    },
  ],
])("the row promises no refund when %s", async (_why, payment) => {
  cancelledWebinar(payment);
  const row = await drawnRow();

  expect(row.textContent).toContain(PLATFORM);
  expect(row.textContent).not.toContain("on its way");
});

it("a cancelled 1:1's row says it too", async () => {
  const { consultation, appointment } = storedConsultation("CANCELLED", "paid");
  const booking = appointment as unknown as { payments: object[] };
  stored.consultation = [
    {
      ...consultation,
      appointment: {
        ...booking,
        _count: { occurrences: 0 },
        payments: [
          { ...booking.payments[0], ...money({ refundOwedPaise: 50_000 }) },
        ],
      },
    },
  ];

  expect((await drawnRow()).textContent).toContain(
    "₹500.00 refund on its way.",
  );
});
