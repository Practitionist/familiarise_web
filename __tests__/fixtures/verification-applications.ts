import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";

export const APPLICATION_ID = "0191a1b2-0000-7000-8000-000000000001";
export const NEXT_APPLICATION_ID = "0191a1b2-0000-7000-8000-000000000002";

export const ok = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

export const refused = (status: number, error: string) =>
  ({
    ok: false,
    status,
    json: async () => ({ error }),
  }) as unknown as Response;

type Documents = VerificationItem["documents"];

export const pdf = (id: string, description: string): Documents[number] => ({
  id,
  fileName: `${id}.pdf`,
  originalName: `${id}.pdf`,
  fileSize: 1000,
  mimeType: "application/pdf",
  description,
});

/** One pending expert application with a degree certificate attached. */
export function application(
  patch: Partial<Omit<VerificationItem, "consultant">> & {
    consultant?: Partial<VerificationItem["consultant"]>;
  } = {},
): VerificationItem {
  const { consultant, ...rest } = patch;
  return {
    id: APPLICATION_ID,
    status: "PENDING",
    submittedAt: "2026-11-16T09:00:00.000Z",
    notes: null,
    rejectionReason: null,
    feedbackDetails: null,
    consultant: {
      profileId: "cp-1",
      userId: "u-1",
      name: "Aarav Anderson",
      email: "aarav@example.test",
      image: null,
      linkedinUrl: null,
      bio: null,
      domain: "Careers",
      subDomains: [],
      experience: 3,
      headline: "Career coach",
      description: null,
      isVerified: false,
      verificationStatus: "PENDING",
      workExperiences: [],
      education: [],
      certifications: [],
      ...consultant,
    },
    documents: [pdf("doc-degree", "Degree certificate")],
    reviewedAt: null,
    reviewedById: null,
    reviewNotes: null,
    ...rest,
  };
}

/** The body of `GET /api/admin/verification` for one page of rows. */
export function applicationsPage(
  rows: VerificationItem[],
  { page = 1, total = rows.length }: { page?: number; total?: number } = {},
) {
  return {
    verifications: rows,
    pagination: {
      total,
      page,
      limit: 20,
      totalPages: Math.ceil(total / 20),
      hasMore: page * 20 < total,
    },
  };
}
