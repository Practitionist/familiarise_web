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
import {
  LIBRARY_PAGE_SIZE,
  compareLibraryThreads,
  everyoneLibraryQuery,
  type LibraryDocStatus,
  type LibraryDocument,
  type LibraryGroup,
  type LibraryKind,
  type LibraryMaterial,
  type LibraryPage,
  type LibraryQuery,
  type LibrarySession,
} from "@/lib/library/library-query";

/**
 * The Documents library read, for the personal trees and the org tree. A page
 * is a page of bookings, read in one query; each carries its threads with
 * every version and, apart, the plan materials the viewer may open. The org
 * Everyone view returns counts only.
 */

export type LibraryOwner =
  | { kind: "personal"; side: DocumentPartyRole }
  | { kind: "org"; orgId: string; everyone: boolean };

const FILES_PER_SESSION = 50;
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
  plans: ReadablePlans | null,
): Prisma.AppointmentWhereInput {
  const documentFilter: Prisma.AppointmentDocumentWhereInput = {
    deletedAt: null,
    ...(query.status ? STATUS_PREFILTER[query.status](role) : {}),
    ...(query.q ? { OR: [{ originalName: contains(query.q) }] } : {}),
  };
  const hasFiles: Prisma.AppointmentWhereInput[] = [];
  if (query.source !== "materials") {
    hasFiles.push({ documents: { some: documentFilter } });
  }
  if (plans) {
    hasFiles.push(
      { consultation: { consultationPlanId: { in: plans.consultation } } },
      { mentorship: { mentorshipPlanId: { in: plans.subscription } } },
    );
  }

  const and: Prisma.AppointmentWhereInput[] = [
    scopeWhere(userId, owner),
    { OR: hasFiles },
  ];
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

function firstStart(
  sessions: { startsAt: Date }[],
  fallback: Date | null,
): string | null {
  const times = sessions.map((s) => s.startsAt.getTime());
  if (times.length > 0) return new Date(Math.min(...times)).toISOString();
  return fallback?.toISOString() ?? null;
}

interface ReadablePlans {
  consultation: string[];
  subscription: string[];
}

/** Plans with a material the viewer may open (and matching `q`), resolved once so later filters are id lists. */
async function readablePlans(
  userId: string,
  q: string,
): Promise<ReadablePlans> {
  const rows = await prisma.planMaterial.findMany({
    where: {
      AND: [
        materialReaderWhere(userId),
        {
          OR: [
            { consultationPlanId: { not: null } },
            { mentorshipPlanId: { not: null } },
          ],
        },
        ...(q ? [{ originalName: contains(q) }] : []),
      ],
    },
    distinct: ["consultationPlanId", "mentorshipPlanId"],
    select: { consultationPlanId: true, mentorshipPlanId: true },
  });
  return {
    consultation: [...new Set(rows.flatMap((r) => r.consultationPlanId ?? []))],
    subscription: [...new Set(rows.flatMap((r) => r.mentorshipPlanId ?? []))],
  };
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

/** The page's rows: booking facts by profile id, so names are one read for the page. */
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

/** Names and user ids of the page's parties, keyed by profile id. */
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
  const plans = withMaterials ? await readablePlans(userId, query.q) : null;
  const where = sessionsWhere(userId, owner, query, pageRole, plans);

  const [total, rows, people] = await Promise.all([
    prisma.appointment.count({ where }),
    prisma.appointment.findMany({
      relationLoadStrategy: "join",
      where,
      select: libraryBookingSelect,
      orderBy: { createdAt: "desc" },
      take: LIBRARY_PAGE_SIZE,
      skip: (query.page - 1) * LIBRARY_PAGE_SIZE,
    }),
    everyone ? Promise.resolve([]) : peopleFacet(userId, owner),
  ]);
  const parties = await partiesOf(rows);

  const pagePlans = {
    consultation: rows.flatMap((r) => r.consultation?.consultationPlanId ?? []),
    subscription: rows.flatMap((r) => r.mentorship?.mentorshipPlanId ?? []),
  };
  const materials = plans
    ? await prisma.planMaterial.findMany({
        where: {
          OR: [
            {
              consultationPlanId: {
                in: pagePlans.consultation.filter((id) =>
                  plans.consultation.includes(id),
                ),
              },
            },
            {
              mentorshipPlanId: {
                in: pagePlans.subscription.filter((id) =>
                  plans.subscription.includes(id),
                ),
              },
            },
          ],
          ...(query.q ? { originalName: contains(query.q) } : {}),
        },
        orderBy: [{ order: "asc" }, { uploadedAt: "asc" }],
        select: {
          id: true,
          originalName: true,
          mimeType: true,
          fileSize: true,
          consultationPlanId: true,
          mentorshipPlanId: true,
        },
      })
    : [];

  const groups = rows.flatMap((row): LibraryGroup<LibraryDocument>[] => {
    const bookingRow = toBookingRow(row, parties);
    const booking = bookingRow ? toDocumentBooking(bookingRow) : null;
    if (!booking) return [];
    const role = partyRoleOf(booking, userId) ?? pageRole;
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
      counterpartName: everyone
        ? null
        : role === "learner"
          ? booking.expert.name
          : booking.learner.name,
    };
    const threads = isPastRetention(booking.keptUntil)
      ? []
      : buildThreadViews(row.documents, {
          viewerRole: role,
          writable: documentWriteRefusal(booking) === null,
          withdrawable: documentWithdrawalRefusal(booking) === null,
        });

    if (everyone) {
      const done = threads.filter(
        (t) => t.status === "APPROVED" || t.status === "NOT_ACCEPTED",
      ).length;
      return [
        {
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
      ];
    }

    const groupMaterials: LibraryMaterial[] =
      query.source === null || query.source === "materials"
        ? materials
            .filter(
              (m) =>
                (m.consultationPlanId &&
                  m.consultationPlanId ===
                    row.consultation?.consultationPlanId) ||
                (m.mentorshipPlanId &&
                  m.mentorshipPlanId === row.mentorship?.mentorshipPlanId),
            )
            .map((m) => ({
              id: m.id,
              title: m.originalName,
              fileType: fileTypeLabel(m),
              fileSize: m.fileSize,
              url: getMaterialViewerUrl(m.id),
            }))
        : [];

    const needle = query.q.toLowerCase();
    const files: LibraryDocument[] =
      query.source === "materials"
        ? []
        : threads
            .map((thread) =>
              toLibraryThread(thread, {
                viewerRole: role,
                learnerName: booking.learner.name,
                expertName: booking.expert.name,
              }),
            )
            .filter(
              (thread, i) =>
                (!query.source || query.source === thread.source) &&
                (!query.status ||
                  threadMatches(threads[i]!, query.status, role)) &&
                (!needle ||
                  booking.title.toLowerCase().includes(needle) ||
                  thread.versions.some((v) =>
                    v.originalName.toLowerCase().includes(needle),
                  )),
            )
            .sort(compareLibraryThreads)
            .slice(0, FILES_PER_SESSION);
    if (files.length === 0 && groupMaterials.length === 0) return [];
    return [{ session, files, materials: groupMaterials }];
  });

  return {
    groups,
    total,
    page: query.page,
    pageSize: LIBRARY_PAGE_SIZE,
    facets: { people },
  };
}
