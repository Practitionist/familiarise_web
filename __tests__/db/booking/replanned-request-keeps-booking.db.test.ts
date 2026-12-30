/**
 * A free request approved at other times than it asked for keeps its booking:
 * the same appointment id, with the document and the history that hang off it,
 * and one live session at the new time.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { halfHourStarts, publishEveryHour } from "./harness-host";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { allocate } from "../../../lib/booking/allocation";

it("placing a free request at another time keeps its appointment and what hangs off it", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const asked = futureAt(5, 9);
  const placed = futureAt(5, 14);
  const request = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt: asked, endsAt: new Date(asked.getTime() + HOUR_MS) },
    {
      status: "PENDING",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
    },
  );
  await prisma.consultationPlan.update({
    where: { id: request.planId },
    data: { pricePaise: BigInt(0) },
  });
  const document = await prisma.appointmentDocument.create({
    data: {
      appointmentId: request.appointmentId,
      fileName: "notes.pdf",
      originalName: "notes.pdf",
      fileSize: 10,
      mimeType: "application/pdf",
      storagePath: `db-tier/${request.appointmentId}/notes.pdf`,
    },
  });

  const answer = await allocate({
    eventType: "consultation",
    eventId: request.consultationId ?? "",
    mode: "manual",
    slots: halfHourStarts(placed),
  });

  expect(answer).toMatchObject({ success: true, outcome: "approved" });
  const booking = await prisma.appointment.findFirstOrThrow({
    where: { consultationId: request.consultationId },
    select: {
      id: true,
      documents: { select: { id: true } },
      occurrences: {
        where: { deletedAt: null },
        select: { startsAt: true, isTentative: true },
      },
    },
  });
  expect(booking.id).toBe(request.appointmentId);
  expect(booking.documents.map((d) => d.id)).toEqual([document.id]);
  expect(booking.occurrences.map((o) => ({ ...o }))).toEqual([
    { startsAt: placed, isTentative: false },
  ]);
});
