import prisma from "@/lib/prisma";
import { sessionDocumentParties } from "@/lib/documents/session-document-parties";
import { resolveMaterialPlanRef } from "@/lib/plans/material-plan-ref";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * The self-serve export's files, blog submissions and product purchases, as metadata only: no
 * file bytes, storage paths or URLs ever leave this module.
 */

/** The newest rows each section lists; its `…Truncated` flag says when there are more. */
export const FILES_LISTED = 200;

const planTitle = { select: { id: true, title: true } } as const;

export async function readFilesExport(userId: string) {
  const { asLearner, asExpert } = sessionDocumentParties(userId);
  const ownPlan = { expertProfile: { userId } };
  const [
    user,
    profile,
    certificates,
    verificationRows,
    documentRows,
    materialRows,
    recordingRows,
    purchaseRows,
    blogRows,
    blogFileRows,
  ] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { profileDisplayImage: true },
    }),
    prisma.expertProfile.findUnique({
      where: { userId },
      select: {
        coverImagePath: true,
        videoIntroPath: true,
        videoIntroDurationSeconds: true,
      },
    }),
    prisma.certification.findMany({
      where: { userId, fileStoragePath: { not: null } },
      orderBy: { createdAt: "desc" },
      take: FILES_LISTED + 1,
      select: {
        name: true,
        fileOriginalName: true,
        fileMimeType: true,
        fileSize: true,
        updatedAt: true,
      },
    }),
    // The verification documents the user uploaded, linked to a request or not.
    prisma.profileVerificationDocument.findMany({
      where: { uploadedByUserId: userId },
      orderBy: { uploadedAt: "desc" },
      take: FILES_LISTED + 1,
      select: {
        originalName: true,
        mimeType: true,
        fileSize: true,
        description: true,
        uploadedAt: true,
        linkedAt: true,
      },
    }),
    // The files the user put on a session: as the learner, and as the expert.
    prisma.appointmentDocument.findMany({
      where: {
        deletedAt: null,
        OR: [
          { appointment: asLearner, uploadedByRole: "LEARNER" },
          { appointment: asExpert, uploadedByRole: "EXPERT" },
        ],
      },
      orderBy: { uploadedAt: "desc" },
      take: FILES_LISTED + 1,
      select: {
        originalName: true,
        mimeType: true,
        fileSize: true,
        description: true,
        reviewStatus: true,
        uploadedAt: true,
        updatedAt: true,
        reviewedAt: true,
        appointmentId: true,
      },
    }),
    // A material records no uploader: the user's are those on plans they own.
    prisma.planMaterial.findMany({
      relationLoadStrategy: "join",
      where: {
        OR: [
          { consultationPlan: ownPlan },
          { mentorshipPlan: ownPlan },
          { webinarPlan: ownPlan },
          { classPlan: ownPlan },
        ],
      },
      orderBy: { uploadedAt: "desc" },
      take: FILES_LISTED + 1,
      select: {
        originalName: true,
        mimeType: true,
        fileSize: true,
        description: true,
        sessionOrdinal: true,
        uploadedAt: true,
        updatedAt: true,
        consultationPlan: planTitle,
        mentorshipPlan: planTitle,
        webinarPlan: planTitle,
        classPlan: planTitle,
      },
    }),
    prisma.recording.findMany({
      where: { uploadedById: userId, origin: "UPLOAD" },
      orderBy: { recordedAt: "desc" },
      take: FILES_LISTED + 1,
      select: {
        recordedAt: true,
        durationInMinutes: true,
        status: true,
        meeting: {
          select: {
            occurrence: { select: { appointmentId: true, startsAt: true } },
          },
        },
      },
    }),
    prisma.digitalProductPurchase.findMany({
      relationLoadStrategy: "join",
      where: { buyerId: userId },
      orderBy: { createdAt: "desc" },
      take: FILES_LISTED + 1,
      select: {
        amountPaise: true,
        status: true,
        createdAt: true,
        firstDownloadedAt: true,
        product: {
          select: {
            title: true,
            expertProfile: { select: { user: { select: { name: true } } } },
            organization: { select: { name: true } },
          },
        },
      },
    }),
    prisma.blogSubmission.findMany({
      where: { expertProfile: { userId } },
      orderBy: { createdAt: "desc" },
      take: FILES_LISTED + 1,
      // What they wrote and what they were told; the staff note is ours.
      select: {
        id: true,
        status: true,
        title: true,
        summary: true,
        category: true,
        subcategory: true,
        sources: true,
        authorBio: true,
        round: true,
        confirmedAt: true,
        confirmationVersion: true,
        submittedAt: true,
        decidedAt: true,
        feedback: true,
        publishedPath: true,
        publishedAt: true,
        createdAt: true,
      },
    }),
    prisma.blogSubmissionFile.findMany({
      where: { uploadedByUserId: userId },
      orderBy: { uploadedAt: "desc" },
      take: FILES_LISTED + 1,
      select: {
        kind: true,
        originalName: true,
        mimeType: true,
        fileSize: true,
        submissionId: true,
        round: true,
        uploadedAt: true,
      },
    }),
  ]);

  const listed = <T>(rows: T[]) => rows.slice(0, FILES_LISTED);

  return {
    files: {
      profileMedia: {
        hasDisplayImage: Boolean(user?.profileDisplayImage),
        hasCoverImage: Boolean(profile?.coverImagePath),
        hasIntroVideo: Boolean(profile?.videoIntroPath),
        introVideoDurationSeconds: profile?.videoIntroPath
          ? profile.videoIntroDurationSeconds
          : null,
      },
      certificateFiles: listed(certificates).map((c) => ({
        certificationName: c.name,
        fileName: c.fileOriginalName,
        mimeType: c.fileMimeType,
        sizeBytes: c.fileSize,
        updatedAt: c.updatedAt,
      })),
      certificateFilesTruncated: certificates.length > FILES_LISTED,
      verificationDocuments: listed(verificationRows).map((v) => ({
        fileName: v.originalName,
        mimeType: v.mimeType,
        sizeBytes: v.fileSize,
        documentType: v.description,
        uploadedAt: v.uploadedAt,
        linkedToRequestAt: v.linkedAt,
      })),
      verificationDocumentsTruncated: verificationRows.length > FILES_LISTED,
      sessionDocuments: listed(documentRows).map((d) => ({
        fileName: d.originalName,
        mimeType: d.mimeType,
        sizeBytes: d.fileSize,
        description: d.description,
        reviewStatus: d.reviewStatus,
        uploadedAt: d.uploadedAt,
        updatedAt: d.updatedAt,
        reviewedAt: d.reviewedAt,
        appointmentId: d.appointmentId,
      })),
      sessionDocumentsTruncated: documentRows.length > FILES_LISTED,
      planMaterials: listed(materialRows).map((m) => {
        const plan = resolveMaterialPlanRef(m);
        return {
          fileName: m.originalName,
          mimeType: m.mimeType,
          sizeBytes: m.fileSize,
          description: m.description,
          planType: plan?.planType ?? null,
          planTitle: plan?.title ?? null,
          sessionNumber: m.sessionOrdinal,
          uploadedAt: m.uploadedAt,
          updatedAt: m.updatedAt,
        };
      }),
      planMaterialsTruncated: materialRows.length > FILES_LISTED,
      uploadedRecordings: listed(recordingRows).map((r) => ({
        appointmentId: r.meeting.occurrence.appointmentId,
        sessionStartsAt: r.meeting.occurrence.startsAt,
        recordedAt: r.recordedAt,
        durationMinutes: r.durationInMinutes,
        status: r.status,
      })),
      uploadedRecordingsTruncated: recordingRows.length > FILES_LISTED,
      blogSubmissionFiles: listed(blogFileRows).map((f) => ({
        kind: f.kind,
        fileName: f.originalName,
        mimeType: f.mimeType,
        sizeBytes: f.fileSize,
        submissionId: f.submissionId,
        version: f.round,
        uploadedAt: f.uploadedAt,
      })),
      blogSubmissionFilesTruncated: blogFileRows.length > FILES_LISTED,
    },
    blogSubmissions: listed(blogRows),
    blogSubmissionsTruncated: blogRows.length > FILES_LISTED,
    digitalProductPurchases: listed(purchaseRows).map((p) => {
      const amountPaise = Number(p.amountPaise);
      return {
        productTitle: p.product.title,
        // The seller: the expert, or the organisation that owns the product.
        sellerName:
          p.product.expertProfile?.user.name ??
          p.product.organization?.name ??
          null,
        amountPaise,
        amount: formatCurrencyAmount(amountPaise, "INR"),
        status: p.status,
        purchasedAt: p.createdAt,
        firstDownloadedAt: p.firstDownloadedAt,
      };
    }),
    digitalProductPurchasesTruncated: purchaseRows.length > FILES_LISTED,
  };
}
