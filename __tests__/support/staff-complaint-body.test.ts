/** @vitest-environment node */
import { expect, it } from "vitest";
import { z } from "zod";
import { opsReasonSchema } from "../../lib/backoffice/ops-reason";
import {
  StaffComplaintShape,
  staffComplaintBody,
  staffComplaintRefusal,
} from "../../schemas/staff-complaint";

// What the ops door parses: the shape with its required reason.
const DoorBody = z
  .object(StaffComplaintShape)
  .extend({ reason: opsReasonSchema });

const form = {
  category: "GRIEVANCE" as const,
  channel: "EMAIL" as const,
  accountId: null,
  name: " Meera Iyer ",
  email: " meera@example.com ",
  subject: " Refund not received ",
  description: " She wrote that her refund has not arrived. ",
  reason: " Complaint emailed to the grievance officer ",
  clientIntakeId: "intake-1",
  receivedAt: "",
};

it("sends what the door accepts: the account when chosen, otherwise the stated name and email, with the reason", () => {
  expect(DoorBody.parse(staffComplaintBody(form))).toEqual({
    category: "GRIEVANCE",
    channel: "EMAIL",
    complainant: { name: "Meera Iyer", email: "meera@example.com" },
    subject: "Refund not received",
    description: "She wrote that her refund has not arrived.",
    reason: "Complaint emailed to the grievance officer",
    clientIntakeId: "intake-1",
  });
  expect(
    DoorBody.parse(staffComplaintBody({ ...form, accountId: "u-1" }))
      .complainant,
  ).toEqual({ userId: "u-1" });
  expect(
    DoorBody.safeParse(staffComplaintBody({ ...form, reason: "ok" })).success,
  ).toBe(false);
});

it("refuses a privacy complaint without the complainant's account", () => {
  const body = DoorBody.parse(
    staffComplaintBody({ ...form, category: "PRIVACY_COMPLAINT" }),
  );
  expect(staffComplaintRefusal(body)).toMatch(/account/);
  expect(
    staffComplaintRefusal({ ...body, complainant: { userId: "u-1" } }),
  ).toBeNull();
});

it("sends the received time staff entered, read as India time, and leaves it out when empty", () => {
  const body = DoorBody.parse(
    staffComplaintBody({ ...form, receivedAt: "2026-12-18T10:30" }),
  );
  expect(body.receivedAt).toBe("2026-12-18T05:00:00.000Z");
  expect(staffComplaintBody(form)).not.toHaveProperty("receivedAt");
});

it("refuses a received time in the future or more than 30 days back", () => {
  const now = new Date("2026-12-19T10:00:00.000Z");
  const body = DoorBody.parse(staffComplaintBody(form));
  const at = (ms: number) => ({
    ...body,
    receivedAt: new Date(now.getTime() + ms).toISOString(),
  });
  const DAY = 86_400_000;
  expect(staffComplaintRefusal(at(60_000), now)).toMatch(/future/);
  expect(staffComplaintRefusal(at(-30 * DAY - 60_000), now)).toMatch(/30 days/);
  expect(staffComplaintRefusal(at(-30 * DAY), now)).toBeNull();
  expect(staffComplaintRefusal(at(0), now)).toBeNull();
  expect(staffComplaintRefusal(body, now)).toBeNull();
});
