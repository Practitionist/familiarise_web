/**
 * The expert verification requests the back office reads: one page of the
 * queue for `app/api/admin/verification/route.ts`, and one request for its
 * review page. Both answer in `verificationItemSchema`
 * (`lib/backoffice/people-list-schemas.ts`).
 */

import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import type { PageParams } from "@/lib/backoffice/list-paging";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";

export type OperatorVerificationFilters = {
  /** The statuses to list; the route passes the queue's shared predicate by default. */
  where: Prisma.ExpertProfileVerificationWhereInput;
  /** Part of the applicant's name or email. */
  search?: string;
  paging: PageParams;
};

export type OperatorVerificationResult = {
  verifications: VerificationItem[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasMore: boolean;
  };
};

const VERIFICATION_ITEM_INCLUDE = {
  expertProfile: {
    select: {
      id: true,
      userId: true,
      description: true,
      experience: true,
      headline: true,
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          image: true,
          linkedinUrl: true,
          bio: true,
          // The professional background the review page shows; keep aligned with
          // `verificationItemSchema` in `lib/backoffice/people-list-schemas.ts`.
          workExperiences: {
            select: {
              id: true,
              company: true,
              title: true,
              startDate: true,
              endDate: true,
              isCurrent: true,
            },
            orderBy: { startDate: "desc" },
          },
          certifications: {
            select: {
              id: true,
              name: true,
              issuingOrganization: true,
              issueDate: true,
            },
            orderBy: { issueDate: "desc" },
          },
          educations: {
            select: {
              id: true,
              institution: true,
              degree: true,
              fieldOfStudy: true,
              startYear: true,
              endYear: true,
            },
            orderBy: { startYear: "desc" },
          },
        },
      },
      domain: { select: { id: true, name: true } },
      subDomains: { select: { id: true, name: true } },
    },
  },
  // No fileUrl: a document opens through its ACL'd download route.
  documents: {
    select: {
      id: true,
      fileName: true,
      originalName: true,
      fileSize: true,
      mimeType: true,
      description: true,
    },
    orderBy: { id: "asc" },
  },
} satisfies Prisma.ExpertProfileVerificationInclude;

type VerificationRow = Prisma.ExpertProfileVerificationGetPayload<{
  include: typeof VERIFICATION_ITEM_INCLUDE;
}>;

function toVerificationItem(v: VerificationRow): VerificationItem {
  return {
    id: v.id,
    status: v.status,
    submittedAt: v.submittedAt.toISOString(),
    notes: v.notes,
    rejectionReason: v.rejectionReason,
    feedbackDetails: v.feedbackDetails,
    // The profile and its user, flattened into the shape the review page reads.
    consultant: {
      profileId: v.expertProfile.id,
      userId: v.expertProfile.user.id,
      name: v.expertProfile.user.name,
      email: v.expertProfile.user.email,
      image: v.expertProfile.user.image,
      linkedinUrl: v.expertProfile.user.linkedinUrl,
      bio: v.expertProfile.user.bio ?? null,
      domain: v.expertProfile.domain?.name ?? "",
      subDomains: v.expertProfile.subDomains.map((s) => ({
        id: s.id,
        name: s.name,
      })),
      experience: v.expertProfile.experience,
      headline: v.expertProfile.headline,
      description: v.expertProfile.description ?? null,
      isVerified: v.status === "APPROVED",
      verificationStatus: v.status,
      workExperiences: v.expertProfile.user.workExperiences.map((w) => ({
        id: w.id,
        company: w.company,
        title: w.title,
        startDate: w.startDate.toISOString(),
        endDate: w.endDate ? w.endDate.toISOString() : null,
        current: w.isCurrent,
      })),
      education: v.expertProfile.user.educations.map((e) => ({
        id: e.id,
        institution: e.institution,
        degree: e.degree,
        field: e.fieldOfStudy ?? "",
        startYear: e.startYear ?? 0,
        endYear: e.endYear ?? null,
      })),
      certifications: v.expertProfile.user.certifications.map((c) => ({
        id: c.id,
        name: c.name,
        issuer: c.issuingOrganization,
        issueDate: c.issueDate.toISOString(),
      })),
    },
    documents: v.documents,
    reviewedAt: v.reviewedAt?.toISOString() ?? null,
    reviewedById: v.reviewedById,
    reviewNotes: v.reviewNotes,
  };
}

/** One page of verification requests, oldest submission first. Call after the route's `users.verify` gate. */
export async function getVerificationQueue({
  where: statusWhere,
  search,
  paging: { page, limit, skip },
}: OperatorVerificationFilters): Promise<OperatorVerificationResult> {
  const where: Prisma.ExpertProfileVerificationWhereInput = search
    ? {
        ...statusWhere,
        expertProfile: {
          user: {
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
            ],
          },
        },
      }
    : statusWhere;

  const [verifications, total] = await Promise.all([
    prisma.expertProfileVerification.findMany({
      relationLoadStrategy: "join",
      where,
      include: VERIFICATION_ITEM_INCLUDE,
      // Oldest submission first; the id breaks a tie so a page never repeats a row.
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
      take: limit,
      skip,
    }),
    prisma.expertProfileVerification.count({ where }),
  ]);

  return {
    // A request whose profile or user is gone has nothing to review.
    verifications: verifications
      .filter((v) => v.expertProfile?.user)
      .map(toVerificationItem),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasMore: skip + limit < total,
    },
  };
}

/** One request for its review page, or null when the id names none. */
export async function getVerificationItem(
  verificationId: string,
): Promise<VerificationItem | null> {
  const row = await prisma.expertProfileVerification.findUnique({
    relationLoadStrategy: "join",
    where: { id: verificationId },
    include: VERIFICATION_ITEM_INCLUDE,
  });
  return row?.expertProfile?.user ? toVerificationItem(row) : null;
}
