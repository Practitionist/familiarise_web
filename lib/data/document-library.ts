import "server-only";

import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { orgOwnedAppointmentWhere } from "@/lib/api/scope/list-appointments";
import {
  documentBookingSelect,
  documentPartyWhere,
  type DocumentBookingRow,
  documentWithdrawalRefusal,
  documentWriteRefusal,
  type DocumentPartyProfile,
  partyRoleOf,
  toDocumentBooking,
  type DocumentPartyRole,
} from "@/lib/documents/document-party";
import {
  buildThreadViews,
  threadNeedsViewer,
  threadRowSelect,
  type ThreadView,
} from "@/lib/documents/thread-view";
import { isPastRetention } from "@/lib/documents/document-dates";
import { fileTypeLabel } from "@/lib/documents/file-policy";
import { getMaterialViewerUrl } from "@/lib/documents/urls";
import { materialReaderWhere } from "@/lib/plans/material-access";
import { libraryBucket } from "@/lib/documents/thread-copy";
import { toLibraryThread } from "@/lib/library/document-threads";
import { personNameArms, planTitleArms } from "./library-search";
import {
  LIBRARY_PAGE_SIZE,
  arrangeLibrary,
  compareLibraryThreads,
  countKinds,
  everyoneLibraryQuery,
  type LibraryDocStatus,
  type LibraryDocument,
  type LibraryFacts,
  type LibraryGroup,
  type LibraryKind,
  type LibraryPage,
  type LibraryQuery,
  type LibrarySession,
} from "@/lib/library/library-query";

/**
 * The Documents library read, for the personal trees and the org tree. The
 * newest candidates are read in one statement, and what is shown is decided in
 * memory, so `total`, sort and organise cover every booking before the page is
 * cut. Each booking carries its threads with every version and, apart, the plan
 * materials the viewer may open. The org Everyone view returns counts only.
 */

export type LibraryOwner =
  | { kind: "personal"; side: DocumentPartyRole }
  | { kind: "org"; orgId: string; everyone: boolean };

const FILES_PER_SESSION = 50;
/** Retention, status and parties are decided in memory over at most this many newest candidates. */
const CANDIDATE_CAP = 500;
const PEOPLE_FACET_CAP = 100;
const DOCUMENT_KINDS = ["CONSULTATION", "MENTORSHIP", "TRIAL"] as const;

const contains = (q: string) => ({ contains: q, mode: "insensitive" as const });

function learnerArms(userId: string): Prisma.AppointmentWhereInput[] {
  return [
    { consultation: { requestedBy: { userId } } },
    { mentorship: { requestedBy: { userId } } },
    { trial: { learnerProfile: { userId } } },
  ];
}

function expertArms(userId: string): Prisma.AppointmentWhereInput[] {
  return [
    { consultation: { consultationPlan: { expertProfile: { userId } } } },
    { mentorship: { mentorshipPlan: { expertProfile: { userId } } } },
    { trial: { expertProfile: { userId } } },
  ];
}

function scopeWhere(
  userId: string,
  owner: LibraryOwner,
): Prisma.AppointmentWhereInput {
  if (owner.kind === "personal") {
    return {
      organizationId: null,
      deletedAt: null,
      OR: owner.side === "learner" ? learnerArms(userId) : expertArms(userId),
    };
  }
  if (owner.everyone) {
    return {
      ...orgOwnedAppointmentWhere(owner.orgId),
      deletedAt: null,
      appointmentType: { in: [...DOCUMENT_KINDS] },
    };
  }
  return { organizationId: owner.orgId, ...documentPartyWhere(userId) };
}

/** Bookings where `person` is the other side. */
function personWhere(
  person: string,
  owner: LibraryOwner,
): Prisma.AppointmentWhereInput {
  const arms =
    owner.kind === "personal"
      ? owner.side === "learner"
        ? expertArms(person)
        : learnerArms(person)
      : [...learnerArms(person), ...expertArms(person)];
  return { OR: arms };
}

const STATUS_PREFILTER: Record<
  LibraryDocStatus,
  (role: DocumentPartyRole) => Prisma.AppointmentDocumentWhereInput
> = {
  "your-turn": (role) => ({
    uploadedByRole: "LEARNER",
    reviewStatus: {
      in: role === "expert" ? ["PENDING", "IN_REVIEW"] : ["NEEDS_REVISION"],
    },
  }),
  waiting: (role) => ({
    uploadedByRole: "LEARNER",
    reviewStatus: {
      in: role === "expert" ? ["NEEDS_REVISION"] : ["PENDING", "IN_REVIEW"],
    },
  }),
  done: () => ({
    uploadedByRole: "LEARNER",
    reviewStatus: { in: ["APPROVED", "REJECTED"] },
  }),
  shared: () => ({ uploadedByRole: "EXPERT", rootDocumentId: null }),
};

function threadMatches(
  thread: ThreadView,
  status: LibraryDocStatus,
  role: DocumentPartyRole,
): boolean {
  return (
    libraryBucket({
      shared: thread.kind === "shared",
      status: thread.status,
      needsYou: threadNeedsViewer(thread, role),
    }) === status
  );
}

function sessionsWhere(
  userId: string,
  owner: LibraryOwner,
  query: LibraryQuery,
  role: DocumentPartyRole,
  materials: MaterialRow[],
): Prisma.AppointmentWhereInput {
  const hasFiles: Prisma.AppointmentWhereInput[] = [];
  if (query.source !== "materials") {
    hasFiles.push({
      documents: {
        some: {
          deletedAt: null,
          ...(query.status ? STATUS_PREFILTER[query.status](role) : {}),
        },
      },
    });
  }
  hasFiles.push(...materialArms(materials));
  // No file and no material: a `some` over nothing matches no booking.
  if (hasFiles.length === 0) hasFiles.push({ id: { in: [] } });

  const and: Prisma.AppointmentWhereInput[] = [
    scopeWhere(userId, owner),
    { OR: hasFiles },
  ];
  if (query.q) {
    const sides =
      owner.kind === "personal"
        ? [owner.side === "learner" ? "expert" : "learner"]
        : ["expert", "learner"];
    const needle = query.q.toLowerCase();
    and.push({
      OR: [
        ...planTitleArms(query.q),
        ...sides.flatMap((side) =>
          personNameArms(query.q, side as "expert" | "learner"),
        ),
        {
          documents: {
            some: {
              deletedAt: null,
              originalName: contains(query.q),
            },
          },
        },
        ...materialArms(
          materials.filter((m) =>
            m.originalName.toLowerCase().includes(needle),
          ),
        ),
      ],
    });
  }
  if (query.kind) and.push({ appointmentType: query.kind });
  if (query.person) and.push(personWhere(query.person, owner));
  if (query.from || query.to) {
    const startsAt: Prisma.DateTimeFilter = {};
    if (query.from) startsAt.gte = new Date(`${query.from}T00:00:00Z`);
    if (query.to) {
      const end = new Date(`${query.to}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() + 1);
      startsAt.lt = end;
    }
    and.push({ occurrences: { some: { deletedAt: null, startsAt } } });
  }
  return { AND: and };
}

/** Bookings on a plan that has one of these materials. */
function materialArms(
  materials: MaterialRow[],
): Prisma.AppointmentWhereInput[] {
  const ids = (key: "consultationPlanId" | "mentorshipPlanId") => [
    ...new Set(materials.flatMap((m) => m[key] ?? [])),
  ];
  const consultation = ids("consultationPlanId");
  const mentorship = ids("mentorshipPlanId");
  return [
    ...(consultation.length > 0
      ? [{ consultation: { consultationPlanId: { in: consultation } } }]
      : []),
    ...(mentorship.length > 0
      ? [{ mentorship: { mentorshipPlanId: { in: mentorship } } }]
      : []),
  ];
}

/** Every 1:1 plan material the viewer may open, in one read. */
function readableMaterials(userId: string) {
  return prisma.planMaterial.findMany({
    where: {
      AND: [
        materialReaderWhere(userId),
        {
          OR: [
            { consultationPlanId: { not: null } },
            { mentorshipPlanId: { not: null } },
          ],
        },
      ],
    },
    orderBy: [{ order: "asc" }, { uploadedAt: "asc" }],
    select: {
      id: true,
      originalName: true,
      mimeType: true,
      fileSize: true,
      uploadedAt: true,
      consultationPlanId: true,
      mentorshipPlanId: true,
    },
  });
}

type MaterialRow = Awaited<ReturnType<typeof readableMaterials>>[number];

function firstStart(
  sessions: { startsAt: Date }[],
  fallback: Date | null,
): string | null {
  const times = sessions.map((s) => s.startsAt.getTime());
  if (times.length > 0) return new Date(Math.min(...times)).toISOString();
  return fallback?.toISOString() ?? null;
}

/** Users on the other side of a set of bookings, as the expert or the learner. */
function counterpartWhere(
  side: "expert" | "learner",
  bookings: Prisma.AppointmentWhereInput,
): Prisma.UserWhereInput {
  const on = { appointment: { is: bookings } };
  return side === "expert"
    ? {
        expertProfile: {
          OR: [
            { consultationPlans: { some: { consultations: { some: on } } } },
            { mentorshipPlans: { some: { mentorships: { some: on } } } },
            { trials: { some: on } },
          ],
        },
      }
    : {
        learnerProfile: {
          OR: [
            { consultationRequests: { some: on } },
            { mentorshipRequests: { some: on } },
            { trials: { some: on } },
          ],
        },
      };
}

/** People on the other side of the viewer's bookings in scope, for the person filter. */
async function peopleFacet(
  userId: string,
  owner: LibraryOwner,
): Promise<{ id: string; name: string }[]> {
  const withFiles = { documents: { some: {} } };
  const arms: Prisma.UserWhereInput[] =
    owner.kind === "personal"
      ? [
          counterpartWhere(owner.side === "learner" ? "expert" : "learner", {
            ...scopeWhere(userId, owner),
            ...withFiles,
          }),
        ]
      : (["expert", "learner"] as const).map((side) =>
          counterpartWhere(side, {
            organizationId: owner.orgId,
            deletedAt: null,
            ...withFiles,
            OR: side === "expert" ? learnerArms(userId) : expertArms(userId),
          }),
        );
  const users = await prisma.user.findMany({
    where: { OR: arms },
    orderBy: { name: "asc" },
    take: PEOPLE_FACET_CAP,
    select: { id: true, name: true },
  });
  return users.sort((a, b) => a.name.localeCompare(b.name));
}

/** A candidate row: booking facts by profile id, so names are one read for them all. */
const libraryBookingSelect = {
  id: true,
  appointmentType: true,
  organizationId: true,
  organization: { select: { name: true } },
  consultation: {
    select: {
      status: true,
      cancelledAt: true,
      updatedAt: true,
      requestedById: true,
      consultationPlanId: true,
      consultationPlan: { select: { title: true, expertProfileId: true } },
    },
  },
  mentorship: {
    select: {
      status: true,
      cancelledAt: true,
      updatedAt: true,
      schedulingPeriodStartsAt: true,
      schedulingTimezone: true,
      planEndsAt: true,
      requestedById: true,
      mentorshipPlanId: true,
      mentorshipPlan: {
        select: {
          title: true,
          expertProfileId: true,
          durationInMonths: true,
        },
      },
    },
  },
  trial: {
    select: {
      status: true,
      updatedAt: true,
      learnerProfileId: true,
      expertProfileId: true,
      mentorshipPlan: { select: { title: true } },
    },
  },
  occurrences: documentBookingSelect.occurrences,
  statusHistory: documentBookingSelect.statusHistory,
  // Writes cap a booking's threads and versions, so every live version is read.
  documents: {
    where: { deletedAt: null },
    orderBy: { versionNo: "asc" },
    select: threadRowSelect,
  },
} satisfies Prisma.AppointmentSelect;

type LibraryBookingRow = Prisma.AppointmentGetPayload<{
  select: typeof libraryBookingSelect;
}>;

/** Names and user ids of the candidates' parties, keyed by profile id. */
async function partiesOf(
  rows: LibraryBookingRow[],
): Promise<Map<string, DocumentPartyProfile>> {
  const experts = rows
    .flatMap((r) => [
      r.consultation?.consultationPlan.expertProfileId ?? [],
      r.mentorship?.mentorshipPlan.expertProfileId ?? [],
      r.trial?.expertProfileId ?? [],
    ])
    .flat();
  const learners = rows
    .flatMap((r) => [
      r.consultation?.requestedById ?? [],
      r.mentorship?.requestedById ?? [],
      r.trial?.learnerProfileId ?? [],
    ])
    .flat();
  const parties = new Map<string, DocumentPartyProfile>();
  if (experts.length + learners.length === 0) return parties;
  const users = await prisma.user.findMany({
    relationLoadStrategy: "join",
    where: {
      OR: [
        { expertProfile: { id: { in: experts } } },
        { learnerProfile: { id: { in: learners } } },
      ],
    },
    select: {
      id: true,
      name: true,
      erasedAt: true,
      expertProfile: { select: { id: true } },
      learnerProfile: { select: { id: true } },
    },
  });
  for (const user of users) {
    for (const profile of [user.expertProfile, user.learnerProfile]) {
      if (profile) {
        parties.set(profile.id, {
          id: profile.id,
          userId: user.id,
          user: { name: user.name, erasedAt: user.erasedAt },
        });
      }
    }
  }
  return parties;
}

/** The shared booking row for `toDocumentBooking`, or null when a party is missing. */
function toBookingRow(
  row: LibraryBookingRow,
  parties: Map<string, DocumentPartyProfile>,
): DocumentBookingRow | null {
  const party = (id: string | null | undefined) =>
    id ? (parties.get(id) ?? null) : null;
  const { consultation: c, mentorship: s, trial: t } = row;
  const base = {
    id: row.id,
    organizationId: row.organizationId,
    organization: row.organization,
    occurrences: row.occurrences,
    statusHistory: row.statusHistory,
  };
  if (c) {
    const requestedBy = party(c.requestedById);
    const expert = party(c.consultationPlan.expertProfileId);
    if (!requestedBy || !expert) return null;
    return {
      ...base,
      mentorship: null,
      trial: null,
      consultation: {
        status: c.status,
        cancelledAt: c.cancelledAt,
        updatedAt: c.updatedAt,
        requestedBy,
        consultationPlan: {
          title: c.consultationPlan.title,
          expertProfile: expert,
        },
      },
    };
  }
  if (s) {
    const requestedBy = party(s.requestedById);
    const expert = party(s.mentorshipPlan.expertProfileId);
    if (!requestedBy || !expert) return null;
    return {
      ...base,
      consultation: null,
      trial: null,
      mentorship: {
        status: s.status,
        cancelledAt: s.cancelledAt,
        updatedAt: s.updatedAt,
        planEndsAt: s.planEndsAt,
        schedulingPeriodStartsAt: s.schedulingPeriodStartsAt,
        schedulingTimezone: s.schedulingTimezone,
        requestedBy,
        mentorshipPlan: {
          title: s.mentorshipPlan.title,
          durationInMonths: s.mentorshipPlan.durationInMonths,
          expertProfile: expert,
        },
      },
    };
  }
  if (t) {
    const learnerProfile = party(t.learnerProfileId);
    const expertProfile = party(t.expertProfileId);
    if (!learnerProfile || !expertProfile) return null;
    return {
      ...base,
      consultation: null,
      mentorship: null,
      trial: {
        status: t.status,
        updatedAt: t.updatedAt,
        learnerProfile,
        expertProfile,
        mentorshipPlan: t.mentorshipPlan,
      },
    };
  }
  return null;
}

/** One booking as it is shown, or null when nothing on it passes the filters. */
function toGroup(
  row: LibraryBookingRow,
  ctx: {
    userId: string;
    pageRole: DocumentPartyRole;
    everyone: boolean;
    query: LibraryQuery;
    parties: Map<string, DocumentPartyProfile>;
    materials: MaterialRow[];
  },
): { group: LibraryGroup<LibraryDocument>; facts: LibraryFacts } | null {
  const { everyone, query } = ctx;
  const bookingRow = toBookingRow(row, ctx.parties);
  const booking = bookingRow ? toDocumentBooking(bookingRow) : null;
  if (!booking) return null;
  const role = partyRoleOf(booking, ctx.userId) ?? ctx.pageRole;
  const counterpart =
    role === "learner" ? booking.expert.name : booking.learner.name;
  const session: LibrarySession = {
    appointmentId: row.id,
    kind: row.appointmentType as LibraryKind,
    title: booking.title,
    startsAt: firstStart(
      row.occurrences,
      row.mentorship?.schedulingPeriodStartsAt ?? null,
    ),
    sessionCount: row.occurrences.length,
    expertName: booking.expert.name,
    counterpartName: everyone ? null : counterpart,
  };
  const threads = isPastRetention(booking.keptUntil)
    ? []
    : buildThreadViews(row.documents, {
        viewerRole: role,
        writable: documentWriteRefusal(booking) === null,
        withdrawable: documentWithdrawalRefusal(booking) === null,
      });
  const inStatus = (thread: ThreadView) =>
    !query.status || threadMatches(thread, query.status, role);
  const factsAt = (times: string[]): LibraryFacts => ({
    kind: session.kind,
    // ISO instants, so the greatest string is the latest time.
    activity: times.length
      ? times.reduce((latest, time) => (time > latest ? time : latest))
      : session.startsAt,
    person: session.counterpartName,
  });

  if (everyone) {
    if (!threads.some(inStatus)) return null;
    const done = threads.filter(
      (t) => t.status === "APPROVED" || t.status === "NOT_ACCEPTED",
    ).length;
    return {
      group: {
        session,
        files: [],
        summary: {
          documents: {
            threads: threads.length,
            done,
            open: threads.length - done,
          },
        },
      },
      facts: factsAt(threads.map((t) => t.updatedAt)),
    };
  }

  const needle = query.q.toLowerCase();
  // A booking found by its title or person keeps every file.
  const found =
    !needle ||
    booking.title.toLowerCase().includes(needle) ||
    counterpart.toLowerCase().includes(needle);
  const named = (name: string) => found || name.toLowerCase().includes(needle);

  const materials =
    query.status === null &&
    (query.source === null || query.source === "materials")
      ? ctx.materials.filter(
          (m) =>
            ((m.consultationPlanId &&
              m.consultationPlanId === row.consultation?.consultationPlanId) ||
              (m.mentorshipPlanId &&
                m.mentorshipPlanId === row.mentorship?.mentorshipPlanId)) &&
            named(m.originalName),
        )
      : [];
  const files =
    query.source === "materials"
      ? []
      : threads
          .filter(
            (thread) =>
              inStatus(thread) &&
              thread.versions.some((v) => named(v.originalName)),
          )
          .map((thread) =>
            toLibraryThread(thread, {
              viewerRole: role,
              learnerName: booking.learner.name,
              expertName: booking.expert.name,
            }),
          )
          .filter((t) => !query.source || query.source === t.source)
          .sort(compareLibraryThreads)
          .slice(0, FILES_PER_SESSION);
  if (files.length === 0 && materials.length === 0) return null;
  return {
    group: {
      session,
      files,
      materials: materials.map((m) => ({
        id: m.id,
        title: m.originalName,
        fileType: fileTypeLabel(m),
        fileSize: m.fileSize,
        url: getMaterialViewerUrl(m.id),
      })),
    },
    facts: factsAt([
      ...files.map((f) => f.latest.uploadedAt),
      ...materials.map((m) => m.uploadedAt.toISOString()),
    ]),
  };
}

export async function readDocumentLibrary(args: {
  userId: string;
  owner: LibraryOwner;
  query: LibraryQuery;
}): Promise<LibraryPage<LibraryDocument>> {
  const { userId, owner } = args;
  const everyone = owner.kind === "org" && owner.everyone;
  const query = everyone ? everyoneLibraryQuery(args.query) : args.query;
  const pageRole: DocumentPartyRole =
    owner.kind === "personal" ? owner.side : "learner";
  const withMaterials =
    !everyone &&
    query.status === null &&
    (query.source === null || query.source === "materials");
  const materials = withMaterials ? await readableMaterials(userId) : [];
  const where = sessionsWhere(userId, owner, query, pageRole, materials);

  const [rows, people] = await Promise.all([
    prisma.appointment.findMany({
      relationLoadStrategy: "join",
      where,
      select: libraryBookingSelect,
      orderBy: { createdAt: "desc" },
      take: CANDIDATE_CAP,
    }),
    everyone ? Promise.resolve([]) : peopleFacet(userId, owner),
  ]);
  const parties = await partiesOf(rows);
  const shown = arrangeLibrary(
    rows.flatMap(
      (row) =>
        toGroup(row, {
          userId,
          pageRole,
          everyone,
          query,
          parties,
          materials,
        }) ?? [],
    ),
    (entry) => entry.facts,
    query,
  );
  const skip = (query.page - 1) * LIBRARY_PAGE_SIZE;

  return {
    groups: shown.slice(skip, skip + LIBRARY_PAGE_SIZE).map((e) => e.group),
    total: shown.length,
    typeCounts: countKinds(shown.map((e) => e.facts.kind)),
    ...(rows.length === CANDIDATE_CAP ? { cappedAt: CANDIDATE_CAP } : {}),
    page: query.page,
    pageSize: LIBRARY_PAGE_SIZE,
    facets: { people },
  };
}
