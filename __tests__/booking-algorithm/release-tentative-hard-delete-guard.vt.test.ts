/**
 * Until the busy-time ledger lands, a re-plan's hard delete keeps history:
 * tombstoned and cancelled rows are neither deleted nor freed (and keep their
 * wrapper), and a session carrying an incident remedy refuses the re-plan
 * rather than cascading the remedy away.
 */

import { describe, expect, it, vi } from "vitest";
import "./setup.vt";

import { deleteExistingAppointments } from "@/lib/booking/allocation/commit/release-tentative";
import { AllocationConflictError } from "@/utils/scheduling-engine/errors";
import type { Tx } from "@/lib/prisma";

const FUTURE = new Date(Date.now() + 7 * 86_400_000);
const LATER = new Date(FUTURE.getTime() + 60 * 60_000);

function row(over: Record<string, unknown>) {
  return {
    id: "o",
    ordinal: 1,
    startsAt: FUTURE,
    endsAt: LATER,
    isTentative: false,
    completionStatus: "SCHEDULED",
    deletedAt: null,
    meeting: null,
    _count: { incidentRemedies: 0 },
    ...over,
  };
}

function txWith(occurrences: Array<Record<string, unknown>>) {
  return {
    appointment: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "apt-1",
          participants: [],
          occurrences,
          _count: { payments: 0 },
        },
      ]),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    appointmentOccurrence: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
}

describe("re-plan hard delete (interim guard)", () => {
  it("keeps a cancelled tombstone and its wrapper, deleting only live rows", async () => {
    const tx = txWith([
      row({ id: "live", ordinal: 1 }),
      row({
        id: "tomb",
        ordinal: 2,
        completionStatus: "CANCELLED",
        deletedAt: new Date(),
      }),
    ]);
    const result = await deleteExistingAppointments(
      tx as unknown as Tx,
      "class",
      "class-1",
    );
    expect(tx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(tx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        appointmentId: "apt-1",
        deletedAt: null,
        completionStatus: { not: "CANCELLED" },
      }),
    });
    expect(result.freedOrdinals).toEqual([1]);
  });

  it.each(["class", "subscription"] as const)(
    "keeps a %s wrapper no payment protects and frees only its replaceable sessions",
    async (eventType) => {
      const tx = txWith([
        row({ id: "a", ordinal: 1 }),
        row({ id: "b", ordinal: 2, startsAt: LATER }),
      ]);
      const result = await deleteExistingAppointments(
        tx as unknown as Tx,
        eventType,
        "event-1",
      );
      expect(tx.appointment.deleteMany).not.toHaveBeenCalled();
      expect(tx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
        where: {
          appointmentId: "apt-1",
          meeting: { is: null },
          deletedAt: null,
          completionStatus: { not: "CANCELLED" },
        },
      });
      expect(result.freedOrdinals).toEqual([1, 2]);
      expect(result.reusableAppointmentId).toBeUndefined();
    },
  );

  it("clears the replaced plan's batch key on the kept wrapper, unless a payment points at it", async () => {
    const tx = txWith([row({ id: "a" })]);
    await deleteExistingAppointments(tx as unknown as Tx, "class", "class-1");
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: "apt-1", payments: { none: {} } },
      data: { allocationIdempotencyKey: null },
    });
  });

  it.each(["consultation", "webinar"] as const)(
    "hands the kept %s wrapper back for reuse",
    async (eventType) => {
      const tx = txWith([row({ id: "hold", isTentative: true })]);
      const result = await deleteExistingAppointments(
        tx as unknown as Tx,
        eventType,
        "event-1",
      );
      expect(tx.appointment.deleteMany).not.toHaveBeenCalled();
      expect(result.reusableAppointmentId).toBe("apt-1");
    },
  );

  describe("a reschedule that released every session", () => {
    const released = {
      isTentative: true,
      completionStatus: "RESCHEDULED",
    };
    const move = (tx: ReturnType<typeof txWith>, eventType: "consultation") =>
      deleteExistingAppointments(tx as unknown as Tx, eventType, "e-1", true);

    it("keeps an unpaid booking and hands it back, with its old batch key cleared", async () => {
      const tx = txWith([row(released)]);
      const result = await move(tx, "consultation");
      expect(tx.appointment.deleteMany).not.toHaveBeenCalled();
      expect(result.reusableAppointmentId).toBe("apt-1");
      expect(result.deletedAppointmentIds).toEqual(["apt-1"]);
      expect(tx.appointment.updateMany).toHaveBeenCalledWith({
        where: { id: "apt-1", payments: { none: {} } },
        data: { allocationIdempotencyKey: null },
      });
    });

    it("leaves the batch key while another session stays", async () => {
      const tx = txWith([row(released), row({ id: "kept", ordinal: 2 })]);
      const result = await move(tx, "consultation");
      expect(result.reusableAppointmentId).toBe("apt-1");
      expect(tx.appointment.updateMany).not.toHaveBeenCalled();
    });
  });

  it("refuses to delete a session that carries an incident remedy", async () => {
    const tx = txWith([row({ _count: { incidentRemedies: 1 } })]);
    const refusal = await deleteExistingAppointments(
      tx as unknown as Tx,
      "class",
      "class-1",
    ).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(AllocationConflictError);
    expect((refusal as AllocationConflictError).errorCode).toBe(
      "SESSION_HAS_REMEDY",
    );
    expect(tx.appointmentOccurrence.deleteMany).not.toHaveBeenCalled();
    expect(tx.appointment.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps a future session that carries an incident remedy when an in-progress re-plan frees the rest", async () => {
    const tx = txWith([
      row({ id: "free", ordinal: 1 }),
      row({
        id: "voided",
        ordinal: 2,
        completionStatus: "VOIDED",
        _count: { incidentRemedies: 1 },
      }),
    ]);
    const result = await deleteExistingAppointments(
      tx as unknown as Tx,
      "class",
      "class-1",
      false,
      true,
    );
    expect(tx.appointmentOccurrence.deleteMany).toHaveBeenCalledWith({
      where: { appointmentId: "apt-1", id: { in: ["free"] } },
    });
    expect(tx.appointment.deleteMany).not.toHaveBeenCalled();
    expect(result.preservedSlotCount).toBe(1);
  });
});
