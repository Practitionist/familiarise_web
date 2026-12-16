/**
 * @jest-environment node
 */

/**
 * A reminder is identified by its session, the start instant it is for and the
 * window. The email's entity reference, the bell's outbox key and the staged
 * lookup all derive from that one identity.
 */

import {
  appointmentReminderEntityRef,
  appointmentReminderKey,
  appointmentReminderRefFilter,
  readAppointmentReminderEntityRef,
} from "@/lib/email/senders/reminder-identity";

const TEN = new Date("2026-12-07T04:30:00.000Z");
const ELEVEN = new Date("2026-12-07T05:30:00.000Z");

it("gives a re-timed session a new identity and an unmoved one the same", () => {
  expect(appointmentReminderEntityRef("occ-1", TEN, "24h")).toBe(
    appointmentReminderEntityRef("occ-1", new Date(TEN.getTime()), "24h"),
  );
  expect(appointmentReminderEntityRef("occ-1", ELEVEN, "24h")).not.toBe(
    appointmentReminderEntityRef("occ-1", TEN, "24h"),
  );
  expect(appointmentReminderEntityRef("occ-1", TEN, "1h")).not.toBe(
    appointmentReminderEntityRef("occ-1", TEN, "24h"),
  );
});

it("ends the email's entity reference with the bell's key", () => {
  const key = appointmentReminderKey("occ-1", TEN, "1h");
  expect(appointmentReminderEntityRef("occ-1", TEN, "1h")).toBe(
    `occurrence:${key}`,
  );
});

it("reads back the session and instant a staged reference names", () => {
  const ref = appointmentReminderEntityRef("occ-1", TEN, "15m");
  const { startsWith, endsWith } = appointmentReminderRefFilter("15m");

  expect(ref.startsWith(startsWith)).toBe(true);
  expect(ref.endsWith(endsWith)).toBe(true);
  expect(readAppointmentReminderEntityRef(ref, "15m")).toEqual({
    occurrenceId: "occ-1",
    startsAt: TEN,
  });
  // Another window's reference is not this window's.
  expect(readAppointmentReminderEntityRef(ref, "1h")).toBeNull();
});

it("reads nothing from a reference that carries no start instant", () => {
  expect(readAppointmentReminderEntityRef("occurrence:occ-1:24h", "24h")).toBe(
    null,
  );
  expect(
    readAppointmentReminderEntityRef("occurrence:occ-1:soon:24h", "24h"),
  ).toBeNull();
});
