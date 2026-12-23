/**
 * An in-memory `EmailOutbox` / `EmailBatchOutbox` store for relay unit tests:
 * due-row reads, the first-attempt stamp and status-filtered settles, with the
 * same match rules as the relay's SQL, and a relay sender that records calls.
 */
import { vi, type Mock } from "vitest";
import type { EmailOutbox, EmailBatchOutbox, Prisma } from "@prisma/client";
import type { CreateEmailResponse } from "resend";
import type {
  FailedEmailStore,
  RelaySender,
} from "@/jobs/email/retry-failed-emails";
import { noSendingStop } from "./sending-stop-store.vt";

export const OUTBOX_T0 = new Date("2026-10-11T12:00:00Z").getTime();

export function makeFailedEmail(
  overrides: Partial<EmailOutbox> = {},
): EmailOutbox {
  return {
    id: "fe-default",
    recipient: "user@example.com",
    fromAddress: "Familiarise Payments <payments@mail.familiarisenow.com>",
    replyTo: "support@familiarisenow.com",
    subject: "Payment Confirmed",
    htmlBody: "<p>Receipt</p>",
    textBody: "Receipt",
    emailType: "PAYMENT_SUCCESS",
    status: "PENDING",
    attempts: 0,
    nextRetryAt: new Date(OUTBOX_T0),
    lastError: null,
    sentAt: null,
    resendId: null,
    entityRef: null,
    deliveryUserId: null,
    deliveryCategory: null,
    firstAttemptAt: null,
    headers: null,
    tags: null,
    createdAt: new Date(OUTBOX_T0 - 60_000),
    updatedAt: new Date(OUTBOX_T0 - 60_000),
    ...overrides,
  };
}

export function makeFailedBatch(
  overrides: Partial<EmailBatchOutbox> = {},
): EmailBatchOutbox {
  return {
    id: "feb-default",
    idempotencyKey: "NEWSLETTER_BROADCAST/batch-1",
    emailType: "NEWSLETTER_BROADCAST",
    payload: [
      {
        from: "Familiarise <newsletter@news.familiarisenow.com>",
        to: "reader@example.com",
        subject: "Update",
        html: "<p>News</p>",
      },
    ],
    status: "PENDING",
    attempts: 0,
    nextRetryAt: new Date(OUTBOX_T0),
    lastError: null,
    sentAt: null,
    firstAttemptAt: null,
    createdAt: new Date(OUTBOX_T0 - 60_000),
    updatedAt: new Date(OUTBOX_T0 - 60_000),
    ...overrides,
  };
}

/** The first-attempt CAS: writes only rows whose anchor is still unset. */
function stampWhereUnset<T extends { id: string; firstAttemptAt: Date | null }>(
  rows: T[],
  args: { where?: { id?: unknown }; data: { firstAttemptAt?: unknown } },
): { count: number } {
  const row = rows.find((r) => r.id === args.where?.id);
  if (!row || row.firstAttemptAt !== null) return { count: 0 };
  row.firstAttemptAt = args.data.firstAttemptAt as Date;
  return { count: 1 };
}

/** Mirrors the relay's SQL: a status-filtered write settles only an unsettled row. */
function writeMany<
  T extends { id: string; status: string; firstAttemptAt: Date | null },
>(
  rows: T[],
  args: {
    where?: { id?: unknown; status?: unknown };
    data: Record<string, unknown>;
  },
): { count: number } {
  if (!args.where?.status) return stampWhereUnset(rows, args);
  const idx = rows.findIndex((r) => r.id === args.where?.id);
  if (idx < 0) return { count: 0 };
  if (rows[idx].status !== "PENDING" && rows[idx].status !== "RETRY") {
    return { count: 0 };
  }
  rows[idx] = { ...rows[idx], ...(args.data as Partial<T>) };
  return { count: 1 };
}

function isRowDue(
  row: { status: string; nextRetryAt: Date | null },
  nowDate: Date,
): boolean {
  if (row.status === "PENDING") {
    return (
      row.nextRetryAt === null || row.nextRetryAt.getTime() <= nowDate.getTime()
    );
  }
  if (row.status === "RETRY") {
    return (
      row.nextRetryAt !== null && row.nextRetryAt.getTime() <= nowDate.getTime()
    );
  }
  return false;
}

/** The `lte` instant a due-row read filters on, or {@link OUTBOX_T0}. */
function dueAt(where: unknown): Date {
  const lteMatch = /"lte":"([^"]+)"/.exec(JSON.stringify(where));
  return lteMatch ? new Date(lteMatch[1]) : new Date(OUTBOX_T0);
}

export function createStatefulOutboxStore(initial: {
  emails?: EmailOutbox[];
  batches?: EmailBatchOutbox[];
}): {
  store: FailedEmailStore;
  emails: EmailOutbox[];
  batches: EmailBatchOutbox[];
} {
  const emails = [...(initial.emails ?? [])];
  const batches = [...(initial.batches ?? [])];

  const store: FailedEmailStore = {
    ...noSendingStop(() => store),
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    emailOutbox: {
      findMany: vi.fn(async (args: Prisma.EmailOutboxFindManyArgs) =>
        emails.filter((row) => isRowDue(row, dueAt(args.where))),
      ),
      updateMany: vi.fn(async (args: Prisma.EmailOutboxUpdateManyArgs) =>
        writeMany(emails, args),
      ),
      count: vi.fn(
        async () =>
          emails.filter((r) => r.status === "PENDING" || r.status === "RETRY")
            .length,
      ),
    },
    emailSuppression: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    emailBatchOutbox: {
      findMany: vi.fn(async (args: Prisma.EmailBatchOutboxFindManyArgs) =>
        batches.filter((row) => isRowDue(row, dueAt(args.where))),
      ),
      updateMany: vi.fn(async (args: Prisma.EmailBatchOutboxUpdateManyArgs) =>
        writeMany(batches, args),
      ),
    },
  };

  return { store, emails, batches };
}

export function makeRelaySender(
  sendImpl: (
    payload: unknown,
    options: unknown,
  ) => Promise<CreateEmailResponse> = async () => ({
    data: { id: "re-sent-1" },
    error: null,
    headers: null,
  }),
  batchImpl: Mock = vi.fn().mockResolvedValue({
    data: { data: [{ id: "re-batch-1" }] },
    error: null,
    headers: null,
  }),
): RelaySender & { send: Mock; batchSend: Mock } {
  const send = vi.fn(sendImpl);
  return {
    send,
    batchSend: batchImpl,
    emails: { send },
    batch: { send: batchImpl } as unknown as RelaySender["batch"],
  };
}
