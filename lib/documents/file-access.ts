import "server-only";

import prisma from "@/lib/prisma";
import { hasAnyOrgPermission } from "@/lib/auth/org-permissions";
import {
  hostMaterialWhere,
  materialReaderWhere,
} from "@/lib/plans/material-access";
import {
  WEBINAR_SESSION_COUNT,
  sessionNoLongerScheduled,
} from "@/lib/plans/material-scope";
import { resolveDocumentParty } from "./document-party";
import { createSignedStorageUrl } from "./storage-verify";
import { isPreviewableMimeType } from "./urls";
import type { FileErrorCode } from "./file-errors";

export interface AuthorizedFile {
  /** The private bucket holding the file; `documents` when absent. */
  bucket?: string;
  storagePath: string;
  originalName: string;
  mimeType: string;
  previewable: boolean;
  viewerIsUploader: boolean;
  viewerRole: "consultee" | "consultant";
  /** The booking this file belongs to; null for plan materials. */
  appointmentId: string | null;
}

export type FileAccessOutcome =
  | { ok: true; file: AuthorizedFile }
  | {
      ok: false;
      code: Extract<FileErrorCode, "NOT_FOUND" | "STORAGE_MISSING">;
      viewerIsUploader: boolean;
      appointmentId: string | null;
    };

/**
 * One booking document for a party to it. Cancelled bookings stay readable
 * until retention tombstones their documents; removed rows read as not found.
 */
export async function authorizeAppointmentDocument(
  userId: string,
  documentId: string,
  appointmentId?: string,
): Promise<FileAccessOutcome> {
  const document = await prisma.appointmentDocument.findFirst({
    where: {
      id: documentId,
      deletedAt: null,
      ...(appointmentId ? { appointmentId } : {}),
    },
    select: {
      appointmentId: true,
      storagePath: true,
      originalName: true,
      mimeType: true,
      isStorageMissing: true,
      uploadedByRole: true,
    },
  });
  const party = document
    ? await resolveDocumentParty(prisma, document.appointmentId, userId)
    : null;
  if (!document || !party) {
    return {
      ok: false,
      code: "NOT_FOUND",
      viewerIsUploader: false,
      appointmentId: null,
    };
  }

  const viewerIsUploader =
    (document.uploadedByRole === "EXPERT") === (party.role === "expert");
  // The purge is the cleanup, not the guarantee: a row that outlived its
  // retention date because a sweep was late, stuck or disabled is unreadable.
  const keptUntil = party.booking.keptUntil;
  if (keptUntil !== null && keptUntil.getTime() <= Date.now()) {
    return {
      ok: false,
      code: "NOT_FOUND",
      viewerIsUploader,
      appointmentId: document.appointmentId,
    };
  }
  if (document.isStorageMissing) {
    return {
      ok: false,
      code: "STORAGE_MISSING",
      viewerIsUploader,
      appointmentId: document.appointmentId,
    };
  }
  return {
    ok: true,
    file: {
      storagePath: document.storagePath,
      originalName: document.originalName,
      mimeType: document.mimeType,
      previewable: isPreviewableMimeType(
        document.mimeType,
        document.originalName,
      ),
      viewerIsUploader,
      viewerRole: party.role === "expert" ? "consultant" : "consultee",
      appointmentId: document.appointmentId,
    },
  };
}

const planOwnerSelect = {
  organizationId: true,
  expertProfile: { select: { userId: true } },
} as const;

const materialFileSelect = {
  storagePath: true,
  originalName: true,
  mimeType: true,
  isStorageMissing: true,
  organizationId: true,
  sessionOrdinal: true,
  consultationPlan: { select: planOwnerSelect },
  mentorshipPlan: { select: planOwnerSelect },
  webinarPlan: { select: planOwnerSelect },
  classPlan: { select: { ...planOwnerSelect, totalSessions: true } },
} as const;

type MaterialFileRow = {
  organizationId: string | null;
  consultationPlan: { organizationId: string | null } | null;
  mentorshipPlan: { organizationId: string | null } | null;
  webinarPlan: { organizationId: string | null } | null;
  classPlan: { organizationId: string | null } | null;
};

function materialOrganizationId(row: MaterialFileRow): string | null {
  return (
    row.organizationId ??
    row.consultationPlan?.organizationId ??
    row.mentorshipPlan?.organizationId ??
    row.webinarPlan?.organizationId ??
    row.classPlan?.organizationId ??
    null
  );
}

/** Org operators who manage an org plan's materials may open them; other org roles see metadata only. */
async function managesOrgMaterials(
  organizationId: string | null,
  userId: string,
): Promise<boolean> {
  if (!organizationId) return false;
  const membership = await prisma.orgMembership.findFirst({
    where: { organizationId, userId, status: "ACTIVE" },
    select: { role: true },
  });
  return (
    !!membership &&
    hasAnyOrgPermission(membership, ["materials.manage.orgPlan"])
  );
}

/** One plan material for its owner, co-hosts, paid learners or org material managers. */
export async function authorizePlanMaterial(
  userId: string,
  materialId: string,
): Promise<FileAccessOutcome> {
  const readable = await prisma.planMaterial.findFirst({
    where: { id: materialId, ...materialReaderWhere(userId) },
    select: materialFileSelect,
  });
  const material =
    readable ??
    (await prisma.planMaterial
      .findUnique({ where: { id: materialId }, select: materialFileSelect })
      .then(async (row) =>
        row && (await managesOrgMaterials(materialOrganizationId(row), userId))
          ? row
          : null,
      ));
  if (!material) {
    return {
      ok: false,
      code: "NOT_FOUND",
      viewerIsUploader: false,
      appointmentId: null,
    };
  }
  const ownerUserId =
    material.consultationPlan?.expertProfile.userId ??
    material.mentorshipPlan?.expertProfile.userId ??
    material.webinarPlan?.expertProfile?.userId ??
    material.classPlan?.expertProfile?.userId;
  const viewerIsUploader = ownerUserId === userId;
  const sessionCount = material.classPlan
    ? material.classPlan.totalSessions
    : material.webinarPlan
      ? WEBINAR_SESSION_COUNT
      : 0;
  // A session the plan no longer has opens only for its hosts and org material managers.
  if (
    sessionNoLongerScheduled(material.sessionOrdinal, sessionCount) &&
    !viewerIsUploader &&
    readable !== null &&
    (await prisma.planMaterial.count({
      where: { AND: [{ id: materialId }, hostMaterialWhere(userId)] },
    })) === 0 &&
    !(await managesOrgMaterials(materialOrganizationId(material), userId))
  ) {
    return {
      ok: false,
      code: "NOT_FOUND",
      viewerIsUploader: false,
      appointmentId: null,
    };
  }
  // Only a reader learns the object is gone; anyone else reads not found above.
  if (material.isStorageMissing) {
    return {
      ok: false,
      code: "STORAGE_MISSING",
      viewerIsUploader,
      appointmentId: null,
    };
  }
  return {
    ok: true,
    file: {
      storagePath: material.storagePath,
      originalName: material.originalName,
      mimeType: material.mimeType,
      previewable: isPreviewableMimeType(
        material.mimeType,
        material.originalName,
      ),
      viewerIsUploader,
      viewerRole: viewerIsUploader ? "consultant" : "consultee",
      appointmentId: null,
    },
  };
}

/** Platform roles that review verification: they may open verification documents and certificate files. */
function isVerificationReviewer(role: string | null | undefined): boolean {
  return role === "ADMIN" || role === "STAFF";
}

/**
 * One verification document for its uploader, the consultant whose request
 * it belongs to, or platform ADMIN or STAFF; anyone else reads not found.
 */
export async function authorizeVerificationDocument(
  viewer: { id: string; role?: string | null },
  documentId: string,
): Promise<FileAccessOutcome> {
  const document = await prisma.profileVerificationDocument.findUnique({
    where: { id: documentId },
    select: {
      storagePath: true,
      originalName: true,
      mimeType: true,
      uploadedByUserId: true,
      verification: {
        select: { expertProfile: { select: { userId: true } } },
      },
    },
  });
  const isOwner =
    !!document &&
    (document.uploadedByUserId === viewer.id ||
      document.verification?.expertProfile.userId === viewer.id);
  const isReviewer = isVerificationReviewer(viewer.role);
  if (!document || (!isOwner && !isReviewer)) {
    return {
      ok: false,
      code: "NOT_FOUND",
      viewerIsUploader: false,
      appointmentId: null,
    };
  }
  return {
    ok: true,
    file: {
      storagePath: document.storagePath,
      originalName: document.originalName,
      mimeType: document.mimeType,
      previewable: isPreviewableMimeType(
        document.mimeType,
        document.originalName,
      ),
      viewerIsUploader: isOwner,
      viewerRole: isOwner ? "consultant" : "consultee",
      appointmentId: null,
    },
  };
}

/** A certification's file for its owner or verification reviewers; anyone else, or no file, reads not found. */
export async function authorizeCertificateFile(
  viewer: { id: string; role?: string | null },
  certificationId: string,
): Promise<FileAccessOutcome> {
  const certification = await prisma.certification.findUnique({
    where: { id: certificationId },
    select: {
      userId: true,
      fileStoragePath: true,
      fileOriginalName: true,
      fileMimeType: true,
    },
  });
  const isOwner = certification?.userId === viewer.id;
  if (
    !certification?.fileStoragePath ||
    (!isOwner && !isVerificationReviewer(viewer.role))
  ) {
    return {
      ok: false,
      code: "NOT_FOUND",
      viewerIsUploader: false,
      appointmentId: null,
    };
  }
  const originalName = certification.fileOriginalName ?? "certificate";
  const mimeType = certification.fileMimeType ?? "application/octet-stream";
  return {
    ok: true,
    file: {
      storagePath: certification.fileStoragePath,
      originalName,
      mimeType,
      previewable: isPreviewableMimeType(mimeType, originalName),
      viewerIsUploader: isOwner,
      viewerRole: isOwner ? "consultant" : "consultee",
      appointmentId: null,
    },
  };
}

/** Signs an authorised file; non-previewable files are always served as attachments. */
export function signAuthorizedFile(
  file: AuthorizedFile,
  disposition: "inline" | "attachment",
  expiresInSeconds: number,
) {
  return createSignedStorageUrl({
    bucket: file.bucket ?? "documents",
    storagePath: file.storagePath,
    originalName: file.originalName,
    disposition:
      disposition === "inline" && file.previewable ? "inline" : "attachment",
    expiresInSeconds,
  });
}
