/**
 * A cancelled class whose members had not paid their own price yet, on real Postgres: each reads what they no longer
 * owe, and every seat's email is rendered before the cancel's transaction, so a full class can't run out of its time.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import {
  expertOf,
  KINDS,
  postCancel,
  PRICE,
  sponsoredBy,
} from "./harness-member-paid";
import { book, type CheckoutBody } from "./harness-mentorship-limit";
import { disputed } from "./harness-member-dispute";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

const inTransaction = new AsyncLocalStorage<true>();
const renders = vi.hoisted(() => ({ inside: 0, outside: 0 }));
vi.mock("../../../lib/email/render", async () => {
  const actual = (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).markupEmailMock();
  const { renderEmail } = (await actual) as {
    renderEmail: (e: import("react").ReactElement) => Promise<object>;
  };
  return {
    __esModule: true,
    renderEmail: (element: import("react").ReactElement) => {
      renders[inTransaction.getStore() ? "inside" : "outside"] += 1;
      return renderEmail(element);
    },
  };
});

import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { classCheckoutInput } from "../booking/harness-class-series";
import { shownCancelBody } from "../booking/harness-cancel-quote";
import { sessionUser } from "../booking/harness-session";

runAsRegisteredPlatform();

const emailsOf = async (appointmentId: string) =>
  new Map(
    (
      await prisma.emailOutbox.findMany({
        where: {
          entityRef: `appointment:${appointmentId}`,
          emailType: "APPOINTMENT_CANCELLED",
        },
        select: { deliveryUserId: true, htmlBody: true },
      })
    ).map((e) => [e.deliveryUserId, e.htmlBody]),
  );

it("tells each unpaid seat what it no longer owes, with nothing rendered in the transaction", async () => {
  const first = await KINDS.class(false);
  const cls = await prisma.class.findUniqueOrThrow({
    where: { id: first.eventId },
    select: {
      classPlanId: true,
      appointment: { select: { occurrences: { select: { id: true } } } },
    },
  });
  const members = [first.userId];
  for (const _ of [1, 2, 3]) {
    const member = await sponsoredBy("INVOICE", {
      limit: 0,
      terms: { overageBehavior: "CHARGE_MEMBER" },
    });
    const body = await classCheckoutInput(
      {
        classId: first.eventId,
        appointmentId: first.appointmentId,
        occurrenceIds: cls.appointment!.occurrences.map((o) => o.id),
        classPlanId: cls.classPlanId,
      },
      `unpaid-seat-${randomUUID()}`,
    );
    await book(member, body as CheckoutBody);
    members.push(member.userId);
  }
  sessionUser.current = expertOf(first);
  const body = await shownCancelBody(first.appointmentId);
  const original = prisma.$transaction.bind(prisma);
  const spy = vi
    .spyOn(prisma, "$transaction")
    .mockImplementation(((run: (tx: unknown) => unknown, opts: never) =>
      original(
        (tx) => inTransaction.run(true, async () => run(tx)) as never,
        opts,
      )) as never);
  Object.assign(renders, { inside: 0, outside: 0 });

  expect((await postCancel(first.appointmentId, body)).status).toBe(200);
  spy.mockRestore();

  const emails = await emailsOf(first.appointmentId);
  for (const userId of members) {
    expect(emails.get(userId)).toContain("no longer");
  }
  expect(renders.inside).toBe(0);
  expect(renders.outside).toBeGreaterThanOrEqual(members.length);
});

it("a member whose own payment is under a dispute reads that the refund waits", async () => {
  const seat = await KINDS.webinar(true);
  await disputed(seat.sideId, PRICE);
  sessionUser.current = expertOf(seat);
  expect(
    (
      await postCancel(
        seat.appointmentId,
        await shownCancelBody(seat.appointmentId),
      )
    ).status,
  ).toBe(200);
  expect((await emailsOf(seat.appointmentId)).get(seat.userId)).toContain(
    "your refund waits for the bank",
  );
});
