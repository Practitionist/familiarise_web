/** @jest-environment node */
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
