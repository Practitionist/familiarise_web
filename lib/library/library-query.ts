/**
 * The Library list contract (Documents · Recordings) shared by the server
 * reads and the client browser. Pure: no prisma, so client components import
 * it. One page is a page of bookings, each carrying its rows; sort and organise
 * run over every matching booking before the page is cut.
 */

import type { OrgRole, MemberStatus } from "@prisma/client";

import { hasOrgPermission } from "@/lib/auth/org-permissions";
import {
  compareThreadOrder,
  type ThreadStatus,
} from "@/lib/documents/thread-view";
import type { RetentionLabelDTO } from "@/lib/stream/recording-slots";
import type { Tone } from "@/lib/ui/tone";

export type LibraryScope = "mine" | "everyone";

export const LIBRARY_KINDS = [
  "CONSULTATION",
  "MENTORSHIP",
  "TRIAL",
  "WEBINAR",
  "CLASS",
] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

export const LIBRARY_KIND_LABEL: Record<LibraryKind, string> = {
  CONSULTATION: "Consultation",
  MENTORSHIP: "Mentorship",
  TRIAL: "Trial",
  WEBINAR: "Webinar",
  CLASS: "Class",
};

/** Filter chips and the headings of the By type view. */
export const LIBRARY_KIND_PLURAL: Record<LibraryKind, string> = {
  CONSULTATION: "Consultations",
  MENTORSHIP: "Mentorships",
  TRIAL: "Trials",
  WEBINAR: "Webinars",
  CLASS: "Classes",
};

/** Newest and oldest go by a booking's latest session or file; person by the other side's name. */
export const LIBRARY_SORTS = ["newest", "oldest", "person"] as const;
export type LibrarySort = (typeof LIBRARY_SORTS)[number];

export const LIBRARY_ORGANISE = ["appointment", "type"] as const;
export type LibraryOrganise = (typeof LIBRARY_ORGANISE)[number];

/** Document thread filters, relative to the viewer. */
export const LIBRARY_DOC_STATUSES = [
  "your-turn",
  "waiting",
  "done",
  "shared",
] as const;
export type LibraryDocStatus = (typeof LIBRARY_DOC_STATUSES)[number];

/** Who started a thread, relative to the viewer; "materials" selects plan materials instead. */
export const DOCUMENT_SOURCES = [
  "materials",
  "mine",
  "expert",
  "learner",
] as const;
export type DocumentSource = (typeof DOCUMENT_SOURCES)[number];
export type ThreadSource = Exclude<DocumentSource, "materials">;

export const DOCUMENT_SOURCE_LABEL: Record<DocumentSource, string> = {
  materials: "Plan materials only",
  mine: "You",
  expert: "Expert",
  learner: "Learner",
};

/** Sessions per page; each carries its own bounded file list. */
export const LIBRARY_PAGE_SIZE = 10;

export interface LibraryQuery {
  q: string;
  kind: LibraryKind | null;
  /** Inclusive calendar days, `YYYY-MM-DD` (UTC). */
  from: string | null;
  to: string | null;
  source: DocumentSource | null;
  /** The other person on the booking (user id). */
  person: string | null;
  status: LibraryDocStatus | null;
  sort: LibrarySort;
  organise: LibraryOrganise;
  page: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function oneOf<T extends string>(list: readonly T[], raw: string | null) {
  return list.includes(raw as T) ? (raw as T) : null;
}

/** URL settings that change which Library page is read (`scope` is a fixed param). */
export const LIBRARY_READ_FILTERS = [
  "kind",
  "from",
  "to",
  "source",
  "person",
  "status",
  "sort",
  "organise",
] as const;

/** The read's query string; the client's query key ends with it, so a server seed builds it here too. */
export function libraryQueryString(
  fixedParams: Record<string, string> | undefined,
  state: {
    q: string;
    page: number;
    filters: Partial<
      Record<(typeof LIBRARY_READ_FILTERS)[number], string | null>
    >;
  },
): string {
  const search = new URLSearchParams(fixedParams);
  if (state.q) search.set("q", state.q);
  if (state.page > 1) search.set("page", String(state.page));
  for (const key of LIBRARY_READ_FILTERS) {
    const value = state.filters[key];
    if (value) search.set(key, value);
  }
  return search.toString();
}

/** Lenient parse: an unknown value is dropped, never a 400. */
export function parseLibraryQuery(
  get: (key: string) => string | null,
): LibraryQuery {
  const day = (raw: string | null) =>
    raw && DAY.test(raw) && !Number.isNaN(Date.parse(raw)) ? raw : null;
  const page = Number.parseInt(get("page") ?? "1", 10);
  return {
    q: (get("q") ?? "").trim().slice(0, 100),
    kind: oneOf(LIBRARY_KINDS, get("kind")),
    from: day(get("from")),
    to: day(get("to")),
    source: oneOf(DOCUMENT_SOURCES, get("source")),
    person: /^[\w-]{1,64}$/.test(get("person") ?? "") ? get("person") : null,
    status: oneOf(LIBRARY_DOC_STATUSES, get("status")),
    sort: oneOf(LIBRARY_SORTS, get("sort")) ?? "newest",
    organise: oneOf(LIBRARY_ORGANISE, get("organise")) ?? "appointment",
    page: Number.isFinite(page) && page >= 1 ? page : 1,
  };
}

/**
 * Mine for any ACTIVE or SUSPENDED member (the caller floors membership);
 * Everyone is the oversight view — ACTIVE with `operations.read`. Null = 403.
 */
export function libraryScopeFor(
  requested: string | null,
  member: { role: OrgRole; status: MemberStatus },
): LibraryScope | null {
  if (requested !== "everyone") return "mine";
  return member.status === "ACTIVE" &&
    hasOrgPermission(member, "operations.read")
    ? "everyone"
    : null;
}

/**
 * The Everyone view is counts only, so no free text, person or source may
 * narrow it: a match on a file name, a recording title or a participant would
 * confirm content the view never shows. Kind, dates and status stay: the rows
 * and counts display them. A person sort would order rows by a hidden name.
 */
export function everyoneLibraryQuery(query: LibraryQuery): LibraryQuery {
  const sort = query.sort === "person" ? "newest" : query.sort;
  return { ...query, q: "", person: null, source: null, sort };
}

/** The Everyone view is counts only, so it offers no source filter. */
export function documentSourcesFor(
  scope: LibraryScope,
): DocumentSource[] | undefined {
  return scope === "mine" ? [...DOCUMENT_SOURCES] : undefined;
}

export interface LibrarySession {
  appointmentId: string;
  /** The booking to open: an extra session's is its class or mentorship. Absent means this one. */
  bookingId?: string;
  kind: LibraryKind;
  title: string;
  /** The first live session, or a mentorship's start. */
  startsAt: string | null;
  /** Live sessions on the booking, when known. */
  sessionCount: number | null;
  expertName: string | null;
  /** The other person on the booking, from the viewer's side. */
  counterpartName: string | null;
}

/** A version's review state; earlier learner versions read SUPERSEDED. */
export type LibraryVersionStatus =
  | "PENDING"
  | "IN_REVIEW"
  | "NEEDS_REVISION"
  | "APPROVED"
  | "REJECTED"
  | "SUPERSEDED";

export interface LibraryThreadVersion {
  id: string;
  versionNo: number;
  originalName: string;
  uploadedByRole: "LEARNER" | "EXPERT";
  /** "You" or the uploader's first name. */
  uploadedBy: string;
  isExpertReply: boolean;
  /** Learner versions only. */
  reviewStatus: LibraryVersionStatus | null;
  reviewNotesExcerpt: string | null;
  uploadedAt: string;
  /** Opens this version in a new tab. */
  url: string;
}

/** One document thread: the root's title, the latest version and every version, newest first. */
export interface LibraryDocument {
  /** The thread root. */
  id: string;
  title: string;
  source: ThreadSource;
  /** "You" or the other person's first name. */
  startedBy: string;
  status: ThreadStatus;
  needsYou: boolean;
  /** Worded like the status filter that returns this row. */
  chip: { label: string; tone: Tone };
  /** What the viewer's turn asks of them; null when there is nothing to do. */
  action: "review" | "upload_version" | null;
  /** Who wrote the review notes: "Your note" or "Angela's note". */
  noteBy: string;
  removalRequested: boolean;
  latest: {
    id: string;
    versionNo: number;
    originalName: string;
    uploadedAt: string;
    url: string;
  };
  versionCount: number;
  versions: LibraryThreadVersion[];
}

/** A plan material on the booking's plan: not a thread, so no status. */
export interface LibraryMaterial {
  id: string;
  title: string;
  fileType: string;
  fileSize: number;
  url: string;
}

export interface LibraryRecordingPart {
  /** The recording id; the playback URL is fetched on play. */
  id: string;
  title: string;
  /** "Part 1 of 2", or null for a single recording. */
  partLabel: string | null;
  recordedAt: string;
  durationInMinutes: number;
  keptUntil: RetentionLabelDTO | null;
}

/** What a session row says; `recorded` carries no badge. */
export type RecordingRowState =
  | "recorded"
  | "shared"
  | "catch_up"
  | "removed"
  | "declined"
  | "preparing"
  | "not_recorded"
  | "expired"
  | "upcoming"
  | "before_you_joined"
  | "cancelled";

export interface LibraryRemovedPart {
  partNo: number;
  partCount: number;
  removedAt: string | null;
  /** Who removed it: the expert, the organisation or Familiarise support, by name. */
  removedBy: string;
}

/** One session of the viewer's own booking, in order, whatever its state. */
export interface LibraryRecording {
  /** `<appointmentId>:slot-<ordinal>`. */
  id: string;
  title: string;
  /** The session number on the viewer's booking. */
  slotOrdinal: number | null;
  /** The session number shown; absent or null, the row is named by its date. */
  slotNumber?: number | null;
  /** The viewer's own session. */
  sessionAt: string;
  state: RecordingRowState;
  durationInMinutes: number;
  /** A catch-up's source: another batch (class) or run (webinar), and when it was recorded. */
  catchUp: { from: "batch" | "run"; recordedAt: string } | null;
  /** The run the host pinned as this row's source ("the batch that started 3 Oct"), and whether a host is reading. */
  shared: { from: string; unit: "batch" | "run"; host: boolean } | null;
  /** When it was first removed, and every distinct remover by name. */
  removed: { at: string | null; by: string[] } | null;
  /** A 1:1 session someone declined to record: their name, when known. */
  declinedBy: string | null;
  keptUntil: RetentionLabelDTO | null;
  parts: LibraryRecordingPart[];
  removedParts: LibraryRemovedPart[];
}

/** How long a booking's recordings are kept, said once in its header. */
export type LibraryRetention =
  RetentionLabelDTO | { kind: "MENTORSHIP_ACTIVE" } | { kind: "CLASS_RUNNING" };

/** A recordings card's header facts and the upcoming sessions it leaves out. */
export interface LibraryTimeline {
  /** Hosts read neutral wording ("Batch", "the mentorship"). */
  viewerRole: "host" | "learner";
  sessionCount: number;
  firstSessionAt: string | null;
  lastSessionAt: string | null;
  retention: LibraryRetention | null;
  moreUpcoming: number;
}

/** The Everyone view: what happened, never what was shared. */
export interface LibrarySummary {
  documents?: { threads: number; open: number; done: number };
  recordings?: { count: number; minutes: number };
}

export interface LibraryGroup<F> {
  session: LibrarySession;
  files: F[];
  /** Documents only: the plan's materials, apart from the threads. */
  materials?: LibraryMaterial[];
  /** Recordings only: the card header and the upcoming sessions left out. */
  timeline?: LibraryTimeline;
  summary?: LibrarySummary;
}

export interface LibraryPage<F> {
  groups: LibraryGroup<F>[];
  /** Bookings shown under the filters, not files. */
  total: number;
  /** `total` per booking type, for the By type headings. */
  typeCounts?: Partial<Record<LibraryKind, number>>;
  /** Set when only the newest this-many bookings were read, so older ones are left out. */
  cappedAt?: number;
  page: number;
  pageSize: number;
  facets?: { people: { id: string; name: string }[] };
}

/** What a booking is sorted and grouped by. */
export interface LibraryFacts {
  kind: LibraryKind;
  /** ISO time of its latest session or file. */
  activity: string | null;
  /** The other person's name; null for a group or a counts-only view. */
  person: string | null;
}

function byFacts(sort: LibrarySort) {
  return (a: LibraryFacts, b: LibraryFacts): number => {
    const x = a.activity ?? "";
    const y = b.activity ?? "";
    if (sort === "oldest") return x.localeCompare(y);
    if (sort === "person" && a.person !== b.person) {
      if (a.person === null) return 1;
      if (b.person === null) return -1;
      return a.person.localeCompare(b.person);
    }
    return y.localeCompare(x);
  };
}

/** Orders every matching booking; By type keeps each type together in `LIBRARY_KINDS` order. */
export function arrangeLibrary<T>(
  items: readonly T[],
  factsOf: (item: T) => LibraryFacts,
  { sort, organise }: Pick<LibraryQuery, "sort" | "organise">,
): T[] {
  const compare = byFacts(sort);
  return [...items].sort((a, b) => {
    const x = factsOf(a);
    const y = factsOf(b);
    const types =
      organise === "type"
        ? LIBRARY_KINDS.indexOf(x.kind) - LIBRARY_KINDS.indexOf(y.kind)
        : 0;
    return types || compare(x, y);
  });
}

export function countKinds(
  kinds: readonly LibraryKind[],
): Partial<Record<LibraryKind, number>> {
  const counts: Partial<Record<LibraryKind, number>> = {};
  for (const kind of kinds) counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
}

/** The shared thread order, read off a Library row. */
export function compareLibraryThreads(
  a: Pick<LibraryDocument, "id" | "needsYou" | "latest">,
  b: Pick<LibraryDocument, "id" | "needsYou" | "latest">,
): number {
  const key = (t: typeof a) => ({
    needsYou: t.needsYou,
    updatedAt: t.latest.uploadedAt,
    id: t.id,
  });
  return compareThreadOrder(key(a), key(b));
}
