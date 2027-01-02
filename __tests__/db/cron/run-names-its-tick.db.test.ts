/** A job run names the tick that sent it from its start, so a run that dies can still be traced; on real Postgres. */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { withRunContext } from "../../../lib/cron/run-context";
import { withCronLock } from "../../../lib/cron/with-cron-lock";
import prisma from "../../../lib/prisma";

const runsOf = (jobName: string) =>
  prisma.systemJobExecution.findMany({
    where: { jobName },
    orderBy: { createdAt: "asc" },
    select: { id: true, status: true, result: true },
  });
const run = (jobName: string, tickId: string, work: () => Promise<unknown>) =>
  withRunContext({ trigger: "CRON", tickId }, () =>
    withCronLock(
      jobName,
      { failMode: "closed" },
      async ({ saveCheckpoint }) => {
        await saveCheckpoint("c1");
        await work();
        return {};
      },
    ),
  );

it("a run that died keeps its tick when the next run takes over", async () => {
  const jobName = `tick-${randomUUID()}`;
  const [first, second] = [randomUUID(), randomUUID()];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let started = () => {};
  const begun = new Promise<void>((resolve) => (started = resolve));
  const dying = run(jobName, first, async () => {
    started();
    await held;
  }).catch((error: unknown) => error);
  await begun;
  expect(await runsOf(jobName)).toMatchObject([
    { status: "RUNNING", result: { tickId: first, checkpoint: "c1" } },
  ]);
  // Its host stopped: no heartbeat for an hour.
  await prisma.systemJobExecution.updateMany({
    where: { jobName },
    data: { startedAt: new Date(Date.now() - 3_600_000) },
  });
  await run(jobName, second, async () => undefined);
  expect(await runsOf(jobName)).toMatchObject([
    {
      status: "FAILED",
      result: { tickId: first, checkpoint: "c1", reason: "lease-expired" },
    },
    { status: "COMPLETED", result: { tickId: second } },
  ]);
  release();
  await dying;
  expect((await runsOf(jobName))[0]).toMatchObject({
    result: { tickId: first, aborted: "lease-lost" },
  });
});
