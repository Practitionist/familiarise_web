/**
 * @vitest-environment node
 */

import { describe, expect, it, vi, type Mock } from "vitest";
import "../../fixtures/erasure-side-legs-free";
vi.mock("../../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
import { readFileSync } from "node:fs";
import path from "node:path";
import * as Sentry from "@sentry/nextjs";
import { revalidatePath } from "next/cache";

// The scrub's purge needs a Next request scope.
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

// Digital product erasure has its own suite; these scrubs own no products.
// The scrub's recording-upload abort has its own tests (erasure-recording-uploads).
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

type PinnedLookup = (
  host: string,
  opts: { all?: boolean },
  cb: (err: Error | null, address: unknown, family?: number) => void,
) => void;
const undiciAgents: Array<{ connect: { lookup: PinnedLookup } }> = vi.hoisted(
  () => [],
);
const undiciFetch = vi.hoisted(() => vi.fn());
vi.mock("undici", () => ({
  Agent: class {
    constructor(opts: { connect: { lookup: PinnedLookup } }) {
      undiciAgents.push(opts);
    }
    close() {
      return Promise.resolve();
    }
  },
  fetch: (...args: unknown[]) => undiciFetch(...args),
}));
import type { PrismaLike } from "@/lib/prisma";
import {
  assertPublicUrl,
  resolvePublicUrl,
  SsrfBlockedError,
} from "@/lib/enterprise/outbound-webhooks/ssrf-guard";
import {
  DELIVERY_ID_HEADER,
  EVENT_HEADER,
  runDispatchTick,
} from "@/lib/enterprise/outbound-webhooks/worker";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { scrubUser } from "@/lib/compliance/erasure/scrub-user";
import { supportScrubModels } from "../../fixtures/support-erasure-models";

const FROZEN_NOW_MS = new Date("2026-06-01T12:00:00Z").getTime();

function makeDeliveryRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "del-mega-1",
    webhookEndpointId: "ep-1",
    eventType: "invoice.issued",
    payload: { invoiceId: "inv-1" },
    signature: null,
    status: "PENDING",
    httpStatusCode: null,
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    createdAt: new Date("2026-06-01T10:00:00Z"),
    deliveredAt: null,
    endpoint: {
      id: "ep-1",
      url: "https://93.184.216.34/webhook",
      secret: "a".repeat(64),
      status: "ACTIVE",
      organizationId: "org-1",
      secretRotatedAt: null,
      previousSecretHash: null,
    },
    ...overrides,
  };
}

function makeWorkerPrisma(rows: Array<ReturnType<typeof makeDeliveryRow>>) {
  const deliveryUpdates: Array<Record<string, unknown>> = [];
  const endpointUpdates: Array<Record<string, unknown>> = [];
  const endpointUpdateManys: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];

  return {
    prisma: {
      webhookOutbox: {
        findMany: vi.fn().mockResolvedValue(rows),
        updateMany: vi.fn().mockImplementation((args) => {
          if (args.data?.status !== "IN_FLIGHT") {
            deliveryUpdates.push(args);
          }
          return Promise.resolve({ count: 1 });
        }),
        update: vi.fn().mockImplementation((args) => {
          deliveryUpdates.push(args);
          return Promise.resolve({ id: args.where.id });
        }),
      },
      webhookEndpoint: {
        update: vi.fn().mockImplementation((args) => {
          endpointUpdates.push(args);
          return Promise.resolve({ id: args.where.id });
        }),
        updateMany: vi.fn().mockImplementation((args) => {
          endpointUpdateManys.push(args);
          return Promise.resolve({ count: 0 });
        }),
      },
      orgAuditLog: {
        create: vi.fn().mockImplementation((args) => {
          auditLogs.push(args);
          return Promise.resolve({ id: `audit-${auditLogs.length}` });
        }),
      },
    },
    deliveryUpdates,
    endpointUpdates,
    endpointUpdateManys,
    auditLogs,
  };
}

describe("SSRF guard IPv6 CIDR closures & resolvePublicUrl", () => {
  it.each([
    "http://93.184.216.34/hook",
    "https://93.184.216.34:8080/hook",
    "https://0.0.0.1/hook",
    "https://127.0.0.1/hook",
    "https://10.0.0.1/hook",
    "https://172.16.0.1/hook",
    "https://192.168.1.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://[::ffff:0:127.0.0.1]/hook",
    "https://[::0.0.0.2]/hook",
    "https://[::0.255.255.255]/hook",
    "https://[::93.184.216.34]/hook",
    "https://[0001::1]/hook",
    "https://[64:ff9b:1::1]/hook",
    "https://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/hook",
    "https://[2001:2::1]/hook",
    "https://[2001:10::1]/hook",
    "https://[2001:db8::1]/hook",
    "https://[100::1]/hook",
    "https://[::1]/hook",
    "https://[fe80::1]/hook",
    "https://[fd00::1]/hook",
  ])("blocks non-public or invalid endpoint URL %s", async (url) => {
    await expect(assertPublicUrl(url)).rejects.toThrow(SsrfBlockedError);
    await expect(resolvePublicUrl(url)).rejects.toThrow(SsrfBlockedError);
  });

  it("resolves valid public IPv4, IPv6, and IPv4-mapped IPv6 literals with exact address and family", async () => {
    const v4 = await resolvePublicUrl("https://93.184.216.34/webhook");
    expect(v4).toMatchObject({
      address: "93.184.216.34",
      family: 4,
    });

    const v6 = await resolvePublicUrl(
      "https://[2606:2800:220:1:248:1893:25c8:1946]/webhook",
    );
    expect(v6).toMatchObject({
      address: "2606:2800:220:1:248:1893:25c8:1946",
      family: 6,
    });

    const mapped = await resolvePublicUrl(
      "https://[::ffff:93.184.216.34]/webhook",
    );
    expect(mapped).toMatchObject({
      address: "::ffff:5db8:d822",
      family: 6,
    });
  });
});

describe("Outbound webhook worker security, backoff, Sentry & OrgAuditLog", () => {
  it("pins production fetch via undici dispatcher, cancels response stream, and sends idempotency headers", async () => {
    const cancelMock = vi.fn().mockResolvedValue(undefined);
    let capturedInit: RequestInit & { dispatcher?: unknown } = {};
    undiciAgents.length = 0;
    undiciFetch.mockImplementation(async (_input, init) => {
      capturedInit = init;
      return { status: 200, body: { cancel: cancelMock } };
    });

    const row = makeDeliveryRow({
      id: "del-pinned",
      eventType: "contract.signed",
    });
    const stub = makeWorkerPrisma([row]);

    const res = await runDispatchTick({
      prisma: stub.prisma as unknown as PrismaLike,
      now: () => FROZEN_NOW_MS,
    });

    expect(res.succeeded).toBe(1);
    expect(capturedInit.dispatcher).toBeDefined();
    expect(cancelMock).toHaveBeenCalledTimes(1);
    const headers = capturedInit.headers as Record<string, string>;
    expect(headers[DELIVERY_ID_HEADER]).toBe("del-pinned");
    expect(headers[EVENT_HEADER]).toBe("contract.signed");

    // The agent dials only the validated address, in both lookup shapes.
    expect(undiciAgents).toHaveLength(1);
    const lookup = undiciAgents[0].connect.lookup;
    const single = vi.fn();
    lookup("evil.example", {}, single);
    expect(single).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    const all = vi.fn();
    lookup("evil.example", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [
      { address: "93.184.216.34", family: 4 },
    ]);
  });

  it("fences stale IN_FLIGHT claims with updatedAt < inFlightStaleBefore and bumps updatedAt on claim", async () => {
    const staleRow = makeDeliveryRow({
      id: "del-stale-inflight",
      status: "IN_FLIGHT",
      updatedAt: new Date(FROZEN_NOW_MS - 15 * 60_000),
    });
    const claimCalls: Array<Record<string, unknown>> = [];
    const stub = makeWorkerPrisma([staleRow]);
    stub.prisma.webhookOutbox.updateMany.mockImplementation(
      (args: Record<string, unknown>) => {
        const data = args.data as { status?: string };
        if (data?.status === "IN_FLIGHT") {
          claimCalls.push(args);
        } else {
          stub.deliveryUpdates.push(args);
        }
        return Promise.resolve({ count: 1 });
      },
    );

    const fetchFn = vi.fn(
      async () => new Response("", { status: 200 }),
    ) as unknown as typeof fetch;

    const res = await runDispatchTick({
      prisma: stub.prisma as unknown as PrismaLike,
      fetchFn,
      assertUrlFn: async () => {},
      now: () => FROZEN_NOW_MS,
    });

    expect(res.succeeded).toBe(1);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]).toEqual({
      where: {
        id: "del-stale-inflight",
        status: "IN_FLIGHT",
        updatedAt: { lt: new Date(FROZEN_NOW_MS - 10 * 60_000) },
      },
      data: {
        status: "IN_FLIGHT",
        updatedAt: new Date(FROZEN_NOW_MS),
      },
    });
    expect(stub.deliveryUpdates[0]).toMatchObject({
      where: { id: "del-stale-inflight", status: "IN_FLIGHT" },
      data: expect.objectContaining({ status: "SENT" }),
    });
  });

  it("records lastFailureAt without incrementing failureCount on transient 5xx, applies bounded jitter when clock is live, and does not write OrgAuditLog on RETRY", async () => {
    const row = makeDeliveryRow({ attempts: 0 });
    const stub = makeWorkerPrisma([row]);
    const fetchFn = vi.fn(
      async () => new Response("", { status: 502 }),
    ) as unknown as typeof fetch;

    const before = Date.now();
    const res = await runDispatchTick({
      prisma: stub.prisma as unknown as PrismaLike,
      fetchFn,
      assertUrlFn: async () => {},
    });
    const after = Date.now();

    expect(res.retried).toBe(1);
    expect(stub.auditLogs).toHaveLength(0);
    expect(stub.endpointUpdates).toHaveLength(1);
    expect(stub.endpointUpdates[0]).toMatchObject({
      where: { id: "ep-1" },
      data: { lastFailureAt: expect.any(Date) },
    });
    expect(stub.endpointUpdates[0].data).not.toHaveProperty("failureCount");

    const nextRetryAt = (
      stub.deliveryUpdates[0].data as { nextRetryAt: Date }
    ).nextRetryAt.getTime();
    // Base slot 1 is 60_000ms with jitter in [0.85, 1.15] -> [51_000ms, 69_000ms].
    expect(nextRetryAt).toBeGreaterThanOrEqual(before + 51_000);
    expect(nextRetryAt).toBeLessThanOrEqual(after + 69_000);
  });

  it("aggregates multiple dead-lettered rows into a single Sentry event and logs OrgAuditLog for terminal failures & auto-disable", async () => {
    (Sentry.captureException as Mock).mockClear();

    const rows = [
      makeDeliveryRow({ id: "dl-1", attempts: 4 }),
      makeDeliveryRow({ id: "dl-2", attempts: 4 }),
      makeDeliveryRow({ id: "perm-400", attempts: 0 }),
    ];
    const stub = makeWorkerPrisma(rows);
    // Simulate auto-disable crossing threshold on the first terminal failure
    stub.prisma.webhookEndpoint.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });

    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers[DELIVERY_ID_HEADER] === "perm-400") {
        return new Response("bad", { status: 400 });
      }
      return new Response("err", { status: 503 });
    }) as unknown as typeof fetch;

    const res = await runDispatchTick({
      prisma: stub.prisma as unknown as PrismaLike,
      fetchFn,
      assertUrlFn: async () => {},
      now: () => FROZEN_NOW_MS,
    });

    expect(res.failed).toBe(3);
    // Two dead-letter rows MUST emit only ONE aggregated Sentry capture per tick
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    // 3 terminal deliveries + 1 auto-disable = 4 OrgAuditLog entries with WEBHOOK_DELIVERY_FAILED
    expect(stub.auditLogs).toHaveLength(4);
    for (const log of stub.auditLogs) {
      expect(log.data).toMatchObject({
        category: "WEBHOOK",
        action: AUDIT_ACTIONS.WEBHOOK.WEBHOOK_DELIVERY_FAILED,
      });
    }
  });

  it("caps drain-webhook-outbox batch limit at 15 in Netlify cron-tick", () => {
    const cronTickSrc = readFileSync(
      path.resolve(process.cwd(), "lib/cron/schedule.ts"),
      "utf8",
    );
    expect(cronTickSrc).toContain('"drain-webhook-outbox": 15');
  });

  it("includes role and previousStatus on DPDP scrubUser member.removed webhook payload", async () => {
    const dispatched: Array<Record<string, unknown>> = [];
    const zeroCount = () => ({
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    });
    const emptyFind = () => ({ findMany: vi.fn().mockResolvedValue([]) });

    const txStub = {
      ...supportScrubModels(),
      user: {
        findUnique: vi.fn().mockResolvedValue({ expertProfileId: null }),
        update: vi.fn().mockResolvedValue({}),
      },
      // The scrub's locked read: the membership as its write finds it.
      $queryRaw: vi.fn().mockResolvedValue([
        {
          id: "mem-erase-1",
          organizationId: "org-1",
          role: "EXPERT",
          status: "ACTIVE",
          // The write that ends the sign-ins under way reads this.
          email: "erased@example.test",
        },
      ]),
      orgMembership: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      programAssignment: {
        ...zeroCount(),
        ...emptyFind(),
        updateManyAndReturn: vi.fn().mockResolvedValue([]),
      },
      payoutAccount: zeroCount(),
      // The scrub re-reads the user's bookings on its own transaction: none hosted, none held.
      expertProfile: {
        ...zeroCount(),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      learnerProfile: zeroCount(),
      trial: { ...zeroCount(), count: vi.fn().mockResolvedValue(0) },
      consultation: { ...zeroCount(), count: vi.fn().mockResolvedValue(0) },
      mentorship: { count: vi.fn().mockResolvedValue(0) },
      appointment: { count: vi.fn().mockResolvedValue(0) },
      collaborator: emptyFind(),
      erasureRequest: { updateManyAndReturn: vi.fn().mockResolvedValue([]) },
      session: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      account: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      passkey: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      appointmentWaitlist: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      windowBackupInterest: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      consentArtifact: zeroCount(),
      chatChannelDirtyMark: {
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      orgAuditLog: { create: vi.fn().mockResolvedValue({}) },
      webhookEndpoint: {
        findMany: vi.fn().mockResolvedValue([{ id: "ep-1" }]),
      },
      webhookOutbox: {
        createMany: vi.fn().mockImplementation((args) => {
          dispatched.push(...args.data);
          return Promise.resolve({ count: args.data.length });
        }),
      },
    };
    const dbStub = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "u-erase",
          erasedAt: null,
          pseudonymousId: null,
          razorpayCustomerId: null,
        }),
      },
      orgMembership: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "mem-erase-1",
            organizationId: "org-1",
            organization: { slug: "org-one" },
            role: "EXPERT",
            status: "ACTIVE",
          },
        ]),
      },
      payoutAccount: emptyFind(),
      recording: emptyFind(),
      recordingConsent: zeroCount(),
      $transaction: vi.fn((fn: (tx: unknown) => Promise<unknown>) =>
        fn(txStub),
      ),
    };

    await scrubUser(dbStub as never, "u-erase");

    expect(revalidatePath).toHaveBeenCalledWith(
      "/explore/enterprise/organisations/org-one",
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      eventType: "member.removed",
      payload: expect.objectContaining({
        orgMembershipId: "mem-erase-1",
        role: "EXPERT",
        previousStatus: "ACTIVE",
        source: "dpdp_erasure",
      }),
    });
  });
});
