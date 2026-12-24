/**
 * @vitest-environment node
 */

// The self-serve export lists the files a user uploaded and their product
// purchases as metadata only: never bytes, a storage path or a URL.
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(function () {
    return {
      storage: {
        from: () => {
          throw new Error("Supabase reached in a test");
        },
      },
    };
  }),
}));
vi.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  adminStorage: () => {
    throw new Error("Storage reached in a test");
  },
  removeObjects: vi.fn(async () => {
    throw new Error("Storage reached in a test");
  }),
}));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-server", () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  consentArtifact: { findMany: vi.fn(async () => []) },
  dpdpGrievance: { findMany: vi.fn(async () => []) },
  payment: { findMany: vi.fn(async () => []) },
  consumerInvoice: { findMany: vi.fn(async () => []) },
  supportCase: { findMany: vi.fn(async () => []) },
  supportCaseMessage: { findMany: vi.fn(async () => []) },
  supportCaseEvidenceRequest: { findMany: vi.fn(async () => []) },
  supportCaseAttachment: { findMany: vi.fn(async () => []) },
  supportCaseChatAccess: { findMany: vi.fn(async () => []) },
  orgMembership: { findMany: vi.fn(async () => []) },
  appointmentParticipant: { findMany: vi.fn(async () => []) },
  sessionAccessLog: { findMany: vi.fn(async () => []) },
  collaborator: { findMany: vi.fn(async () => []) },
  expertProfile: { findUnique: vi.fn() },
  certification: { findMany: vi.fn() },
  profileVerificationDocument: { findMany: vi.fn() },
  appointmentDocument: { findMany: vi.fn() },
  planMaterial: { findMany: vi.fn() },
  recording: { findMany: vi.fn() },
  digitalProductPurchase: { findMany: vi.fn() },
  blogSubmission: { findMany: vi.fn() },
  blogSubmissionFile: { findMany: vi.fn() },
}));
// A getter: the route reads the client at call time, after `db` exists.
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { GET } from "../../app/api/user/privacy/export/route";

const USER = "user_files_1";
const STORAGE = "https://test.supabase.co/storage/v1/object/public";
const at = new Date("2026-11-01T10:00:00Z");

const accountRow = {
  id: USER,
  name: "Aarav Rao",
  email: "aarav@example.com",
  emailVerified: true,
  phone: null,
  address: null,
  timezone: "Asia/Kolkata",
  role: "CONSULTANT",
  dateOfBirth: null,
  gender: null,
  city: null,
  country: null,
  linkedinUrl: null,
  bio: null,
  onboardingCompleted: true,
  termsAcceptedAt: null,
  privacyAcceptedAt: null,
  adultConfirmedAt: null,
  razorpayCustomerId: null,
  workExperiences: [],
  educations: [],
  certifications: [],
  cookiePreferences: null,
  notificationPreferences: null,
  learnerProfile: null,
  expertProfile: null,
  orgMemberships: [],
};

/** Rows as the reads answer them; the stored paths and URLs ride along to prove the export drops them. */
function withEveryFile() {
  db.user.findUnique.mockImplementation(async function () {
    return {
      ...accountRow,
      profileDisplayImage: `${STORAGE}/profile-images/display/${USER}/d.webp`,
    };
  });
  db.expertProfile.findUnique.mockResolvedValue({
    coverImagePath: `${STORAGE}/profile-media/covers/cp1/c.jpg`,
    videoIntroPath: `${STORAGE}/profile-media/intro/cp1/i.mp4`,
    videoIntroDurationSeconds: 95,
  });
  db.certification.findMany.mockResolvedValue([
    {
      name: "Cloud architect",
      fileOriginalName: "cert.pdf",
      fileMimeType: "application/pdf",
      fileSize: 4096,
      updatedAt: at,
      fileStoragePath: `certifications/${USER}/c.pdf`,
    },
  ]);
  db.profileVerificationDocument.findMany.mockResolvedValue([
    {
      originalName: "pan.pdf",
      mimeType: "application/pdf",
      fileSize: 3072,
      description: "ID",
      uploadedAt: at,
      linkedAt: null,
      fileName: "k1.pdf",
      storagePath: `verification/${USER}/k1.pdf`,
    },
  ]);
  db.appointmentDocument.findMany.mockResolvedValue([
    {
      originalName: "resume.pdf",
      mimeType: "application/pdf",
      fileSize: 2048,
      description: "My CV",
      reviewStatus: "APPROVED",
      uploadedAt: at,
      updatedAt: at,
      reviewedAt: at,
      appointmentId: "appt_1",
      storagePath: "appointments/appt_1/r.pdf",
    },
  ]);
  db.planMaterial.findMany.mockResolvedValue([
    {
      originalName: "handout.pdf",
      mimeType: "application/pdf",
      fileSize: 1024,
      description: null,
      sessionOrdinal: 2,
      uploadedAt: at,
      updatedAt: at,
      consultationPlan: null,
      mentorshipPlan: null,
      webinarPlan: null,
      classPlan: { id: "plan_1", title: "System design class" },
      storagePath: "plans/class-plans/plan_1/h.pdf",
    },
  ]);
  db.blogSubmission.findMany.mockResolvedValue([
    { id: "blog_1", title: "My article", status: "SUBMITTED" },
  ]);
  db.blogSubmissionFile.findMany.mockResolvedValue([
    {
      kind: "ARTICLE",
      originalName: "draft.md",
      mimeType: "text/markdown",
      fileSize: 512,
      submissionId: "blog_1",
      round: 1,
      uploadedAt: at,
      storagePath: `articles/${USER}/d.md`,
    },
  ]);
  db.recording.findMany.mockResolvedValue([
    {
      recordedAt: at,
      durationInMinutes: 58,
      status: "AVAILABLE",
      meeting: { occurrence: { appointmentId: "appt_2", startsAt: at } },
      storagePath: "recordings/rec_1/upload-s.mp4",
    },
  ]);
  db.digitalProductPurchase.findMany.mockResolvedValue([
    {
      amountPaise: BigInt(49_900),
      status: "SUCCEEDED",
      createdAt: at,
      firstDownloadedAt: at,
      product: {
        title: "Interview workbook",
        expertProfile: { user: { name: "Hannah Iyer" } },
        organization: null,
      },
    },
    {
      amountPaise: BigInt(59_000),
      status: "SUCCEEDED",
      createdAt: at,
      firstDownloadedAt: null,
      product: {
        title: "Onboarding kit",
        expertProfile: null,
        organization: { name: "Acme Learning" },
      },
    },
  ]);
}

function withNoFiles() {
  db.user.findUnique.mockImplementation(async function () {
    return {
      ...accountRow,
      profileDisplayImage: null,
    };
  });
  db.expertProfile.findUnique.mockResolvedValue(null);
  db.certification.findMany.mockResolvedValue([]);
  db.profileVerificationDocument.findMany.mockResolvedValue([]);
  db.appointmentDocument.findMany.mockResolvedValue([]);
  db.planMaterial.findMany.mockResolvedValue([]);
  db.recording.findMany.mockResolvedValue([]);
  db.digitalProductPurchase.findMany.mockResolvedValue([]);
  db.blogSubmission.findMany.mockResolvedValue([]);
  db.blogSubmissionFile.findMany.mockResolvedValue([]);
}

async function exported() {
  const res = await GET();
  expect(res.status).toBe(200);
  const body = await res.text();
  return { body, payload: JSON.parse(body) };
}

/** Anything that would let a reader fetch a file: a URL, a bucket name or a stored key. */
function expectNoStorageReference(body: string) {
  for (const needle of [
    "http",
    "supabase",
    "profile-images",
    "profile-media",
    "documents/",
    "plans/",
    "recordings/",
    "certifications/",
    "verification/",
    "k1.pdf",
    "appointments/",
    "storagePath",
    "fileUrl",
  ]) {
    expect(body).not.toContain(needle);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: USER } });
});

describe("GET /api/user/privacy/export, files and purchases", () => {
  it("lists every kind of file the user uploaded, and their product purchases, as metadata", async () => {
    withEveryFile();

    const { body, payload } = await exported();
    const { files, activitySummary } = payload.personalDataSummary;

    expect(files.profileMedia).toEqual({
      hasDisplayImage: true,
      hasCoverImage: true,
      hasIntroVideo: true,
      introVideoDurationSeconds: 95,
    });
    expect(files.certificateFiles).toEqual([
      {
        certificationName: "Cloud architect",
        fileName: "cert.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4096,
        updatedAt: at.toISOString(),
      },
    ]);
    expect(files.verificationDocuments).toEqual([
      {
        fileName: "pan.pdf",
        mimeType: "application/pdf",
        sizeBytes: 3072,
        documentType: "ID",
        uploadedAt: at.toISOString(),
        linkedToRequestAt: null,
      },
    ]);
    expect(db.profileVerificationDocument.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { uploadedByUserId: USER } }),
    );
    expect(files.sessionDocuments).toEqual([
      {
        fileName: "resume.pdf",
        mimeType: "application/pdf",
        sizeBytes: 2048,
        description: "My CV",
        reviewStatus: "APPROVED",
        uploadedAt: at.toISOString(),
        updatedAt: at.toISOString(),
        reviewedAt: at.toISOString(),
        appointmentId: "appt_1",
      },
    ]);
    expect(files.sessionDocumentsTruncated).toBe(false);
    expect(files.planMaterials).toEqual([
      {
        fileName: "handout.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1024,
        description: null,
        planType: "CLASS",
        planTitle: "System design class",
        sessionNumber: 2,
        uploadedAt: at.toISOString(),
        updatedAt: at.toISOString(),
      },
    ]);
    expect(files.uploadedRecordings).toEqual([
      {
        appointmentId: "appt_2",
        sessionStartsAt: at.toISOString(),
        recordedAt: at.toISOString(),
        durationMinutes: 58,
        status: "AVAILABLE",
      },
    ]);
    expect(activitySummary.digitalProductPurchases).toEqual([
      {
        productTitle: "Interview workbook",
        sellerName: "Hannah Iyer",
        amountPaise: 49_900,
        amount: "₹499.00",
        status: "SUCCEEDED",
        purchasedAt: at.toISOString(),
        firstDownloadedAt: at.toISOString(),
      },
      {
        productTitle: "Onboarding kit",
        sellerName: "Acme Learning",
        amountPaise: 59_000,
        amount: "₹590.00",
        status: "SUCCEEDED",
        purchasedAt: at.toISOString(),
        firstDownloadedAt: null,
      },
    ]);
    expect(activitySummary.digitalProductPurchasesTruncated).toBe(false);
    expect(files.blogSubmissionFiles).toEqual([
      {
        kind: "ARTICLE",
        fileName: "draft.md",
        mimeType: "text/markdown",
        sizeBytes: 512,
        submissionId: "blog_1",
        version: 1,
        uploadedAt: at.toISOString(),
      },
    ]);
    expect(activitySummary.blogSubmissions).toEqual([
      { id: "blog_1", title: "My article", status: "SUBMITTED" },
    ]);
    // The staff note is not the expert's to read.
    expect(
      db.blogSubmission.findMany.mock.calls[0][0].select,
    ).not.toHaveProperty("internalNote");
    expectNoStorageReference(body);
  });

  it("answers empty sections for a user with no files", async () => {
    withNoFiles();

    const { body, payload } = await exported();
    const { files, activitySummary } = payload.personalDataSummary;

    expect(files).toEqual({
      profileMedia: {
        hasDisplayImage: false,
        hasCoverImage: false,
        hasIntroVideo: false,
        introVideoDurationSeconds: null,
      },
      certificateFiles: [],
      certificateFilesTruncated: false,
      verificationDocuments: [],
      verificationDocumentsTruncated: false,
      sessionDocuments: [],
      sessionDocumentsTruncated: false,
      planMaterials: [],
      planMaterialsTruncated: false,
      uploadedRecordings: [],
      uploadedRecordingsTruncated: false,
      blogSubmissionFiles: [],
      blogSubmissionFilesTruncated: false,
    });
    expect(activitySummary.digitalProductPurchases).toEqual([]);
    expectNoStorageReference(body);
  });

  it("caps each list at 200 rows and says when there are more", async () => {
    withNoFiles();
    db.appointmentDocument.findMany.mockResolvedValue(
      Array.from({ length: 201 }, (_, i) => ({
        originalName: `doc-${i}.pdf`,
        mimeType: "application/pdf",
        fileSize: 1,
        description: null,
        reviewStatus: "PENDING",
        uploadedAt: at,
        updatedAt: at,
        reviewedAt: null,
        appointmentId: "appt_1",
      })),
    );

    const { payload } = await exported();
    const { files } = payload.personalDataSummary;

    expect(files.sessionDocuments).toHaveLength(200);
    expect(files.sessionDocumentsTruncated).toBe(true);
    expect(db.appointmentDocument.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 201 }),
    );
  });

  it("caps the certificate files at 200 rows too", async () => {
    withNoFiles();
    db.certification.findMany.mockResolvedValue(
      Array.from({ length: 201 }, (_, i) => ({
        name: `cert-${i}`,
        fileOriginalName: `cert-${i}.pdf`,
        fileMimeType: "application/pdf",
        fileSize: 1,
        updatedAt: at,
      })),
    );

    const { files } = (await exported()).payload.personalDataSummary;

    expect(files.certificateFiles).toHaveLength(200);
    expect(files.certificateFilesTruncated).toBe(true);
    expect(db.certification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 201 }),
    );
  });

  it("names Supabase Storage and Cloudflare R2 among the processors", async () => {
    withNoFiles();

    const { payload } = await exported();
    const names = payload.sharedWithDataProcessors.map(
      (p: { entityName: string }) => p.entityName,
    );

    expect(names).toEqual(
      expect.arrayContaining([
        "Supabase Inc. (Cloud PostgreSQL & Storage)",
        "Cloudflare, Inc. (R2 Storage & Turnstile)",
      ]),
    );
  });
});
