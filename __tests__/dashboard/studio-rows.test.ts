/** What the Studio overview lists from the Documents and Recordings library pages. */
import { describe, expect, it } from "vitest";

import { filesToReview, latestRecordings } from "@/lib/dashboard/studio-rows";
import type {
  LibraryDocument,
  LibraryPage,
  LibraryRecording,
  LibrarySession,
} from "@/lib/library/library-query";

const session = (
  appointmentId: string,
  bookingId?: string,
): LibrarySession => ({
  appointmentId,
  bookingId,
  kind: "MENTORSHIP",
  title: `Plan ${appointmentId}`,
  startsAt: null,
  sessionCount: null,
  expertName: "Riya",
  counterpartName: "Neha Kapoor",
});

const version = (versionNo: number, note: string | null) => ({
  id: `v${versionNo}`,
  versionNo,
  originalName: `draft-${versionNo}.pdf`,
  uploadedByRole: "LEARNER" as const,
  uploadedBy: "Neha",
  isExpertReply: false,
  reviewStatus: null,
  reviewNotesExcerpt: note,
  uploadedAt: `2027-01-0${versionNo}T10:00:00.000Z`,
  url: "/x",
});

const thread = (id: string, day: number): LibraryDocument => ({
  id,
  title: `Thread ${id}`,
  source: "learner",
  startedBy: "Neha",
  status: "WAITING_FOR_EXPERT",
  needsYou: true,
  chip: { label: "Your turn", tone: "caution" },
  action: "review",
  noteBy: "Your note",
  removalRequested: false,
  latest: {
    id: `${id}-v3`,
    versionNo: 3,
    originalName: "draft-3.pdf",
    uploadedAt: `2027-01-${String(day).padStart(2, "0")}T10:00:00.000Z`,
    url: "/x",
  },
  versionCount: 3,
  versions: [
    version(3, null),
    version(2, "Cut the third project."),
    version(1, "Old"),
  ],
});

const page = <F>(
  groups: LibraryPage<F>["groups"],
  total = groups.length,
): LibraryPage<F> => ({ groups, total, page: 1, pageSize: 10 });

describe("filesToReview", () => {
  it("lists waiting files newest first, with who, version, your last note and the booking", () => {
    const { rows, count, more } = filesToReview(
      page([
        { session: session("a1"), files: [thread("t1", 9)] },
        { session: session("a2"), files: [thread("t2", 11)] },
      ]),
      5,
    );
    expect(rows.map((r) => r.threadId)).toEqual(["t2", "t1"]);
    expect(rows[0]).toMatchObject({
      appointmentId: "a2",
      from: "Neha Kapoor",
      versionNo: 3,
      lastNote: "Cut the third project.",
      kind: "MENTORSHIP",
    });
    expect(count).toBe(2);
    expect(more).toBe(false);
  });

  it("shows the first few and says when further bookings were not counted", () => {
    const { rows, count, more } = filesToReview(
      page(
        [
          {
            session: session("a1"),
            files: [1, 2, 3].map((n) => thread(`t${n}`, n)),
          },
        ],
        12,
      ),
      2,
    );
    expect(rows).toHaveLength(2);
    expect(count).toBe(3);
    expect(more).toBe(true);
  });

  it("leaves out a file on a booking that no longer takes a review", () => {
    const closed = { ...thread("t1", 9), action: null };
    const { rows, count } = filesToReview(
      page([{ session: session("a1"), files: [closed, thread("t2", 8)] }]),
      5,
    );
    expect(rows.map((r) => r.threadId)).toEqual(["t2"]);
    expect(count).toBe(1);
  });
});

const recording = (
  id: string,
  sessionAt: string,
  state: LibraryRecording["state"],
): LibraryRecording => ({
  id,
  title: "Session",
  slotOrdinal: 3,
  slotNumber: 3,
  sessionAt,
  state,
  durationInMinutes: 88,
  catchUp: null,
  shared: null,
  removed: null,
  declinedBy: null,
  keptUntil: null,
  parts:
    state === "recorded"
      ? [
          {
            id: `${id}-part`,
            title: "Part",
            partLabel: null,
            recordedAt: sessionAt,
            durationInMinutes: 88,
            keptUntil: null,
          },
        ]
      : [],
  removedParts: [],
});

describe("latestRecordings", () => {
  it("keeps only sessions with a recording or one on its way, newest first", () => {
    const rows = latestRecordings(
      page([
        {
          session: session("x", "booking-x"),
          files: [
            recording("old", "2027-01-02T10:00:00.000Z", "recorded"),
            recording("none", "2027-01-20T10:00:00.000Z", "not_recorded"),
            recording("next", "2027-02-01T10:00:00.000Z", "upcoming"),
          ],
        },
        {
          session: session("y"),
          files: [recording("prep", "2027-01-11T10:00:00.000Z", "preparing")],
        },
      ]),
      5,
    );
    expect(rows.map((r) => r.id)).toEqual(["prep", "old"]);
    expect(rows[0]).toMatchObject({ preparing: true, recordingId: null });
    expect(rows[1]).toMatchObject({
      appointmentId: "booking-x",
      slot: 3,
      recordingId: "old-part",
      title: "Plan x, session 3",
      minutes: 88,
    });
  });
});
