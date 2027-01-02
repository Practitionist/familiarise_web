/**
 * A system event written in a transaction leaves the process only once that transaction commits, on real Postgres:
 * once for the attempt that commits after a real serialization conflict, never for one that rolled back, and at once
 * for an event written outside a transaction.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({
  lines: [] as string[],
  captures: [] as string[],
}));
const sink = vi.hoisted(() => ({ fails: false }));
vi.mock("../../lib/observability/betterstack-telemetry", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/observability/betterstack-telemetry")
  >("../../lib/observability/betterstack-telemetry")),
  emitTelemetryLog: (line: { message: string }) => {
    if (sink.fails) throw new Error("telemetry is down");
    sent.lines.push(line.message);
    return Promise.resolve("sent");
  },
}));
vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs")),
  captureException: (err: Error) => {
    sent.captures.push(err.message);
    return "";
  },
}));

import { withSerializableRetry } from "../../lib/db/serializable-retry";
import {
  recordSystemError,
  recordSystemErrorSafe,
  recordSystemEvent,
  recordSystemEventSafe,
  recordSystemEventsTx,
} from "../../lib/enterprise/system-events";
import prisma, { type Tx } from "../../lib/prisma";

beforeEach(() => {
  sent.lines = [];
  sent.captures = [];
  sink.fails = false;
});

const event = (message: string) => ({ category: "PAYOUT", message });
const rows = (message: string) =>
  prisma.systemEvent.count({ where: { message } });

/** A helper in a helper, each given only `tx`, through every writer that takes one. */
async function writeAll(tx: Tx, key: string) {
  await recordSystemEventSafe({ ...event(`safe ${key}`), db: tx });
  await recordSystemEventsTx(tx, [event(`many ${key}`)]);
  await (async (inner: Tx) => {
    await recordSystemEvent({ ...event(`event ${key}`), db: inner });
    await recordSystemErrorSafe({
      category: "PAYOUT",
      summary: "error",
      err: new Error(key),
      db: inner,
    });
  })(tx);
}
const allLines = (key: string) => [
  `safe ${key}`,
  `many ${key}`,
  `event ${key}`,
  `error: ${key}`,
];

it("holds every line and capture until the commit, then sends each once", async () => {
  const key = randomUUID();
  await prisma.$transaction(async (tx) => {
    await writeAll(tx, key);
    expect(sent).toEqual({ lines: [], captures: [] });
  });
  expect(sent).toEqual({ lines: allLines(key), captures: [key] });
  expect(await rows(`event ${key}`)).toBe(1);
});

it("sends nothing for a transaction that rolls back", async () => {
  const key = randomUUID();
  await expect(
    prisma.$transaction(async (tx) => {
      await writeAll(tx, key);
      throw new Error("later statement failed");
    }),
  ).rejects.toThrow("later statement failed");
  expect(sent).toEqual({ lines: [], captures: [] });
  expect(await rows(`event ${key}`)).toBe(0);
});

it("sends once when a real serialization conflict makes the transaction run again", async () => {
  const key = randomUUID();
  const host = await prisma.systemEvent.create({
    data: { ...event(`counter ${key}`), severity: "INFO" },
    select: { id: true },
  });
  let attempts = 0;
  await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        attempts += 1;
        await tx.systemEvent.findUniqueOrThrow({ where: { id: host.id } });
        await writeAll(tx, key);
        if (attempts === 1) {
          // Another transaction takes the row after this one read it.
          await prisma.systemEvent.update({
            where: { id: host.id },
            data: { correlationId: key },
          });
        }
        await tx.systemEvent.update({
          where: { id: host.id },
          data: { severity: "WARN" },
        });
      },
      { isolationLevel: "Serializable" },
    ),
  );
  expect(attempts).toBe(2);
  expect(sent).toEqual({ lines: allLines(key), captures: [key] });
  expect(await rows(`event ${key}`)).toBe(1);
});

it("sends an event written outside a transaction at once, also while one is open", async () => {
  const key = randomUUID();
  await recordSystemEvent(event(`alone ${key}`));
  expect(sent.lines).toEqual([`alone ${key}`]);
  await expect(
    prisma.$transaction(async () => {
      await recordSystemError({
        category: "PAYOUT",
        summary: "beside",
        err: new Error(key),
      });
      expect(sent).toEqual({
        lines: [`alone ${key}`, `beside: ${key}`],
        captures: [key],
      });
      throw new Error("rolled back");
    }),
  ).rejects.toThrow("rolled back");
  expect(sent.captures).toEqual([key]);
  expect(sent.lines).toHaveLength(2);
});

it("leaves the array form as it is, and a broken telemetry sink never fails a committed transaction", async () => {
  const key = randomUUID();
  const [a, b] = await prisma.$transaction([
    prisma.systemEvent.create({ data: event(`batch ${key}`) }),
    prisma.systemEvent.count({ where: { message: `batch ${key}` } }),
  ]);
  expect(a.message).toBe(`batch ${key}`);
  expect(b).toBe(1);

  sink.fails = true;
  await expect(
    prisma.$transaction(async (tx) => {
      await recordSystemEvent({ ...event(`down ${key}`), db: tx });
      return "committed";
    }),
  ).resolves.toBe("committed");
  expect(await rows(`down ${key}`)).toBe(1);
});
