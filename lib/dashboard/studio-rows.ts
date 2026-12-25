/** The Studio overview's rows, taken from a Documents and a Recordings library page. Pure. */

import {
  compareLibraryThreads,
  type LibraryDocument,
  type LibraryKind,
  type LibraryPage,
  type LibraryRecording,
  type RecordingRowState,
} from "@/lib/library/library-query";

export interface ReviewRow {
  threadId: string;
  appointmentId: string;
  title: string;
  kind: LibraryKind;
  from: string;
  versionNo: number;
  uploadedAt: string;
  lastNote: string | null;
}

/** Only files this expert can still review. `count` covers the page's bookings; `more` says further bookings were not counted. */
export function filesToReview(
  page: LibraryPage<LibraryDocument>,
  limit: number,
): { rows: ReviewRow[]; count: number; more: boolean } {
  const all = page.groups
    .flatMap(({ session, files }) =>
      files
        .filter((file) => file.action === "review")
        .map((file) => ({ session, file })),
    )
    .sort((a, b) => compareLibraryThreads(a.file, b.file));
  return {
    rows: all.slice(0, limit).map(({ session, file }) => ({
      threadId: file.id,
      appointmentId: session.bookingId ?? session.appointmentId,
      title: file.title,
      kind: session.kind,
      from: session.counterpartName ?? file.startedBy,
      versionNo: file.latest.versionNo,
      uploadedAt: file.latest.uploadedAt,
      // Versions run newest first.
      lastNote:
        file.versions.find((v) => v.reviewNotesExcerpt)?.reviewNotesExcerpt ??
        null,
    })),
    count: all.length,
    more: page.total > page.pageSize,
  };
}

const WITH_A_RECORDING: ReadonlySet<RecordingRowState> = new Set([
  "recorded",
  "shared",
  "catch_up",
  "preparing",
]);

export interface RecordingRow {
  id: string;
  appointmentId: string;
  title: string;
  kind: LibraryKind;
  who: string | null;
  sessionAt: string;
  minutes: number;
  slot: number | null;
  /** The part Play opens; null while there is nothing to play. */
  recordingId: string | null;
  preparing: boolean;
}

export function latestRecordings(
  page: LibraryPage<LibraryRecording>,
  limit: number,
): RecordingRow[] {
  return page.groups
    .flatMap(({ session, files }) =>
      files
        .filter((file) => WITH_A_RECORDING.has(file.state))
        .map((file) => ({
          id: file.id,
          appointmentId: session.bookingId ?? session.appointmentId,
          title: file.slotNumber
            ? `${session.title}, session ${file.slotNumber}`
            : session.title,
          kind: session.kind,
          who: session.counterpartName,
          sessionAt: file.sessionAt,
          minutes: file.durationInMinutes,
          slot: file.slotOrdinal,
          recordingId: file.parts[0]?.id ?? null,
          preparing: file.state === "preparing",
        })),
    )
    .sort((a, b) => b.sessionAt.localeCompare(a.sessionAt))
    .slice(0, limit);
}
