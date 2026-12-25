/**
 * @vitest-environment node
 */

/**
 * The two Library reads: search finds a booking by plan title, the other
 * person's name or a file name; a page total counts only what is shown; sort
 * and organise apply across pages; a host's card names the learner.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
    planMaterial: { findMany: vi.fn() },
    recording: { findMany: vi.fn() },
    appointmentParticipant: { groupBy: vi.fn() },
  },
}));
vi.mock("../../lib/stream/recording-slots", async (original) => ({
  ...(await original<typeof import("../../lib/stream/recording-slots")>()),
  loadRecordingViews: vi.fn(),
}));

import prisma from "../../lib/prisma";
import { readDocumentLibrary } from "../../lib/data/document-library";
import { readRecordingLibrary } from "../../lib/data/recording-library";
import type { LibraryOwner } from "../../lib/data/document-library";
import { parseLibraryQuery } from "../../lib/library/library-query";
import { loadRecordingViews } from "../../lib/stream/recording-slots";

const db = prisma as unknown as {
  appointment: { findMany: Mock };
  user: { findMany: Mock };
  planMaterial: { findMany: Mock };
  recording: { findMany: Mock };
  appointmentParticipant: { groupBy: Mock };
};
const views = loadRecordingViews as unknown as Mock;

const EXPERT = { kind: "personal", side: "expert" } as const;
const LEARNER = { kind: "personal", side: "learner" } as const;

const query = (qs = "") => {
  const sp = new URLSearchParams(qs);
  return parseLibraryQuery((k) => sp.get(k));
};
const whereJson = () =>
  JSON.stringify(db.appointment.findMany.mock.calls[0]![0].where);

beforeEach(() => {
  vi.clearAllMocks();
  db.appointment.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
  db.planMaterial.findMany.mockResolvedValue([]);
  db.recording.findMany.mockResolvedValue([]);
  db.appointmentParticipant.groupBy.mockResolvedValue([]);
  views.mockResolvedValue(new Map());
});

const NAME = { contains: "asha", mode: "insensitive" };

describe.each([
  ["documents", readDocumentLibrary],
  ["recordings", readRecordingLibrary],
] as const)("%s search", (artifact, read) => {
  const run = (owner: LibraryOwner) =>
    read({ userId: "u1", owner, query: query("q=asha") });

  it("matches the plan title and the learner's name for a host", async () => {
    await run(EXPERT);
    const where = whereJson();
    expect(where).toContain(
      JSON.stringify({ consultation: { consultationPlan: { title: NAME } } }),
    );
    expect(where).toContain(
      JSON.stringify({
        mentorship: { requestedBy: { user: { name: NAME } } },
      }),
    );
    const file = artifact === "documents" ? "originalName" : "title";
    expect(where).toContain(`"${file}":${JSON.stringify(NAME)}`);
  });

  it("matches the expert's name for a learner", async () => {
    await run(LEARNER);
    expect(whereJson()).toContain(
      JSON.stringify({ trial: { expertProfile: { user: { name: NAME } } } }),
    );
  });
});

it("finds an extra session's recordings by its class's title", async () => {
  await readRecordingLibrary({
    userId: "u1",
    owner: EXPERT,
    query: query("q=asha"),
  });
  const where = whereJson();
  const arm = JSON.stringify({ class: { classPlan: { title: NAME } } });
  // Once for the booking itself and once through the extra session's parent.
  expect(where.split(arm).length - 1).toBe(2);
  expect(where).toContain('{"extraOf":{"is":{"OR":');
});

/* ── Documents ── */

const at = (day: number) => new Date(Date.UTC(2026, 11, day, 10));

function booking(
  id: string,
  over: {
    type?: "CONSULTATION" | "TRIAL";
    learner?: string;
    title?: string;
    uploadedDay?: number;
    reviewStatus?: string;
    endedDaysAgo?: number;
  } = {},
) {
  const day = over.uploadedDay ?? 1;
  const occurrences = [
    over.endedDaysAgo
      ? {
          startsAt: new Date(Date.now() - over.endedDaysAgo * 86_400_000),
          endsAt: new Date(Date.now() - over.endedDaysAgo * 86_400_000),
        }
      : { startsAt: at(20), endsAt: new Date(Date.now() + 86_400_000) },
  ];
  const trial = over.type === "TRIAL";
  return {
    id,
    appointmentType: over.type ?? "CONSULTATION",
    organizationId: null,
    organization: null,
    consultation: trial
      ? null
      : {
          status: "APPROVED",
          cancelledAt: null,
          updatedAt: at(1),
          requestedById: over.learner ?? "lp1",
          consultationPlanId: "plan1",
          consultationPlan: {
            title: over.title ?? "Career chat",
            expertProfileId: "ep1",
          },
        },
    mentorship: null,
    trial: trial
      ? {
          status: "SCHEDULED",
          updatedAt: at(1),
          learnerProfileId: over.learner ?? "lp1",
          expertProfileId: "ep1",
          mentorshipPlan: { title: over.title ?? "Intro call" },
        }
      : null,
    occurrences,
    statusHistory: [],
    documents: [
      {
        id: `${id}-doc`,
        rootDocumentId: null,
        versionNo: 1,
        uploadedByRole: "LEARNER",
        originalName: `${id}.pdf`,
        mimeType: "application/pdf",
        fileSize: 10,
        description: null,
        reviewStatus: over.reviewStatus ?? "PENDING",
        reviewNotes: null,
        reviewedAt: null,
        uploadedAt: at(day),
        isStorageMissing: false,
        removalRequestedAt: null,
      },
    ],
  };
}

const person = (userId: string, name: string, profile: string) => ({
  id: userId,
  name,
  erasedAt: null,
  expertProfile: profile.startsWith("ep") ? { id: profile } : null,
  learnerProfile: profile.startsWith("lp") ? { id: profile } : null,
});

function seedPeople() {
  db.user.findMany.mockImplementation(async (args: { take?: number }) =>
    args.take
      ? []
      : [
          person("u1", "Angela Anderson", "ep1"),
          person("u2", "Zed Learner", "lp1"),
          person("u3", "Amir Learner", "lp2"),
        ],
  );
}

const documents = (qs = "", owner: LibraryOwner = EXPERT) =>
  readDocumentLibrary({ userId: "u1", owner, query: query(qs) });
const ids = (page: { groups: { session: { appointmentId: string } }[] }) =>
  page.groups.map((g) => g.session.appointmentId);

describe("documents totals", () => {
  beforeEach(seedPeople);

  it("counts only bookings that are shown", async () => {
    db.appointment.findMany.mockResolvedValue([
      booking("kept"),
      booking("purged", { endedDaysAgo: 900 }),
      booking("no-party", { learner: "gone" }),
    ]);
    const page = await documents();
    expect(ids(page)).toEqual(["kept"]);
    expect(page.total).toBe(1);
  });

  it("fills a page from later candidates and counts the rest", async () => {
    db.appointment.findMany.mockResolvedValue([
      booking("gone", { learner: "gone" }),
      ...Array.from({ length: 12 }, (_, i) =>
        booking(`b${i}`, { uploadedDay: i + 1 }),
      ),
    ]);
    const first = await documents();
    expect(first.groups).toHaveLength(10);
    expect(first.total).toBe(12);
    expect(ids(await documents("page=2"))).toEqual(["b1", "b0"]);
  });

  it("drops a booking whose threads do not match the status", async () => {
    db.appointment.findMany.mockResolvedValue([
      booking("turn"),
      booking("done", { reviewStatus: "APPROVED" }),
    ]);
    const page = await documents("status=done");
    expect([ids(page), page.total]).toEqual([["done"], 1]);
  });

  it("keeps every file of a booking the learner's name matches", async () => {
    db.appointment.findMany.mockResolvedValue([
      booking("zed"),
      booking("amir", { learner: "lp2" }),
    ]);
    expect(ids(await documents("q=amir%20learner"))).toEqual(["amir"]);
  });
});

describe("documents sort and organise", () => {
  beforeEach(() => {
    seedPeople();
    db.appointment.findMany.mockResolvedValue([
      booking("old-zed", { uploadedDay: 2 }),
      booking("trial-amir", {
        type: "TRIAL",
        learner: "lp2",
        uploadedDay: 9,
      }),
      booking("new-zed", { uploadedDay: 5 }),
    ]);
  });

  it("orders by latest activity, oldest first or by person", async () => {
    expect(ids(await documents())).toEqual([
      "trial-amir",
      "new-zed",
      "old-zed",
    ]);
    expect(ids(await documents("sort=oldest"))).toEqual([
      "old-zed",
      "new-zed",
      "trial-amir",
    ]);
    expect(ids(await documents("sort=person"))).toEqual([
      "trial-amir",
      "new-zed",
      "old-zed",
    ]);
  });

  it("keeps types together and counts each across pages", async () => {
    const page = await documents("organise=type");
    expect(ids(page)).toEqual(["new-zed", "old-zed", "trial-amir"]);
    expect(page.typeCounts).toEqual({ CONSULTATION: 2, TRIAL: 1 });
  });
});

/* ── Recordings ── */

function view(id: string, kind: string, over: Record<string, unknown> = {}) {
  const slot = {
    ordinal: 1,
    number: 1,
    title: "Session 1",
    startsAt: at(Number(over.day ?? 1)).toISOString(),
    state: "recorded",
    missingReason: null,
    removedAt: null,
    removedBy: null,
    removers: [],
    source: { kind: "own" },
    declinedBy: null,
    parts: [
      {
        recordingId: `${id}-rec`,
        title: `${id} file`,
        partNo: 1,
        partCount: 1,
        recordedAt: at(1).toISOString(),
        durationInMinutes: 30,
        makeUp: false,
        keptUntil: null,
        manageable: true,
      },
    ],
    removedParts: [],
  };
  return [
    id,
    {
      view: {
        appointmentId: id,
        pageAppointmentId: id,
        kind,
        title: "Plan",
        viewerRole: "host",
        expertName: "Angela Anderson",
        learnerName: "Zed Learner",
        organizationName: null,
        slots: [slot],
        ...over,
      },
      booking: { id, mentorship: null },
      firstStartsAt: at(Number(over.day ?? 1)),
    },
  ] as const;
}

const recordings = (qs = "") =>
  readRecordingLibrary({ userId: "u1", owner: EXPERT, query: query(qs) });

describe("recordings", () => {
  beforeEach(() => {
    db.appointment.findMany.mockResolvedValue(
      ["c", "w", "t"].map((id) => ({ id, appointmentType: "CONSULTATION" })),
    );
    views.mockResolvedValue(
      new Map([
        view("c", "CONSULTATION", { day: 3 }),
        view("w", "WEBINAR", { day: 9, learnerName: null }),
        view("t", "TRIAL", { day: 5, learnerName: "Amir Learner" }),
      ]),
    );
    db.appointmentParticipant.groupBy.mockResolvedValue([
      { appointmentId: "w", _count: { _all: 64 } },
    ]);
  });

  it("names the learner or the audience to a host, never the expert", async () => {
    const page = await recordings();
    expect(page.groups.map((g) => g.session.counterpartName)).toEqual([
      "64 learners",
      "Amir Learner",
      "Zed Learner",
    ]);
  });

  it("sorts across pages and keeps types together", async () => {
    expect(ids(await recordings("sort=oldest"))).toEqual(["c", "t", "w"]);
    expect(ids(await recordings("sort=person"))).toEqual(["t", "c", "w"]);
    const byType = await recordings("organise=type");
    expect(ids(byType)).toEqual(["c", "t", "w"]);
    expect(byType.typeCounts).toEqual({
      CONSULTATION: 1,
      TRIAL: 1,
      WEBINAR: 1,
    });
  });

  it("finds a booking by the learner's name", async () => {
    const page = await recordings("q=amir");
    expect([ids(page), page.total]).toEqual([["t"], 1]);
  });
});
