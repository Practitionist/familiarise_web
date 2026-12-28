/**
 * Shared list-documents query for the #674 / B1-hybrid scope split.
 * `AppointmentDocument` doesn't carry its own `organizationId`; it
 * inherits via the parent `Appointment.organizationId`.
 */

import { orgOwnedAppointmentWhere } from "./list-appointments";
import prisma from "@/lib/prisma";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import type { DocumentReviewStatus, Prisma } from "@prisma/client";
import type { Scope } from "./parse";
import { assertNeverScope, ORG_SCOPE_READABLE_STATUSES } from "./parse";

export interface ListDocumentsParams {
  scope: Scope;
  userId: string;
  reviewStatus?: DocumentReviewStatus;
  page?: number;
  perPage?: number;
}

/**
 * Explicit allowlists, one per audience. An organisation reads that a document
 * exists and where it stands, never what it says: no file name, no review note.
 */
const documentOrgSelect = {
  id: true,
  reviewStatus: true,
  reviewedAt: true,
  reviewedById: true,
  uploadedByRole: true,
  responseToDocumentId: true,
  rootDocumentId: true,
  versionNo: true,
  isStorageMissing: true,
  uploadedAt: true,
  updatedAt: true,
  appointmentId: true,
  appointment: {
    select: {
      id: true,
      appointmentType: true,
      organizationId: true,
      organization: { select: { id: true, name: true, slug: true } },
    },
  },
} satisfies Prisma.AppointmentDocumentSelect;

/** Back office (`all`): adds the name and the review note, never the file. */
const documentMetadataSelect = {
  id: true,
  fileName: true,
  reviewStatus: true,
  reviewNotes: true,
  reviewedAt: true,
  reviewedById: true,
  uploadedByRole: true,
  responseToDocumentId: true,
  rootDocumentId: true,
  versionNo: true,
  isStorageMissing: true,
  uploadedAt: true,
  updatedAt: true,
  appointmentId: true,
  appointment: {
    select: {
      id: true,
      appointmentType: true,
      organizationId: true,
      organization: { select: { id: true, name: true, slug: true } },
    },
  },
} satisfies Prisma.AppointmentDocumentSelect;

/** Participant arms only — what the file says about itself; links are signed per request elsewhere. */
const documentParticipantSelect = {
  ...documentMetadataSelect,
  description: true,
  originalName: true,
  mimeType: true,
  fileSize: true,
} satisfies Prisma.AppointmentDocumentSelect;

type DocumentExistence = Prisma.AppointmentDocumentGetPayload<{
  select: typeof documentOrgSelect;
}>;
type DocumentWithFile = Prisma.AppointmentDocumentGetPayload<{
  select: typeof documentParticipantSelect;
}>;

/** Fields beyond existence are optional: only some scopes are given them. */
export type ScopedDocument = DocumentExistence &
  Partial<Omit<DocumentWithFile, keyof DocumentExistence>>;

export interface ListDocumentsResult {
  items: ScopedDocument[];
  total: number;
  page: number;
  perPage: number;
}

export function buildUserAppointmentAccessOr(
  userId: string,
): Prisma.AppointmentWhereInput[] {
  const activeCollabFilter = {
    some: {
      status: "ACCEPTED" as const,
      expertProfile: {
        userId,
        deletedAt: null,
      },
    },
  };
  return [
    { consultation: { requestedBy: { userId } } },
    { mentorship: { requestedBy: { userId } } },
    { trial: { learnerProfile: { userId } } },
    { trial: { expertProfile: { userId } } },
    {
      participants: {
        some: { ...liveParticipant(userId), ...NOT_COLLABORATOR_ROW },
      },
    },
    {
      consultation: {
        consultationPlan: {
          expertProfile: { userId },
        },
      },
    },
    {
      mentorship: {
        mentorshipPlan: {
          expertProfile: { userId },
        },
      },
    },
    {
      webinar: {
        webinarPlan: {
          OR: [
            { expertProfile: { userId } },
            { collaborators: activeCollabFilter },
          ],
        },
      },
    },
    {
      class: {
        classPlan: {
          OR: [
            { expertProfile: { userId } },
            { collaborators: activeCollabFilter },
          ],
        },
      },
    },
  ];
}

function buildWhere(
  params: ListDocumentsParams,
): Prisma.AppointmentDocumentWhereInput {
  const base: Prisma.AppointmentDocumentWhereInput = {
    // Soft-deleted rows are pending nightly purge; no list surface shows them.
    deletedAt: null,
    ...(params.reviewStatus && { reviewStatus: params.reviewStatus }),
  };
  if (params.scope.kind === "personal") {
    // Personal docs: docs whose parent Appointment is NOT org-tagged
    // AND the user is a participant, host, or co-host on it. The OR clause
    // mirrors listAppointmentsScoped for participation.
    return {
      ...base,
      appointment: {
        organizationId: null,
        OR: buildUserAppointmentAccessOr(params.userId),
      },
    };
  }
  if (params.scope.kind === "org") {
    return {
      ...base,
      // A document's org is its booking's: the same ownership the org's
      // appointment list uses (readable org; owned by tag + grounds or by host).
      appointment: orgOwnedAppointmentWhere(params.scope.orgId),
    };
  }
  // `orgMember` = ONE member's own rows within an org. It must never fall
  // through to the unfiltered `base` below: that arm is the `all` scope
  // (admin/staff), and reaching it with an orgMember scope would return the
  // whole platform. `resolveOrgScope` now downgrades a non-operator's
  // ?orgScope=<orgId> to this kind, so the fall-through is live, not latent.
  if (params.scope.kind === "orgMember") {
    return {
      ...base,
      appointment: {
        organizationId: params.scope.orgId,
        organization: { is: { status: { in: ORG_SCOPE_READABLE_STATUSES } } },
        OR: buildUserAppointmentAccessOr(params.scope.userId),
      },
    };
  }

  // Explicit rather than a fall-through: `base` alone is the admin/staff arm,
  // so an unhandled kind reaching it would return every tenant's rows.
  if (params.scope.kind === "all") return base;

  return assertNeverScope(params.scope);
}

export async function listDocumentsScoped(
  params: ListDocumentsParams,
): Promise<ListDocumentsResult> {
  const page = Math.max(1, params.page ?? 1);
  const perPage = Math.min(100, Math.max(1, params.perPage ?? 20));
  const where = buildWhere(params);

  // See `list-recordings.ts` — only the arms that pin the caller as a
  // participant on the parent appointment return the file.
  const isParticipantScope =
    params.scope.kind === "personal" || params.scope.kind === "orgMember";

  const othersSelect =
    params.scope.kind === "org" ? documentOrgSelect : documentMetadataSelect;

  const [total, items] = await prisma.$transaction([
    prisma.appointmentDocument.count({ where }),
    prisma.appointmentDocument.findMany({
      where,
      select: isParticipantScope ? documentParticipantSelect : othersSelect,
      orderBy: { uploadedAt: "desc" },
      take: perPage,
      skip: (page - 1) * perPage,
    }),
  ]);

  return { items, total, page, perPage };
}
