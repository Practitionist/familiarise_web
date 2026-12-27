/**
 * @vitest-environment node
 */

/**
 * The Backlog route: admin-only behind the system-jobs surface, it answers
 * every watched queue, pages the one queue the URL names, and its body is the
 * shape the tab parses.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

import { systemBacklogSchema } from "@/schemas/backoffice/system-backlog";

const mockSurface = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: (...a: unknown[]) => mockSurface(...a),
}));
const mockRead = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backoffice/needs-attention", () => ({
  BACKLOG_PAGE_SIZE: 25,
  isAttentionQueueKey: (value: string) =>
    ["emailRetries", "webhookEvents"].includes(value),
  readNeedsAttention: (...a: unknown[]) => mockRead(...a),
}));

import { GET } from "@/app/api/admin/system-jobs/backlog/route";

const QUEUE = {
  key: "webhookEvents",
  label: "Gateway webhooks not processed",
  todo: "Requeue the events that gave up; the rest are still being retried.",
  runbookUrl: null,
  deadline: false,
  items: {
    rows: [
      {
        id: "wh-1",
        state: "payment.captured event",
        ageMs: 60_000,
        attempts: 3,
        lastError: "gave up: timeout",
        links: [{ label: "All jobs", path: "system-jobs?tab=jobs" }],
        action: { kind: "webhookRequeue", webhookEventId: "wh-1" },
      },
    ],
    total: 1,
    page: 1,
  },
};

const get = (query = "") =>
  GET(
    new NextRequest(`http://localhost/api/admin/system-jobs/backlog${query}`),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockSurface.mockResolvedValue({ session: { user: { id: "admin-1" } } });
  mockRead.mockResolvedValue([QUEUE]);
});

it("gates on the system-jobs surface and reads nothing for a viewer without it", async () => {
  mockSurface.mockResolvedValue({
    error: NextResponse.json({ error: "forbidden" }, { status: 403 }),
  });
  const res = await get();
  expect(res.status).toBe(403);
  expect(mockSurface).toHaveBeenCalledWith("systemJobs.manage");
  expect(mockRead).not.toHaveBeenCalled();
});

it("answers every queue on its first page in the shape the tab parses, uncached", async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  expect(mockRead).toHaveBeenCalledWith(expect.any(Date), {});
  const body = systemBacklogSchema.parse(await res.json());
  expect(body.pageSize).toBe(25);
  expect(body.queues[0].items?.rows[0].action).toEqual({
    kind: "webhookRequeue",
    webhookEventId: "wh-1",
  });
});

it("pages the queue the URL names", async () => {
  await get("?queue=emailRetries&page=3");
  expect(mockRead).toHaveBeenCalledWith(expect.any(Date), { emailRetries: 3 });
});

it.each([
  ["?queue=users&page=3", {}],
  ["?queue=emailRetries&page=abc", { emailRetries: 1 }],
  ["?queue=emailRetries", { emailRetries: 1 }],
  ["?page=4", {}],
])("reads %s without trusting it", async (query, pages) => {
  const res = await get(query);
  expect(res.status).toBe(200);
  expect(mockRead).toHaveBeenCalledWith(expect.any(Date), pages);
});
