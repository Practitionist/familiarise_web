/**
 * A paid mentorship with no session yet is stored PENDING. The expert's list
 * and the booking page read enough of it to show the sessions sold and wait on
 * the expert; an unpaid request keeps reading as a request.
 */
import { expect, it } from "vitest";
import { mapAppointmentDetail } from "../../../lib/appointments/map-detail";
import { mapExpertAppointments } from "../../../lib/appointments/map-expert";
import { readAppointmentDetail } from "../../../lib/data/appointment-detail";
import { readExpertAppointmentsPage } from "../../../lib/data/expert-appointments";
import {
  HOUR_MS,
  futureAt,
  seedHost,
  seedLearner,
  seedOneToOne,
  seedPaidMentorship,
  type SeededHost,
} from "./harness";

async function expertRow(host: SeededHost) {
  const page = await readExpertAppointmentsPage({
    expertProfileId: host.expertProfileId,
    scope: { kind: "personal" },
    now: new Date(),
  });
  const vms = mapExpertAppointments({
    expertId: host.expertProfileId,
    appointments: page.rows,
  });
  expect(vms).toHaveLength(1);
  return vms[0];
}

it("a paid plan with no times counts its sold sessions and needs the expert", async () => {
  const host = await seedHost();
  const { appointmentId } = await seedPaidMentorship(
    host,
    await seedLearner(),
    futureAt(3, 0),
  );
  const waiting = {
    group: { total: 8, completed: 0 },
    bucket: "needsAction",
    needsActionReason: "AWAITING_SCHEDULING",
  };

  expect(await expertRow(host)).toMatchObject({
    ...waiting,
    meta: "Paid, needs times",
  });

  const detail = await readAppointmentDetail(appointmentId);
  if (!detail) throw new Error("the booking page read nothing");
  expect(
    mapAppointmentDetail(detail, "expert", new Date(), host.expertProfileId).vm,
  ).toMatchObject(waiting);
}, 30_000);

it("an unpaid request still reads as a request", async () => {
  const host = await seedHost();
  const startsAt = futureAt(3, 9);
  await seedOneToOne(
    "mentorship",
    host,
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "PENDING",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
    },
  );

  expect(await expertRow(host)).toMatchObject({
    bucket: "inRequests",
    needsActionReason: "PENDING_APPROVAL",
    meta: null,
  });
}, 30_000);
