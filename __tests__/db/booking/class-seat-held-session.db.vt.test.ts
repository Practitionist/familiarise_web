/**
 * Which seats held a class session, on real Postgres, at every reader that counts them: the outcome report,
 * the seat filter of the verdict's confirmation, the support request and the make-up skip. The ₹8,000 class
 * of 8 sessions, session 2 cancelled by the host and made up five days ago; Ada owns sessions 2 to 8, Ben 3 to 8,
 * and Cy's paid seat stores no list, so it holds none.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
import prisma from "../../../lib/prisma";
import { refundOnRowsEachTest } from "./harness-refunds.vt";
import {
  classWithSession2Owed,
  itemsFor,
  makeUpAhead,
  makeUpHeld,
  paidSeat,
  seatsOn,
  UNIT,
} from "./harness-sold-seats.vt";

vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).cronLockPassThroughMock(),
);

import { skipClassMakeUp } from "../../../lib/booking/class-sessions";
import {
  REPORT_PARTIES_SELECT,
  reportParties,
} from "../../../lib/booking/session-outcome-sweep";
import { seatHeldSessionWhere } from "../../../lib/booking/seat-session";
import { buildSupportContext } from "../../../lib/support/context";

refundOnRowsEachTest();

describe("who held session 2's make-up", () => {
  it("Ada alone: the outcome report, the support request and the seat filter leave out Ben and the seat with no list", async () => {
    const cls = await classWithSession2Owed();
    const { ada, ben, cy } = await seatsOn(cls);
    const makeUp = await makeUpHeld(cls, 7);
    const booked = {
      startsAt: makeUp.startsAt,
      endsAt: makeUp.endsAt,
      ordinal: 2,
    };

    const row = await prisma.appointment.findUniqueOrThrow({
      where: { id: cls.appointmentId },
      select: REPORT_PARTIES_SELECT,
    });
    expect(reportParties(row, booked).learnerUserIds).toEqual([ada.userId]);
    const held = await prisma.appointmentParticipant.findMany({
      where: {
        appointmentId: cls.appointmentId,
        ...seatHeldSessionWhere({ ...booked, isClass: true }),
      },
      select: { userId: true },
    });
    expect(held.map((s) => s.userId)).toEqual([ada.userId]);
    const offered = async (userId: string) =>
      (
        await buildSupportContext(
          "db-tier",
          cls.appointmentId,
          userId,
          "NO_SHOW",
          makeUp.id,
        )
      )?.reportOccurrenceId;
    expect(await offered(ada.userId)).toBe(makeUp.id);
    expect(await offered(ben.userId)).toBeNull();
    expect(await offered(cy.userId)).toBeNull();
  });
});

it("a make-up skip on a paid seat that stores no list is refused, and the team is told once", async () => {
  const cls = await classWithSession2Owed();
  const cy = await paidSeat(cls, 8 * UNIT, [], 20);
  await makeUpAhead(cls);
  const skip = () =>
    skipClassMakeUp({
      appointmentId: cls.appointmentId,
      sourceOccurrenceId: cls.session2,
      userId: cy.userId,
    });

  for (let i = 0; i < 2; i += 1) {
    await expect(skip()).rejects.toMatchObject({
      code: "SEAT_SESSIONS_UNKNOWN",
      message:
        "We can't work out this seat's refund automatically. Our team has been told and will sort it out.",
    });
  }
  expect(await itemsFor(cy.seatId)).toBe(1);
});
