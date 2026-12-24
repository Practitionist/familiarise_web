/**
 * @vitest-environment node
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../lib/stream/recording-retention", () => ({
  recordingRetentionLabels: vi.fn(async () => new Map()),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: vi.fn(), findFirst: vi.fn() },
    recording: { findMany: vi.fn(), count: vi.fn(async () => 1) },
    $transaction: (reads: Promise<unknown>[]) => Promise.all(reads),
    appointmentOccurrence: { findMany: vi.fn(async () => []) },
    user: {
      findUnique: vi.fn(async function () {
        return {
          expertProfile: null,
          learnerProfile: { id: "cp-l" },
        };
      }),
      findMany: vi.fn(async () => [
        {
          id: "u-host",
          name: "Ananya Anderson",
          expertProfile: { id: "host" },
          learnerProfile: null,
        },
      ]),
    },
  },
}));

import type { RecordingStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { listRecordingsScoped } from "@/lib/api/scope/list-recordings";
import { renderedGroups } from "@/lib/data/recording-library";
import { slotStateText } from "@/lib/stream/recording-copy";
import type { RecordingRetentionLabel } from "@/lib/stream/recording-retention";
import { recordingRetentionLabels } from "@/lib/stream/recording-retention";
import {
  buildRecordingView,
  catchUpOrdinals,
  loadRecordingViews,
  pickCatchUpSources,
  viewerPlaybackAccess,
  recordingViewerOf,
  type BookingRow,
  type RunRow,
  type RecordingBookingView,
  type SessionRow,
} from "@/lib/stream/recording-slots";
import { holdsRecordingSeat } from "../../lib/stream/recording-seat";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-10-12T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const LEARNER = {
  expertProfileId: null,
  learnerProfileId: "cp-l",
};

function classBooking(id: string, planId = "plan-1"): BookingRow {
  return {
    id,
    appointmentType: "CLASS",
    consultation: null,
    mentorship: null,
    trial: null,
    webinar: null,
    class: {
      id: `class-${id}`,
      schedulingPeriodStartsAt: ago(30),
      sharedRecordingsFromId: null,
      classPlan: {
        id: planId,
        title: "Beginner Class",
        lateJoinersGetPastRecordings: false,
        expertProfileId: "host",
        organizationId: null,
        collaborators: [],
        classContents: [{ order: 2, title: "Conditions" }],
      },
    },
  };
}

function oneToOneBooking(id = "b1"): BookingRow {
  return {
    id,
    appointmentType: "CONSULTATION",
    consultation: {
      requestedById: "cp-l",
      consultationPlan: { title: "1:1", expertProfileId: "host" },
    },
    mentorship: null,
    trial: null,
    webinar: null,
    class: null,
  };
}

function session(
  ordinal: number,
  endedDaysAgo: number,
  recordings: { id: string; minute?: number; status?: RecordingStatus }[] = [],
  voided = false,
): SessionRow {
  const endsAt = ago(endedDaysAgo);
  const startsAt = new Date(endsAt.getTime() - 3600_000);
  return {
    id: `occ-${ordinal}-${endedDaysAgo}`,
    ordinal,
    startsAt,
    endsAt,
    completionStatus: endedDaysAgo > 0 ? "COMPLETED" : "SCHEDULED",
    voidedAt: voided ? endsAt : null,
    expertProfileId: null,
    meeting: {
      recordingStartedAt: null,
      endedAt: null,
      extendedSeconds: 0,
      recordingConsents: [],
      recordings: recordings.map((r) => ({
        id: r.id,
        title: r.id,
        status: r.status ?? "AVAILABLE",
        durationInMinutes: 30,
        recordedAt: new Date(startsAt.getTime() + (r.minute ?? 0) * 60_000),
        removedAt: r.status === "EXPIRED" ? ago(1) : null,
        removalReason: r.status === "EXPIRED" ? "EXPERT_DELETED" : null,
      })),
    },
  };
}

function otherRun(
  appointmentId: string,
  base: SessionRow,
  planId = "plan-1",
): RunRow {
  return {
    ...base,
    appointmentId,
    appointment: {
      webinar: null,
      class: {
        id: `class-${appointmentId}`,
        classPlanId: planId,
        schedulingPeriodStartsAt: ago(60),
      },
      occurrences: [],
    },
  };
}

function view(
  sessions: SessionRow[],
  opts: {
    floor?: Date | null;
    rows?: RunRow[];
    labels?: Map<string, RecordingRetentionLabel>;
  } = {},
): RecordingBookingView {
  const viewer = recordingViewerOf(classBooking("b2"), LEARNER, true)!;
  const floor = opts.floor ?? null;
  const ordinals = catchUpOrdinals(viewer, sessions, floor, NOW);
  const sources = viewer.groupPlan
    ? pickCatchUpSources(viewer.groupPlan, "b2", ordinals, opts.rows ?? [])
    : new Map();
  const labels = opts.labels ?? new Map();
  return buildRecordingView(viewer, { sessions, floor, sources, labels }, NOW);
}

describe("the slot rule", () => {
  it("matches hosts by expert profile and group learners by an entitled seat", () => {
    const host = { ...LEARNER, expertProfileId: "host" };
    expect(recordingViewerOf(classBooking("b2"), host, false)?.role).toBe(
      "host",
    );
    expect(recordingViewerOf(classBooking("b2"), LEARNER, false)).toBeNull();
  });

  it("revokes a 1:1 learner after a full refund but keeps the host and a partial refund", () => {
    const host = { expertProfileId: "host", learnerProfileId: null };
    const booking = oneToOneBooking();
    expect(recordingViewerOf(booking, LEARNER, true)?.role).toBe("learner");
    expect(recordingViewerOf(booking, LEARNER, true, true)).toBeNull();
    expect(recordingViewerOf(booking, host, true, true)?.role).toBe("host");
  });

  it("revokes a group learner after a full refund whatever the seat, but keeps the host", () => {
    const host = { expertProfileId: "host", learnerProfileId: null };
    const booking = classBooking("b2");
    expect(recordingViewerOf(booking, LEARNER, true)?.role).toBe("learner");
    expect(recordingViewerOf(booking, LEARNER, true, true)).toBeNull();
    expect(recordingViewerOf(booking, host, false, true)?.role).toBe("host");
  });

  it("shows the own batch's recordings as ordered parts", () => {
    const { slots } = view([
      session(1, 5, [
        { id: "late", minute: 30 },
        { id: "early", minute: 0 },
      ]),
    ]);
    expect(slots[0]).toMatchObject({
      state: "recorded",
      source: { kind: "own" },
    });
    expect(slots[0]!.parts.map((p) => [p.recordingId, p.partNo])).toEqual([
      ["early", 1],
      ["late", 2],
    ]);
  });

  it("groups a voided session and its make-up as parts of one slot", () => {
    const { slots } = view([
      session(1, 6, [{ id: "voided-part" }], true),
      session(1, 2, [{ id: "makeup-part" }]),
    ]);
    expect(slots).toHaveLength(1);
    expect(slots[0]!.parts.map((p) => [p.recordingId, p.makeUp])).toEqual([
      ["voided-part", false],
      ["makeup-part", true],
    ]);
  });

  it("catches up from the most recent other batch of the same plan only", () => {
    const rows = [
      otherRun("b9", session(2, 1, [{ id: "other-plan" }]), "plan-2"),
      otherRun("b2", session(2, 2, [{ id: "own-run" }])),
      otherRun("b1", session(2, 20, [{ id: "b1-rec" }])),
      otherRun("b0", session(2, 40, [{ id: "older" }])),
    ];
    const { slots } = view(
      [session(1, 5, [{ id: "own-1" }]), session(2, 3), session(3, -2)],
      { rows },
    );
    expect(slots.map((s) => s.state)).toEqual([
      "recorded",
      "catch_up",
      "upcoming",
    ]);
    expect(slots[1]).toMatchObject({
      title: "Conditions",
      missingReason: "not_recorded",
      source: { kind: "catch_up" },
    });
    expect(slots[1]!.parts.map((p) => p.recordingId)).toEqual(["b1-rec"]);
    // The label dates the source session, not the start of its batch.
    expect(slots[1]!.source).toMatchObject({
      recordedAt: slots[1]!.parts[0]!.recordedAt,
    });
    expect(slots[1]!.parts[0]!.recordedAt).not.toBe(ago(60).toISOString());
  });

  it("reads a session cancelled with nothing recorded as Cancelled, not Not recorded", () => {
    const cancelled = {
      ...session(1, 3),
      completionStatus: "CANCELLED" as const,
    };
    expect(view([cancelled]).slots[0]!.state).toBe("cancelled");
  });

  it("hides sessions before a late joiner's seat and offers them no catch-up", () => {
    const viewer = recordingViewerOf(classBooking("b2"), LEARNER, true)!;
    const sessions = [session(1, 5), session(2, 1)];
    expect(catchUpOrdinals(viewer, sessions, ago(4), NOW)).toEqual([2]);
    expect(view(sessions, { floor: ago(4) }).slots.map((s) => s.state)).toEqual(
      ["before_you_joined", "not_recorded"],
    );
  });

  it("keeps a removed part beside the remaining ones, numbered with them", () => {
    const { slots } = view(
      [
        session(1, 5, [
          { id: "kept", minute: 0 },
          { id: "gone", minute: 30, status: "EXPIRED" },
        ]),
      ],
      { labels: new Map([["gone", { kind: "WHILE_ACTIVE" }]]) },
    );
    expect(slots[0]!.parts.map((p) => [p.partNo, p.partCount])).toEqual([
      [1, 2],
    ]);
    expect(slots[0]!.removedParts).toMatchObject([
      { partNo: 2, partCount: 2, removedBy: "expert" },
    ]);
  });

  it("reads an expert-removed recording as Removed until its retention date, then expired", () => {
    const gone = [session(1, 60, [{ id: "gone", status: "EXPIRED" }])];
    const at = (label: RecordingRetentionLabel) =>
      view(gone, { labels: new Map([["gone", label]]) }).slots[0]!;
    expect(
      at({ kind: "DATE", until: new Date(NOW.getTime() + DAY) }),
    ).toMatchObject({ state: "removed", missingReason: "removed" });
    expect(at({ kind: "WHILE_ACTIVE" }).state).toBe("removed");
    expect(at({ kind: "DATE", until: ago(1) }).missingReason).toBe("expired");
  });
});

describe("the batched loader and library pages", () => {
  it("reads a page of bookings in a fixed number of queries", async () => {
    const bookings = ["b1", "b2", "b3"].map((id) => ({
      ...classBooking(id),
      _count: { participants: 1 },
      participants: [
        {
          status: "CONFIRMED",
          createdAt: ago(id === "b1" ? 4 : 30),
          payment: null,
        },
      ],
      payments: [],
      occurrences: [session(1, 5), session(2, 3, [{ id: `${id}-rec` }])],
    }));
    (prisma.appointment.findMany as Mock)
      .mockResolvedValueOnce([{ appointmentType: "CLASS" }])
      .mockResolvedValueOnce(bookings);
    const loaded = await loadRecordingViews(["b1", "b2", "b3"], "learner", NOW);
    expect(loaded.size).toBe(3);
    expect(prisma.appointment.findMany).toHaveBeenCalledTimes(2);
    const { select } = (prisma.appointment.findMany as Mock).mock.calls[1][0];
    expect(select).not.toHaveProperty("consultation");
    // b1's seat came after its session 1, which it then does not see.
    expect(loaded.get("b1")!.view.slots[0]!.state).toBe("before_you_joined");
    expect(loaded.get("b2")!.view.slots[0]!.state).toBe("not_recorded");
    expect(prisma.appointmentOccurrence.findMany).toHaveBeenCalledTimes(1);
    expect(recordingRetentionLabels).toHaveBeenCalledTimes(1);
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(loaded.get("b2")!.view.expertName).toBe("Ananya Anderson");
  });

  it("dates a re-bought seat's floor from its paid hold, not its first attempt's rows", async () => {
    // The first attempt's rows predate session 1; the hold that was paid began after it.
    const rebought = {
      ...classBooking("b4"),
      _count: { participants: 1 },
      participants: [
        {
          status: "CONFIRMED",
          createdAt: ago(30),
          holdStartedAt: ago(4),
          payment: { createdAt: ago(30) },
        },
      ],
      payments: [],
      occurrences: [session(1, 5), session(2, 3, [{ id: "b4-rec" }])],
    };
    (prisma.appointment.findMany as Mock)
      .mockResolvedValueOnce([{ appointmentType: "CLASS" }])
      .mockResolvedValueOnce([rebought]);
    const loaded = await loadRecordingViews(["b4"], "learner", NOW);
    expect(loaded.get("b4")!.view.slots[0]!.state).toBe("before_you_joined");
    const { select } = (prisma.appointment.findMany as Mock).mock.calls[1][0];
    expect(select.participants.select).toMatchObject({ holdStartedAt: true });
  });

  it("keeps the payment relation on a 1:1-only page and revokes a fully refunded learner", async () => {
    const row = {
      ...oneToOneBooking("b1"),
      participants: [],
      payments: [
        {
          amountPaise: 50_000,
          refunds: [{ amountPaise: 50_000, status: "SUCCEEDED" }],
        },
      ],
      occurrences: [session(1, 5, [{ id: "rec" }])],
    };
    (prisma.appointment.findMany as Mock)
      .mockResolvedValueOnce([{ appointmentType: "CONSULTATION" }])
      // Honour the select like Prisma: a dropped relation comes back undefined,
      // so the refund check fails if the loader stops asking for payments.
      .mockImplementationOnce(
        async (args: { select: Record<string, unknown> }) => [
          Object.fromEntries(
            Object.entries(args.select).map(([key]) => [
              key,
              (row as Record<string, unknown>)[key],
            ]),
          ),
        ],
      );

    const loaded = await loadRecordingViews(["b1"], "learner", NOW);

    const { select } = (prisma.appointment.findMany as Mock).mock.calls[1][0];
    expect(select).toHaveProperty("payments");
    expect(select).not.toHaveProperty("participants");
    expect(select).not.toHaveProperty("_count");
    expect(loaded.size).toBe(0);
  });

  it("counts and pages only the bookings that render a row", () => {
    const empty = view([session(1, -1)]);
    const recorded = view([session(1, 5, [{ id: "rec" }])]);
    const views = new Map([
      ["a", recorded],
      ["b", empty],
      ["c", recorded],
    ]);
    expect(
      renderedGroups(["a", "b", "c", "x"], views, "").map(
        (g) => g.appointmentId,
      ),
    ).toEqual(["a", "c"]);
    expect(renderedGroups(["a", "c"], views, "nothing")).toEqual([]);
  });
});

describe("a class's extra session", () => {
  const seat = (joined: Date, admitted = 1, refunded = false) => ({
    _count: { participants: admitted, statusHistory: 0 },
    participants: [
      {
        status: admitted ? "CONFIRMED" : "CANCELLED",
        paymentId: "pay-1",
        createdAt: joined,
        holdStartedAt: joined,
        payment: { createdAt: joined },
      },
    ],
    payments: [
      {
        id: "pay-1",
        description: null,
        amountPaise: 400_000,
        paymentIntent: "pay_card",
        refunds: refunded
          ? [{ amountPaise: 400_000, status: "SUCCEEDED", metadata: null }]
          : [],
      },
    ],
  });
  const NO_SEAT = {
    ...seat(ago(30), 0),
    participants: [],
    payments: [],
  };
  /** Extra 1, run 5 days ago: a live copy of the seat on itself, the seat that counts on the class. */
  const extra = (held: object, { showPast = true, recorded = true } = {}) => {
    const { class: cls } = classBooking("class-apt");
    return {
      ...classBooking("extra-1"),
      appointmentType: "EXTRA_SESSION",
      class: null,
      ...seat(ago(30)),
      payments: [],
      occurrences: [session(1, 5, recorded ? [{ id: "r-1" }] : [])],
      extraOf: {
        id: "class-apt",
        mentorship: null,
        class: {
          ...cls!,
          sharedRecordingsFromId: "class-pinned",
          classPlan: {
            ...cls!.classPlan,
            lateJoinersGetPastRecordings: showPast,
          },
        },
        ...held,
      },
    };
  };
  const viewOf = async (row: object) => {
    (prisma.appointment.findMany as Mock).mockResolvedValueOnce([row]);
    const loaded = await loadRecordingViews(
      ["extra-1"],
      "learner",
      NOW,
      new Set(["EXTRA_SESSION"]),
    );
    return loaded.get("extra-1")?.view ?? null;
  };

  it("is shown to a learner of the class as Extra 1, never by the copy of their seat on it", async () => {
    await expect(viewOf(extra(seat(ago(30))))).resolves.toMatchObject({
      kind: "CLASS",
      title: "Beginner Class",
      instanceId: null,
      pageAppointmentId: "class-apt",
      slots: [
        {
          title: "Extra 1",
          state: "recorded",
          parts: [{ recordingId: "r-1" }],
        },
      ],
    });
    await expect(viewOf(extra(NO_SEAT))).resolves.toBeNull();
  });

  it("is shown to the class's host", async () => {
    (prisma.user.findUnique as Mock).mockResolvedValueOnce({
      expertProfile: { id: "host" },
      learnerProfile: null,
    });
    await expect(viewOf(extra(NO_SEAT))).resolves.toMatchObject({
      viewerRole: "host",
      slots: [{ state: "recorded" }],
    });
  });

  it("stays with a learner who left while part of what they paid is kept, and is gone once all of it is back", async () => {
    await expect(viewOf(extra(seat(ago(30), 0)))).resolves.toMatchObject({
      slots: [{ state: "recorded" }],
    });
    for (const admitted of [0, 1]) {
      const refunded = extra(seat(ago(30), admitted, true));
      await expect(viewOf(refunded)).resolves.toBeNull();
    }
  });

  it("is shown to a later joiner only while the class shows past recordings", async () => {
    const late = seat(ago(1));
    await expect(
      viewOf(extra(late, { showPast: false })),
    ).resolves.toMatchObject({
      slots: [{ state: "before_you_joined", parts: [] }],
    });
    await expect(viewOf(extra(late))).resolves.toMatchObject({
      slots: [{ state: "recorded" }],
    });
  });

  it("is filled from no other batch, though it shares its number with a sold session", async () => {
    (prisma.appointmentOccurrence.findMany as Mock).mockClear();
    const unrecorded = extra(seat(ago(30)), { recorded: false });
    await expect(viewOf(unrecorded)).resolves.toMatchObject({
      slots: [{ state: "not_recorded", parts: [] }],
    });
    expect(prisma.appointmentOccurrence.findMany).not.toHaveBeenCalled();
  });
});

describe("playback follows the list", () => {
  it("plays a catch-up from another of the learner's batches that started before their seat there", async () => {
    // b1 is the source batch (seat taken after its session 1); b2 is the learner's other batch.
    const row = (
      id: string,
      seatDaysAgo: number,
      occurrences: SessionRow[],
    ) => ({
      ...classBooking(id),
      _count: { participants: 1 },
      participants: [
        { status: "CONFIRMED", createdAt: ago(seatDaysAgo), payment: null },
      ],
      payments: [],
      occurrences,
    });
    const source = session(1, 20, [
      { id: "b1-part-1" },
      { id: "b1-part-2", minute: 30 },
    ]);
    const bookings = {
      b1: row("b1", 10, [source]),
      b2: row("b2", 30, [session(1, 5)]),
    };
    (prisma.appointment.findMany as Mock).mockImplementation(
      async (args: { where: { id: { in?: string[]; not?: string } } }) => {
        if (args.where.id.not) return [{ id: "b2" }];
        const ids = args.where.id.in ?? [];
        if ("distinct" in args) return [{ appointmentType: "CLASS" }];
        return ids.map((id) => bookings[id as "b1" | "b2"]);
      },
    );
    (prisma.appointment.findFirst as Mock).mockResolvedValue(
      classBooking("b1"),
    );
    (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue([
      otherRun("b1", source),
    ]);
    const play = (id: string) =>
      viewerPlaybackAccess("learner", {
        id,
        appointmentId: "b1",
        ordinal: 1,
        expired: false,
      });

    const listed = await loadRecordingViews(["b2"], "learner", NOW);
    const slot = listed.get("b2")!.view.slots[0]!;
    expect(slot.state).toBe("catch_up");
    expect(slot.parts.map((p) => p.recordingId)).toEqual([
      "b1-part-1",
      "b1-part-2",
    ]);
    await expect(play("b1-part-1")).resolves.toEqual({ allowed: true });
    await expect(play("b1-part-2")).resolves.toEqual({ allowed: true });
    // Same source run and ordinal, but not a part the catch-up slot lists.
    await expect(play("b1-unlisted")).resolves.toEqual({
      allowed: false,
      code: "LATE_JOIN_HIDDEN",
    });
  });
});

describe("a session recorded by a room whose file has not arrived", () => {
  const MINUTE = 60_000;
  const endedAt = ago(1);
  type Meeting = NonNullable<SessionRow["meeting"]>;
  const started = (over: Partial<Meeting> = {}): SessionRow => {
    const base = session(1, 1);
    return {
      ...base,
      meeting: { ...base.meeting!, recordingStartedAt: ago(1.1), ...over },
    };
  };
  const read = (
    row: SessionRow,
    minutesAfterEnd: number,
    booking = classBooking("b2"),
    identity: Parameters<typeof recordingViewerOf>[1] = LEARNER,
  ) => {
    const viewer = recordingViewerOf(booking, identity, true)!;
    const now = new Date(endedAt.getTime() + minutesAfterEnd * MINUTE);
    const [slot] = buildRecordingView(
      viewer,
      { sessions: [row], floor: null, sources: new Map(), labels: new Map() },
      now,
    ).slots;
    return {
      state: slot!.state,
      text: slotStateText(slot!, (iso) => iso),
      catchUp: catchUpOrdinals(viewer, [row], null, now),
    };
  };
  const failedRow = session(1, 1, [{ id: "f", status: "FAILED" }]).meeting!
    .recordings;
  const HOST = { expertProfileId: "host", learnerProfileId: null };

  it.each([
    ["the learner", LEARNER],
    ["the host", HOST],
  ])(
    "reads Being prepared for %s until two hours after the end",
    (_who, me) => {
      const b2 = classBooking("b2");
      expect(read(started(), 10, b2, me)).toMatchObject({
        state: "preparing",
        text: "Being prepared",
        catchUp: [],
      });
      expect(read(started(), 119, b2, me).state).toBe("preparing");
      expect(read(started(), 120, b2, me).state).toBe("not_recorded");
    },
  );

  it("counts from the room's end when it ran over", () => {
    const over = { endedAt: new Date(endedAt.getTime() + 30 * MINUTE) };
    expect(read(started(over), 140).state).toBe("preparing");
    expect(read(started(over), 150).state).toBe("not_recorded");
  });

  it("does not call an extended room ended, and counts from its extended end", () => {
    // Booked for the hour, extended by 15 minutes, and no end event yet.
    const running = (over: Partial<Meeting> = {}): SessionRow => ({
      ...started({ extendedSeconds: 15 * 60, ...over }),
      completionStatus: "SCHEDULED",
    });
    expect(read(running(), 10)).toMatchObject({
      state: "upcoming",
      catchUp: [],
    });
    expect(read(running({ recordingStartedAt: null }), 10)).toMatchObject({
      state: "upcoming",
      catchUp: [],
    });
    expect(read(running(), 20).state).toBe("preparing");
    expect(read(running(), 134).state).toBe("preparing");
    expect(read(running(), 135).state).toBe("not_recorded");
    // A room that closed inside its extension is over at once.
    const closed = { endedAt: new Date(endedAt.getTime() + 5 * MINUTE) };
    expect(read(running(closed), 10).state).toBe("preparing");
  });

  it.each<[string, SessionRow, string]>([
    [
      "a room that never recorded",
      started({ recordingStartedAt: null }),
      "not_recorded",
    ],
    ["a failed recording", started({ recordings: failedRow }), "not_recorded"],
    ["a file that has arrived", session(1, 1, [{ id: "rec" }]), "recorded"],
  ])("says what is true at once for %s", (_name, row, state) => {
    expect(read(row, 10).state).toBe(state);
  });

  it("reads declined on a 1:1 someone declined to have recorded", () => {
    const declined = started({
      recordingConsents: [{ id: "c1", userId: "u-l" }],
    });
    expect(read(declined, 10, oneToOneBooking()).state).toBe("declined");
  });

  it("offers a catch-up only once the file is overdue", () => {
    expect(read(started(), 10).catchUp).toEqual([]);
    expect(read(started(), 121).catchUp).toEqual([1]);
  });
});

describe("co-host playback scope", () => {
  it("asks only for accepted PRESENTER co-hosts, never a removed collaborator", async () => {
    (prisma.appointment.findMany as Mock).mockReset().mockResolvedValue([]);
    (prisma.user.findUnique as Mock).mockResolvedValue({
      expertProfile: { id: "host" },
      learnerProfile: { id: "cp-l" },
    });

    const webinarBooking = {
      id: "b-web",
      appointmentType: "WEBINAR",
      consultation: null,
      mentorship: null,
      trial: null,
      class: null,
      webinar: {
        id: "web-1",
        sharedRecordingsFromId: null,
        webinarPlan: {
          id: "plan-web",
          title: "Webinar",
          shareRecordingsWithAllAttendees: true,
          expertProfileId: "host",
          organizationId: null,
          collaborators: [],
        },
      },
      participants: [],
      payments: [],
      occurrences: [],
    };

    (prisma.appointment.findMany as Mock)
      .mockResolvedValueOnce([{ appointmentType: "WEBINAR" }])
      .mockResolvedValueOnce([webinarBooking])
      .mockResolvedValue([]);

    await loadRecordingViews(["b-web"], "host", NOW);

    const bookingCall = (prisma.appointment.findMany as Mock).mock.calls.find(
      ([args]) => args.select?.webinar,
    );
    if (!bookingCall) throw new Error("booking query was not issued");
    const { select } = bookingCall[0];
    // A removed or withdrawn collaborator must never be treated as a host.
    expect(select.webinar.select.webinarPlan.select.collaborators).toEqual({
      where: { status: "ACCEPTED", tier: "PRESENTER" },
      select: { expertProfileId: true },
    });
  });

  it("treats an accepted co-host as a host", () => {
    const booking = classBooking("b-cohost");
    if (!booking.class) throw new Error("classBooking must include a class");
    booking.class.classPlan.collaborators = [{ expertProfileId: "cohost" }];

    expect(
      recordingViewerOf(
        booking,
        { expertProfileId: "cohost", learnerProfileId: null },
        false,
      )?.role,
    ).toBe("host");
  });
});

describe("the recordings list's 1:1 previews", () => {
  const refunded = (amountPaise: number) => ({
    amountPaise: 50_000,
    paymentIntent: "order_1",
    refunds: [{ amountPaise, status: "SUCCEEDED", metadata: null }],
  });

  async function previewShown(amountPaise: number) {
    const row = {
      ...oneToOneBooking("b1"),
      participants: [],
      payments: [refunded(amountPaise)],
      occurrences: [session(1, 5, [{ id: "rec" }])],
    };
    // Earlier tests leave answers on these reads: the viewer here is a learner, never an expert.
    (prisma.appointment.findMany as Mock).mockReset();
    (prisma.appointment.findFirst as Mock).mockReset();
    (prisma.user.findUnique as Mock).mockResolvedValue({
      expertProfile: null,
      learnerProfile: { id: "cp-l" },
    });
    (prisma.appointment.findMany as Mock).mockImplementation(
      async (args: { distinct?: unknown; select: Record<string, unknown> }) =>
        args.distinct
          ? [{ appointmentType: "CONSULTATION" }]
          : [
              Object.fromEntries(
                Object.keys(args.select).map((key) => [
                  key,
                  (row as Record<string, unknown>)[key],
                ]),
              ),
            ],
    );
    (prisma.appointment.findFirst as Mock).mockResolvedValue(
      oneToOneBooking("b1"),
    );
    (prisma.recording.findMany as Mock).mockResolvedValue([
      {
        id: "rec",
        status: "AVAILABLE",
        thumbnailUrl: "https://cdn.example/rec.jpg",
        meeting: {
          id: "m-1",
          occurrence: {
            ordinal: 1,
            appointment: {
              id: "b1",
              appointmentType: "CONSULTATION",
              organizationId: null,
            },
          },
        },
      },
    ]);
    const { items } = await listRecordingsScoped({
      scope: { kind: "personal" },
      userId: "learner",
    });
    return Boolean(items[0]?.thumbnailUrl);
  }

  it("hides a fully refunded 1:1 learner's preview and keeps a partially refunded one's, as before", async () => {
    await expect(previewShown(50_000)).resolves.toBe(false);
    await expect(previewShown(10_000)).resolves.toBe(true);
  });
});

it("a learner back in checkout keeps the recordings of the run they part-paid for before", () => {
  const kept = {
    id: "first",
    description: null,
    amountPaise: 50_000,
    refunds: [{ amountPaise: 10_000, status: "SUCCEEDED" as const }],
  };
  const held = {
    admitted: false,
    wasConfirmed: true,
    status: "HELD" as const,
    paymentId: "second",
  };
  expect(holdsRecordingSeat(held, [kept])).toBe(true);
  // The payment of the live seat itself is the room's to judge.
  expect(holdsRecordingSeat({ ...held, paymentId: "first" }, [kept])).toBe(
    false,
  );
});
