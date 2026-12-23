/** @vitest-environment node */

/**
 * The back-office Recordings and product pages behind the real page guard:
 * a non-operator and an operator without the page's surface are sent away
 * before any loader runs; a missing product answers notFound(); each product
 * action shows only where it can act; nothing on a page is a storage location;
 * the Recordings list's route audits every tenant whose rows it answers with
 * before it answers.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";

const mockSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-session-lookup", () => ({
  lookupSession: async () => ({ kind: "found", session: mockSession() }),
}));
vi.mock("@sentry/nextjs", () => ({}));
const mockReportError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("@/lib/observability/report")>(
    "@/lib/observability/report",
  )),
  reportSentryError: (...args: unknown[]) => mockReportError(...args),
}));
vi.mock("@/lib/observability/identity", () => ({
  setSentryIdentityFromSession: vi.fn(),
  setSentryOrgContext: vi.fn(),
}));
const mockOrgAuditCreate = vi.hoisted(() => vi.fn());
const mockOrgAuditCreateMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    orgAuditLog: {
      create: (...args: unknown[]) => mockOrgAuditCreate(...args),
      createMany: (...args: unknown[]) => mockOrgAuditCreateMany(...args),
    },
  },
}));
const mockSystemEvent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEvent: (...args: unknown[]) => mockSystemEvent(...args),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-pathname": "/dashboard/staff/x" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));

// The real matrix, with one surface taken from STAFF when a test asks.
const mockRevoked = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/auth/backoffice-permissions", async () => {
  const actual = await vi.importActual<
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

vi.mock("@/lib/stream/recording-transfer-service", () => ({
  MAX_TRANSFER_ATTEMPTS: 12,
}));
// The real audit helper, watched, so its writes reach the prisma mock above.
const mockAudit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stream/recording-operator-access", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/stream/recording-operator-access")
  >("@/lib/stream/recording-operator-access")),
  auditOperatorRecordingAccess: (...args: unknown[]) => mockAudit(...args),
}));
const mockReadList = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backoffice/recordings-read", async () => ({
  ...(await vi.importActual<typeof import("@/lib/backoffice/recordings-read")>(
    "@/lib/backoffice/recordings-read",
  )),
  readRecordingList: (...args: unknown[]) => mockReadList(...args),
}));
// The list's route is gated apart from the page; a test names who is asking.
const mockApiAuth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("@/lib/auth-helpers")>(
    "@/lib/auth-helpers",
  )),
  requireBackofficeSurface: (surface: string) => mockApiAuth(surface),
}));
// The page hands the client list what the server found; the stub prints it.
vi.mock("@/components/dashboard/backoffice/recordings/RecordingsPage", () => ({
  RecordingsPage: (props: Record<string, unknown>) => (
    <pre>{JSON.stringify(props)}</pre>
  ),
}));
const mockRefusedCursors = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backoffice/refused-orphan-pages", () => ({
  ORPHAN_DELETE_SURFACE: "systemJobs.manage",
  refusedOrphanCursors: () => mockRefusedCursors(),
}));
const mockReadDetail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backoffice/products-read", async () => ({
  ...(await vi.importActual<typeof import("@/lib/backoffice/products-read")>(
    "@/lib/backoffice/products-read",
  )),
  readProductDetail: (...args: unknown[]) => mockReadDetail(...args),
}));

import { NextRequest } from "next/server";

import { GET as recordingsGet } from "@/app/api/admin/recordings/route";
import RecordingsPage from "@/app/dashboard/(backoffice)/[tree]/recordings/page";
import ProductDetailPage from "@/app/dashboard/(backoffice)/[tree]/products/[productId]/page";
import { buildBackofficeNav } from "@/lib/dashboard/backoffice-nav";
import { resolveBackofficeCapability } from "@/lib/backoffice/capability";

const realAudit = (
  await vi.importActual<
    typeof import("@/lib/stream/recording-operator-access")
  >("@/lib/stream/recording-operator-access")
).auditOperatorRecordingAccess;

const NOW = new Date("2026-11-29T06:00:00Z");
const operator = (role: "ADMIN" | "STAFF") => ({
  session: { id: "s1", userId: `u-${role}` },
  user: { id: `u-${role}`, role, banned: false, twoFactorEnabled: true },
});
const learner = {
  session: { id: "s2", userId: "u-l" },
  user: {
    id: "u-l",
    role: "USER",
    banned: false,
    onboardingCompleted: true,
  },
};

const recording = {
  kind: "recording",
  id: "rec-1",
  status: "READY",
  removalReason: null,
  session: { id: "appt-1", type: "WEBINAR", title: "Systems design" },
  sessionAt: NOW.toISOString(),
  host: { id: "u-h", name: "Ravi", email: "ravi@example.com" },
  recordedAt: NOW.toISOString(),
  attention: "COPY_EXPIRING",
  error: "Timed out",
};
/** What the reader answers: the page of rows and the tenants they belong to. */
const listed = (organizationIds: string[] = []) => ({
  list: { rows: [recording], total: 1, page: 1, pageSize: 50 },
  organizationIds,
});
const listRequest = (query = "") =>
  recordingsGet(new NextRequest(`http://x/api/admin/recordings${query}`));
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
const recordingsPage = async () =>
  renderToStaticMarkup(
    await RecordingsPage({
      params: Promise.resolve({ tree: tree(mockSession().user.role) }),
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
  mockReadList.mockReset().mockResolvedValue(listed());
  mockApiAuth.mockReset().mockImplementation(async function () {
    return {
      session: { user: { id: "u-STAFF", role: "STAFF" } },
    };
  });
  mockReportError.mockReset();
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
    await expect(RecordingsPage({ params })).rejects.toThrow(
      "REDIRECT /dashboard",
    );
    await expect(
      ProductDetailPage({
        params: Promise.resolve({ tree: "staff", productId: "dp-1" }),
      }),
    ).rejects.toThrow("REDIRECT /dashboard");
    expect(mockRefusedCursors).not.toHaveBeenCalled();
    expect(mockReadDetail).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("sends an operator without recordings.read to their landing, unread and unaudited", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    mockRevoked.add("recordings.read");
    await expect(recordingsPage()).rejects.toThrow(
      "REDIRECT /dashboard/staff/support",
    );
    expect(mockRefusedCursors).not.toHaveBeenCalled();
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
  it("hands the client list what it found of storage files with no recording, and reads no list itself", async () => {
    mockSession.mockReturnValue(operator("STAFF"));
    expect(await recordingsPage()).toContain(
      JSON.stringify({ orphanFiles: "none", canDeleteOrphans: false }).replace(
        /"/g,
        "&quot;",
      ),
    );
    mockRefusedCursors.mockResolvedValue([""]);
    mockSession.mockReturnValue(operator("ADMIN"));
    expect(await recordingsPage()).toContain(
      JSON.stringify({ orphanFiles: "some", canDeleteOrphans: true }).replace(
        /"/g,
        "&quot;",
      ),
    );
    // The list is read, and audited, by its own route.
    expect(mockReadList).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("says so when the files with no recording cannot be checked, and reports it once", async () => {
    mockSession.mockReturnValue(operator("ADMIN"));
    mockRefusedCursors.mockRejectedValue(new Error("checkpoint unreadable"));
    expect(await recordingsPage()).toContain("unreadable");
    expect(mockReportError).toHaveBeenCalledTimes(1);
  });
});

describe("Recordings list route", () => {
  it("passes the tab, search and page to the reader and audits the read once", async () => {
    const res = await listRequest("?tab=all&q=design&page=2&status=READY");
    expect(mockApiAuth).toHaveBeenCalledWith("recordings.read");
    expect(mockReadList).toHaveBeenCalledWith({
      tab: "all",
      q: "design",
      page: 2,
    });
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith({
      actorUserId: "u-STAFF",
      actorRole: "STAFF",
      surface: "backoffice.recordings",
      played: false,
      organizationIds: [],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(await res.json()).toEqual(listed().list);
  });

  it("opens on what needs attention, and reads a bad tab or page as the default", async () => {
    await listRequest();
    await listRequest("?tab=bogus&page=-4");
    for (const [query] of mockReadList.mock.calls) {
      expect(query).toMatchObject({ tab: "needs-attention", page: 1 });
    }
  });

  it("writes one tenant audit row per organisation on the page and one platform event before it answers", async () => {
    mockApiAuth.mockResolvedValue({
      session: { user: { id: "u-ADMIN", role: "ADMIN" } },
    });
    const order: string[] = [];
    mockReadList.mockImplementation(async () => {
      order.push("read");
      return listed(["org-a", "org-b", "org-a", "org-b"]);
    });
    mockOrgAuditCreateMany.mockImplementation(async () => {
      order.push("tenant audit");
      return { count: 2 };
    });
    mockSystemEvent.mockImplementation(async () => {
      order.push("platform event");
      return { id: "e-1" };
    });

    const res = await listRequest("?tab=all");

    expect(res.status).toBe(200);
    expect(order).toEqual(["read", "tenant audit", "platform event"]);
    expect(mockOrgAuditCreate).not.toHaveBeenCalled();
    expect(mockOrgAuditCreateMany).toHaveBeenCalledTimes(1);
    const { data } = mockOrgAuditCreateMany.mock.calls[0][0];
    expect(
      data.map((r: { organizationId: string }) => r.organizationId),
    ).toEqual(["org-a", "org-b"]);
    for (const row of data) {
      expect(row).toMatchObject({
        actorOrgMembershipId: null,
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

  it("writes only the platform event when no row on the page belongs to an organisation", async () => {
    await listRequest();
    expect(mockOrgAuditCreate).not.toHaveBeenCalled();
    expect(mockOrgAuditCreateMany).not.toHaveBeenCalled();
    expect(mockSystemEvent).toHaveBeenCalledTimes(1);
  });

  it("answers no rows when an audit write fails", async () => {
    mockReadList.mockResolvedValue(listed(["org-a"]));
    mockOrgAuditCreateMany.mockRejectedValue(new Error("audit sink down"));
    const refused = await listRequest();
    expect(refused.status).toBe(500);
    expect(JSON.stringify(await refused.json())).not.toContain(
      "Systems design",
    );
    expect(mockSystemEvent).not.toHaveBeenCalled();

    mockOrgAuditCreateMany.mockResolvedValue({ count: 1 });
    mockSystemEvent.mockRejectedValue(new Error("event sink down"));
    const unlogged = await listRequest();
    expect(unlogged.status).toBe(500);
    expect(JSON.stringify(await unlogged.json())).not.toContain(
      "Systems design",
    );
  });

  it("refuses a viewer without recordings.read, unread and unaudited", async () => {
    mockApiAuth.mockResolvedValue({
      error: new Response(null, { status: 403 }),
    });
    const res = await listRequest();
    expect(res.status).toBe(403);
    expect(mockReadList).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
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
