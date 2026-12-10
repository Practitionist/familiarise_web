/** @jest-environment node */

/**
 * The back-office Recordings and product pages behind the real page guard:
 * a non-operator and an operator without the page's surface are sent away
 * before any loader runs; a missing product answers notFound(); each product
 * action shows only where it can act; nothing on a page is a storage location;
 * the Recordings page audits every tenant whose rows it shows before it renders.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";

const mockSession = jest.fn();
jest.mock("@/lib/auth-session-lookup", () => ({
  lookupSession: async () => ({ kind: "found", session: mockSession() }),
}));
jest.mock("@sentry/nextjs", () => ({}));
const mockReportError = jest.fn();
jest.mock("@/lib/observability/report", () => ({
  ...jest.requireActual("@/lib/observability/report"),
  reportSentryError: (...args: unknown[]) => mockReportError(...args),
}));
jest.mock("@/lib/observability/identity", () => ({
  setSentryIdentityFromSession: jest.fn(),
  setSentryOrgContext: jest.fn(),
}));
const mockOrgAuditCreate = jest.fn();
const mockOrgAuditCreateMany = jest.fn();
const mockUploadFindMany = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    orgAuditLog: {
      create: (...args: unknown[]) => mockOrgAuditCreate(...args),
      createMany: (...args: unknown[]) => mockOrgAuditCreateMany(...args),
    },
    multipartUpload: {
      count: async () => 1,
      findMany: (...args: unknown[]) => mockUploadFindMany(...args),
    },
  },
}));
const mockSystemEvent = jest.fn();
jest.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEvent: (...args: unknown[]) => mockSystemEvent(...args),
}));
jest.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-pathname": "/dashboard/staff/x" }),
}));
jest.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ refresh: jest.fn() }),
}));

// The real matrix, with one surface taken from STAFF when a test asks.
const mockRevoked = new Set<string>();
jest.mock("@/lib/auth/backoffice-permissions", () => {
  const actual = jest.requireActual<
    typeof import("@/lib/auth/backoffice-permissions")
  >("@/lib/auth/backoffice-permissions");
  return {
    ...actual,
    hasBackofficePermission: (
      role: Parameters<typeof actual.hasBackofficePermission>[0],
      surface: BackofficeSurface,
    ) =>
      !(role === "STAFF" && mockRevoked.has(surface)) &&
      actual.hasBackofficePermission(role, surface),
  };
});

jest.mock("@/lib/stream/recording-retention", () => ({
  recordingRetentionLabels: async () => new Map(),
}));
jest.mock("@/lib/stream/recording-transfer-service", () => ({
  MAX_TRANSFER_ATTEMPTS: 12,
}));
// The real audit helper, watched, so its writes reach the prisma mock above.
const mockAudit = jest.fn();
jest.mock("@/lib/stream/recording-operator-access", () => ({
  ...jest.requireActual("@/lib/stream/recording-operator-access"),
  auditOperatorRecordingAccess: (...args: unknown[]) => mockAudit(...args),
}));
const mockReadRecordings = jest.fn();
const mockReadUploads = jest.fn();
jest.mock("@/lib/backoffice/recordings-read", () => ({
  ...jest.requireActual("@/lib/backoffice/recordings-read"),
  readRecordings: (...args: unknown[]) => mockReadRecordings(...args),
  readUploadSessions: (...args: unknown[]) => mockReadUploads(...args),
}));
const mockRefusedCursors = jest.fn();
jest.mock("@/lib/backoffice/refused-orphan-pages", () => ({
  ORPHAN_DELETE_SURFACE: "systemJobs.manage",
  refusedOrphanCursors: () => mockRefusedCursors(),
}));
const mockReadDetail = jest.fn();
jest.mock("@/lib/backoffice/products-read", () => ({
  ...jest.requireActual("@/lib/backoffice/products-read"),
  readProductDetail: (...args: unknown[]) => mockReadDetail(...args),
}));

import RecordingsPage from "@/app/dashboard/(backoffice)/[tree]/recordings/page";
import ProductDetailPage from "@/app/dashboard/(backoffice)/[tree]/products/[productId]/page";
import { buildBackofficeNav } from "@/lib/dashboard/backoffice-nav";
import { resolveBackofficeCapability } from "@/lib/backoffice/capability";

const realReadUploads = jest.requireActual<
  typeof import("@/lib/backoffice/recordings-read")
>("@/lib/backoffice/recordings-read").readUploadSessions;
const realAudit = jest.requireActual<
  typeof import("@/lib/stream/recording-operator-access")
>("@/lib/stream/recording-operator-access").auditOperatorRecordingAccess;

const NOW = new Date("2026-11-29T06:00:00Z");
const operator = (role: "ADMIN" | "STAFF") => ({
  session: { id: "s1", userId: `u-${role}` },
  user: { id: `u-${role}`, role, banned: false, twoFactorEnabled: true },
});
const learner = {
  session: { id: "s2", userId: "u-l" },
  user: {
    id: "u-l",
    role: "LEARNER",
    banned: false,
    onboardingCompleted: true,
  },
};

const recording = {
  id: "rec-1",
  session: { id: "appt-1", type: "WEBINAR", title: "Systems design" },
  sessionAt: NOW,
  host: { id: "u-h", name: "Ravi", email: "ravi@example.com" },
  organizationId: null,
  organizationName: null,
  status: "READY",
  storageType: "STREAM_S3",
  origin: "UPLOAD",
  sizeBytes: 2_000_000,
  durationMinutes: 61,
  transferAttempts: 10,
  lastTransferError: "Timed out",
  streamCopyExpiresAt: new Date("2026-12-01T06:00:00Z"),
  keptUntil: { kind: "WHILE_ACTIVE" },
  removedAt: null,
  removalReason: null,
  attention: "COPY_EXPIRING",
};
const upload = {
  id: "up-1",
  purpose: "SESSION_RECORDING",
  status: "OPEN",
  sizeBytes: 500_000_000,
  originalName: "batch-3.mp4",
  rejectReason: null,
  expiresAt: NOW,
  createdAt: NOW,
  uploader: { id: "u-h", name: "Ravi", email: "ravi@example.com" },
  organizationId: null,
};
const uploadPage = (rows: unknown[], total = rows.length, page = 1) => ({
  rows,
  total,
  page,
});
const product = {
  id: "dp-1",
  title: "Interview kit",
  owner: { id: "u-a", name: "Asha", email: "asha@example.com" },
  organizationName: null,
  category: "VIDEO",
  pricePaise: 49_900,
  status: "PUBLISHED",
  takenDownAt: null,
  fileCount: 2,
  totalBytes: 4096,
  videoSeconds: 3900,
  purchases: 3,
  openReports: 1,
};
const detail = {
  ...product,
  takedownReason: null,
  allowVideoDownload: false,
  publishedAt: NOW,
  createdAt: NOW,
  files: [
    {
      id: "a-1",
      originalName: "lesson-1.mp4",
      mimeType: "video/mp4",
      sizeBytes: 2048,
      durationSeconds: 1800,
      version: 1,
      status: "VERIFIED",
      rejectReason: null,
      createdAt: NOW,
    },
  ],
  reports: [
    {
      id: "r-1",
      reason: "Not what it says",
      createdAt: NOW,
      resolvedAt: null,
      reporter: { id: "u-r", name: "Riya", email: "riya@example.com" },
    },
  ],
  reviews: [
    {
      id: "rv-1",
      rating: 1,
      body: "Rubbish",
      revisionNo: 1,
      createdAt: NOW,
      replyBody: "Sorry to hear it",
      repliedAt: NOW,
      replyRemovedAt: null,
      reportReason: "Abusive about the seller",
      reportedAt: NOW,
      reportResolvedAt: null,
      removedAt: null,
      removalReason: null,
      buyer: { id: "u-b", name: "Kiran", email: "kiran@example.com" },
    },
  ],
};

const tree = (role: "ADMIN" | "STAFF") =>
  role === "ADMIN" ? "admin" : "staff";
const recordingsPage = async (sp: Record<string, string> = {}) =>
  renderToStaticMarkup(
    await RecordingsPage({
      params: Promise.resolve({ tree: tree(mockSession().user.role) }),
      searchParams: Promise.resolve(sp),
    }),
  );
// The decision column reads the query client, as it does under the console's shell.
const detailPage = async (productId = "dp-1") =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      {await ProductDetailPage({
        params: Promise.resolve({
          tree: tree(mockSession().user.role),
          productId,
        }),
      })}
    </QueryClientProvider>,
  );

beforeEach(() => {
  mockRevoked.clear();
  mockReadRecordings.mockResolvedValue({
    rows: [recording],
    total: 1,
    page: 1,
  });
  mockReadUploads.mockResolvedValue({
    live: uploadPage([upload]),
    settled: uploadPage([
      { ...upload, id: "up-2", status: "DONE", originalName: "old.mp4" },
    ]),
  });
  mockAudit.mockReset();
  mockAudit.mockImplementation(realAudit);
  mockOrgAuditCreate.mockReset().mockResolvedValue({ id: "a-1" });
  mockOrgAuditCreateMany.mockReset().mockResolvedValue({ count: 0 });
  mockSystemEvent.mockReset().mockResolvedValue({ id: "e-1" });
  mockRefusedCursors.mockResolvedValue([]);
  mockReadDetail.mockResolvedValue(detail);
});

describe("access", () => {
  it("sends a non-operator to their dashboard before any loader runs", async () => {
    mockSession.mockReturnValue(learner);
    const params = Promise.resolve({ tree: "staff" });
    await expect(
      RecordingsPage({ params, searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("REDIRECT /dashboard");
    await expect(
      ProductDetailPage({
        params: Promise.resolve({ tree: "staff", productId: "dp-1" }),
      }),
    ).rejects.toThrow("REDIRECT /dashboard");
    expect(mockReadRecordings).not.toHaveBeenCalled();
    expect(mockReadUploads).not.toHaveBeenCalled();
    expect(mockReadDetail).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("sends an operator without recordings.read to their landing, unread and unaudited", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockRevoked.add("recordings.read");
    await expect(recordingsPage()).rejects.toThrow(
      "REDIRECT /dashboard/staff/support",
    );
    expect(mockReadRecordings).not.toHaveBeenCalled();
    expect(mockReadUploads).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("sends an operator without moderation.manage away from the product page", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockRevoked.add("moderation.manage");
    await expect(detailPage()).rejects.toThrow(
      "REDIRECT /dashboard/staff/support",
    );
    expect(mockReadDetail).not.toHaveBeenCalled();
  });

  it("lists each page in the sidebar exactly where its guard admits the viewer", () => {
    const paths = (role: "ADMIN" | "STAFF") =>
      buildBackofficeNav(resolveBackofficeCapability(role, tree(role))!)
        .flatMap((g) => g.items)
        .map((i) => i.path);
    for (const role of ["ADMIN", "STAFF"] as const) {
      expect(paths(role)).toEqual(
        expect.arrayContaining(["recordings", "moderation"]),
      );
      // Products are a tab of Moderation, not an item of their own.
      expect(paths(role)).not.toContain("products");
    }
    mockRevoked.add("recordings.read");
    mockRevoked.add("moderation.manage");
    expect(paths("STAFF")).not.toContain("recordings");
    expect(paths("STAFF")).not.toContain("moderation");
  });
});

describe("Recordings page", () => {
  it("passes the URL filters and page to the loader and audits the read once", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    const html = await recordingsPage({
      status: "READY",
      storage: "STREAM_S3",
      origin: "bogus",
      attention: "1",
      page: "2",
    });
    expect(mockReadRecordings).toHaveBeenCalledWith(
      {
        filters: {
          status: "READY",
          storage: "STREAM_S3",
          origin: undefined,
          attention: true,
        },
        page: 2,
      },
      expect.any(Date),
    );
    expect(mockReadUploads).toHaveBeenCalledWith(
      { purpose: undefined, livePage: 1, settledPage: 1 },
      expect.any(Date),
    );
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith({
      actorUserId: "u-STAFF",
      actorRole: "STAFF",
      surface: "backoffice.recordings",
      played: false,
      organizationIds: [],
    });
    expect(html).toContain("Systems design");
    expect(html).toContain("Ravi");
    expect(html).toContain("Uploaded");
    expect(html).toContain("Stream copy expires within 3 days");
    expect(html).toContain("Kept while the booking is active");
    expect(html).toContain("batch-3.mp4");
    expect(html).toContain("Uploading");
    expect(html).toContain("Live uploads");
    expect(html).toContain("old.mp4");
    // The pager keeps the filters it was given.
    expect(html).toContain(
      'href="/dashboard/staff/recordings?status=READY&amp;storage=STREAM_S3&amp;attention=1"',
    );
  });

  it("pages each upload list under its own parameter, keeping the purpose and the other lists' pages", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockReadUploads.mockResolvedValue({
      live: uploadPage([upload], 120, 2),
      settled: uploadPage([], 70, 1),
    });
    const html = await recordingsPage({
      purpose: "SESSION_RECORDING",
      livePage: "2",
      page: "3",
    });
    expect(mockReadUploads).toHaveBeenCalledWith(
      { purpose: "SESSION_RECORDING", livePage: 2, settledPage: 1 },
      expect.any(Date),
    );
    expect(html).toContain(
      'href="/dashboard/staff/recordings?purpose=SESSION_RECORDING&amp;page=3&amp;livePage=3"',
    );
    expect(html).toContain(
      'href="/dashboard/staff/recordings?purpose=SESSION_RECORDING&amp;page=3"',
    );
    expect(html).toContain(
      'href="/dashboard/staff/recordings?purpose=SESSION_RECORDING&amp;page=3&amp;livePage=2&amp;settledPage=2"',
    );
  });

  it("writes one tenant audit row per organisation on the page and one platform event before it renders", async () => {
    mockSession.mockReturnValue(operator("ADMIN"));
    const order: string[] = [];
    mockReadRecordings.mockImplementation(async () => {
      order.push("read");
      return {
        rows: [
          { ...recording, id: "rec-a1", organizationId: "org-a" },
          { ...recording, id: "rec-b1", organizationId: "org-b" },
          { ...recording, id: "rec-a2", organizationId: "org-a" },
          { ...recording, id: "rec-x" },
        ],
        total: 4,
        page: 1,
      };
    });
    mockReadUploads.mockResolvedValue({
      live: uploadPage([{ ...upload, organizationId: "org-b" }]),
      settled: uploadPage([]),
    });
    mockOrgAuditCreateMany.mockImplementation(async () => {
      order.push("tenant audit");
      return { count: 2 };
    });
    mockSystemEvent.mockImplementation(async () => {
      order.push("platform event");
      return { id: "e-1" };
    });

    await recordingsPage({ status: "READY" });

    expect(order).toEqual(["read", "tenant audit", "platform event"]);
    expect(mockOrgAuditCreate).not.toHaveBeenCalled();
    expect(mockOrgAuditCreateMany).toHaveBeenCalledTimes(1);
    const { data } = mockOrgAuditCreateMany.mock.calls[0][0];
    expect(
      data.map((r: { organizationId: string }) => r.organizationId),
    ).toEqual(["org-a", "org-b"]);
    for (const row of data) {
      expect(row).toMatchObject({
        actorMembershipId: null,
        category: "SYSTEM",
        action: "STREAM_RECORDING_ACCESSED",
        description: "Platform operator read recording metadata",
        details: {
          actorUserId: "u-ADMIN",
          actorRole: "ADMIN",
          surface: "backoffice.recordings",
          view: "list",
          played: false,
          recordingId: null,
          meetingId: null,
          streamCallId: null,
        },
      });
    }
    // A tenant's row names no recording, so none of another tenant's.
    expect(JSON.stringify(data)).not.toContain("rec-");
    expect(mockSystemEvent).toHaveBeenCalledTimes(1);
    expect(mockSystemEvent.mock.calls[0][0]).toMatchObject({
      organizationId: null,
      category: "STREAM_RECORDING_ACCESS",
      strict: true,
      context: { surface: "backoffice.recordings", view: "list" },
    });
  });

  it("audits a session recording upload's organisation even when no recording row names it", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockReadUploads.mockResolvedValue({
      live: uploadPage([]),
      settled: uploadPage([{ ...upload, organizationId: "org-c" }]),
    });
    await recordingsPage();
    expect(
      mockOrgAuditCreateMany.mock.calls[0][0].data.map(
        (r: { organizationId: string }) => r.organizationId,
      ),
    ).toEqual(["org-c"]);
  });

  it("audits the organisation that owns a product file's product, and no tenant for a consultant's own product", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockReadUploads.mockImplementation(realReadUploads);
    const productUpload = (id: string, organizationId: string | null) => ({
      id,
      purpose: "PRODUCT_ASSET",
      status: "OPEN",
      sizeBytes: 300_000_000,
      originalName: `${id}.mp4`,
      rejectReason: null,
      expiresAt: NOW,
      createdAt: NOW,
      uploadedBy: upload.uploader,
      occurrence: null,
      productAsset: { product: { organizationId } },
    });

    mockUploadFindMany.mockImplementation(
      async ({ where }: { where: { status: { in?: string[] } } }) =>
        where.status.in ? [productUpload("org-file", "org-p")] : [],
    );
    await recordingsPage();
    expect(mockOrgAuditCreateMany).toHaveBeenCalledTimes(1);
    expect(
      mockOrgAuditCreateMany.mock.calls[0][0].data.map(
        (r: { organizationId: string }) => r.organizationId,
      ),
    ).toEqual(["org-p"]);
    expect(mockSystemEvent).toHaveBeenCalledTimes(1);

    mockOrgAuditCreateMany.mockClear();
    mockSystemEvent.mockClear();
    mockUploadFindMany.mockImplementation(
      async ({ where }: { where: { status: { in?: string[] } } }) =>
        where.status.in ? [productUpload("own-file", null)] : [],
    );
    await recordingsPage();
    expect(mockOrgAuditCreate).not.toHaveBeenCalled();
    expect(mockOrgAuditCreateMany).not.toHaveBeenCalled();
    expect(mockSystemEvent).toHaveBeenCalledTimes(1);
  });

  it("writes only the platform event when no row on the page belongs to an organisation", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    await recordingsPage();
    expect(mockOrgAuditCreate).not.toHaveBeenCalled();
    expect(mockOrgAuditCreateMany).not.toHaveBeenCalled();
    expect(mockSystemEvent).toHaveBeenCalledTimes(1);
  });

  it("renders no rows when an audit write fails", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockReadRecordings.mockResolvedValue({
      rows: [{ ...recording, organizationId: "org-a" }],
      total: 1,
      page: 1,
    });
    mockOrgAuditCreateMany.mockRejectedValue(new Error("audit sink down"));
    await expect(recordingsPage()).rejects.toThrow("audit sink down");
    expect(mockSystemEvent).not.toHaveBeenCalled();

    mockOrgAuditCreateMany.mockResolvedValue({ count: 1 });
    mockSystemEvent.mockRejectedValue(new Error("event sink down"));
    await expect(recordingsPage()).rejects.toThrow("event sink down");
  });

  it("shows the refused-pages panel only while the sweep's checkpoint holds a refused page", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    expect(await recordingsPage()).not.toContain(
      "Bucket pages the sweep refused",
    );
    mockRefusedCursors.mockResolvedValue([""]);
    expect(await recordingsPage()).toContain("Bucket pages the sweep refused");
  });

  it("keeps the lists and their audit when the sweep's checkpoint cannot be read, and says so in the review's place", async () => {
    mockSession.mockReturnValue(operator("ADMIN"));
    mockRefusedCursors.mockRejectedValue(new Error("checkpoint unreadable"));
    const html = await recordingsPage();
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(html).toContain("Systems design");
    expect(html).toContain("batch-3.mp4");
    expect(html).toContain(
      "The bucket pages the sweep refused could not be read. Reload to try again.",
    );
    expect(html).not.toContain("Bucket pages the sweep refused<");
    expect(mockReportError).toHaveBeenCalledTimes(1);

    // The audit stays fail-closed whatever the checkpoint does.
    mockOrgAuditCreateMany.mockRejectedValue(new Error("audit sink down"));
    mockReadRecordings.mockResolvedValue({
      rows: [{ ...recording, organizationId: "org-a" }],
      total: 1,
      page: 1,
    });
    await expect(recordingsPage()).rejects.toThrow("audit sink down");
  });

  it("carries the other list's filters and pages through each filter form's Apply and Clear", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    const html = await recordingsPage({
      status: "FAILED",
      attention: "1",
      page: "2",
      purpose: "PRODUCT_ASSET",
      livePage: "3",
      settledPage: "4",
    });
    const forms = html.split("<form").slice(1);
    expect(forms).toHaveLength(2);
    const [recordingForm, uploadForm] = forms;
    const hidden = (form: string) =>
      [...form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)]
        .map(([, name, value]) => `${name}=${value}`)
        .sort();
    // Applying the recording filters keeps the upload lists as they are and starts the recordings at page 1.
    expect(hidden(recordingForm)).toEqual([
      "livePage=3",
      "purpose=PRODUCT_ASSET",
      "settledPage=4",
    ]);
    expect(recordingForm).toContain(
      'href="/dashboard/staff/recordings?purpose=PRODUCT_ASSET&amp;livePage=3&amp;settledPage=4"',
    );
    // Applying the upload filter keeps the recordings as they are and starts both upload lists at page 1.
    expect(hidden(uploadForm)).toEqual([
      "attention=1",
      "page=2",
      "status=FAILED",
    ]);
    expect(uploadForm).toContain(
      'href="/dashboard/staff/recordings?status=FAILED&amp;attention=1&amp;page=2"',
    );
  });

  it("offers no playback and prints no storage location", async () => {
    mockSession.mockReturnValue(operator("ADMIN"));
    const html = await recordingsPage();
    expect(html).not.toMatch(/<video|Play\b/);
    expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    expect(html).not.toContain("recordings/");
  });
});

describe("Product page", () => {
  it("answers notFound() for a product that does not exist, and for an id that cannot be one", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockReadDetail.mockResolvedValue(null);
    await expect(detailPage("dp-missing")).rejects.toThrow("NEXT_NOT_FOUND");
    mockReadDetail.mockClear();
    await expect(detailPage("../x")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mockReadDetail).not.toHaveBeenCalled();
  });

  it("shows files, open reports, dismiss and take down to an operator holding moderation.manage", async () => {
    for (const role of ["ADMIN", "STAFF"] as const) {
      mockSession.mockReturnValue(operator(role));
      const html = await detailPage();
      expect(html).toContain("lesson-1.mp4");
      expect(html).toContain("Not what it says");
      expect(html).toContain("Riya");
      expect(html).toContain("Open reports (1)");
      expect(html).toContain(">Dismiss report<");
      expect(html).toContain(">Take down<");
      expect(html).not.toContain(">Restore<");
      expect(html).not.toContain("products/dp-1/");
      expect(html).toContain(
        `href="/dashboard/${tree(role)}/moderation?tab=products"`,
      );
    }
  });

  it("names a file's type and size in words, never its MIME type", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockReadDetail.mockResolvedValue({
      ...detail,
      category: "DOCUMENT",
      videoSeconds: null,
      files: [
        {
          ...detail.files[0],
          originalName: "guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: 2_202_009,
          durationSeconds: null,
        },
      ],
    });
    const html = await detailPage();
    expect(html).toContain("PDF, 2.1 MB");
    expect(html).not.toContain("application/pdf");
  });

  it("links a current file to the download route operators already use, and no video its owner keeps to streaming", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    const pdf = {
      ...detail.files[0],
      id: "a-2",
      originalName: "notes.pdf",
      mimeType: "application/pdf",
      durationSeconds: null,
    };
    const old = { ...pdf, id: "a-3", status: "SUPERSEDED" };
    mockReadDetail.mockResolvedValue({
      ...detail,
      files: [detail.files[0], pdf, old],
    });
    const html = await detailPage();
    expect(html).toContain(
      'href="/api/digital-products/dp-1/assets/a-2/download"',
    );
    expect(html).not.toContain("assets/a-1/");
    expect(html).not.toContain("assets/a-3/");
  });

  it("shows no organisation row that repeats the owner", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockReadDetail.mockResolvedValue({
      ...detail,
      owner: null,
      organizationName: "Academy",
    });
    const html = await detailPage();
    expect(html.split(">Academy<")).toHaveLength(2);
    expect(html).not.toContain(">Organisation</dt>");
  });

  it("lists a review with its report reason and the actions its state allows", async () => {
    mockSession.mockReturnValue(operator("ADMIN"));
    const html = await detailPage();
    for (const text of [
      "Kiran",
      "Rubbish",
      "Sorry to hear it",
      "Abusive about the seller",
      ">Remove<",
      ">Dismiss report<",
      ">Remove reply<",
    ]) {
      expect(html).toContain(text);
    }
  });

  it("offers Restore on a taken-down product to an admin only, and no Take down", async () => {
    mockReadDetail.mockResolvedValue({
      ...detail,
      takenDownAt: NOW,
      takedownReason: "Pirated",
      reports: [{ ...detail.reports[0], resolvedAt: NOW }],
    });
    mockSession.mockReturnValue(operator("ADMIN"));
    const admin = await detailPage();
    expect(admin).not.toContain(">Take down<");
    expect(admin).toContain("Pirated");
    expect(admin).toContain(">Restore<");
    expect(admin).toContain("No open reports");
    expect(admin).toContain("Resolved reports");

    mockSession.mockReturnValue(operator("STAFF"));
    const staff = await detailPage();
    expect(staff).not.toContain(">Take down<");
    expect(staff).not.toContain(">Restore<");
  });
});

it("has no product list page left under the back office", () => {
  const dir = join(process.cwd(), "app/dashboard/(backoffice)/[tree]/products");
  expect(() => readFileSync(join(dir, "loading.tsx"))).toThrow();
  expect(() => readFileSync(join(dir, "(index)/page.tsx"))).toThrow();
});

it("has no reference left to the deleted presigned-expiry helper", () => {
  const name = ["isPresigned", "UrlExpired"].join("");
  const src = readFileSync(
    join(process.cwd(), "lib/stream/recording-service.ts"),
    "utf8",
  );
  expect(src).not.toContain(name);
});
